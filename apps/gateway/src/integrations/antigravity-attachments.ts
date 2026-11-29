import { copyFile, link, mkdir, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ArtifactStore } from "../files/artifact-store.js";

export type SubmittedAntigravityAttachment = {
  artifactId: string;
  kind: "image" | "file";
};

export type ResolvedAntigravityAttachment = {
  artifactId: string;
  kind: "image" | "file";
  name: string;
  mimeType: string;
  sizeBytes: number;
  hostPath: string;
  posixPath: string;
  nativeMedia: boolean;
};

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "application/pdf": ".pdf",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/flac": ".flac",
  "audio/ogg": ".ogg",
  "audio/aac": ".aac",
  "audio/opus": ".opus",
  "audio/webm": ".webm",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
};

function baseMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function isAntigravityNativeMediaMime(mimeType: string): boolean {
  const lower = baseMimeType(mimeType);
  return lower.startsWith("image/")
    || lower === "application/pdf"
    || lower.startsWith("audio/")
    || lower.startsWith("video/");
}

function sanitizeAttachmentFileName(displayName: string, mimeType: string): string {
  const cleaned = basename(displayName)
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, "_")
    .replace(/\.+$/u, "")
    .trim();
  const base = cleaned || "attachment";
  const currentExt = extname(base);
  const fallbackExt = MIME_EXTENSIONS[baseMimeType(mimeType)] ?? "";
  const withExt = currentExt ? base : `${base}${fallbackExt}`;
  if (withExt.length <= 120) return withExt;
  const ext = extname(withExt).slice(0, 16);
  const stem = withExt.slice(0, Math.max(1, 120 - ext.length));
  return `${stem}${ext}`;
}

async function materializeFile(sourcePath: string, destinationPath: string): Promise<void> {
  const existing = await stat(destinationPath).catch(() => null);
  if (existing?.isFile()) return;
  try {
    await link(sourcePath, destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    await copyFile(sourcePath, destinationPath);
  }
}

export async function resolveAntigravityAttachments(
  artifacts: ArtifactStore | undefined,
  attachments: SubmittedAntigravityAttachment[] | undefined,
  dataDir: string | undefined,
): Promise<ResolvedAntigravityAttachment[]> {
  if (!attachments || attachments.length === 0) return [];
  if (!artifacts) {
    throw Object.assign(new Error("当前网关未启用附件存储，无法发送文件。"), {
      code: "ANTIGRAVITY_ATTACHMENTS_UNAVAILABLE",
      statusCode: 503,
      preDispatch: true,
    });
  }
  const baseRoot = dataDir ? resolve(dataDir, "ag-uploads") : null;
  return Promise.all(attachments.map(async (attachment) => {
    const record = await artifacts.get(attachment.artifactId);
    if (attachment.kind === "image" && !record.mimeType.startsWith("image/")) {
      throw Object.assign(new Error(`${record.displayName} 不是图片文件。`), {
        code: "ARTIFACT_KIND_MISMATCH",
        statusCode: 400,
        preDispatch: true,
      });
    }
    let hostPath = record.hostPath;
    if (baseRoot) {
      const targetDir = join(baseRoot, record.id);
      await mkdir(targetDir, { recursive: true });
      const fileName = sanitizeAttachmentFileName(record.displayName, record.mimeType);
      const targetPath = join(targetDir, fileName);
      await materializeFile(record.hostPath, targetPath);
      hostPath = targetPath;
    }
    const posixPath = hostPath.replace(/\\/gu, "/");
    return {
      artifactId: record.id,
      kind: attachment.kind,
      name: record.displayName,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      hostPath,
      posixPath,
      nativeMedia: isAntigravityNativeMediaMime(record.mimeType),
    };
  }));
}

function markdownAttachmentLink(name: string, hostPath: string): string {
  const safeLabel = name.replace(/[\[\]\r\n]/gu, "_");
  return `[${safeLabel}](<${pathToFileURL(hostPath).href}>)`;
}

export function buildDesktopAttachmentPayload(
  rawText: string,
  attachments: ResolvedAntigravityAttachment[] | undefined,
): { text: string; media: Array<{ mimeType: string; uri: string; description: string; displayName: string }> } {
  const trimmed = rawText.trim();
  const list = attachments ?? [];
  if (list.length === 0) return { text: trimmed, media: [] };
  const media = list
    .filter((item) => item.nativeMedia)
    .map((item) => ({
      mimeType: item.mimeType,
      uri: item.posixPath,
      description: item.name,
      displayName: item.name,
    }));
  const fileOnly = list.filter((item) => !item.nativeMedia);
  const parts: string[] = [];
  const allAudio = list.length > 0 && list.every((item) => baseMimeType(item.mimeType).startsWith("audio/"));
  if (trimmed) {
    parts.push(trimmed);
  } else if (fileOnly.length === 0) {
    parts.push(allAudio ? "请收听我的语音消息并直接回复或执行。" : "请查看我上传的附件。");
  }
  if (fileOnly.length > 0) {
    const lines = fileOnly.map((item) => `- ${markdownAttachmentLink(item.name, item.hostPath)}`);
    parts.push(`用户上传了以下文件，请直接读取并处理：\n${lines.join("\n")}`);
  }
  return { text: parts.join("\n\n"), media };
}
