import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadMediaRootMappings, type MediaRootMapping } from "./files/media-root-mappings.js";
import { type ThreadMediaRoots } from "./files/thread-media-roots.js";

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../web/dist/", import.meta.url));

export interface GatewayConfig {
  host: "127.0.0.1";
  port: number;
  dataDir: string;
  workspaceRoot: string;
  webRoot?: string;
  codexPath: string;
  allowedOrigins: ReadonlySet<string>;
  lanOrigins: ReadonlySet<string>;
  clientOrigins: {
    lan: readonly string[];
    public: readonly string[];
  };
  controlToken: string;
  controlTokenPath: string | null;
  requestTimeoutMs: number;
  mediaRootMappings?: readonly MediaRootMapping[];
  threadMediaRoots?: ThreadMediaRoots;
  dsh?: { origin: string; tokenPath: string; headerName?: string };
}

function parsePort(raw: string | undefined): number {
  const port = raw === undefined ? 43_127 : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("FANGCUN_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function parseOrigins(raw: string | undefined, defaults: string[]): ReadonlySet<string> {
  const origins = [...defaults, ...(raw ?? "").split(",").map((value) => value.trim()).filter(Boolean)];
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.origin !== origin || !["http:", "https:"].includes(url.protocol)) {
      throw new Error(`Invalid allowed origin: ${origin}`);
    }
  }
  return new Set(origins);
}

export function parseLanOrigin(raw: string | undefined, expectedPort: number): ReadonlySet<string> {
  if (raw === undefined) return new Set();

  // This is the only HTTP origin that may receive a non-Secure cookie, so it
  // is stricter than the general allow-list: one canonical RFC1918 IPv4 origin
  // with the gateway port written explicitly (including port 80).
  const match = /^http:\/\/(\d+)\.(\d+)\.(\d+)\.(\d+):(\d+)$/.exec(raw);
  if (match === null) {
    throw new Error("FANGCUN_LAN_ORIGIN must be one canonical HTTP RFC1918 IPv4 origin with an explicit gateway port");
  }
  const octets = match.slice(1, 5).map((part) => Number(part));
  const port = Number(match[5]);
  if (
    octets.some((octet, index) => !Number.isInteger(octet) || octet < 0 || octet > 255 || String(octet) !== match[index + 1])
    || !Number.isInteger(port)
    || port !== expectedPort
    || String(port) !== match[5]
    || !isRfc1918Address(octets)
  ) {
    throw new Error("FANGCUN_LAN_ORIGIN must be one canonical HTTP RFC1918 IPv4 origin with an explicit gateway port");
  }
  const url = new URL(raw);
  if (url.protocol !== "http:" || url.origin !== raw || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("FANGCUN_LAN_ORIGIN must be one canonical HTTP RFC1918 IPv4 origin with an explicit gateway port");
  }
  return new Set([raw]);
}

function clientOrigins(allowedOrigins: ReadonlySet<string>, lanOrigins: ReadonlySet<string>): GatewayConfig["clientOrigins"] {
  return {
    lan: [...lanOrigins],
    // Public client entry points are HTTPS-only.  HTTP stays limited to the
    // separately validated RFC1918 LAN origin above.
    public: [...allowedOrigins].filter((origin) => new URL(origin).protocol === "https:"),
  };
}

function isRfc1918Address(octets: number[]): boolean {
  const first = octets[0]!;
  const second = octets[1]!;
  return first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

function loadControlToken(dataDir: string): { token: string; path: string | null } {
  const fromEnvironment = process.env.FANGCUN_CONTROL_TOKEN;
  if (fromEnvironment !== undefined) {
    if (fromEnvironment.length < 32) {
      throw new Error("FANGCUN_CONTROL_TOKEN must contain at least 32 characters");
    }
    return { token: fromEnvironment, path: null };
  }

  mkdirSync(dataDir, { recursive: true });
  const tokenPath = join(dataDir, "control-token.txt");
  try {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) {
      return { token: existing, path: tokenPath };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  const token = randomBytes(32).toString("base64url");
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return { token, path: tokenPath };
}

function loadDshConnectorConfig(dataDir: string): { origin: string; tokenPath: string; headerName?: string } {
  const fallback = {
    origin: "http://127.0.0.1:43130",
    tokenPath: join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "dsh-desktop", "desktop-service", "fangcun-token.txt"),
  };
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, "dsh-connector.json"), "utf8")) as Record<string, unknown>;
    const tokenPath = typeof raw.tokenPath === "string" && isAbsolute(raw.tokenPath.trim()) ? raw.tokenPath.trim() : fallback.tokenPath;
    const headerName = typeof raw.headerName === "string" && /^x-[a-z0-9-]+$/iu.test(raw.headerName.trim()) ? raw.headerName.trim().toLowerCase() : undefined;
    return { origin: fallback.origin, tokenPath, ...(headerName ? { headerName } : {}) };
  } catch {
    return fallback;
  }
}

export function loadConfig(): GatewayConfig {
  const defaultDataDir = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Fangcun")
    : join(homedir(), "AppData", "Local", "Fangcun");
  const dataDir = resolve(process.env.FANGCUN_DATA_DIR ?? defaultDataDir);
  const workspaceRoot = resolve(process.env.FANGCUN_WORKSPACE_ROOT ?? process.cwd());
  const webRootRaw = process.env.FANGCUN_WEB_ROOT ?? DEFAULT_WEB_ROOT;
  if (process.env.FANGCUN_WEB_ROOT !== undefined && !isAbsolute(webRootRaw)) {
    throw new Error("FANGCUN_WEB_ROOT must be an absolute path when provided");
  }
  const codexPathRaw = process.env.FANGCUN_CODEX_PATH ?? "codex";
  if (process.env.FANGCUN_CODEX_PATH !== undefined && !isAbsolute(codexPathRaw)) {
    throw new Error("FANGCUN_CODEX_PATH must be an absolute path when provided");
  }
  const token = loadControlToken(dataDir);
  const port = parsePort(process.env.FANGCUN_PORT);
  const lanOrigins = parseLanOrigin(process.env.FANGCUN_LAN_ORIGIN, port);
  const allowedOrigins = parseOrigins(process.env.FANGCUN_ALLOWED_ORIGINS, [`http://127.0.0.1:${port}`, ...lanOrigins]);

  return {
    host: "127.0.0.1",
    port,
    dataDir,
    workspaceRoot,
    webRoot: resolve(webRootRaw),
    codexPath: codexPathRaw,
    allowedOrigins,
    lanOrigins,
    clientOrigins: clientOrigins(allowedOrigins, lanOrigins),
    controlToken: token.token,
    controlTokenPath: token.path,
    requestTimeoutMs: 120_000,
    mediaRootMappings: loadMediaRootMappings(dataDir),
    // Legacy directory grants are no longer needed for conversation resources.
    threadMediaRoots: {},
    dsh: loadDshConnectorConfig(dataDir),
  };
}
