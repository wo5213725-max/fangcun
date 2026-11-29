import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SIDECAR_FILE_HOSTS = new Set(["html-preview", "excel-viewer"]);

/** Normalizes an explicit reference; never guesses a file by scanning directories. */
export function localReference(value: string, base?: string): string | null {
  try {
    let text = value.trim();
    if (!text || text.includes("\0") || text.startsWith("#")) return null;
    if (/^sidecar:/i.test(text)) {
      const url = new URL(text);
      if (!SIDECAR_FILE_HOSTS.has(url.hostname.toLowerCase())) return null;
      const targetFile = url.searchParams.get("file");
      if (!targetFile || !targetFile.trim()) return null;
      return localReference(targetFile, base);
    }
    if (/^file:/i.test(text)) {
      const url = new URL(text);
      if (url.hostname || url.username || url.password || url.search) return null;
      url.hash = "";
      text = fileURLToPath(url);
    } else {
      if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[a-z]:[\\/]/i.test(text)) return null;
      try { text = decodeURIComponent(text); } catch { /* Literal percent in a filename. */ }
      text = text.replace(/#L\d+(?:-L\d+)?$/i, "").replace(/(?<=\.[a-zA-Z0-9]{1,12}):\d+(?::\d+)?$/, "");
    }
    if (text.includes("\0") || text.startsWith("\\\\") || text.startsWith("//")) return null;
    if (/^[a-z]:/i.test(text) && text.slice(2).includes(":")) return null;
    if (!isAbsolute(text) && !base) return null;
    return resolve(base ?? "", text);
  } catch { return null; }
}
