import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Minus, Plus } from "lucide-react";

type PdfDocument = import("pdfjs-dist").PDFDocumentProxy;

type LoadTask = {
  promise: Promise<PdfDocument>;
  destroy: () => Promise<void> | void;
};

type RenderTask = { promise: Promise<void>; cancel: () => void };

const MAX_CANVAS_PIXELS = 2_800_000;

export function PdfPreview({ source, name, initialPage = 1, initialZoom = 1, onPositionChange }: { source: string; name: string; initialPage?: number; initialZoom?: number; onPositionChange?: (page: number, zoom: number) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const [document, setDocument] = useState<PdfDocument | null>(null);
  const [pageNumber, setPageNumber] = useState(initialPage);
  const [zoom, setZoom] = useState(initialZoom);
  const [pageWidth, setPageWidth] = useState<number | null>(null);
  const [fitBase, setFitBase] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let task: LoadTask | null = null;
    let loadedDocument: PdfDocument | null = null;
    setDocument(null);
    setPageNumber(initialPage);
    setError(null);
    setZoom(initialZoom);
    setPageWidth(null);
    setFitBase(1);

    const load = async () => {
      try {
        const [pdfjs, { default: workerUrl }] = await Promise.all([
          import("pdfjs-dist/legacy/build/pdf.mjs"),
          import("pdfjs-dist/legacy/build/pdf.worker.mjs?url"),
        ]);
        if (cancelled) return;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const options = {
          url: source,
          withCredentials: true,
          cMapUrl: "/pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/pdfjs/standard_fonts/",
          wasmUrl: "/pdfjs/wasm/",
          isEvalSupported: false,
        };
        task = pdfjs.getDocument(options as Parameters<typeof pdfjs.getDocument>[0]) as unknown as LoadTask;
        const nextDocument = await task.promise;
        if (cancelled) {
          void releasePdfDocument(nextDocument);
          return;
        }
        loadedDocument = nextDocument;
        const firstPage = await nextDocument.getPage(1);
        if (cancelled) return;
        setPageWidth(firstPage.getViewport({ scale: 1 }).width);
        setPageNumber(page => Math.min(page, nextDocument.numPages));
        setDocument(nextDocument);
      } catch (loadError) {
        if (!cancelled) setError(pdfError(loadError));
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (loadedDocument !== null) {
        void releasePdfDocument(loadedDocument);
      }
      if (task !== null) void Promise.resolve(task.destroy()).catch(() => undefined);
    };
  }, [source]);

  useEffect(() => { onPositionChange?.(pageNumber, zoom); }, [pageNumber, zoom, onPositionChange]);

  useEffect(() => {
    const container = canvasWrapRef.current;
    if (container === null || pageWidth === null) return;
    const updateFit = () => {
      const style = getComputedStyle(container);
      const availableWidth = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (availableWidth > 0) setFitBase(Math.max(0.1, availableWidth / pageWidth));
    };
    updateFit();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateFit);
      return () => window.removeEventListener("resize", updateFit);
    }
    const observer = new ResizeObserver(updateFit);
    observer.observe(container);
    return () => observer.disconnect();
  }, [pageWidth]);

  useEffect(() => {
    if (document === null || canvasRef.current === null) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;
    const canvas = canvasRef.current;
    setRendering(true);
    setError(null);

    const render = async () => {
      try {
        const page = await document.getPage(pageNumber);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: zoom * fitBase });
        const naturalPixels = viewport.width * viewport.height;
        const deviceScale = Math.min(window.devicePixelRatio || 1, 2);
        const outputScale = Math.min(deviceScale, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(naturalPixels, 1)));
        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
        canvas.style.width = `${Math.max(1, Math.floor(viewport.width))}px`;
        canvas.style.height = `${Math.max(1, Math.floor(viewport.height))}px`;
        const context = canvas.getContext("2d", { alpha: false });
        if (context === null) throw new Error("此设备无法建立 PDF 画布。");
        renderTask = page.render({ canvas, canvasContext: context, viewport, transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0] }) as unknown as RenderTask;
        await renderTask.promise;
      } catch (renderError) {
        if (!cancelled && !isCancellation(renderError)) setError(pdfError(renderError));
      } finally {
        if (!cancelled) setRendering(false);
      }
    };
    void render();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [document, pageNumber, zoom, fitBase]);

  if (error) return <div className="file-preview-state is-error"><p>{error}</p></div>;
  if (document === null) return <div className="file-preview-state"><p>正在打开 PDF…</p></div>;

  return (
    <section className="pdf-preview" aria-label={`${name} 的 PDF 预览`}>
      <div className="pdf-preview-toolbar">
        <button type="button" onClick={() => setPageNumber((value) => Math.max(1, value - 1))} disabled={pageNumber <= 1 || rendering} aria-label="上一页"><ChevronLeft /></button>
        <span>{rendering ? "正在渲染…" : `第 ${pageNumber} / ${document.numPages} 页`}</span>
        <button type="button" onClick={() => setPageNumber((value) => Math.min(document.numPages, value + 1))} disabled={pageNumber >= document.numPages || rendering} aria-label="下一页"><ChevronRight /></button>
        <span className="pdf-preview-zoom">
          <button type="button" onClick={() => setZoom((value) => Math.max(0.5, Number((value - 0.2).toFixed(2))))} disabled={zoom <= 0.5} aria-label="缩小 PDF"><Minus /></button>
          <span>{Math.round(zoom * fitBase * 100)}%</span>
          <button type="button" onClick={() => setZoom((value) => Math.min(2, Number((value + 0.2).toFixed(2))))} disabled={zoom >= 2} aria-label="放大 PDF"><Plus /></button>
        </span>
      </div>
      <div className="pdf-preview-canvas-wrap" ref={canvasWrapRef}><canvas ref={canvasRef} /></div>
    </section>
  );
}

function isCancellation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && (error as { name?: unknown }).name === "RenderingCancelledException";
}

function pdfError(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== "") return `PDF 预览失败：${error.message}`;
  return "PDF 预览失败，请下载原文件查看。";
}

function releasePdfDocument(doc: PdfDocument): Promise<void> {
  const disposable = doc as unknown as { destroy?: () => Promise<void> | void; cleanup?: () => Promise<void> | void };
  const promise = typeof disposable.destroy === "function"
    ? disposable.destroy()
    : typeof disposable.cleanup === "function"
      ? disposable.cleanup()
      : undefined;
  return Promise.resolve(promise).then(() => undefined, () => undefined);
}
