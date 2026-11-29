export interface PreviewEntryState { top: number; left: number; zoom: number; sourceMode: boolean; pdfPage?: number; pdfZoom?: number; htmlTop?: number; htmlLeft?: number }
const PREFIX = "fangcun.preview-entry.v1.";
export function previewEntryKey(historyKey: string, canonicalSource: string): string {
  return JSON.stringify([historyKey, canonicalSource]);
}
export function readPreviewEntry(key: string): PreviewEntryState | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(PREFIX + key) ?? "null");
    if (!value || typeof value !== "object") return null;
    const state = value as Record<string, unknown>;
    if (typeof state.top !== "number" || !Number.isFinite(state.top) || typeof state.left !== "number" || !Number.isFinite(state.left) || typeof state.zoom !== "number" || !Number.isFinite(state.zoom) || state.zoom < 0.5 || state.zoom > 3 || typeof state.sourceMode !== "boolean") return null;
    return { top: Math.max(0, state.top), left: Math.max(0, state.left), zoom: state.zoom, sourceMode: state.sourceMode, ...(typeof state.pdfPage === "number" && Number.isInteger(state.pdfPage) && state.pdfPage > 0 ? { pdfPage: state.pdfPage } : {}), ...(typeof state.pdfZoom === "number" && Number.isFinite(state.pdfZoom) && state.pdfZoom >= 0.5 && state.pdfZoom <= 2 ? { pdfZoom: state.pdfZoom } : {}), ...(typeof state.htmlTop === "number" && Number.isFinite(state.htmlTop) ? { htmlTop: Math.max(0, state.htmlTop) } : {}), ...(typeof state.htmlLeft === "number" && Number.isFinite(state.htmlLeft) ? { htmlLeft: Math.max(0, state.htmlLeft) } : {}) };
  } catch { return null; }
}
export function writePreviewEntry(key: string, value: PreviewEntryState): void {
  try { sessionStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* Optional when storage is unavailable. */ }
}
