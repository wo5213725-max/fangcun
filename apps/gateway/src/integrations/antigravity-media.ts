import { localReference } from "../files/local-reference.js";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { ThreadMediaStore, PublicThreadMedia } from "../files/thread-media-store.js";

type Obj = Record<string, any>;
const object = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINKS = /(!?)\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)\r\n]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/gu;
const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i;
const VIDEO_EXT = /\.(?:mp4|webm|mov|m4v|mkv|ogv)$/i;
const AUDIO_EXT = /\.(?:mp3|wav|m4a|flac|ogg|oga|aac|opus)$/i;
const HTML_EXT = /\.html?$/i;
const SAFE_EXT = /\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif|mp4|webm|mov|m4v|mkv|ogv|mp3|wav|m4a|flac|ogg|oga|aac|opus|pdf|md|markdown|mdown|txt|html?|docx?|pptx?|xlsx?|odt|ods|odp|rtf|json|csv)$/i;

type InlineMediaKind = "video" | "audio" | "image" | "html";

interface RawShowMediaItem {
  path: string;
  title?: string;
  caption?: string;
  kind?: string;
}

interface RawShowMediaPayload {
  title?: string;
  items: RawShowMediaItem[];
}

export interface ProjectedInlineMediaItem {
  id: string;
  kind: InlineMediaKind;
  title: string;
  caption?: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  streamUrl: string;
  downloadUrl: string;
  previewUrl?: string;
  missing?: boolean;
}

export interface ProjectedInlineMedia {
  title?: string;
  items: ProjectedInlineMediaItem[];
}

/** Decode only file URIs or local paths; never accept web, UNC or arbitrary schemes. */
const localPath = localReference;
function owner(id: string): string {
  if (!UUID.test(id)) throw new Error("Invalid Antigravity conversation ID");
  return `ag-${id}`;
}
function payloadFor(step: Obj): Obj {
  const generic = object(step.generic) ? step.generic : {};
  const result = object(generic.result) ? generic.result : {};
  return object(result.payload) ? result.payload : step;
}
/** A successful native create/edit or generatedMedia explicitly proves the output path. */
export function provenGeneratedPaths(steps: readonly Obj[]): Set<string> {
  const paths = new Set<string>();
  for (const step of steps) {
    if (typeof step.status !== "string" || !step.status.endsWith("DONE")) continue;
    const payload = payloadFor(step);
    if (typeof payload.status === "string" && !payload.status.endsWith("DONE")) continue;
    const action = object(payload.codeAction) ? payload.codeAction : {};
    const result = object(action.actionResult) ? action.actionResult : {};
    const edit = object(result.edit) ? result.edit : {};
    const generation = object(payload.generateImage) ? payload.generateImage : {};
    const media = object(generation.generatedMedia) ? generation.generatedMedia : {};
    for (const value of [edit.absoluteUri, media.uri]) {
      const path = typeof value === "string" ? localPath(value) : null;
      if (path && SAFE_EXT.test(path)) paths.add(path.toLowerCase());
    }
  }
  return paths;
}
function imageKind(path: string, hinted?: string): "image" | "file" {
  if (VIDEO_EXT.test(path) || AUDIO_EXT.test(path) || HTML_EXT.test(path)) return "file";
  return IMAGE_EXT.test(path) || (typeof hinted === "string" && hinted.startsWith("image/") && hinted !== "image/unknown") ? "image" : "file";
}

function inlineMediaKind(path: string, explicitKind?: string): InlineMediaKind | null {
  const ext = extname(path).toLowerCase();
  if (explicitKind === "audio" && (ext === ".webm" || ext === ".ogg")) return "audio";
  if (VIDEO_EXT.test(path)) return "video";
  if (AUDIO_EXT.test(path)) return "audio";
  if (IMAGE_EXT.test(path)) return "image";
  if (HTML_EXT.test(path)) return "html";
  if (explicitKind === "video" || explicitKind === "audio" || explicitKind === "image" || explicitKind === "html") {
    return explicitKind;
  }
  return null;
}

