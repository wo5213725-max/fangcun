import { localReference } from "./local-reference.js";
export interface LocalMarkdownAsset {
  label: string;
  path: string;
  kind: "image" | "file";
}

export interface AssistantMediaRegistration {
  candidate: {
    turnId: string;
    itemId?: string;
    markdownPath?: string;
    directoryEntry?: true;
  };
  media: {
    url: string;
    previewUrl?: string;
    kind?: "image" | "file";
    displayName?: string;
  };
}

const LOCAL_MARKDOWN_ASSET = /(!?)\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|((?:file:\/{1,3}|[A-Za-z]:[\\/]|\\\\)[^\s)\r\n]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/gu;
const HTML_IMAGE_TAG = /<img\b[^>]*>/giu;
const HTML_IMAGE_SOURCE = /\bsrc\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'=<>`]+))/iu;
const HTML_IMAGE_ALT = /\balt\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')/iu;

export function localMarkdownAssets(text: string): LocalMarkdownAsset[] {
  return [...text.matchAll(LOCAL_MARKDOWN_ASSET)].map((match) => ({
    label: match[2] ?? "",
    path: match[3] ?? match[4] ?? "",
    kind: match[1] === "!" ? "image" as const : "file" as const,
  })).filter((asset) => localReference(asset.path) !== null);
}

/**
 * Agent messages remain Markdown-only in the browser.  This recognises the
 * small HTML image form assistants sometimes emit so it can be converted to
 * ordinary, authenticated Markdown image syntax before rendering.
 */
export function localAssistantAssets(text: string): LocalMarkdownAsset[] {
  const htmlAssets = [...text.matchAll(HTML_IMAGE_TAG)].flatMap((match) => {
    const source = HTML_IMAGE_SOURCE.exec(match[0]);
    const path = source?.[1] ?? source?.[2] ?? source?.[3] ?? "";
    if (!isLocalWindowsPath(path)) return [];
    const alt = HTML_IMAGE_ALT.exec(match[0]);
    return [{
      label: alt?.[1] ?? alt?.[2] ?? "",
      path,
      kind: "image" as const,
    }];
  });
  return [...localMarkdownAssets(text), ...htmlAssets];
}

export function rewriteLocalMarkdownAssets(text: string, urlForPath: (path: string) => string | null): string {
  return text.replace(LOCAL_MARKDOWN_ASSET, (_match, marker: string, label: string, bracketed: string | undefined, bare: string | undefined) => {
    const path = bracketed ?? bare ?? "";
    const url = urlForPath(path);
    return rewriteMarkdownAsset(marker, label, url);
  });
}

export function rewriteLocalHtmlImages(text: string, urlForPath: (path: string) => string | null): string {
  return text.replace(HTML_IMAGE_TAG, (tag) => {
    const source = HTML_IMAGE_SOURCE.exec(tag);
    const path = source?.[1] ?? source?.[2] ?? source?.[3] ?? "";
    if (!isLocalWindowsPath(path)) return tag;
    const alt = HTML_IMAGE_ALT.exec(tag);
    const label = markdownLabel(alt?.[1] ?? alt?.[2] ?? "本地图片");
    const url = urlForPath(path);
    // Blank lines close any surrounding raw HTML block, so ReactMarkdown can
    // parse the replacement as Markdown while continuing to escape that HTML.
    return url === null ? `\n\n*${label}无法读取*\n\n` : `\n\n![${label}](${url})\n\n`;
  });
}

export function rewriteAssistantMarkdownMedia(
  turns: unknown[],
  items: unknown[],
  registrations: readonly AssistantMediaRegistration[],
): { turns: unknown[]; items: unknown[] } {
  const urls = new Map<string, string>();
  const directoryEntries = new Map<string, AssistantMediaRegistration["media"][]>();
  for (const registration of registrations) {
    const itemId = registration.candidate.itemId;
    const markdownPath = registration.candidate.markdownPath;
    if (itemId === undefined || markdownPath === undefined) continue;
    const key = mediaKey(registration.candidate.turnId, itemId, markdownPath);
    if (registration.candidate.directoryEntry === true) {
      const entries = directoryEntries.get(key) ?? [];
      entries.push(registration.media);
      directoryEntries.set(key, entries);
    } else {
      urls.set(key, registration.media.previewUrl ?? registration.media.url);
    }
  }

  const rewriteItem = (value: unknown, turnId: string): unknown => {
    if (!isRecord(value) || value.type !== "agentMessage" || typeof value.id !== "string" || typeof value.text !== "string") return value;
    const markdown = value.text.replace(LOCAL_MARKDOWN_ASSET, (_match, marker: string, label: string, bracketed: string | undefined, bare: string | undefined) => {
      const path = bracketed ?? bare ?? "";
      const key = mediaKey(turnId, value.id as string, path);
      const entries = directoryEntries.get(key);
      return entries === undefined ? rewriteMarkdownAsset(marker, label, urls.get(key) ?? null) : renderDirectoryEntries(label, entries);
    });
    const text = rewriteLocalHtmlImages(markdown, (path) => urls.get(mediaKey(turnId, value.id as string, path)) ?? null);
    return text === value.text ? value : { ...value, text };
  };
  const rewrittenTurns = turns.map((value) => {
    if (!isRecord(value) || typeof value.id !== "string" || !Array.isArray(value.items)) return value;
    return { ...value, items: value.items.map((item) => rewriteItem(item, value.id as string)) };
  });
  const rewrittenItems = items.map((value) => {
    if (!isRecord(value) || typeof value.turnId !== "string" || !isRecord(value.item)) return value;
    return { ...value, item: rewriteItem(value.item, value.turnId) };
  });
  return { turns: rewrittenTurns, items: rewrittenItems };
}

function rewriteMarkdownAsset(marker: string, label: string, url: string | null): string {
  const name = label.trim() === "" ? (marker === "!" ? "本地图片" : "本地文件") : label.trim();
  return url === null ? `*${name}${marker === "!" ? "无法读取" : "无法打开"}*` : `${marker}[${label}](${url})`;
}

function renderDirectoryEntries(label: string, entries: AssistantMediaRegistration["media"][]): string {
  const heading = markdownLabel(label || "本地文件");
  const content = entries.map((media) => {
    const name = markdownLabel(media.displayName || "附件");
    return media.kind === "image" ? `![${name}](${media.url})` : `[${name}](${media.url})`;
  });
  return [`**${heading}**`, ...content].join("\n\n");
}

function mediaKey(turnId: string, itemId: string, path: string): string {
  return `${turnId}\0${itemId}\0${path}`;
}

function isLocalWindowsPath(value: string): boolean {
  return /^(?:file:\/{1,3}|[A-Za-z]:[\\/]|\\\\)/u.test(value);
}

function markdownLabel(value: string): string {
  return value.replace(/[\[\]\\]/gu, "\\$&").trim() || "本地图片";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
