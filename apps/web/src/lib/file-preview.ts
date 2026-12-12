const BASE = "https://relay.invalid";
const FILE_PATH = /^\/api\/v1\/(?:artifacts\/[^/]+|threads\/[^/]+\/media\/[^/]+)$/u;

export type FilePreviewKind = "image" | "markdown" | "text" | "pdf" | "office" | "html" | "audio" | "video" | "unsupported";
export interface FilePreviewTarget {
  source: string;
  name: string;
  kind: FilePreviewKind;
  download: string;
  previewSource: string;
}

export function filePreviewHref(href: string | undefined, fallbackName = "文件"): string | null {
  const target = targetFor(href, fallbackName);
  return target === null ? null : `/file-preview?${new URLSearchParams({ source: target.source, name: target.name })}`;
}

export function filePreviewTarget(search: string): FilePreviewTarget | null {
  const query = new URLSearchParams(search);
  return targetFor(query.get("source") ?? undefined, query.get("name") ?? "文件");
}

export function filePreviewKind(name: string): FilePreviewKind {
  const extension = name.toLowerCase().split(".").at(-1) ?? "";
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "avif", "ico"].includes(extension)) return "image";
  if (["md", "markdown", "mdown"].includes(extension)) return "markdown";
  if (extension === "pdf") return "pdf";
  if (["doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "odp"].includes(extension)) return "office";
  if (["html", "htm"].includes(extension)) return "html";
  if (["mp3", "wav", "ogg", "m4a", "aac", "flac"].includes(extension)) return "audio";
  if (["mp4", "webm", "mov", "m4v", "mkv", "ogv"].includes(extension)) return "video";
  if (["txt", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml", "toml", "ini", "cfg", "js", "jsx", "ts", "tsx", "css", "py", "ps1", "sh", "sql", "srt", "vtt", "c", "h", "cpp", "java", "rs", "go"].includes(extension)) return "text";
  return "unsupported";
}

function targetFor(href: string | undefined, fallbackName: string): FilePreviewTarget | null {
  if (!href?.startsWith("/")) return null;
  let url: URL;
  try { url = new URL(href, BASE); } catch { return null; }
  if (url.origin !== BASE) return null;
  const wasHtmlPreview = url.pathname.endsWith("/preview");
  const path = wasHtmlPreview ? url.pathname.slice(0, -8) : url.pathname;
  if (!FILE_PATH.test(path)) return null;
  let name = (url.searchParams.get("filename") ?? fallbackName).replace(/[\\/\u0000-\u001f\u007f]/gu, "_").trim().slice(0, 255) || "文件";
  if (wasHtmlPreview && !/\.html?$/iu.test(name)) name += ".html";
  const kind = filePreviewKind(name);
  const query = new URLSearchParams({ filename: name });
  const source = `${path}?${query}`;
  const download = `${source}&disposition=attachment`;
  const previewSource = kind === "html" ? `${path}/preview?${query}` : `${source}&disposition=inline${kind === "markdown" && /^\/api\/v1\/threads\/(?:ag-)?[0-9a-f-]{36}\/media\//iu.test(path) ? "&render=markdown" : ""}`;
  return { source, name, kind, download, previewSource };
}
