import { execFile as execFileCb } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const SERVICE_PREFIX = "/exa.language_server_pb.LanguageServerService/";
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 12_000;
const AGENT_API_TIMEOUT_MS = 10_000;
const MAX_AGENTAPI_TEXT_BYTES = 8 * 1024;
const STALE_CONFIRM_DELAY_MS = 1_000;
const STALE_EXIT_WINDOW_MS = 10 * 60 * 1_000;
const MAX_STALE_EXITS_IN_WINDOW = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export const ALLOWED_METHODS = new Set([
  "GetServerConfiguration",
  "JetboxSubscribeToSummaries",
  "ListProjects",
  "ReadProjects",
  "GetConversationMetadata",
  "GetCascadeTrajectorySteps",
  "GetCascadeModelConfigData",
  "RetrieveUserQuotaSummary",
  "GetCascadeTrajectory",
  "SendUserCascadeMessage",
  "StartCascade",
  "CreateProject",
  "UpdateProject",
  "CancelCascadeInvocation",
  "HandleCascadeUserInteraction",
]);

export function parseLoopbackPort(address) {
  if (typeof address !== "string") return null;
  const trimmed = address.trim();
  if (!trimmed) return null;
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
    const parsed = new URL(hasScheme ? trimmed : `http://${trimmed}`);
    if (parsed.protocol !== "http:") return null;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

export function extractLatestHttpPorts(logText) {
  if (typeof logText !== "string" || !logText) return [];
  const ports = new Set();
  for (const match of logText.matchAll(/listening on random port at (\d+) for HTTP(?:\s|$)/g)) {
    const port = Number(match[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      ports.delete(port);
      ports.add(port);
    }
  }
  return [...ports].reverse();
}

async function readLogTail(filePath, maxBytes = 256 * 1024) {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (info.size <= 0) return "";
    const start = Math.max(0, info.size - maxBytes);
    const length = info.size - start;
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    await handle.close();
  }
}

export function defaultDataDir(env = process.env) {
  if (env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "Fangcun");
  return join(homedir(), "AppData", "Local", "Fangcun");
}

export function defaultDaemonDir(env = process.env) {
  const home = env.USERPROFILE || env.HOME || homedir();
  return join(home, ".gemini", "antigravity", "daemon");
}

function defaultIsPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function readDaemonHubPorts(daemonDir, isPidAlive = defaultIsPidAlive) {
  if (!daemonDir) return [];
  let entries;
  try {
    entries = await readdir(daemonDir);
  } catch {
    return [];
  }
  const files = entries.filter((name) => /^hub_\d+\.json$/i.test(name));
  if (files.length === 0) return [];
  const withStats = (await Promise.all(files.map(async (name) => {
    const fullPath = join(daemonDir, name);
    try {
      const info = await stat(fullPath);
      return info.isFile() ? { fullPath, mtimeMs: info.mtimeMs } : null;
    } catch {
      return null;
    }
  }))).filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 24);
  const ports = new Set();
  for (const item of withStats) {
    try {
      const parsed = JSON.parse(await readFile(item.fullPath, "utf8"));
      const port = Number(parsed?.httpPort);
      const pid = Number(parsed?.pid);
      if (Number.isInteger(port) && port >= 1 && port <= 65535 && Number.isSafeInteger(pid) && pid > 0 && isPidAlive(pid)) {
        ports.add(port);
      }
    } catch {
      // Ignore unreadable or malformed daemon descriptors.
    }
  }
  return [...ports];
}

export function defaultLogPaths(env = process.env) {
  const candidates = [];
  if (env.APPDATA) candidates.push(join(env.APPDATA, "Antigravity", "logs", "language_server.log"));
  const home = homedir();
  candidates.push(join(home, "AppData", "Roaming", "Antigravity", "logs", "language_server.log"));
  candidates.push(join(home, ".gemini", "antigravity", "logs", "language_server.log"));
  return [...new Set(candidates)];
}

export function defaultLanguageServerExe(env = process.env) {
  const localAppData = env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const candidate = join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe");
  return existsSync(candidate) ? candidate : null;
}

