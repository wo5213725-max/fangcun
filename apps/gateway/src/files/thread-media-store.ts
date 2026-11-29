import type { GatewayDatabase } from "../state/database.js";
import { localReference } from "./local-reference.js";
import { transformHtml, transformCss, transformJs, type ResourceKind } from "./html-view.js";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync, type Stats } from "node:fs";
import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { ThreadLocalMediaCandidate } from "../adapter/codex-adapter.js";
import { expandMediaRootAliases, relocateMediaPath, type MediaRootMapping } from "./media-root-mappings.js";

export interface PublicThreadMedia {
  id: string;
  turnId: string;
  kind: "image" | "file";
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
  url: string;
  previewUrl?: string;
}

export interface ThreadMediaRegistration {
  candidate: ThreadLocalMediaCandidate;
  media: PublicThreadMedia;
}

export interface ThreadMediaRecord extends PublicThreadMedia {
  threadId: string;
  hostPath: string;
  allowedRoot?: string;
}

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_REGISTERED_MEDIA = 2_000;
// Large HTML stays available for streaming download without loading it all into memory.
const MAX_INLINE_HTML_BYTES = 64 * 1024 * 1024;
const MAX_PORTABLE_HTML_BYTES = 128 * 1024 * 1024;
const MAX_EMBEDDED_HTML_BYTES = 32 * 1024 * 1024;
const PREVIEW_ACCESS_MS = 24 * 60 * 60 * 1_000;
const QUOTED_LOCAL_MEDIA = /(["'])([^"'<>\r\n]{1,4096}\.(?:avif|bmp|gif|jpe?g|png|svg|webp|mp4|webm|mp3|wav|m4a))\1/giu;
// Android opens this copy in the user's browser, without the Relay WebView's
// bridge or cookies. Blob URLs let Chrome open an embedded original image in
// a new tab; Chrome blocks top-level navigation to data: URLs.
const PORTABLE_IMAGE_LINKS = `<script>(()=>{const urls=new Map();const portable=value=>{if(typeof value!=="string"||!["image","video","audio"].some(kind=>value.startsWith("data:"+kind+"/"))||!value.includes(";base64,"))return value;if(urls.has(value))return urls.get(value);const comma=value.indexOf(","),binary=atob(value.slice(comma+1)),bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);const url=URL.createObjectURL(new Blob([bytes],{type:value.slice(5,value.indexOf(";"))}));urls.set(value,url);return url;};document.addEventListener("click",event=>{const link=event.target.closest?.("a[href]");if(link)link.href=portable(link.getAttribute("href"));},true);document.querySelectorAll("video[src],audio[src],source[src]").forEach(media=>{media.src=portable(media.getAttribute("src"));});document.querySelectorAll("video,audio").forEach(media=>media.load());const open=window.open;window.open=function(url,...args){return open.call(this,portable(url),...args);};})();</script>`;
const LARGE_HTML_NOTICE = Buffer.from('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:2rem;background:#17191f;color:#f5f5f5;font:16px/1.6 system-ui,sans-serif"><p>这个 HTML 文件较大，请点击页面右上角的“下载原文件”，再用本地浏览器打开。</p></body></html>', "utf8");
const HTML_MEDIA_TAG = /<(?:img|video|audio|source)\b[^>]*>/giu;
const HTML_IMAGE_SOURCE = /\bsrc\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'=<>`]+))/iu;
const HTML_IMAGE_SRCSET = /\s+srcset\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*')/giu;

/**
 * Exposes only files that Codex itself recorded as inputs for an authenticated
 * thread. Host paths stay server-side and are replaced with stable opaque IDs.
 */
export class ThreadMediaStore {
  readonly #records = new Map<string, ThreadMediaRecord>();
  readonly #previewSecret = randomBytes(32);
  #referenceLoader: ((threadId:string,mediaId:string)=>Promise<void>) | undefined;
  #referenceLoads = new Map<string,Promise<void>>();
  #referenceRetryAfter = new Map<string,number>();
  setReferenceLoader(loader:(threadId:string,mediaId:string)=>Promise<void>):void { this.#referenceLoader=loader; }
  hasReference(threadId:string,mediaId:string):boolean { try { this.reference(threadId,mediaId); return true; } catch { return false; } }


  readonly #trustRoots: readonly string[];
  readonly #dataDir: string | undefined;

  constructor(
    private readonly mappings: readonly MediaRootMapping[] = [],
    private readonly database?: GatewayDatabase,
    defaultTrustRoots: readonly string[] = [],
    dataDir?: string,
  ) {
    this.#trustRoots = defaultTrustRoots.filter((entry) => isAbsolute(entry)).map((entry) => canonicalizeExistingPath(entry));
    this.#dataDir = dataDir ? canonicalizeExistingPath(dataDir) : undefined;
  }

  #resolveTrustRoot(canonicalPath: string, candidateRoot?: string): string {
    const candidates: string[] = [];
    if (candidateRoot && isAbsolute(candidateRoot)) candidates.push(canonicalizeExistingPath(candidateRoot));
    candidates.push(...this.#trustRoots);
    for (const mapping of this.mappings) {
      if (isAbsolute(mapping.from)) candidates.push(canonicalizeExistingPath(mapping.from));
      if (isAbsolute(mapping.to)) candidates.push(canonicalizeExistingPath(mapping.to));
    }
    const expanded = expandMediaRootAliases(candidates, this.mappings).map((root) => canonicalizeExistingPath(root));
    let best: string | undefined;
    for (const root of expanded) {
      if (isPathInside(root, canonicalPath) && (best === undefined || root.length > best.length)) {
        best = root;
      }
    }
    return best ?? dirname(canonicalPath);
  }

  #isChildAllowed(parentRoot: string | undefined, childPath: string): boolean {
    if (!parentRoot || isBlockedSensitivePath(childPath, this.#dataDir)) return false;
    const expandedRoots = expandMediaRootAliases([canonicalizeExistingPath(parentRoot)], this.mappings).map((root) => canonicalizeExistingPath(root));
    return expandedRoots.some((root) => isPathInside(root, childPath));
  }

  async register(threadId: string, candidates: ThreadLocalMediaCandidate[]): Promise<ThreadMediaRegistration[]> {
    const projected: ThreadMediaRegistration[] = [];
    for (const candidate of candidates) {
      if (!isAbsolute(candidate.path)) continue;
      try {
        const resolvedPath = resolve(candidate.path);
        const canonicalPath = await realpath(resolvedPath).catch(() => resolvedPath);
        if (isBlockedSensitivePath(canonicalPath, this.#dataDir)) continue;
        const info = await stat(canonicalPath);
        const allowedRoot = this.#resolveTrustRoot(canonicalPath, candidate.allowedRoot);
        if (info.isDirectory()) {
          if (candidate.markdownPath === undefined || allowedRoot === undefined) continue;
          projected.push(...await this.#registerDirectoryEntries(threadId, candidate, canonicalPath, allowedRoot));
          continue;
        }
        if (!info.isFile() || info.size < 0) continue;
        const record = this.#record(threadId, candidate.turnId, canonicalPath, info, candidate.hintedKind, candidate.displayName, allowedRoot);
        projected.push({ candidate, media: publicRecord(record) });
      } catch {
        const resolvedPath = resolve(candidate.path);
        if (isBlockedSensitivePath(resolvedPath, this.#dataDir)) continue;
        // Keep the reference addressable so a missing file has a specific error and can recover.
        const info = { size: 0, mtime: new Date(0) } as Stats;
        const allowedRoot = this.#resolveTrustRoot(resolvedPath, candidate.allowedRoot);
        const record = this.#record(threadId, candidate.turnId, resolvedPath, info, candidate.hintedKind, candidate.displayName, allowedRoot);
        projected.push({ candidate, media: publicRecord(record) });
      }
    }
    this.#prune();
    return projected;
  }

  async #registerDirectoryEntries(
    threadId: string,
    candidate: ThreadLocalMediaCandidate,
    directory: string,
    allowedRoot: string,
  ): Promise<ThreadMediaRegistration[]> {
    const registrations: ThreadMediaRegistration[] = [];
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const requestedPath = resolve(directory, entry.name);
      try {
        // realpath validates symlink destinations before the file is exposed.
        const canonicalPath = await realpath(requestedPath);
        if (!isPathInside(allowedRoot, canonicalPath)) continue;
        const info = await stat(canonicalPath);
        if (!info.isFile() || info.size < 0 || info.size > MAX_MEDIA_BYTES) continue;
        const mimeType = mimeForPath(canonicalPath, "file");
        if (!mimeType.startsWith("image/") && !isDirectoryDocument(canonicalPath)) continue;
        const childCandidate: ThreadLocalMediaCandidate = {
          ...candidate,
          path: canonicalPath,
          displayName: basename(canonicalPath),
          hintedKind: mimeType.startsWith("image/") ? "image" : "file",
          directoryEntry: true,
        };
        const record = this.#record(threadId, childCandidate.turnId, canonicalPath, info, childCandidate.hintedKind, childCandidate.displayName, allowedRoot);
        registrations.push({ candidate: childCandidate, media: publicRecord(record) });
      } catch {
        // Unreadable files and symlinks with inaccessible targets stay hidden.
      }
    }
    return registrations;
  }

  reference(threadId: string, mediaId: string): ThreadMediaRecord {
    const stored = this.#records.get(`${threadId}:${mediaId}`) ?? this.database?.mediaReference(threadId, mediaId) as ThreadMediaRecord | undefined;
    if (!stored || stored.threadId !== threadId || stored.id !== mediaId || typeof stored.hostPath !== "string" || !isAbsolute(stored.hostPath)) throw notFound();
    return stored;
  }

  async get(threadId: string, mediaId: string): Promise<ThreadMediaRecord> {
    if (!this.hasReference(threadId,mediaId) && this.#referenceLoader) {
      const key = `${threadId}:${mediaId}`;
      if ((this.#referenceRetryAfter.get(key) ?? 0) <= Date.now()) {
        let task = this.#referenceLoads.get(key);
        if (!task) {
          task = this.#referenceLoader(threadId,mediaId).finally(()=>{this.#referenceLoads.delete(key);if(this.#referenceRetryAfter.size>100)this.#referenceRetryAfter.clear();this.#referenceRetryAfter.set(key,Date.now()+30000);});
          this.#referenceLoads.set(key,task);
        }
        await task;
      }
    }
    const record = this.reference(threadId, mediaId);
    try {
      const current = await realpath(record.hostPath);
      if (isBlockedSensitivePath(current, this.#dataDir)) {
        throw sourceFailure("SOURCE_ACCESS_DENIED", "此文件路径受安全策略保护，禁止访问。", 403);
      }
      if (record.allowedRoot && !this.#isChildAllowed(record.allowedRoot, current)) {
        throw sourceFailure("SOURCE_ACCESS_DENIED", "此文件超出允许的根目录范围。", 403);
      }
      const info = await stat(current);
      if (!info.isFile()) throw sourceFailure("SOURCE_NOT_FILE", "这个引用不是普通文件。", 415);
      const readable = await open(current, "r"); await readable.close();
      return { ...record, hostPath: current, sizeBytes: info.size, createdAt: info.mtime.toISOString(), mimeType: mimeForPath(current, record.kind) };
    } catch (error) { throw readableSourceError(error); }
  }

  async status(threadId: string, mediaId: string) {
    try {
      const current = await this.get(threadId, mediaId);
      return { status: "ready", mimeType: current.mimeType, sizeBytes: current.sizeBytes, version: `${current.createdAt}-${current.sizeBytes}` };
    } catch (error) {
      const failure = error as Error & {code?: string};
      return { status: failure.code === "SOURCE_FILE_MISSING" ? "missing" : failure.code === "SOURCE_ACCESS_DENIED" ? "unreadable" : failure.code === "SOURCE_NOT_FILE" ? "unsupported" : "unavailable", message: failure.message, version: null };
    }
  }

  /** A browser without Relay cookies can read only the media named by this grant. */
  async getPreviewResource(threadId: string, mediaId: string, access: string, viewer: string): Promise<ThreadMediaRecord> {
    const match = /^(\d{13})\.([0-9a-f]{64})$/u.exec(access);
    if (!match || Number(match[1]) <= Date.now()) throw notFound();
    const expected = this.#previewSignature(threadId, mediaId, match[1]!, viewer);
    if (!timingSafeEqual(Buffer.from(match[2]!, "hex"), Buffer.from(expected, "hex"))) throw notFound();
    const record = await this.get(threadId, mediaId);
    if (!/^(?:image|video|audio)\//u.test(record.mimeType)) throw notFound();
    return record;
  }

  #previewSignature(threadId: string, mediaId: string, expires: string, viewer: string): string {
    return createHmac("sha256", this.#previewSecret).update(`${threadId}\0${mediaId}\0${expires}\0${viewer}`).digest("hex");
  }

  #previewResourceUrl(record: PublicThreadMedia, threadId: string, origin: string, viewer: string): string {
    const expires = String(Date.now() + PREVIEW_ACCESS_MS);
    const access = `${expires}.${this.#previewSignature(threadId, record.id, expires, viewer)}`;
    return `${origin}/api/v1/preview-resources/${encodeURIComponent(threadId)}/${record.id}?viewer=${encodeURIComponent(viewer)}&access=${access}`;
  }

  async openStream(record: ThreadMediaRecord, range?: { start: number; end: number }): Promise<NodeJS.ReadableStream> {
    const handle = await open(record.hostPath, "r").catch(error => { throw readableSourceError(error); });
    try {
      const [handleInfo, pathInfo] = await Promise.all([
        handle.stat({ bigint: true }),
        stat(await realpath(record.hostPath), { bigint: true }),
      ]);
      if (handleInfo.dev !== pathInfo.dev || handleInfo.ino !== pathInfo.ino || !handleInfo.isFile()) {
        throw new Error("Thread media changed during validation");
      }
      return handle.createReadStream({ autoClose: true, ...range });
    } catch (error) {
      await handle.close();
      throw readableSourceError(error);
    }
  }

  /**
   * HTML is never made trusted. Its local subresources are approved media
   * files rewritten to this store's authenticated, opaque URLs.
   */
  async renderHtmlPreview(record: ThreadMediaRecord): Promise<Buffer> {
    if (record.mimeType !== "text/html") throw notFound();
    if (record.sizeBytes > MAX_INLINE_HTML_BYTES) return LARGE_HTML_NOTICE;
    const source = await readFile(record.hostPath, "utf8");
    if (Buffer.byteLength(source) > MAX_INLINE_HTML_BYTES) return LARGE_HTML_NOTICE;
    const body = await replaceAsync(source, HTML_MEDIA_TAG, async (tag) => {
      const source = HTML_IMAGE_SOURCE.exec(tag);
      const rawPath = source?.[1] ?? source?.[2] ?? source?.[3] ?? "";
      if (isSafeDataImage(rawPath)) return tag.replace(HTML_IMAGE_SRCSET, "");
      const image = await this.#registerPreviewMedia(record, rawPath, /^<img\b/iu.test(tag));
      const rewritten = image === null ? "" : image.url;
      return tag.replace(HTML_IMAGE_SRCSET, "").replace(HTML_IMAGE_SOURCE, `src="${rewritten}"`);
    });
    this.#prune();
    return Buffer.from(body, "utf8");
  }

  #viewUrl(record: PublicThreadMedia, threadId: string, origin: string, viewer: string, kind: ResourceKind): string {
    const expires = String(Date.now() + 60 * 60 * 1000);
    const signature = createHmac("sha256", this.#previewSecret).update(`view\0${threadId}\0${record.id}\0${expires}\0${viewer}\0${kind}`).digest("hex");
    return `${origin}/api/v1/view-resources/${encodeURIComponent(threadId)}/${record.id}?${new URLSearchParams({kind,viewer,access: `${expires}.${signature}`,filename:record.displayName})}`;
  }

  async getViewResource(threadId: string, mediaId: string, access: string, viewer: string, kind: string): Promise<ThreadMediaRecord> {
    if (!["image","style","script","font","media","data"].includes(kind)) throw notFound();
    const match = /^(\d{13})\.([0-9a-f]{64})$/.exec(access);
    if (!match || Number(match[1]) <= Date.now()) throw notFound();
    const expected = createHmac("sha256", this.#previewSecret).update(`view\0${threadId}\0${mediaId}\0${match[1]}\0${viewer}\0${kind}`).digest("hex");
    if (!timingSafeEqual(Buffer.from(match[2]!, "hex"), Buffer.from(expected,"hex"))) throw notFound();
    const record = await this.get(threadId, mediaId);
    if (!kindMatches(kind, record.mimeType)) throw sourceFailure("SOURCE_TYPE_MISMATCH", "引用的文件类型与页面需要的资源不符。", 415);
    return record;
  }

  #resolver(record: ThreadMediaRecord, origin: string, viewer: string, failures: string[], allowDependencies = true, onLocalGrant?: () => void) {
    return async (reference: string, kind: ResourceKind): Promise<string | null> => {
      // Public HTTPS assets may load directly. Never proxy arbitrary remote services or credentials.
      if (/^https:\/\//i.test(reference)) {
        try { const url = new URL(reference); return url.username || url.password ? null : url.href; } catch { return null; }
      }
      if (!allowDependencies) { failures.push("此附件未提供本地依赖：" + reference); return null; }
      const isRawWindowsPath = /^[a-z]:[\\/]/i.test(reference);
      const referencePath = isRawWindowsPath ? reference : reference.split(/[?#]/)[0]!;
      const fragment = !isRawWindowsPath && reference.includes("#") ? "#" + reference.split("#").slice(1).join("#") : "";
      const path = localReference(referencePath, dirname(record.hostPath));
      if (!path) { failures.push("无法解析资源：" + reference); return null; }
      const relocated = relocateMediaPath(path, this.mappings);
      const canonicalCandidate = await realpath(relocated).catch(() => resolve(relocated));
      const parentTrustRoot = record.allowedRoot ?? this.#resolveTrustRoot(resolve(record.hostPath));
      if (!this.#isChildAllowed(parentTrustRoot, canonicalCandidate)) {
        failures.push(`越权或受保护路径已拦截：${basename(path)}`);
        return null;
      }
      const registration = await this.register(record.threadId, [{
        turnId: record.turnId,
        path: canonicalCandidate,
        displayName: basename(canonicalCandidate),
        hintedKind: kind === "image" ? "image" : "file",
        allowedRoot: parentTrustRoot,
      }]);
      const media = registration[0]?.media;
      if (!media) { failures.push("无法解析资源："+basename(path)); return null; }
      const status = await this.status(record.threadId,media.id);
      if (status.status !== "ready") failures.push(`${basename(path)}：${status.message ?? "暂不可读"}`);
      if (kind === "document") return new URL(media.previewUrl ?? media.url, origin).href + fragment;
      if (status.status === "ready" && !kindMatches(kind, status.mimeType ?? "")) { failures.push(`${basename(path)}：资源类型不支持`); return null; }
      onLocalGrant?.();
      return this.#viewUrl(media,record.threadId,origin,viewer,kind);
    };
  }

  async renderOnlineHtmlWithMeta(record: ThreadMediaRecord, origin: string, viewer: string, allowDependencies = true): Promise<{ html: Buffer; hasLocalDependencies: boolean }> {
    if (record.mimeType !== "text/html") throw notFound();
    if (record.sizeBytes > MAX_INLINE_HTML_BYTES) throw sourceFailure("HTML_SOURCE_TOO_LARGE", "HTML 正文本身过大，请下载原文件；关联图片大小不受此限制。", 413);
    const source = await readFile(record.hostPath,"utf8");
    const failures: string[] = [];
    let hasLocalDependencies = false;
    if (allowDependencies && process.platform === "win32") {
      const zone = await readFile(`${record.hostPath}:Zone.Identifier`, "utf8").catch(() => "");
      if (/^ZoneId=[34]\s*$/m.test(zone)) {
        allowDependencies = false;
        failures.push("此页面带有互联网来源标记，未自动读取电脑上的其他文件。");
      }
    }
    let html = await transformHtml(source, this.#resolver(record, origin, viewer, failures, allowDependencies, () => { hasLocalDependencies = true; }));
    const note = `<aside id="relay-resource-notice" style="position:relative;padding:8px 12px;background:#fff4db;color:#332b17;font:14px/1.5 sans-serif"><details><summary>部分页面资源未能加载（${failures.length} 项）</summary><ul>${[...new Set(failures)].map(x=>`<li>${escapeHtml(x)}</li>`).join("")}</ul></details></aside>`;
    if (failures.length) html = html.replace(/<body([^>]*)>/i,match=>match+note);
    return { html: Buffer.from(html,"utf8"), hasLocalDependencies };
  }

  async renderOnlineHtml(record: ThreadMediaRecord, origin: string, viewer: string, allowDependencies = true): Promise<Buffer> {
    return (await this.renderOnlineHtmlWithMeta(record, origin, viewer, allowDependencies)).html;
  }

  async renderViewText(record: ThreadMediaRecord, kind: "style" | "script", origin: string, viewer: string): Promise<Buffer> {
    if (record.sizeBytes > 16*1024*1024) throw sourceFailure("RESOURCE_TOO_LARGE", "样式或脚本文件过大。", 413);
    if (process.platform === "win32") {
      const zone = await readFile(`${record.hostPath}:Zone.Identifier`, "utf8").catch(() => "");
      if (/^ZoneId=[34]\s*$/m.test(zone)) throw sourceFailure("SOURCE_ACCESS_DENIED", "互联网来源脚本/样式禁止解析本地依赖。", 403);
    }
    const source = await readFile(record.hostPath,"utf8");
    const resolveRef = this.#resolver(record,origin,viewer,[]);
    return Buffer.from(await (kind === "style" ? transformCss(source,resolveRef) : transformJs(source,resolveRef)),"utf8");
  }

  /** Small pages carry originals; image-heavy pages load source-bound media on demand. */
  async renderPortableHtml(record: ThreadMediaRecord, resourceOrigin?: string, viewer = "host-control-token"): Promise<Buffer> {
    if (record.mimeType !== "text/html") throw notFound();
    const source = await readFile(record.hostPath, "utf8");
    const embedded = new Map<string, string>();
    const resources = new Map<string, PublicThreadMedia | null>();
    let estimatedBytes = Buffer.byteLength(source) + Buffer.byteLength(PORTABLE_IMAGE_LINKS);
    for (const match of source.matchAll(QUOTED_LOCAL_MEDIA)) {
      const reference = match[0].slice(1, -1);
      if (!resources.has(reference)) resources.set(reference, await this.#registerPreviewMedia(record, reference, false));
      const media = resources.get(reference);
      if (media) estimatedBytes += Math.ceil(media.sizeBytes / 3) * 4 + media.mimeType.length + 13 - Buffer.byteLength(reference);
    }
    const streamResources = resourceOrigin !== undefined && estimatedBytes > MAX_EMBEDDED_HTML_BYTES;
    let outputBytes = Buffer.byteLength(source) + Buffer.byteLength(PORTABLE_IMAGE_LINKS);
    const body = await replaceAsync(source, QUOTED_LOCAL_MEDIA, async (quoted) => {
      const reference = quoted.slice(1, -1);
      let dataUrl = embedded.get(reference);
      if (dataUrl === undefined) {
        const image = resources.get(reference);
        if (image === null) return quoted;
        if (image === undefined) return quoted;
        if (streamResources) {
          dataUrl = this.#previewResourceUrl(image, record.threadId, resourceOrigin!, viewer);
          embedded.set(reference, dataUrl);
          return `${quoted[0]}${dataUrl}${quoted[0]}`;
        }
        const original = await this.get(record.threadId, image.id);
        const dataBytes = Math.ceil(original.sizeBytes / 3) * 4;
        if (outputBytes + dataBytes > MAX_PORTABLE_HTML_BYTES) {
          const error = new Error("此 HTML 的图片或视频超过手机预览容量，请下载原文件及媒体查看。");
          Object.assign(error, { statusCode: 413, code: "HTML_IMAGES_TOO_LARGE" });
          throw error;
        }
        dataUrl = `data:${original.mimeType};base64,${(await readFile(original.hostPath)).toString("base64")}`;
        embedded.set(reference, dataUrl);
      }
      outputBytes += Buffer.byteLength(dataUrl) - Buffer.byteLength(reference);
      if (outputBytes > MAX_PORTABLE_HTML_BYTES) {
        const error = new Error("此 HTML 的图片或视频超过手机预览容量，请下载原文件及媒体查看。");
        Object.assign(error, { statusCode: 413, code: "HTML_IMAGES_TOO_LARGE" });
        throw error;
      }
      return `${quoted[0]}${dataUrl}${quoted[0]}`;
    });
    this.#prune();
    return Buffer.from(body.replace(/<\/body\s*>/iu, `${PORTABLE_IMAGE_LINKS}</body>`)
      + (/<\/body\s*>/iu.test(body) ? "" : PORTABLE_IMAGE_LINKS), "utf8");
  }

  #record(
    threadId: string,
    turnId: string,
    canonicalPath: string,
    info: Stats,
    hintedKind: "image" | "file",
    name: string,
    allowedRoot?: string,
  ): ThreadMediaRecord {
    const id = createHash("sha256").update(threadId).update("\0").update(canonicalPath).digest("hex").slice(0, 40);
    const mimeType = mimeForPath(canonicalPath, hintedKind);
    const kind = mimeType.startsWith("image/") ? "image" : "file";
    const displayName = safeName(name || basename(canonicalPath));
    const record: ThreadMediaRecord = {
      id,
      threadId,
      turnId,
      kind,
      displayName,
      mimeType,
      sizeBytes: info.size,
      createdAt: info.mtime.toISOString(),
      expiresAt: new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1_000).toISOString(),
      url: `/api/v1/threads/${encodeURIComponent(threadId)}/media/${id}?filename=${encodeURIComponent(displayName)}`,
      ...(mimeType === "text/html"
        ? { previewUrl: `/api/v1/threads/${encodeURIComponent(threadId)}/media/${id}/preview?filename=${encodeURIComponent(displayName)}` }
        : {}),
      hostPath: canonicalPath,
      ...(allowedRoot === undefined ? {} : { allowedRoot }),
    };
    this.#records.set(`${threadId}:${id}`, record);
    this.database?.saveMediaReference(threadId, id, record);
    return record;
  }

  async #registerPreviewMedia(parent: ThreadMediaRecord, source: string, imageOnly = true): Promise<PublicThreadMedia | null> {
    if (parent.allowedRoot === undefined) return null;
    const decoded = decodeLocalPath(source);
    if (decoded === null) return null;
    const candidate = relocateMediaPath(isAbsolute(decoded) ? resolve(decoded) : resolve(dirname(parent.hostPath), decoded), this.mappings);
    try {
      const canonicalPath = await realpath(candidate);
      if (isBlockedSensitivePath(canonicalPath, this.#dataDir)) return null;
      const info = await stat(canonicalPath);
      if (!info.isFile() || info.size < 0 || info.size > MAX_MEDIA_BYTES) return null;
      const mimeType = mimeForPath(canonicalPath, "file");
      if (!mimeType.startsWith("image/") && (imageOnly || !/^(?:video|audio)\//u.test(mimeType))) return null;
      const allowedRoot = dirname(canonicalPath);
      return publicRecord(this.#record(parent.threadId, parent.turnId, canonicalPath, info, "image", basename(canonicalPath), allowedRoot));
    } catch {
      return null;
    }
  }

  #prune(): void {
    while (this.#records.size > MAX_REGISTERED_MEDIA) {
      const oldest = this.#records.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      this.#records.delete(oldest);
    }
  }
}

function publicRecord(record: ThreadMediaRecord): PublicThreadMedia {
  const { threadId: _threadId, hostPath: _hostPath, allowedRoot: _allowedRoot, ...projected } = record;
  return projected;
}

function canonicalizeExistingPath(value: string): string {
  const resolved = resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function normalizeComparePath(value: string): string {
  const normalized = normalize(resolve(value)).replace(/[\\/]+$/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeComparePath(root);
  const normalizedCandidate = normalizeComparePath(candidate);
  const child = relative(normalizedRoot, normalizedCandidate);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

function isBlockedSensitivePath(candidate: string, dataDir?: string): boolean {
  const normalized = normalizeComparePath(candidate);
  const home = canonicalizeExistingPath(homedir());
  const sensitiveRoots = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".gemini", "antigravity", "conversations"),
  ];
  if (sensitiveRoots.some((root) => isPathInside(root, normalized))) return true;
  const sensitiveFiles = [
    join(home, ".codex", "auth.json"),
    join(home, ".codex", "config.toml"),
    join(home, ".gemini", "oauth_creds.json"),
  ];
  const dataDirs = [
    ...(dataDir ? [dataDir] : []),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "Fangcun")] : []),
    join(home, "AppData", "Local", "Fangcun"),
  ];
  for (const dir of dataDirs) {
    sensitiveRoots.push(join(dir, "uploads"));
    for (const fileName of [
      "control-token.txt",
      "host-key.bin",
      "gateway.sqlite",
      "gateway.sqlite-wal",
      "gateway.sqlite-shm",
      "antigravity-bridge.json",
      "antigravity-bridge-stale.json",
      "antigravity.json",
      "desktop.json",
      "public-access.json",
      "duckdns-token.txt",
      "Update-DuckDns.ps1",
    ]) {
      sensitiveFiles.push(join(dir, fileName));
    }
  }
  if (sensitiveRoots.some((root) => isPathInside(root, normalized))) return true;
  return sensitiveFiles.some((file) => normalizeComparePath(file) === normalized);
}

function decodeLocalPath(value: string): string | null {
  if (/^file:/iu.test(value)) {
    try {
      const url = new URL(value);
      if (url.hostname || url.username || url.password || url.search || url.hash) return null;
      const path = fileURLToPath(url);
      return path.includes("\0") || !isAbsolute(path) ? null : path;
    } catch { return null; }
  }
  if (value === "" || /^[a-z][a-z0-9+.-]*:/iu.test(value) && !/^[A-Za-z]:[\\/]/u.test(value)) return null;
  try {
    const decoded = decodeURIComponent(value).replaceAll("\\\\", "\\");
    if (decoded.includes("\0") || decoded.startsWith("\\\\")) return null;
    return decoded;
  } catch {
    return null;
  }
}

function isSafeDataImage(value: string): boolean {
  return /^data:image\/(?:avif|bmp|gif|jpeg|png|webp);base64,[A-Za-z0-9+/=\s]*$/u.test(value);
}

async function replaceAsync(source: string, pattern: RegExp, replace: (match: string) => Promise<string>): Promise<string> {
  const matches = [...source.matchAll(pattern)];
  if (matches.length === 0) return source;
  let output = "";
  let offset = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    output += source.slice(offset, index);
    output += await replace(match[0]);
    offset = index + match[0].length;
  }
  return output + source.slice(offset);
}

function safeName(value: string): string {
  const name = basename(value).replace(/[\u0000-\u001f\u007f]/gu, "_").trim().slice(0, 255);
  return name === "" ? "attachment" : name;
}

function mimeForPath(path: string, hintedKind: "image" | "file"): string {
  const extension = extname(path).toLowerCase();
  const known: Record<string, string> = {
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
    ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
    ".markdown": "text/plain", ".mdown": "text/plain",
    // Android has no default handler for text/markdown on many devices. Plain
    // text preserves the bytes and lets the system open the downloaded file.
    ".md": "text/plain",
    ".json": "application/json",
    ".csv": "text/csv",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".html": "text/html",
    ".htm": "text/html",
    ".mp4": "video/mp4",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".webm": "video/webm",
    ".ogv": "video/ogg",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".aac": "audio/aac",
    ".opus": "audio/opus",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".zip": "application/zip",
  };
  return known[extension] ?? (hintedKind === "image" ? "image/*" : "application/octet-stream");
}

function isDirectoryDocument(path: string): boolean {
  const extension = extname(path).toLowerCase();
  return extension === ".txt" || extension === ".md" || extension === ".html" || extension === ".htm";
}

function notFound(): Error {
  const error = new Error("Thread attachment was not found");
  Object.assign(error, { statusCode: 404, code: "THREAD_MEDIA_NOT_FOUND" });
  return error;
}

function sourceFailure(code: string, message: string, statusCode: number): Error { return Object.assign(new Error(message), {code, statusCode}); }
export function readableSourceError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return sourceFailure("SOURCE_FILE_MISSING", "电脑上的源文件不存在或已移动。", 404);
  if (code === "EACCES" || code === "EPERM") return sourceFailure("SOURCE_ACCESS_DENIED", "电脑系统拒绝 Relay 读取这个文件。", 403);
  if (code === "EBUSY" || code === "ETXTBSY") return sourceFailure("SOURCE_FILE_BUSY", "源文件正在写入或被占用，请稍后重试。", 409);
  return error instanceof Error ? error : sourceFailure("SOURCE_UNAVAILABLE", "暂时无法读取电脑上的源文件。", 503);
}

function escapeHtml(value:string):string { return value.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!)); }
function kindMatches(kind:string,mime:string):boolean {
  if(kind === "image") return mime.startsWith("image/") && mime !== "image/*";
  if(kind === "media") return /^(audio|video)\//.test(mime);
  if(kind === "style") return mime === "text/css";
  if(kind === "script") return mime === "text/javascript";
  if(kind === "font") return mime.startsWith("font/");
  return kind === "data" && ["application/json","text/plain","text/csv"].includes(mime);
}
