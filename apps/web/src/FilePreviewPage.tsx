import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { ArrowLeft, Download, FileText, Minus, Plus } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { filePreviewHref, filePreviewTarget, type FilePreviewTarget } from "./lib/file-preview";
import { normalizeChatMarkdown } from "./lib/chat-markdown";
import { normalizeAntigravityMarkdown } from "./lib/antigravity-markdown";
import { PdfPreview } from "./PdfPreview";
import { maintainTimelinePosition } from "./lib/timeline-position";
import { previewEntryKey, readPreviewEntry, writePreviewEntry } from "./lib/preview-entry";
import { parseSourceStatus, sourceStatusMessage, versionChanged, type SourceStatus } from "./lib/source-status";

const MAX_TEXT_BYTES = 5 * 1024 * 1024;

type TextDocument = { text: string };
type SaveState = {
  status: "idle" | "saving" | "saved" | "error" | "legacy-shell";
  message: string;
  downloadId?: string;
};

export default function FilePreviewPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const target = useMemo(() => filePreviewTarget(location.search), [location.search]);
  const entryKey = previewEntryKey("stable", target?.source ?? "");
  const [sourceMode, setSourceMode] = useState(() => readPreviewEntry(entryKey)?.sourceMode ?? false);
  const [zoom, setZoom] = useState(() => readPreviewEntry(entryKey)?.zoom ?? 1);
  const body = useRef<HTMLElement>(null);
  const childPosition = useRef<{ pdfPage?: number; pdfZoom?: number; htmlTop?: number; htmlLeft?: number }>({});
  const currentView = useRef({ sourceMode, zoom });
  currentView.current = { sourceMode, zoom };
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [htmlError, setHtmlError] = useState<string | null>(null);
  const [health, setHealth] = useState<{ source: string; status: SourceStatus | null; disconnected: boolean; changed: boolean }>({ source: "", status: null, disconnected: false, changed: false });
  const baselineVersion = useRef<string | null>(null);
  const latestVersion = useRef<string | null>(null);
  const needsRefresh = useRef(false);
  const currentHealth = health.source === target?.source ? health : null;
  const blocked = currentHealth?.status != null && currentHealth.status.status !== "ready";
  const displayTarget = useMemo(() => target && refreshVersion ? { ...target, source: `${target.source}&relayRefresh=${refreshVersion}`, previewSource: `${target.previewSource}&relayRefresh=${refreshVersion}` } : target, [target, refreshVersion]);
  const [textDocument, setTextDocument] = useState<TextDocument | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>({ status: "idle", message: "" });
  const activeSaveRequest = useRef("");
  const textPreview = target?.kind === "markdown" || target?.kind === "text";

  useLayoutEffect(() => {
    const element = body.current;
    const saved = readPreviewEntry(entryKey);
    childPosition.current = { pdfPage: saved?.pdfPage, pdfZoom: saved?.pdfZoom, htmlTop: saved?.htmlTop, htmlLeft: saved?.htmlLeft };
    setSourceMode(saved?.sourceMode ?? false);
    setZoom(saved?.zoom ?? 1);
    if (!element) return;
    element.scrollLeft = saved?.left ?? 0;
    let restoring = true;
    const stop = maintainTimelinePosition(element, { anchor: null, offset: 0, top: saved?.top ?? 0, atBottom: false }, () => { restoring = false; });
    return () => {
      const top = restoring && saved ? saved.top : element.scrollTop;
      stop();
      writePreviewEntry(entryKey, { top, left: element.scrollLeft, ...currentView.current, ...childPosition.current });
    };
  }, [entryKey]);

  useEffect(() => {
    setSaveState({ status: "idle", message: "" });
    activeSaveRequest.current = "";
    if (!target) return;
    const source = target.source;
    baselineVersion.current = null;
    latestVersion.current = null;
    needsRefresh.current = false;
    setRefreshVersion(0);
    setHtmlError(null);
    setHealth({ source, status: null, disconnected: false, changed: false });
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const path = new URL(source, window.location.origin).pathname;
        const response = await fetch(`${path}/status`, { credentials: "include", cache: "no-store" });
        if (!response.ok) throw new Error("status unavailable");
        const status = parseSourceStatus(await response.json());
        if (!status) throw new Error("invalid status");
        if (cancelled) return;
        if (status.status !== "ready") needsRefresh.current = true;
        if (status.status === "ready") {
          latestVersion.current = status.version;
          if (baselineVersion.current === null) baselineVersion.current = status.version;
        }
        setHealth({ source, status, disconnected: false, changed: status.status === "ready" && (needsRefresh.current || versionChanged(baselineVersion.current, status.version)) });
      } catch {
        if (!cancelled) setHealth(previous => previous.source === source ? { ...previous, disconnected: true } : { source, status: null, disconnected: true, changed: false });
      } finally {
        if (!cancelled) timer = window.setTimeout(poll, 15_000);
      }
    };
    void poll();
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [target]);

  useEffect(() => {
    setTextDocument(null);
    setTextError(null);
    if (!displayTarget || !textPreview) return;

    let cancelled = false;
    const read = async () => {
      try {
        const response = await fetch(sourceMode ? `${displayTarget.source}&disposition=inline` : displayTarget.previewSource, {
          credentials: "include",
          headers: { Accept: "text/plain, text/markdown;q=0.9, */*;q=0.1" },
        });
        if (!response.ok) throw new Error(`读取失败（${response.status}）`);
        const declaredLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(declaredLength) && declaredLength > MAX_TEXT_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error("文件超过 5 MB，无法在手机上安全预览。请下载原文件查看。");
        }
        let text: string;
        if (response.body) {
          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            if (cancelled) {
              await reader.cancel().catch(() => undefined);
              return;
            }
            totalBytes += part.value.byteLength;
            if (totalBytes > MAX_TEXT_BYTES) {
              await reader.cancel().catch(() => undefined);
              throw new Error("文件超过 5 MB，无法在手机上安全预览。请下载原文件查看。");
            }
            chunks.push(part.value);
          }
          const combined = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          text = new TextDecoder("utf-8", { fatal: false }).decode(combined);
        } else {
          text = await response.text();
          if (new Blob([text]).size > MAX_TEXT_BYTES) {
            throw new Error("文件超过 5 MB，无法在手机上安全预览。请下载原文件查看。");
          }
        }
        if (!cancelled) setTextDocument({ text });
      } catch (error) {
        if (!cancelled) setTextError(previewError(error));
      }
    };
    void read();
    return () => { cancelled = true; };
  }, [displayTarget, textPreview, sourceMode]);

  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{
        requestId?: string;
        status?: string;
        message?: string;
        downloadId?: string;
      }>).detail;
      if (!detail?.requestId || detail.requestId !== activeSaveRequest.current) return;
      activeSaveRequest.current = "";
      if (detail.status === "saved") {
        setSaveState({
          status: "saved",
          message: detail.message || "已保存到手机公开文件夹。",
          downloadId: detail.downloadId || undefined,
        });
      } else {
        setSaveState({
          status: "error",
          message: detail.message || "保存原文件失败，请重试。",
        });
      }
    };
    window.addEventListener("fangcun-download-result", receive);
    return () => window.removeEventListener("fangcun-download-result", receive);
  }, []);

  const handleDownload = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!target) return;
    const bridge = window.FangcunAndroidDownloads;
    if (typeof bridge?.saveFile === "function") {
      event.preventDefault();
      if (saveState.status === "saving") return;
      const requestId = `download-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      activeSaveRequest.current = requestId;
      setSaveState({ status: "saving", message: "正在保存原文件到手机公开文件夹…" });
      try {
        bridge.saveFile(requestId, new URL(target.download, window.location.origin).href, target.name);
      } catch {
        activeSaveRequest.current = "";
        setSaveState({ status: "error", message: "无法启动手机端保存，请重试。" });
      }
      return;
    }
    if (/FangcunAndroid\//u.test(navigator.userAgent)) {
      setSaveState({
        status: "legacy-shell",
        message: "当前旧版 App 会将文件存入系统隐藏沙盒；请前往「设置 → 应用更新」升至 v1.6.9，即可直接存入手机相册与公开文件夹。",
      });
    }
  };

  const refreshFile = () => {
    baselineVersion.current = latestVersion.current;
    needsRefresh.current = false;
    setHealth(previous => ({ ...previous, changed: false }));
    setHtmlError(null);
    setRefreshVersion(value => value + 1);
  };

  const goBack = () => {
    const returnTo = (location.state as { returnTo?: unknown } | null)?.returnTo;
    const sourceThread = /^\/api\/v1\/threads\/([^/]+)\/media\//u.exec(target?.source ?? "");
    if (typeof returnTo === "string" && /^\/(?:threads|antigravity|file-preview)(?:[/?]|$)/u.test(returnTo) && Number(window.history.state?.idx) > 0) navigate(-1);
    else if (typeof returnTo === "string" && /^\/(?:threads|antigravity|file-preview)(?:[/?]|$)/u.test(returnTo)) navigate(returnTo, { replace: true });
    else if (sourceThread) navigate(sourceThread[1].startsWith("ag-") ? `/antigravity/${sourceThread[1].slice(3)}` : `/threads/${sourceThread[1]}`, { replace: true });
    else if (Number(window.history.state?.idx) > 0) navigate(-1);
    else navigate("/antigravity", { replace: true });
  };

  return (
    <section className="file-preview-page">
      <header className="file-preview-header">
        <button type="button" className="icon-button" aria-label="返回会话" onClick={goBack}><ArrowLeft /></button>
        <div className="file-preview-heading">
          <strong>{target?.name ?? "无法预览"}</strong>
          <small>{kindLabel(target?.kind)}</small>
        </div>
        {target && <a className={`file-preview-header-download${saveState.status === "saving" ? " is-saving" : ""}`} href={target.download} download={target.name} onClick={handleDownload}><Download />{saveState.status === "saving" ? "正在保存…" : "下载原文件"}</a>}
      </header>

      {target === null
        ? <PreviewState message="这个地址不是可预览的会话文件。" />
        : <>
          <div className="file-preview-toolbar">
            {textPreview && <div className="file-preview-segmented" role="group" aria-label="文档显示方式">
              <button type="button" className={!sourceMode ? "active" : ""} onClick={() => setSourceMode(false)}>预览</button>
              <button type="button" className={sourceMode ? "active" : ""} onClick={() => setSourceMode(true)}>源码</button>
            </div>}
            {target.kind === "html" && <button type="button" onClick={refreshFile} disabled={blocked} aria-label="刷新 HTML 文件">刷新页面</button>}
            {target.kind === "image" && <div className="file-preview-zoom" role="group" aria-label="图片缩放">
              <button type="button" onClick={() => setZoom((value) => Math.max(0.5, Number((value - 0.25).toFixed(2))))} disabled={zoom <= 0.5} aria-label="缩小图片"><Minus /></button>
              <span>{Math.round(zoom * 100)}%</span>
              <button type="button" onClick={() => setZoom((value) => Math.min(3, Number((value + 0.25).toFixed(2))))} disabled={zoom >= 3} aria-label="放大图片"><Plus /></button>
            </div>}
          </div>
          {currentHealth?.disconnected && <div className="file-preview-source-notice" role="status">源文件状态暂时无法连接，已载入内容的状态无法核实。</div>}
          {blocked && currentHealth?.status && <div className="file-preview-source-notice is-error" role="alert">{sourceStatusMessage(currentHealth.status)}</div>}
          {!blocked && currentHealth?.changed && <div className="file-preview-source-notice" role="status">源文件已更新，当前仍显示先前内容。 <button type="button" onClick={refreshFile}>刷新文件</button></div>}
          {!blocked && htmlError && <div className="file-preview-source-notice is-error" role="alert">{htmlError} <button type="button" onClick={refreshFile}>刷新页面</button></div>}
          {saveState.status === "saving" && <div className="file-preview-source-notice" role="status">{saveState.message}</div>}
          {saveState.status === "saved" && <div className="file-preview-source-notice is-success" role="status">{saveState.message}{saveState.downloadId && typeof window.FangcunAndroidDownloads?.openSaved === "function" ? <button type="button" onClick={() => window.FangcunAndroidDownloads?.openSaved(saveState.downloadId!)}>用手机打开</button> : null}</div>}
          {saveState.status === "error" && <div className="file-preview-source-notice is-error" role="alert">{saveState.message}</div>}
          {saveState.status === "legacy-shell" && <div className="file-preview-source-notice" role="status">{saveState.message} <Link to="/settings">去更新</Link></div>}
          <main className="file-preview-body" ref={body}>
            <div className="file-preview-content" style={{ visibility: blocked ? "hidden" : "visible" }} aria-hidden={blocked || undefined}>
              {displayTarget && <PreviewContent key={`${entryKey}-${refreshVersion}`} entryKey={entryKey} target={displayTarget} sourceMode={sourceMode} zoom={zoom} textDocument={textDocument} textError={textError} childPosition={childPosition} onHtmlError={setHtmlError} />}
            </div>
          </main>
        </>}
    </section>
  );
}

function PreviewContent({ target, sourceMode, zoom, textDocument, textError, childPosition, onHtmlError, entryKey }: {
  entryKey: string;
  target: FilePreviewTarget;
  sourceMode: boolean;
  zoom: number;
  textDocument: TextDocument | null;
  textError: string | null;
  childPosition: React.RefObject<{ pdfPage?: number; pdfZoom?: number; htmlTop?: number; htmlLeft?: number }>;
  onHtmlError: (message: string) => void;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const location = useLocation();
  useEffect(() => { setImageFailed(false); }, [target.previewSource]);
  if (target.kind === "image") {
    if (imageFailed) return <PreviewState error message="图片读取失败，请下载原文件查看。" />;
    return <div className="file-preview-image-wrap"><div className="file-preview-image-sizer" style={{ width: `${zoom * 100}%` }}><img className="file-preview-image" src={target.previewSource} alt={target.name} onError={() => setImageFailed(true)} /></div></div>;
  }
  if (target.kind === "markdown" || target.kind === "text") {
    if (textError) return <PreviewState error message={textError} />;
    if (textDocument === null) return <PreviewState message="正在读取文件…" />;
    if (sourceMode || target.kind === "text") return <pre className="file-preview-source"><code>{textDocument.text}</code></pre>;
    return <article className="file-preview-document message-copy"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
      a: ({ href, children: linkChildren }) => {
        const previewHref = filePreviewHref(href, "文件");
        return previewHref === null ? <a href={href}>{linkChildren}</a> : <Link to={previewHref} state={{ returnTo: location.pathname + location.search }}>{linkChildren}</Link>;
      },
      img: ({ src, alt }) => { const preview = filePreviewHref(typeof src === "string" ? src : undefined, alt || "图片"); const picture = <img src={src} alt={alt || "图片"} />; const linked = preview ? <Link to={preview} state={{ returnTo: location.pathname + location.search }}>{picture}</Link> : picture; return target.source.startsWith("/api/v1/threads/ag-") ? <span className="file-preview-figure">{linked}{alt && <small>{alt}</small>}</span> : linked; },
    }}>{normalizeChatMarkdown(target.source.startsWith("/api/v1/threads/ag-") ? normalizeAntigravityMarkdown(textDocument.text) : textDocument.text)}</ReactMarkdown></article>;
  }
  if (target.kind === "pdf") { const saved = readPreviewEntry(entryKey); return <PdfPreview key={entryKey} source={target.previewSource} name={target.name} initialPage={saved?.pdfPage} initialZoom={saved?.pdfZoom} onPositionChange={(page, pdfZoom) => { childPosition.current = { ...childPosition.current, pdfPage: page, pdfZoom }; }} />; }
  if (target.kind === "office") return <NativeDocumentPreview key={target.source} target={target} />;
  if (target.kind === "html") return <HtmlPreview key={entryKey} target={target} childPosition={childPosition} onError={onHtmlError} />;
  if (target.kind === "audio") return <div className="file-preview-media"><audio controls preload="metadata" src={target.previewSource}>此浏览器不能播放此音频。</audio></div>;
  if (target.kind === "video") return <div className="file-preview-media"><video controls preload="metadata" src={target.previewSource}>此浏览器不能播放此视频。</video></div>;
  return <PreviewState message="这个文件类型暂时不能直接预览。请下载原文件查看。" />;
}

function HtmlPreview({ target, childPosition, onError }: { target: FilePreviewTarget; childPosition: React.RefObject<{ htmlTop?: number; htmlLeft?: number }>; onError: (message: string) => void }) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const ready = useRef(false);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== iframe.current?.contentWindow || !event.data || typeof event.data !== "object") return;
      if (event.data.type === "relay-html-ready") {
        if (ready.current) return;
        ready.current = true;
        iframe.current?.contentWindow?.postMessage({ type: "relay-html-restore", top: childPosition.current.htmlTop ?? 0, left: childPosition.current.htmlLeft ?? 0 }, "*");
        return;
      }
      if (event.data.type === "relay-html-error") {
        onError(typeof event.data.message === "string" && event.data.message.trim() ? event.data.message.slice(0, 200) : "页面资源加载失败，可刷新重试。");
        return;
      }
      if (!ready.current) return;
      if (event.data.type === "relay-html-position" && typeof event.data.top === "number" && Number.isFinite(event.data.top) && typeof event.data.left === "number" && Number.isFinite(event.data.left)) {
        childPosition.current = { ...childPosition.current, htmlTop: Math.max(0, event.data.top), htmlLeft: Math.max(0, event.data.left) };
      } else if (event.data.type === "relay-html-navigation" && typeof event.data.href === "string") {
        try {
          const url = new URL(event.data.href, window.location.origin);
          if (url.origin !== window.location.origin) return;
          const href = filePreviewHref(url.pathname + url.search, "文件");
          if (href) navigate(href, { state: { returnTo: location.pathname + location.search } });
        } catch { /* Ignore invalid links from the document. */ }
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [childPosition, location.pathname, location.search, navigate, onError]);
  return <iframe ref={iframe} className="file-preview-html" title={target.name} src={target.previewSource} sandbox="allow-scripts" onLoad={() => {
    if (ready.current) return;
    ready.current = true;
    iframe.current?.contentWindow?.postMessage({ type: "relay-html-restore", top: childPosition.current.htmlTop ?? 0, left: childPosition.current.htmlLeft ?? 0 }, "*");
  }} />;
}

function NativeDocumentPreview({ target }: { target: FilePreviewTarget }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ status: string; message: string } | null>(null);
  const activeRequest = useRef("");
  const available = typeof window.FangcunAndroidDocuments?.openDocument === "function";

  useEffect(() => {
    if (!available) return;
    const requestId = `document-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    activeRequest.current = requestId;
    setResult(null);
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ requestId: string; status: string; message: string }>).detail;
      if (detail?.requestId === activeRequest.current) setResult({ status: detail.status, message: detail.message });
    };
    window.addEventListener("fangcun-document-result", receive);
    // Deferring past the effect cleanup avoids opening twice under StrictMode.
    const timer = window.setTimeout(() => {
      try {
        const source = target.kind === "html" ? `${target.source}&disposition=inline` : target.previewSource;
        window.FangcunAndroidDocuments!.openDocument(requestId, new URL(source, window.location.origin).href, target.name);
      } catch {
        setResult({ status: "error", message: "手机未能打开原文件，请重试。" });
      }
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("fangcun-document-result", receive);
    };
  }, [available, attempt, target]);

  return <div className="file-preview-state native-document-preview">
    <FileText />
    <p>{!available
      ? /FangcunAndroid\//u.test(navigator.userAgent)
        ? "请将 App 更新到 1.5.1 或更新版本，以使用手机系统打开文档。"
        : "请在手机 App 中使用系统文档查看器打开，或下载原文件。"
      : result?.message ?? (target.kind === "html" ? "正在下载 HTML，随后用手机浏览器打开…" : "正在准备原文件，随后由手机系统打开…")}</p>
    {available && result !== null && <button type="button" onClick={() => setAttempt(value => value + 1)}>
      {result.status === "opened" ? "再次用手机打开" : "重试打开"}
    </button>}
  </div>;
}

function PreviewState({ message, error = false }: { message: string; error?: boolean }) {
  return <div className={`file-preview-state${error ? " is-error" : ""}`}><FileText /><p>{message}</p></div>;
}

function kindLabel(kind: FilePreviewTarget["kind"] | undefined): string {
  switch (kind) {
    case "image": return "图片";
    case "markdown": return "Markdown 文档";
    case "text": return "文本文件";
    case "pdf": return "PDF 文档";
    case "office": return "Office 文档";
    case "html": return "HTML 文档";
    case "audio": return "音频";
    case "video": return "视频";
    default: return "文件预览";
  }
}

function previewError(error: unknown): string {
  return error instanceof Error && error.message.trim() !== "" ? error.message : "文件读取失败，请下载原文件查看。";
}