function parseJsonObject(value: unknown): Obj | null {
  if (object(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return object(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractShowMediaPayload(step: Obj): RawShowMediaPayload | null {
  const payload = payloadFor(step);
  const mcpTool = object(step.mcpTool) ? step.mcpTool : object(payload.mcpTool) ? payload.mcpTool : null;
  let argsObj: Obj | null = null;

  if (mcpTool) {
    const toolCall = object(mcpTool.toolCall) ? mcpTool.toolCall : null;
    const toolName = typeof toolCall?.name === "string" ? toolCall.name : "";
    const serverName = typeof mcpTool.serverName === "string" ? mcpTool.serverName : "";
    if (toolName === "show_media" || (serverName === "inline-media_player" && toolName === "")) {
      argsObj = parseJsonObject(toolCall?.argumentsJson ?? toolCall?.arguments ?? mcpTool.arguments);
    }
  }

  if (!argsObj) {
    const metadata = object(step.metadata) ? step.metadata : {};
    const call = object(metadata.toolCall) ? metadata.toolCall : null;
    const callName = typeof call?.name === "string" ? call.name : "";
    if (callName === "show_media") {
      argsObj = parseJsonObject(call?.argumentsJson ?? call?.arguments);
    } else if (callName === "call_mcp_tool") {
      const outer = parseJsonObject(call?.argumentsJson ?? call?.arguments);
      const innerTool = typeof outer?.ToolName === "string" ? outer.ToolName.replace(/^"|"$/gu, "") : "";
      const innerServer = typeof outer?.ServerName === "string" ? outer.ServerName.replace(/^"|"$/gu, "") : "";
      if (innerTool === "show_media" || (innerServer === "inline-media_player" && innerTool === "")) {
        argsObj = parseJsonObject(outer?.Arguments);
      }
    }
  }

  if (!argsObj || !Array.isArray(argsObj.items) || argsObj.items.length === 0) return null;

  const items: RawShowMediaItem[] = [];
  for (const rawEntry of argsObj.items.slice(0, 12)) {
    if (typeof rawEntry === "string") {
      const trimmed = rawEntry.trim();
      if (trimmed) items.push({ path: trimmed });
      continue;
    }
    if (!object(rawEntry) || typeof rawEntry.path !== "string" || !rawEntry.path.trim()) continue;
    items.push({
      path: rawEntry.path.trim(),
      ...(typeof rawEntry.title === "string" && rawEntry.title.trim() ? { title: rawEntry.title.trim() } : {}),
      ...(typeof rawEntry.caption === "string" && rawEntry.caption.trim() ? { caption: rawEntry.caption.trim() } : {}),
      ...(typeof rawEntry.kind === "string" && rawEntry.kind.trim() ? { kind: rawEntry.kind.trim() } : {}),
    });
  }
  if (items.length === 0) return null;
  const title = typeof argsObj.title === "string" && argsObj.title.trim() ? argsObj.title.trim() : undefined;
  return { ...(title ? { title } : {}), items };
}

function appendDisposition(url: string, disposition: "inline" | "attachment"): string {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}disposition=${disposition}`;
}
function messageText(message: unknown): string | null {
  return object(message) && typeof message.text === "string" ? message.text : null;
}

function workspaceRootsForRow(row: Obj): string[] {
  const metadata = object(row.trajectoryMetadata) ? row.trajectoryMetadata : {};
  const uris = [
    ...(Array.isArray(metadata.workspaceUris) ? metadata.workspaceUris : []),
    ...(Array.isArray(row.workspaces) ? row.workspaces.filter(object).map((entry: Obj) => entry.workspaceFolderAbsoluteUri) : []),
  ];
  const roots: string[] = [];
  for (const uri of uris) {
    if (typeof uri !== "string") continue;
    const resolved = localPath(uri);
    if (resolved && resolved !== parse(resolved).root) roots.push(resolved);
  }
  return roots;
}

function allowedRootForFile(filePath: string, workspaceRoots: readonly string[]): string {
  const normalizedFile = process.platform === "win32" ? resolve(filePath).toLowerCase() : resolve(filePath);
  let best: string | undefined;
  for (const root of workspaceRoots) {
    const normalizedRoot = process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);
    const rel = relative(normalizedRoot, normalizedFile);
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
      if (best === undefined || root.length > best.length) best = root;
    }
  }
  return best ?? dirname(filePath);
}

/** Register concrete references in this conversation, independent of workspace directories. */
export async function projectAntigravityMedia(store: ThreadMediaStore, id: string, row: Obj, raw: Obj[], projected: Obj[], proven: Set<string> = provenGeneratedPaths(raw), dataDir?: string): Promise<void> {
  const thread = owner(id);
  const workspaceRoots = workspaceRootsForRow(row);
  for (let i = 0; i < raw.length && i < projected.length; i++) {
    const step = raw[i]!, view = projected[i]!, candidates: Array<{ path: string; allowedRoot: string; rawPath?: string; kind: "image" | "file" }> = [];
    const add = (rawPath: unknown, hinted?: string) => {
      if (typeof rawPath !== "string") return;
      const path = localPath(rawPath);
      if (!path) return;
      const allowedRoot = allowedRootForFile(path, workspaceRoots);
      if (allowedRoot) candidates.push({ path, allowedRoot, rawPath, kind: imageKind(path, hinted) });
    };
    for (const message of Array.isArray(view.messages) ? view.messages : []) {
      const text = messageText(message); if (!text) continue;
      for (const match of text.matchAll(LINKS)) add(match[3] ?? match[4], match[1] === "!" ? "image/unknown" : undefined);
    }
    const user = object(step.userInput) ? step.userInput : {};
    for (const item of [...(Array.isArray(user.media) ? user.media : []), ...(Array.isArray(user.images) ? user.images : [])]) {
      if (!object(item)) continue;
      add(item.uri, item.mimeType);
      const inline = await cacheInlineImage(dataDir, id, item);
      if (inline) candidates.push({ path: inline.path, allowedRoot: inline.root, kind: "image" });
    }
    for (const item of Array.isArray(user.items) ? user.items : []) {
      const scope = object(item) && object(item.item) ? item.item : {};
      for (const value of [scope.file, scope.fileLineRange]) if (object(value)) add(value.absoluteUri ?? value.absolutePathMigrateMeToUri);
    }
    const payload = payloadFor(step), generation = object(payload.generateImage) ? payload.generateImage : {};
    if (object(generation.generatedMedia)) {
      add(generation.generatedMedia.uri, generation.generatedMedia.mimeType);
      const inline = await cacheInlineImage(dataDir, id, generation.generatedMedia);
      if (inline) candidates.push({ path: inline.path, allowedRoot: inline.root, kind: "image" });
    }
    for (const path of Array.isArray(generation.imagePaths) ? generation.imagePaths : []) add(path, "image/unknown");
    const generic = object(step.generic) ? step.generic : {};
    const result = object(generic.result) ? generic.result : {};
    const render = object(result.stepRenderInfo) ? result.stepRenderInfo : {};
    for (const block of Array.isArray(render.contentBlocks) ? render.contentBlocks : []) {
      if (object(block) && object(block.media)) add(block.media.uri, block.media.mimeType);
    }
    const action = object(payload.codeAction) ? payload.codeAction : {};
    const actionResult = object(action.actionResult) ? action.actionResult : {};
    if (object(actionResult.edit)) add(actionResult.edit.absoluteUri);

    const showMedia = extractShowMediaPayload(step);
    const showMediaEntries: Array<{ raw: RawShowMediaItem; path: string; kind: InlineMediaKind; allowedRoot: string }> = [];
    if (showMedia) {
      for (const rawItem of showMedia.items) {
        const resolved = localPath(rawItem.path);
        if (!resolved) continue;
        const kind = inlineMediaKind(resolved, rawItem.kind);
        if (!kind) continue;
        const allowedRoot = allowedRootForFile(resolved, workspaceRoots);
        if (!allowedRoot) continue;
        showMediaEntries.push({ raw: rawItem, path: resolved, kind, allowedRoot });
        candidates.push({ path: resolved, allowedRoot, kind: kind === "image" ? "image" : "file" });
      }
    }

    const registrations = await store.register(thread, candidates.map((candidate) => ({
      turnId: String(view.index), path: candidate.path, displayName: basename(candidate.path), hintedKind: candidate.kind, allowedRoot: candidate.allowedRoot,
      ...(candidate.rawPath ? { markdownPath: candidate.rawPath } : {}),
    })));
    const urls = new Map(registrations.map((entry) => [entry.candidate.markdownPath, entry.media.previewUrl ?? entry.media.url]));
    const mediaByPath = new Map<string, PublicThreadMedia>();
    for (const entry of registrations) {
      const normalized = process.platform === "win32" ? resolve(entry.candidate.path).toLowerCase() : resolve(entry.candidate.path);
      mediaByPath.set(normalized, entry.media);
    }

    if (showMedia && showMediaEntries.length > 0) {
      const inlineItems: ProjectedInlineMediaItem[] = [];
      for (const entry of showMediaEntries) {
        const normalized = process.platform === "win32" ? resolve(entry.path).toLowerCase() : resolve(entry.path);
        const media = mediaByPath.get(normalized);
        if (!media) continue;
        const missing = media.sizeBytes === 0 && media.createdAt === "1970-01-01T00:00:00.000Z";
        inlineItems.push({
          id: media.id,
          kind: entry.kind,
          title: entry.raw.title || media.displayName,
          ...(entry.raw.caption ? { caption: entry.raw.caption } : {}),
          displayName: media.displayName,
          mimeType: media.mimeType,
          sizeBytes: media.sizeBytes,
          url: media.url,
          streamUrl: entry.kind === "html" ? (media.previewUrl ?? appendDisposition(media.url, "inline")) : appendDisposition(media.url, "inline"),
          downloadUrl: appendDisposition(media.url, "attachment"),
          ...(media.previewUrl ? { previewUrl: media.previewUrl } : {}),
          ...(missing ? { missing: true } : {}),
        });
      }
      if (inlineItems.length > 0) {
        view.inlineMedia = {
          ...(showMedia.title ? { title: showMedia.title } : {}),
          items: inlineItems,
        } satisfies ProjectedInlineMedia;
      }
    }
    for (const message of Array.isArray(view.messages) ? view.messages : []) {
      if (!object(message) || typeof message.text !== "string") continue;
      message.text = message.text.replace(LINKS, (original: string, marker: string, label: string, bracketed: string | undefined, bare: string | undefined) => {
        const rawPath = bracketed ?? bare ?? "";
        if (!localPath(rawPath)) return original;
        const url = urls.get(rawPath);
        return url ? `${marker}[${label}](${url})` : `*${label || (marker ? "本地图片" : "本地文件")}${marker ? "无法读取" : "无法打开"}*`;
      });
    }
    const attachments = new Map<string, PublicThreadMedia>();
    for (const entry of registrations) attachments.set(entry.media.id, entry.media);
    if (attachments.size) view.attachments = [...attachments.values()];
  }
}

/** Decode only bounded raster bytes, verify magic and keep a content-addressed local cache. */
async function cacheInlineImage(dataDir: string | undefined, id: string, item: Obj): Promise<{ path: string; root: string } | null> {
  if (!dataDir) return null;
  const value = item.inlineData ?? item.base64Data;
  if (typeof value !== "string" || value.length === 0 || value.length > 14 * 1024 * 1024
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.length > 10 * 1024 * 1024) return null;
  const mime = item.mimeType;
  let extension: string | null = null;
  if (mime === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) extension = ".png";
  else if (mime === "image/jpeg" && bytes.subarray(0, 3).equals(Buffer.from([255,216,255]))) extension = ".jpg";
  else if (mime === "image/gif" && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) extension = ".gif";
  else if (mime === "image/webp" && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") extension = ".webp";
  if (!extension) return null;
  const resolvedRoot = resolve(dataDir, "ag-media", id);
  try {
    await mkdir(resolvedRoot, { recursive: true });
    const root = await realpath(resolvedRoot);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const path = join(root, hash + extension);
    try { await writeFile(path, bytes, { flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null; }
    if ((await stat(path)).size > 10 * 1024 * 1024) return null;
    const stored = await readFile(path);
    if (createHash("sha256").update(stored).digest("hex") !== hash) return null;
    return { path, root };
  } catch { return null; }
}

/** Resolve explicitly linked Markdown resources through the common store. */
export async function renderAntigravityMarkdown(record: { threadId: string; turnId: string; hostPath: string; allowedRoot?: string; sizeBytes: number }, store: ThreadMediaStore): Promise<Buffer> {
  if (!/^(?:ag-)?[0-9a-f-]{36}$/i.test(record.threadId) || ![".md", ".markdown", ".mdown"].includes(extname(record.hostPath).toLowerCase()) || record.sizeBytes > 16 * 1024 * 1024) throw new Error("Markdown preview unavailable");
  const source = await readFile(record.hostPath, "utf8");
  const matches = [...source.matchAll(LINKS)];
  const urls = new Map<string, string>();
  for (const match of matches) {
    const target = match[3] ?? match[4] ?? "";
    const path = localPath(target, dirname(record.hostPath));
    if (!path) continue;
    const allowedRoot = dirname(path);
    if (!allowedRoot) continue;
    const found = await store.register(record.threadId, [{ turnId: record.turnId, path, displayName: basename(path), hintedKind: imageKind(path), allowedRoot }]);
    if (found.length) urls.set(target, found[0]!.media.previewUrl ?? found[0]!.media.url);
  }
  return Buffer.from(source.replace(LINKS, (original: string, marker: string, label: string, bracketed: string | undefined, bare: string | undefined) => {
    const target = bracketed ?? bare ?? "";
    if (!localPath(target, dirname(record.hostPath))) return original;
    const url = urls.get(target);
    return url ? `${marker}[${label}](${url})` : `*${label || (marker ? "本地图片" : "本地文件")}${marker ? "无法读取" : "无法打开"}*`;
  }), "utf8");
}