function sha256Digest(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeTokenMatch(actual, expected) {
  if (!actual || !expected) return false;
  return timingSafeEqual(sha256Digest(actual), sha256Digest(expected));
}

function extractBearerToken(headerValue) {
  if (typeof headerValue !== "string") return "";
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  return match ? match[1] : "";
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

async function readRequestBody(req, maxBytes = MAX_REQUEST_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413, code: "BRIDGE_PAYLOAD_TOO_LARGE" });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

function createTokenLoader(controlTokenPath) {
  let cachedMtime = -1;
  let cachedSize = -1;
  let cachedToken = "";
  return async () => {
    try {
      const info = await stat(controlTokenPath);
      if (info.mtimeMs === cachedMtime && info.size === cachedSize && cachedToken) {
        return cachedToken;
      }
      const token = (await readFile(controlTokenPath, "utf8")).trim();
      if (token.length < 32) return "";
      cachedMtime = info.mtimeMs;
      cachedSize = info.size;
      cachedToken = token;
      return token;
    } catch {
      return "";
    }
  };
}

async function probeUpstreamServerConfig(port, csrfToken, timeoutMs = 2000) {
  if (!port) return "down";
  try {
    const res = await requestUpstreamOnce(port, csrfToken, "GetServerConfiguration", "application/json", Buffer.from("{}"), timeoutMs);
    if (res.statusCode === 200) return "ready";
    if (res.statusCode === 401 || res.statusCode === 403) return "unauthorized";
    return "down";
  } catch {
    return "down";
  }
}

function requestUpstreamOnce(port, csrfToken, method, contentType, bodyBuffer, timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: `${SERVICE_PREFIX}${method}`,
        headers: {
          "content-type": contentType,
          "connect-protocol-version": "1",
          "x-codeium-csrf-token": csrfToken,
          "content-length": bodyBuffer.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 502,
            contentType: res.headers["content-type"] ?? "application/json",
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("Upstream request timed out"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.end(bodyBuffer);
  });
}

export function defaultSendViaAgentApi({ env = process.env, languageServerExe = defaultLanguageServerExe(env) } = {}) {
  return async (cascadeId, text) => {
    if (!languageServerExe) {
      throw new Error("Antigravity language_server executable was not found");
    }
    await execFile(languageServerExe, ["agentapi", "send-message", cascadeId, text], {
      windowsHide: true,
      timeout: AGENT_API_TIMEOUT_MS,
      env,
    });
  };
}

function readStaleState(staleStatePath) {
  try {
    const parsed = JSON.parse(readFileSync(staleStatePath, "utf8"));
    return {
      staleFp: typeof parsed?.staleFp === "string" ? parsed.staleFp : "",
      exits: Array.isArray(parsed?.exits) ? parsed.exits.filter((ts) => Number.isFinite(ts)) : [],
    };
  } catch {
    return { staleFp: "", exits: [] };
  }
}

function writeStaleState(staleStatePath, state) {
  try {
    mkdirSync(dirname(staleStatePath), { recursive: true });
    writeFileSync(staleStatePath, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Ignore stale-state write failures.
  }
}

export function createBridgeHandler(options = {}) {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? defaultDataDir(env);
  const controlTokenPath = options.controlTokenPath ?? join(dataDir, "control-token.txt");
  const staleStatePath = options.staleStatePath ?? join(dataDir, "antigravity-bridge-stale.json");
  const loadControlToken = createTokenLoader(controlTokenPath);
  const csrfToken = typeof env.ANTIGRAVITY_CSRF_TOKEN === "string" ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : "";
  const csrfFingerprint = csrfToken ? createHash("sha256").update(csrfToken, "utf8").digest("hex").slice(0, 8) : "";
  const logPaths = options.logPaths ?? defaultLogPaths(env);
  const daemonDir = options.daemonDir !== undefined ? options.daemonDir : defaultDaemonDir(env);
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const onStaleCredentials = options.onStaleCredentials;
  const sendViaAgentApi = options.sendViaAgentApi ?? defaultSendViaAgentApi({ env, languageServerExe: options.languageServerExe });
  const customProbe = options.probeHealth;
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const staleConfirmDelayMs = options.staleConfirmDelayMs ?? STALE_CONFIRM_DELAY_MS;
  const initialStale = readStaleState(staleStatePath);
  let knownStaleToken = Boolean(csrfFingerprint && initialStale.staleFp === csrfFingerprint);

  let currentPort = parseLoopbackPort(env.ANTIGRAVITY_LS_ADDRESS);

  async function probePortStatus(port) {
    if (!port) return "down";
    if (customProbe) {
      return (await customProbe(port)) ? "ready" : "down";
    }
    return probeUpstreamServerConfig(port, csrfToken, 2000);
  }

  async function resolveUpstreamPort(forceRefresh = false) {
    if (!forceRefresh && currentPort) return currentPort;
    const candidates = new Set();
    const envPort = parseLoopbackPort(env.ANTIGRAVITY_LS_ADDRESS);
    if (!forceRefresh && envPort) candidates.add(envPort);
    for (const p of await readDaemonHubPorts(daemonDir, isPidAlive)) candidates.add(p);
    for (const file of logPaths) {
      try {
        const tail = await readLogTail(file);
        for (const p of extractLatestHttpPorts(tail)) candidates.add(p);
      } catch {
        // Ignore missing candidate log files.
      }
    }
    if (forceRefresh && envPort) candidates.add(envPort);
    let unauthorizedPort = null;
    for (const port of candidates) {
      if (forceRefresh && port === currentPort) continue;
      const status = await probePortStatus(port);
      if (status === "ready") {
        currentPort = port;
        return port;
      }
      if (status === "unauthorized" && unauthorizedPort === null) {
        unauthorizedPort = port;
      }
    }
    if (unauthorizedPort !== null) {
      currentPort = unauthorizedPort;
      return unauthorizedPort;
    }
    return currentPort;
  }

  async function confirmAndMarkStale(port, res) {
    if (!csrfToken) {
      return sendJson(
        res,
        503,
        { error: { code: "BRIDGE_NO_CREDENTIALS", message: "Antigravity desktop credentials missing" } },
        { "x-bridge-dispatched": "false" },
      );
    }
    const first = port ? await probeUpstreamServerConfig(port, csrfToken, 2000) : "down";
    if (first === "unauthorized") {
      if (staleConfirmDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, staleConfirmDelayMs));
      }
      const second = await probeUpstreamServerConfig(port, csrfToken, 2000);
      if (second === "unauthorized") {
        knownStaleToken = true;
        const now = Date.now();
        const prev = readStaleState(staleStatePath);
        const recentExits = prev.exits.filter((ts) => now - ts < STALE_EXIT_WINDOW_MS);
        const shouldRestart = prev.staleFp !== csrfFingerprint && recentExits.length < MAX_STALE_EXITS_IN_WINDOW;
        if (shouldRestart) {
          writeStaleState(staleStatePath, { staleFp: csrfFingerprint, exits: [...recentExits, now] });
          try {
            onStaleCredentials?.();
          } catch {
            // Best-effort notification for process restart.
          }
        }
        return sendJson(
          res,
          503,
          { error: { code: "BRIDGE_STALE_CREDENTIALS", message: "Antigravity desktop credentials expired" } },
          { "x-bridge-dispatched": "false" },
        );
      }
    }
    return sendJson(
      res,
      503,
      { error: { code: "BRIDGE_UPSTREAM_UNAVAILABLE", message: "Antigravity desktop HTTP server is not ready" } },
      { "x-bridge-dispatched": "false" },
    );
  }

  return async function handleRequest(req, res) {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/healthz") {
      return sendJson(res, 200, { ok: true });
    }

    const expectedToken = await loadControlToken();
    const actualToken = extractBearerToken(req.headers.authorization);
    if (!safeTokenMatch(actualToken, expectedToken)) {
      return sendJson(res, 401, { error: { code: "BRIDGE_UNAUTHORIZED", message: "Unauthorized" } }, { "x-bridge-dispatched": "false" });
    }

    if (req.method === "GET" && pathname === "/readyz") {
      if (!csrfToken) {
        return sendJson(res, 200, { ok: false, state: "no-credentials", csrfFingerprint: "" });
      }
      if (knownStaleToken) {
        return sendJson(res, 200, { ok: false, state: "stale", csrfFingerprint });
      }
      const port = await resolveUpstreamPort(false);
      let status = port ? await probePortStatus(port) : "down";
      if (status === "down") {
        const refreshed = await resolveUpstreamPort(true);
        if (refreshed) status = await probePortStatus(refreshed);
      }
      if (status === "ready") {
        return sendJson(res, 200, { ok: true, state: "ready", csrfFingerprint });
      }
      if (status === "unauthorized") {
        return sendJson(res, 200, { ok: false, state: "stale", csrfFingerprint });
      }
      return sendJson(res, 200, { ok: false, state: "upstream-down", csrfFingerprint });
    }

    if (req.method !== "POST" || !pathname.startsWith(SERVICE_PREFIX)) {
      return sendJson(res, 403, { error: { code: "BRIDGE_METHOD_FORBIDDEN", message: "Method not allowed" } }, { "x-bridge-dispatched": "false" });
    }
    const rpcMethod = pathname.slice(SERVICE_PREFIX.length);
    if (!ALLOWED_METHODS.has(rpcMethod)) {
      return sendJson(res, 403, { error: { code: "BRIDGE_METHOD_FORBIDDEN", message: "Method not allowed" } }, { "x-bridge-dispatched": "false" });
    }

    if (!csrfToken) {
      return sendJson(
        res,
        503,
        { error: { code: "BRIDGE_NO_CREDENTIALS", message: "Antigravity desktop credentials missing" } },
        { "x-bridge-dispatched": "false" },
      );
    }

    let bodyBuffer;
    try {
      bodyBuffer = await readRequestBody(req);
    } catch (error) {
      return sendJson(res, error?.statusCode ?? 400, { error: { code: error?.code ?? "BRIDGE_BAD_REQUEST", message: "Invalid request body" } }, { "x-bridge-dispatched": "false" });
    }

    const port = await resolveUpstreamPort(false);
    if (!port) {
      return sendJson(res, 503, { error: { code: "BRIDGE_UPSTREAM_UNAVAILABLE", message: "Antigravity desktop HTTP server is not ready" } }, { "x-bridge-dispatched": "false" });
    }

    const contentType = typeof req.headers["content-type"] === "string" && req.headers["content-type"].trim()
      ? req.headers["content-type"]
      : "application/json";
    const isConnectStream = contentType.toLowerCase().includes("application/connect+json");

    if (isConnectStream) {
      const openStream = (targetPort, allowReconnect) => {
        const upstreamReq = http.request(
          {
            hostname: "127.0.0.1",
            port: targetPort,
            method: "POST",
            path: `${SERVICE_PREFIX}${rpcMethod}`,
            headers: {
              "content-type": contentType,
              "connect-protocol-version": "1",
              "x-codeium-csrf-token": csrfToken,
              "content-length": bodyBuffer.length,
            },
          },
          (upstreamRes) => {
            const status = upstreamRes.statusCode ?? 502;
            if (status !== 200) {
              const errChunks = [];
              upstreamRes.on("data", (chunk) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
              upstreamRes.on("end", async () => {
                if (status === 401 || status === 403) {
                  return confirmAndMarkStale(targetPort, res);
                }
                if (!res.writableEnded) {
                  const errBody = Buffer.concat(errChunks);
                  res.writeHead(status, {
                    "content-type": upstreamRes.headers["content-type"] ?? "application/json",
                    "content-length": errBody.length,
                  });
                  res.end(errBody);
                }
              });
              return;
            }
            req.socket?.setNoDelay(true);
            res.writeHead(200, {
              "content-type": upstreamRes.headers["content-type"] ?? "application/connect+json",
              "cache-control": "no-store",
            });
            res.flushHeaders?.();
            upstreamRes.on("data", (chunk) => {
              if (!res.writableEnded) res.write(chunk);
            });
            upstreamRes.on("end", () => {
              if (!res.writableEnded) res.end();
            });
            upstreamRes.on("error", () => {
              if (!res.writableEnded) res.end();
            });
          },
        );

        const cleanup = () => {
          if (!upstreamReq.destroyed) upstreamReq.destroy();
        };
        req.once("close", cleanup);
        res.once("close", cleanup);

        upstreamReq.on("error", async (error) => {
          req.off("close", cleanup);
          res.off("close", cleanup);
          if (res.headersSent || res.writableEnded) return;
          if (allowReconnect && (error?.code === "ECONNREFUSED" || error?.code === "ECONNRESET")) {
            const refreshed = await resolveUpstreamPort(true);
            if (refreshed && refreshed !== targetPort) {
              openStream(refreshed, false);
              return;
            }
          }
          sendJson(res, 503, { error: { code: "BRIDGE_UPSTREAM_UNAVAILABLE", message: "Antigravity stream disconnected" } });
        });

        upstreamReq.end(bodyBuffer);
      };

      openStream(port, true);
      return;
    }

    let upstreamResponse;
    let activePort = port;
    try {
      upstreamResponse = await requestUpstreamOnce(activePort, csrfToken, rpcMethod, contentType, bodyBuffer, timeoutMs);
    } catch (error) {
      if (error?.code === "ECONNREFUSED") {
        const refreshed = await resolveUpstreamPort(true);
        if (refreshed && refreshed !== activePort) {
          activePort = refreshed;
          try {
            upstreamResponse = await requestUpstreamOnce(activePort, csrfToken, rpcMethod, contentType, bodyBuffer, timeoutMs);
          } catch (retryError) {
            return sendJson(
              res,
              retryError?.code === "ETIMEDOUT" ? 504 : 503,
              { error: { code: "BRIDGE_UPSTREAM_UNAVAILABLE", message: "Antigravity upstream connection failed" } },
              retryError?.code === "ECONNREFUSED" ? { "x-bridge-dispatched": "false" } : {},
            );
          }
        } else {
          return sendJson(
            res,
            503,
            { error: { code: "BRIDGE_UPSTREAM_UNAVAILABLE", message: "Antigravity upstream connection refused" } },
            { "x-bridge-dispatched": "false" },
          );
        }
      } else {
        return sendJson(res, 504, { error: { code: "BRIDGE_UPSTREAM_TIMEOUT", message: "Antigravity upstream request failed" } });
      }
    }

    if (upstreamResponse.statusCode === 401 || upstreamResponse.statusCode === 403) {
      if (rpcMethod === "GetServerConfiguration" || (await probeUpstreamServerConfig(activePort, csrfToken, 2000)) !== "ready") {
        return confirmAndMarkStale(activePort, res);
      }

      if (rpcMethod === "SendUserCascadeMessage" && upstreamResponse.statusCode === 403) {
        const allowAgentApi = req.headers["x-relay-allow-agentapi"] === "1";
        let parsed;
        try {
          parsed = JSON.parse(bodyBuffer.toString("utf8"));
        } catch {
          parsed = null;
        }
        const cascadeId = typeof parsed?.cascadeId === "string" ? parsed.cascadeId.trim() : "";
        const items = Array.isArray(parsed?.items) ? parsed.items : [];
        const pureTextOnly = items.length > 0 && items.every((item) => item && typeof item.text === "string" && Object.keys(item).length === 1);
        const hasMedia = Array.isArray(parsed?.media) && parsed.media.length > 0;
        const text = pureTextOnly ? items.map((item) => item.text).join("\n").trim() : "";
        if (!allowAgentApi || !pureTextOnly || hasMedia || !UUID_RE.test(cascadeId) || !text || Buffer.byteLength(text, "utf8") > MAX_AGENTAPI_TEXT_BYTES) {
          return sendJson(
            res,
            409,
            { error: { code: "BRIDGE_SEND_SCOPE_FORBIDDEN", message: "当前桌面桥接作用域不支持切换模型或初始化配置，请稍后重试或在电脑端操作。" } },
            { "x-bridge-dispatched": "false" },
          );
        }
        try {
          await sendViaAgentApi(cascadeId, text);
          return sendJson(res, 200, {});
        } catch {
          return sendJson(res, 502, { error: { code: "BRIDGE_AGENTAPI_FAILED", message: "Failed to deliver message via agentapi" } });
        }
      }
    }

    if (!res.writableEnded) {
      const responseHeaders = {
        "content-type": upstreamResponse.contentType,
        "content-length": upstreamResponse.body.length,
        "cache-control": "no-store",
      };
      if ([400, 401, 403, 404, 409].includes(upstreamResponse.statusCode)) {
        responseHeaders["x-bridge-dispatched"] = "false";
      }
      res.writeHead(upstreamResponse.statusCode, responseHeaders);
      res.end(upstreamResponse.body);
    }
  };
}
