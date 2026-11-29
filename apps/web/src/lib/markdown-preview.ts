const MEDIA_PATH = /^\/api\/v1\/threads\/[^/]+\/media\/[^/]+$/u;
const ARTIFACT_PATH = /^\/api\/v1\/artifacts\/[^/]+$/u;
const BASE = "https://relay.invalid";

export interface MarkdownPreviewTarget {
  source: string;
  name: string;
}

export function markdownPreviewHref(href: string | undefined, fallbackName = "文档.md"): string | null {
  const target = markdownTarget(href, fallbackName);
  if (target === null) return null;
  const query = new URLSearchParams({ source: target.source, name: target.name });
  return `/markdown-preview?${query.toString()}`;
}

export function markdownPreviewTarget(search: string): MarkdownPreviewTarget | null {
  const query = new URLSearchParams(search);
  return markdownTarget(query.get("source") ?? undefined, query.get("name") ?? "文档.md");
}

function markdownTarget(href: string | undefined, fallbackName: string): MarkdownPreviewTarget | null {
  if (href === undefined || href === "" || !href.startsWith("/")) return null;
  let url: URL;
  try {
    url = new URL(href, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE || (!MEDIA_PATH.test(url.pathname) && !ARTIFACT_PATH.test(url.pathname))) return null;
  const name = safeName(url.searchParams.get("filename") ?? fallbackName);
  if (!name.toLowerCase().endsWith(".md")) return null;
  return { source: `${url.pathname}${url.search}`, name };
}

function safeName(value: string): string {
  const name = value.replace(/[\\/\u0000-\u001f\u007f]/gu, "_").trim().slice(0, 255);
  return name === "" ? "文档.md" : name;
}
