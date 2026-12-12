import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute, normalize, basename, parse, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ArtifactStore } from "../files/artifact-store.js";
import type { ThreadMediaStore } from "../files/thread-media-store.js";
import { IdempotencyUnknownError, isPreDispatchError, PreDispatchError, type GatewayDatabase } from "../state/database.js";
import { buildDesktopAttachmentPayload, resolveAntigravityAttachments, type ResolvedAntigravityAttachment } from "./antigravity-attachments.js";
import { projectAntigravityMedia, provenGeneratedPaths } from "./antigravity-media.js";
import { AntigravityQueueManager, type AntigravitySendOptions } from "./antigravity-queue.js";
import { projectTrajectoryUsage, projectQuotaGroups, projectLegacyModelQuotas } from "./antigravity-usage.js";
import { AntigravityAcpBackend } from "./antigravity-acp.js";
import { readAntigravitySwarm } from "./antigravity-swarm.js";

const exec = promisify(execFile);
const SERVICE = "/exa.language_server_pb.LanguageServerService/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RESPONSE = 48 * 1024 * 1024;
type Obj = Record<string, any>;
type Endpoint = { port: number; token: string; pid: number; authMode?: "csrf" | "bearer" };
const endpointAuthHeaders = (endpoint: Endpoint): Record<string, string> =>
  endpoint.authMode === "bearer" ? { authorization: `Bearer ${endpoint.token}` } : { "x-codeium-csrf-token": endpoint.token };
const object = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const validConversationId = (value: unknown): string | null =>
  typeof value === "string" && UUID.test(value) ? value : null;

/** Identify subagents and hidden/non-interactive workflow children without misclassifying agentapi top-level sessions. */
export function conversationHierarchy(id: string, row: Obj): { parentId: string | null; isSubagent: boolean } {
  const meta = object(row.trajectoryMetadata) ? row.trajectoryMetadata : {};
  const sourceMeta = object(meta.sourceMetadata) ? meta.sourceMetadata : {};
  const sourceTool = object(sourceMeta.tool) ? sourceMeta.tool : {};
  const explicitParent = validConversationId(meta.parentConversationId);
  const hideFromList = sourceMeta.hideFromConversationList === true;
  const nonInteractive = meta.interactionMode === "INTERACTION_MODE_NON_INTERACTIVE";
  const hasSubagentSpec = object(meta.subagentSpec);
  const nestedDepth = typeof meta.nestingDepth === "number" && Number.isFinite(meta.nestingDepth) && meta.nestingDepth > 0;
  const isSubagent = explicitParent !== null || hideFromList || nonInteractive || hasSubagentSpec || nestedDepth;
  const toolParent = isSubagent ? validConversationId(sourceTool.conversationId) : null;
  const rootId = validConversationId(meta.rootConversationId);
  const rootParent = isSubagent && rootId && rootId !== id ? rootId : null;
  return {
    parentId: explicitParent ?? toolParent ?? rootParent,
    isSubagent,
  };
}
const failure = (code: string, message: string, statusCode = 503, preDispatch = false) =>
  Object.assign(new Error(message), { code, statusCode, ...(preDispatch ? { preDispatch: true } : {}) });

const SUMMARY_CHUNK_SIZE = 100;
const INITIAL_SUMMARY_SETTLE_MS = 120;

export type DaemonHubDescriptor = { pid: number; port: number; token: string; mtimeMs: number };

/** Read recent daemon/hub_*.json descriptors written by Antigravity 2.39+ (newest first). */
export async function readDaemonHubDescriptors(
  daemonDir = process.env.ANTIGRAVITY_DAEMON_DIR || join(homedir(), ".gemini", "antigravity", "daemon"),
): Promise<DaemonHubDescriptor[]> {
  let entries: string[];
  try {
    entries = await readdir(daemonDir);
  } catch {
    return [];
  }
  const files = entries.filter((name) => /^hub_\d+\.json$/i.test(name));
  if (files.length === 0) return [];
  const candidates = (await Promise.all(files.map(async (name) => {
    const fullPath = join(daemonDir, name);
    try {
      const info = await stat(fullPath);
      return info.isFile() ? { fullPath, mtimeMs: info.mtimeMs } : null;
    } catch {
      return null;
    }
  }))).filter((entry): entry is { fullPath: string; mtimeMs: number } => entry !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 24);
  const descriptors: DaemonHubDescriptor[] = [];
  for (const item of candidates) {
    try {
      const parsed: unknown = JSON.parse(await readFile(item.fullPath, "utf8"));
      if (object(parsed)
        && Number.isInteger(parsed.pid) && parsed.pid > 0
        && Number.isInteger(parsed.httpPort) && parsed.httpPort > 0 && parsed.httpPort < 65536
        && typeof parsed.csrfToken === "string" && parsed.csrfToken.length >= 16) {
        descriptors.push({ pid: parsed.pid, port: parsed.httpPort, token: parsed.csrfToken, mtimeMs: item.mtimeMs });
      }
    } catch {
      // Ignore malformed or concurrently rewritten daemon files.
    }
  }
  return descriptors;
}

/** Combine verified hub process PIDs with daemon descriptors (2.39+) and legacy CLI-token endpoints. */
export function selectVerifiedHubEndpoints(
  trustedPids: ReadonlySet<number>,
  daemonDescriptors: readonly DaemonHubDescriptor[],
  legacyEndpoints: readonly Endpoint[],
): Endpoint[] {
  const result: Endpoint[] = [];
  const seen = new Set<string>();
  const add = (ep: Endpoint) => {
    const key = `${ep.pid}:${ep.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(ep);
  };
  for (const desc of daemonDescriptors) {
    if (trustedPids.has(desc.pid)) {
      add({ pid: desc.pid, port: desc.port, token: desc.token });
    }
  }
  for (const ep of legacyEndpoints) {
    if (trustedPids.has(ep.pid)) {
      add(ep);
    }
  }
  return result;
}

/** Discover only the installed hub child and its loopback listeners; never log credentials. */
async function discoverHub(): Promise<Endpoint[]> {
  const program = String.raw`$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'Programs\antigravity'
$main=Join-Path $root 'Antigravity.exe'
$server=Join-Path $root 'resources\bin\language_server.exe'
$all=Get-CimInstance Win32_Process
$net=$null
$pids=@()
$legacy=@()
foreach($p in $all){
 if($p.ExecutablePath -ine $server -or $p.CommandLine -notmatch '--subclient_type\s+hub\b' -or $p.CommandLine -notmatch '--standalone\b'){continue}
 $parent=$all | Where-Object { $_.ProcessId -eq $p.ParentProcessId } | Select-Object -First 1
 if(!$parent -or $parent.ExecutablePath -ine $main){continue}
 $pids+=[int]$p.ProcessId
 if($p.CommandLine -match '--csrf_token\s+([^\s"]+)'){
  $token=$Matches[1]
  if($null -eq $net){$net=& netstat.exe -ano -p tcp}
  foreach($line in $net){if($line -match '^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$' -and [int]$Matches[2] -eq $p.ProcessId){$legacy+=@{pid=[int]$p.ProcessId;port=[int]$Matches[1];token=$token}}}
 }
}
ConvertTo-Json -InputObject @{pids=@($pids);legacy=@($legacy)} -Compress`;
  try {
    const [{ stdout }, daemonDescriptors] = await Promise.all([
      exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", program], { timeout: 10_000, maxBuffer: 100_000, windowsHide: true }),
      readDaemonHubDescriptors(),
    ]);
    const parsed: unknown = JSON.parse(stdout);
    if (!object(parsed)) return [];
    const trustedPids = new Set<number>(
      Array.isArray(parsed.pids)
        ? parsed.pids.filter((x: unknown): x is number => Number.isInteger(x) && (x as number) > 0)
        : [],
    );
    const legacy = Array.isArray(parsed.legacy)
      ? parsed.legacy.filter((x): x is Endpoint => object(x) && Number.isInteger(x.pid) && Number.isInteger(x.port) && x.port > 0 && x.port < 65536 && typeof x.token === "string" && x.token.length >= 16)
      : [];
    return selectVerifiedHubEndpoints(trustedPids, daemonDescriptors, legacy);
  } catch { return []; }
}

/** Prefer the authenticated sidecar bridge descriptor when healthy, falling back to legacy process discovery. */
export async function discoverBridgeOrHub(dataDir?: string, controlToken?: string): Promise<Endpoint[]> {
  const resolvedDataDir = dataDir ?? (process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Fangcun")
    : join(homedir(), "AppData", "Local", "Fangcun"));
  let legacyBridgeCandidate: Endpoint | null = null;
  try {
    const raw = await readFile(join(resolvedDataDir, "antigravity-bridge.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (object(parsed)
      && parsed.host === "127.0.0.1"
      && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536
      && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const token = (controlToken ?? await readFile(join(resolvedDataDir, "control-token.txt"), "utf8")).trim();
      if (token.length >= 32) {
        const readyz = await fetch(`http://127.0.0.1:${parsed.port}/readyz`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(800),
          redirect: "error",
        }).catch(() => null);
        if (readyz?.ok) {
          const readyBody: unknown = await readyz.json().catch(() => null);
          if (object(readyBody) && readyBody.state === "ready") {
            return [{ pid: parsed.pid, port: parsed.port, token, authMode: "bearer" }];
          }
          // Bridge is alive but stale/upstream-down/no-credentials; fall back immediately to discoverHub.
          return discoverHub();
        }
        if (readyz?.status === 404) {
          const health = await fetch(`http://127.0.0.1:${parsed.port}/healthz`, {
            signal: AbortSignal.timeout(500),
            redirect: "error",
          }).catch(() => null);
          if (health?.ok) {
            legacyBridgeCandidate = { pid: parsed.pid, port: parsed.port, token, authMode: "bearer" };
          }
        }
      }
    }
  } catch {
    // Bridge metadata is optional; fall back to legacy process discovery when absent or unreachable.
  }
  const hubEndpoints = await discoverHub();
  return legacyBridgeCandidate ? [legacyBridgeCandidate, ...hubEndpoints] : hubEndpoints;
}

export type CreationReceipt = { id: string; initialAccepted: boolean };

export type AntigravitySummaryNotificationItem = {
  id: string;
  title: string;
  status: string;
  stepCount: number;
  waitingCount: number;
  isSubagent: boolean;
  parentId?: string | null;
  hasQueuedWork?: boolean;
};

export type AntigravitySummaryListener = (
  conversations: AntigravitySummaryNotificationItem[],
  isBaseline: boolean,
) => void;

export interface AntigravityBackend {
  summaries(): Promise<{ conversations: Obj[]; streamState: string; transport?: string; projects?: Array<{ id: string; name: string }>; projectState?: string }>;
  steps(id: string, before: number | undefined, limit: number): Promise<Obj>;
  usage(id: string, includeQuota?: boolean): Promise<Obj>;
  send(id: string, text: string, commandId: string, modelId?: string, attachments?: ResolvedAntigravityAttachment[], options?: AntigravitySendOptions): Promise<void>;
  stop(id: string): Promise<void>;
  interaction(id: string, body: Obj): Promise<void>;
  create(sourceId: string, text: string, commandId: string, modelId?: string, workspacePaths?: string[], attachments?: ResolvedAntigravityAttachment[]): Promise<string | CreationReceipt>;
  models(): Promise<{ models: Array<{ id: string; label: string }> }>;
  workspaces(): Promise<{ workspaces: Array<{ path: string; name: string }> }>;
  acknowledge?(id: string): Promise<void>;
  claims?(id: string): boolean;
  subscribeSummaryUpdates?(listener: AntigravitySummaryListener): () => void;
  hasQueuedWork?(id: string): boolean;
  close(): void;
}

export class LocalAntigravityBackend implements AntigravityBackend {
  #endpoint: Endpoint | undefined;
  #discovering: Promise<Endpoint> | undefined;
  #stream: AbortController | undefined;
  #restart: NodeJS.Timeout | undefined;
  #state = "connecting";
  #rows = new Map<string, Obj>();
  #closed = false;
  constructor(private readonly discover: () => Promise<Endpoint[]> = discoverHub,
    private readonly mediaStore?: ThreadMediaStore, private readonly mediaDataDir?: string) {}

  #initial: Promise<void> | undefined;
  #usageCache = new Map<string, { version: string; at: number; value: Promise<Obj> }>();
  #legacyQuotaCache: { at: number; value: Promise<ReturnType<typeof projectLegacyModelQuotas>> } | undefined;
  #quotaCache: { at: number; value: Promise<ReturnType<typeof projectQuotaGroups>> } | undefined;
  #configs = new Map<string, { version: string; value: Promise<{ config: Obj; agent?: Obj; inherited?: boolean } | null> }>();
  #fallbackConfig: { at: number; value: { config: Obj; agent?: Obj } } | undefined;
  #fallbackConfigRequest: Promise<{ config: Obj; agent?: Obj } | null> | undefined;
  #sending = new Set<string>();
  #pendingRuns = new Map<string, { at: number; minStepCount: number }>();
  #projects: Array<{ id: string; name: string }> = [];
  #projectIds = new Map<string, string | null>();
  #projectMetadataAt = new Map<string, number>();
  #projectLookup: Promise<void> | undefined;
  #projectState: "loading" | "ready" | "unavailable" = "loading";
  #projectRetryAfter = 0;
  #projectsAt = 0;
  #modelCache: { at: number; value: Array<{ id: string; label: string; model: string }> } | undefined;
  #modelRequest: Promise<Array<{ id: string; label: string; model: string }>> | undefined;
  #projectCreation: Promise<unknown> = Promise.resolve();
  #summaryListeners = new Set<AntigravitySummaryListener>();
  #hasEstablishedBaseline = false;

  subscribeSummaryUpdates(listener: AntigravitySummaryListener): () => void {
    this.#summaryListeners.add(listener);
    if (!this.#closed) {
      if (this.#hasEstablishedBaseline && this.#rows.size > 0) {
        const snapshot = [...this.#rows].map(([id, row]) => this.#toNotificationItem(id, row));
        try { listener(snapshot, true); } catch { /* ignore listener errors */ }
      }
      this.#connect();
    }
    return () => {
      this.#summaryListeners.delete(listener);
    };
  }

  #toNotificationItem(id: string, row: Obj): AntigravitySummaryNotificationItem {
    const effective = this.#effectiveRowState(id, row);
    const { parentId, isSubagent } = conversationHierarchy(id, row);
    const hasQueuedWork = ["queuedMessages", "queuedUserInputs", "queuedSends", "pendingUserMessages", "queuedSteps"]
      .some((key) => Array.isArray(row[key]) && (row[key] as unknown[]).length > 0);
    return {
      id,
      title: typeof row.summary === "string" && row.summary.trim() ? row.summary.slice(0, 500) : "未命名会话",
      status: effective.status,
      stepCount: effective.totalSteps,
      waitingCount: countActionableWaitingSteps(row),
      isSubagent,
      parentId,
      hasQueuedWork,
    };
  }

  #emitSummaryUpdates(items: AntigravitySummaryNotificationItem[], isBaseline: boolean): void {
    if (items.length === 0 || this.#summaryListeners.size === 0) return;
    for (const listener of this.#summaryListeners) {
      try { listener(items, isBaseline); } catch { /* ignore listener errors */ }
    }
  }

  async #getEndpoint(): Promise<Endpoint> {
    if (this.#endpoint) return this.#endpoint;
    if (!this.#discovering) this.#discovering = (async () => {
      const candidates = await this.discover();
      for (const endpoint of candidates) {
        try {
          const res = await this.#request(endpoint, "GetServerConfiguration", {}, 1500);
          const cfg = res.config;
          if (object(cfg) && cfg.standalone === true && cfg.antigravityHub === true && cfg.subclientType === "hub") {
            this.#endpoint = endpoint;
            return endpoint;
          }
        } catch { /* Candidate is not the HTTP hub or has restarted. */ }
      }
      if (candidates.some((ep) => ep.authMode === "bearer")) {
        for (const endpoint of await discoverHub()) {
          try {
            const res = await this.#request(endpoint, "GetServerConfiguration", {}, 1500);
            const cfg = res.config;
            if (object(cfg) && cfg.standalone === true && cfg.antigravityHub === true && cfg.subclientType === "hub") {
              this.#endpoint = endpoint;
              return endpoint;
            }
          } catch { /* Candidate is not the HTTP hub or has restarted. */ }
        }
      }
      throw failure("ANTIGRAVITY_UNAVAILABLE", "本机 Antigravity 暂不可用。", 503, true);
    })().finally(() => { this.#discovering = undefined; });
    return this.#discovering;
  }

  async #request(endpoint: Endpoint, method: string, payload: Obj, timeout = 15_000, extraHeaders?: Record<string, string>): Promise<Obj> {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}${SERVICE}${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", "connect-protocol-version": "1", ...endpointAuthHeaders(endpoint), ...extraHeaders },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(timeout), redirect: "error",
    });
    if (!response.ok) {
      const dispatchedFalse = response.headers.get("x-bridge-dispatched") === "false";
      let serverCode = "";
      let serverMessage = "";
      try {
        const errBody: unknown = await response.json();
        if (object(errBody) && object(errBody.error)) {
          if (typeof errBody.error.code === "string") serverCode = errBody.error.code;
          if (typeof errBody.error.message === "string") serverMessage = errBody.error.message;
        }
      } catch { /* ignore non-json error response */ }
      if (response.status === 404) throw failure("ANTIGRAVITY_NOT_FOUND", "本机 Antigravity 未找到对应会话或资源。", 404, true);
      if (response.status === 403) throw failure("ANTIGRAVITY_FORBIDDEN", "当前操作在桌面桥接作用域下受限。", 403, true);
      if (response.status === 400) throw failure("ANTIGRAVITY_BAD_REQUEST", "请求参数无效。", 400, true);
      if (response.status === 409 && serverCode === "BRIDGE_SEND_SCOPE_FORBIDDEN") {
        throw failure("BRIDGE_SEND_SCOPE_FORBIDDEN", serverMessage || "当前桌面桥接作用域不支持此操作，请在电脑端操作。", 409, true);
      }
      if (response.status === 401) throw failure("ANTIGRAVITY_UNAUTHORIZED", "电脑上的反重力桥接鉴权失效，正在重连。", 503, dispatchedFalse);
      throw Object.assign(failure("ANTIGRAVITY_UPSTREAM", serverMessage || "本机 Antigravity 请求失败。", 503, dispatchedFalse), { bridgeCode: serverCode });
    }
    if (Number(response.headers.get("content-length")) > MAX_RESPONSE || !response.body) {
      await response.body?.cancel();
      throw failure("ANTIGRAVITY_RESPONSE_TOO_LARGE", "会话内容过大，请缩小读取范围。");
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > MAX_RESPONSE) {
        await reader.cancel();
        throw failure("ANTIGRAVITY_RESPONSE_TOO_LARGE", "会话内容过大，请缩小读取范围。");
      }
      chunks.push(Buffer.from(part.value));
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
    if (!object(value)) throw failure("ANTIGRAVITY_INVALID_RESPONSE", "本机会话数据无效。");
    return value;
  }

  async #read(method: string, payload: Obj): Promise<Obj> {
    const endpoint = await this.#getEndpoint();
    try { return await this.#request(endpoint, method, payload); }
    catch (error) {
      const code = object(error) && typeof error.code === "string" ? error.code : "";
      if (code !== "ANTIGRAVITY_NOT_FOUND" && code !== "ANTIGRAVITY_FORBIDDEN" && code !== "ANTIGRAVITY_BAD_REQUEST") {
        this.#endpoint = undefined;
      }
      if (code.startsWith("ANTIGRAVITY_")) throw error;
      throw failure("ANTIGRAVITY_UNAVAILABLE", "电脑上的反重力连接已中断，请打开反重力后重试。", 503, true);
    }
  }

  async #write(method: string, payload: Obj, extraHeaders?: Record<string, string>): Promise<Obj> {
    const endpoint = await this.#getEndpoint();
    // Once dispatched, transport failure is uncertain; never automatically retry.
    try { return await this.#request(endpoint, method, payload, 28_000, extraHeaders); }
    catch (error) {
      const code = object(error) && typeof error.code === "string" ? error.code : "";
      if (code === "ANTIGRAVITY_FORBIDDEN") {
        if (method === "HandleCascadeUserInteraction") {
          throw failure("ANTIGRAVITY_INTERACTION_UNAVAILABLE", "该交互问题请在电脑端窗口或右上角云端台中点选。", 409, true);
        }
        throw failure("ANTIGRAVITY_SEND_UNAVAILABLE", "当前桌面桥接权限受限，请在电脑端检查插件状态。", 409, true);
      }
      if (code === "BRIDGE_SEND_SCOPE_FORBIDDEN") {
        throw failure("ANTIGRAVITY_SEND_UNAVAILABLE", error instanceof Error ? error.message : "当前桌面桥接权限受限，请在电脑端检查插件状态。", 409, true);
      }
      if (code === "ANTIGRAVITY_NOT_FOUND" || code === "ANTIGRAVITY_BAD_REQUEST") {
        throw error;
      }
      this.#endpoint = undefined;
      if (isPreDispatchError(error)) {
        throw failure("ANTIGRAVITY_UNAVAILABLE", "电脑上的反重力连接尚未就绪，消息尚未发出，请重试。", 503, true);
      }
      throw failure("ANTIGRAVITY_OUTCOME_UNKNOWN", "请求结果未确认，请先检查会话后再操作。");
    }
  }

  #connect(): void {
    if (this.#closed || this.#stream) return;
    const abort = new AbortController(); this.#stream = abort;
    const first = new Promise<void>((resolve) => {
      let resolved = false;
      const ready = () => { if (!resolved) { resolved = true; resolve(); } };
      const timer = setTimeout(ready, 2500); timer.unref();
      let probeTimer: NodeJS.Timeout | undefined;
      let initialFlushTimer: NodeJS.Timeout | undefined;
      void (async () => {
        let replacement = new Map<string, Obj>();
        try {
          const endpoint = await this.#getEndpoint();
          let probeFailures = 0;
          let probing = false;
          probeTimer = setInterval(() => {
            if (probing || abort.signal.aborted || this.#closed || this.#state !== "ready") return;
            probing = true;
            void this.#request(endpoint, "GetServerConfiguration", {}, 2000)
              .then((res) => {
                const cfg = res.config;
                if (object(cfg) && cfg.antigravityHub === true) {
                  probeFailures = 0;
                } else {
                  probeFailures += 1;
                }
              }, () => {
                probeFailures += 1;
              })
              .finally(() => {
                probing = false;
                if (probeFailures >= 2 && !abort.signal.aborted) {
                  abort.abort();
                }
              });
          }, 25_000);
          probeTimer.unref();
          const body = Buffer.from([0, 0, 0, 0, 2, 123, 125]);
          const response = await fetch(`http://127.0.0.1:${endpoint.port}${SERVICE}JetboxSubscribeToSummaries`, {
            method: "POST", headers: { "content-type": "application/connect+json", "connect-protocol-version": "1", ...endpointAuthHeaders(endpoint) },
            body, signal: abort.signal, redirect: "error",
          });
          if (!response.ok || !response.body) throw new Error("stream unavailable");
          const reader = response.body.getReader();
          let buffer: Buffer = Buffer.alloc(0);
          let started = false;
          let initialPending = true;
          const initialUpdatedIds = new Set<string>();
          const flushInitial = () => {
            if (initialFlushTimer) { clearTimeout(initialFlushTimer); initialFlushTimer = undefined; }
            if (!initialPending) return;
            initialPending = false;
            const isBaseline = !this.#hasEstablishedBaseline;
            this.#hasEstablishedBaseline = true;
            this.#state = "ready";
            ready();
            if (initialUpdatedIds.size > 0 && this.#summaryListeners.size > 0) {
              const items = [...initialUpdatedIds]
                .map((id) => {
                  const row = this.#rows.get(id);
                  return row ? this.#toNotificationItem(id, row) : null;
                })
                .filter((item): item is AntigravitySummaryNotificationItem => item !== null);
              this.#emitSummaryUpdates(items, isBaseline);
            }
            initialUpdatedIds.clear();
          };
          for (;;) {
            const next = await reader.read(); if (next.done) throw new Error("stream closed");
            buffer = Buffer.concat([buffer, Buffer.from(next.value)]);
            while (buffer.length >= 5) {
              const flags = buffer[0]!, size = buffer.readUInt32BE(1);
              if (size > 8 * 1024 * 1024) throw new Error("oversized frame");
              if (buffer.length < size + 5) break;
              const bytes = buffer.subarray(5, 5 + size); buffer = buffer.subarray(5 + size);
              if (flags !== 0) throw new Error("unexpected stream frame");
              const frame: unknown = JSON.parse(bytes.toString("utf8"));
              if (!object(frame)) throw new Error("invalid frame");
              if (!started) { this.#rows = replacement; started = true; }
              const updatedIds: string[] = [];
              const rawUpdateCount = object(frame.updates) ? Object.keys(frame.updates).length : 0;
              if (object(frame.updates)) {
                for (const [id, value] of Object.entries(frame.updates)) {
                  if (UUID.test(id) && object(value) && value.cloud !== true) {
                    this.#rows.set(id, value);
                    updatedIds.push(id);
                  }
                }
              }
              if (Array.isArray(frame.deletes)) {
                for (const id of frame.deletes) {
                  if (typeof id === "string") {
                    this.#rows.delete(id);
                    initialUpdatedIds.delete(id);
                  }
                }
              }
              if (initialPending) {
                for (const id of updatedIds) initialUpdatedIds.add(id);
                if (rawUpdateCount < SUMMARY_CHUNK_SIZE) {
                  flushInitial();
                } else {
                  if (initialFlushTimer) clearTimeout(initialFlushTimer);
                  initialFlushTimer = setTimeout(flushInitial, INITIAL_SUMMARY_SETTLE_MS);
                  initialFlushTimer.unref();
                }
              } else if (updatedIds.length > 0 && this.#summaryListeners.size > 0) {
                const items = updatedIds
                  .map((id) => {
                    const row = this.#rows.get(id);
                    return row ? this.#toNotificationItem(id, row) : null;
                  })
                  .filter((item): item is AntigravitySummaryNotificationItem => item !== null);
                this.#emitSummaryUpdates(items, false);
              }
            }
          }
        } catch {
          this.#endpoint = undefined;
          if (!this.#closed) this.#state = "reconnecting";
        } finally {
          clearTimeout(timer);
          if (initialFlushTimer) clearTimeout(initialFlushTimer);
          if (probeTimer) clearInterval(probeTimer);
          ready();
          if (this.#stream === abort) this.#stream = undefined;
          if (!this.#closed) { this.#restart = setTimeout(() => this.#connect(), 2000); this.#restart.unref(); }
        }
      })();
    });
    this.#initial = first;
  }

  #refreshProjects(): void {
    if (this.#projectLookup || Date.now() < this.#projectRetryAfter || this.#closed || this.#state !== "ready") return;
    for (const id of this.#projectIds.keys()) if (!this.#rows.has(id)) { this.#projectIds.delete(id); this.#projectMetadataAt.delete(id); }
    for (const id of this.#projectMetadataAt.keys()) if (!this.#rows.has(id)) this.#projectMetadataAt.delete(id);
    const missing = [...this.#rows].filter(([id, row]) => {
      const meta = object(row.trajectoryMetadata) ? row.trajectoryMetadata : {};
      if (typeof meta.projectId === "string" && meta.projectId) {
        this.#projectIds.set(id, meta.projectId);
        return false;
      }
      return !this.#projectMetadataAt.has(id) || Date.now() - (this.#projectMetadataAt.get(id) ?? 0) >= 60_000;
    }).map(([id]) => id);
    if (this.#projectState === "ready" && missing.length === 0 && Date.now() - this.#projectsAt < 60_000) return;
    if (this.#projectsAt === 0) this.#projectState = "loading";
    this.#projectLookup = (async () => {
      const list = await this.#read("ListProjects", {});
      if (!Array.isArray(list.projectIds)) throw new Error("Invalid project list");
      const ids = list.projectIds.filter((id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 200).slice(0, 1000);
      const result = ids.length ? await this.#read("ReadProjects", { ids }) : { projects: [] };
      if (!Array.isArray(result.projects)) throw new Error("Invalid projects");
      this.#projects = result.projects.filter((p: unknown): p is Obj => object(p) && ids.includes(p.id) && typeof p.name === "string" && !p.sidecar)
        .map((p: Obj) => ({ id: p.id as string, name: (p.name as string).slice(0, 500) }));
      let next = 0;
      const workers = Array.from({ length: Math.min(4, missing.length) }, async () => {
        while (next < missing.length && !this.#closed) {
          const id = missing[next++]!;
          try {
            const response = await this.#read("GetConversationMetadata", { conversationId: id });
            const meta = object(response.metadata) ? response.metadata : {};
            this.#projectIds.set(id, typeof meta.projectId === "string" && meta.projectId ? meta.projectId : null);
          } catch { /* One unavailable historical conversation must not hide all projects. */ }
          this.#projectMetadataAt.set(id, Date.now());
        }
      });
      await Promise.all(workers);
      this.#projectsAt = Date.now();
      this.#projectState = "ready";
    })().catch(() => { this.#projectState = "unavailable"; this.#projectRetryAfter = Date.now() + 60_000; })
      .finally(() => { this.#projectLookup = undefined; });
  }

  async summaries(): Promise<{ conversations: Obj[]; streamState: string; transport: "desktop"; projects: Array<{ id: string; name: string }>; projectState: string }> {
    this.#connect(); await this.#initial;
    this.#refreshProjects();
    const projectsById = new Map(this.#projects.map((project) => [project.id, project]));
    const projectFor = (id: string, row: Obj): { id: string; name: string } | undefined => {
      const meta = object(row.trajectoryMetadata) ? row.trajectoryMetadata : {};
      const { parentId } = conversationHierarchy(id, row);
      const projectId = this.#projectIds.get(id) ?? (typeof meta.projectId === "string" ? meta.projectId : null) ?? (parentId ? this.#projectIds.get(parentId) : undefined);
      return projectId ? projectsById.get(projectId) : undefined;
    };
    return { transport: "desktop", projects: this.#projects, projectState: this.#projectState, conversations: [...this.#rows].map(([id, row]) => {
      const effective = this.#effectiveRowState(id, row);
      const { parentId, isSubagent } = conversationHierarchy(id, row);
      const sourceTitle = object(row.trajectoryMetadata) && object(row.trajectoryMetadata.sourceMetadata) && object(row.trajectoryMetadata.sourceMetadata.tool)
        && typeof row.trajectoryMetadata.sourceMetadata.tool.title === "string"
        ? row.trajectoryMetadata.sourceMetadata.tool.title.trim()
        : "";
      const title = typeof row.summary === "string" && row.summary.trim()
        ? row.summary.slice(0, 500)
        : (sourceTitle ? sourceTitle.slice(0, 500) : "未命名会话");
      return {
        id, ...(projectFor(id, row) ? { project: projectFor(id, row) } : {}), title,
        status: effective.status, stepCount: effective.totalSteps,
        updatedAt: typeof row.lastModifiedTime === "string" ? row.lastModifiedTime : null,
        createdAt: typeof row.createdTime === "string" ? row.createdTime : null,
        waitingCount: countActionableWaitingSteps(row),
        workspaces: sourceWorkspaceUris(row).map(workspaceLabel).filter(Boolean),
        parentId,
        isSubagent,
        sendAvailable: false, sendUnavailableReason: "请打开会话检查发送配置。",
      };
    }).sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))), streamState: this.#state };
  }

  async #row(id: string): Promise<Obj> {
    await this.summaries(); const row = this.#rows.get(id);
    if (!row && this.#state !== "ready") throw failure("ANTIGRAVITY_UNAVAILABLE", "正在重新连接电脑上的反重力，请稍后重试。");
    if (!row) throw failure("ANTIGRAVITY_NOT_FOUND", "未找到本机会话。", 404);
    return row;
  }

  #requireLiveSummary(): void {
    if (this.#state !== "ready") throw failure("ANTIGRAVITY_UNAVAILABLE", "本机会话状态尚未同步，请稍后重试。");
  }

  async #getSteps(id: string, offset: number, verbosity: string): Promise<Obj[]> {
    const result = await this.#read("GetCascadeTrajectorySteps", { cascadeId: id, stepOffset: offset, trajectoryVerbosity: verbosity, disableRehydration: true });
    if (!Array.isArray(result.steps)) return [];
    if (!result.steps.every(object)) throw failure("ANTIGRAVITY_INVALID_RESPONSE", "本机会话数据无效。");
    return result.steps;
  }

  async #readModels(): Promise<Array<{ id: string; label: string; model: string }>> {
    if (this.#modelCache && Date.now() - this.#modelCache.at < 60_000) return this.#modelCache.value;
    if (this.#modelRequest) return this.#modelRequest;
    const request = (async () => {
      const response = await this.#read("GetCascadeModelConfigData", {});
      const values = Array.isArray(response.clientModelConfigs) ? response.clientModelConfigs : [];
      const seen = new Set<string>();
      const models = values.flatMap((entry: unknown) => {
        if (!object(entry) || typeof entry.modelId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,199}$/i.test(entry.modelId)
          || typeof entry.label !== "string" || !entry.label.trim() || entry.label.length > 200
          || !object(entry.modelOrAlias) || typeof entry.modelOrAlias.model !== "string"
          || !/^MODEL_[A-Z0-9_]+$/.test(entry.modelOrAlias.model) || seen.has(entry.modelId)) return [];
        seen.add(entry.modelId);
        return [{ id: entry.modelId, label: entry.label, model: entry.modelOrAlias.model }];
      });
      this.#modelCache = { at: Date.now(), value: models };
      return models;
    })();
    this.#modelRequest = request;
    try { return await request; } finally { if (this.#modelRequest === request) this.#modelRequest = undefined; }
  }

  async models(): Promise<{ models: Array<{ id: string; label: string }> }> {
    return { models: (await this.#readModels()).map(({ id, label }) => ({ id, label })) };
  }

  async usage(id: string, includeQuota = true): Promise<Obj> {
    const row = await this.#row(id);
    const effective = this.#effectiveRowState(id, row);
    const version = `${effective.status}:${effective.totalSteps}`;
    const idle = effective.status === "CASCADE_RUN_STATUS_IDLE";
    const cached = this.#usageCache.get(id);
    let trajectoryPromise: Promise<Obj>;
    if (cached && cached.version === version && (idle || Date.now() - cached.at < 15_000)) {
      trajectoryPromise = cached.value;
    } else {
      trajectoryPromise = this.#read("GetCascadeTrajectory", {
        cascadeId: id, trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI", disableRehydration: true,
      }).catch((err) => {
        if (this.#usageCache.get(id)?.value === trajectoryPromise) this.#usageCache.delete(id);
        throw err;
      });
      this.#usageCache.delete(id);
      if (this.#usageCache.size >= 100) this.#usageCache.delete(this.#usageCache.keys().next().value!);
      this.#usageCache.set(id, { version, at: Date.now(), value: trajectoryPromise });
    }
    if (includeQuota) {
      if (!this.#quotaCache || Date.now() - this.#quotaCache.at > 30_000) {
        this.#quotaCache = { at: Date.now(), value: this.#read("RetrieveUserQuotaSummary", { forceRefresh: true }).then(projectQuotaGroups) };
      }
      if (!this.#legacyQuotaCache || Date.now() - this.#legacyQuotaCache.at > 30_000) {
        this.#legacyQuotaCache = { at: Date.now(), value: this.#read("GetCascadeModelConfigData", {}).then(projectLegacyModelQuotas) };
      }
    }
    const [trajectory, quota, legacy] = await Promise.allSettled([
      trajectoryPromise,
      includeQuota ? this.#quotaCache!.value : Promise.resolve([]),
      includeQuota ? this.#legacyQuotaCache!.value : Promise.resolve([]),
    ]);
    return {
      ...(trajectory.status === "fulfilled" ? projectTrajectoryUsage(trajectory.value) : { usage: null, context: null, complete: false }),
      quotas: legacy.status === "fulfilled" ? legacy.value : [],
      quotaGroups: quota.status === "fulfilled" ? quota.value : [],
      usageAvailable: trajectory.status === "fulfilled",
      quotaAvailable: trajectory.status === "fulfilled",
      updatedAt: new Date().toISOString(),
    };
  }


  async workspaces(): Promise<{ workspaces: Array<{ path: string; name: string }> }> {
    await this.summaries();
    const paths = new Map<string, string>();
    for (const row of this.#rows.values()) for (const uri of sourceWorkspaceUris(row)) {
      const path = workspaceLabel(uri);
      if (path) paths.set(path.toLowerCase(), path);
    }
    return { workspaces: [...paths.values()].map(path => ({ path, name: basename(path) })).sort((a, b) => a.path.localeCompare(b.path, "zh-CN")) };
  }

  #effectiveRowState(id: string, row: Obj, observedTotal?: number): { status: string; totalSteps: number; pendingDispatch: boolean } {
    const rowStatus = typeof row.status === "string" ? row.status : "unknown";
    const rowTotal = Number.isSafeInteger(row.stepCount) ? row.stepCount : 0;
    const totalSteps = Math.max(rowTotal, observedTotal ?? 0);
    const pending = this.#pendingRuns.get(id);
    if (pending) {
      if (rowStatus !== "CASCADE_RUN_STATUS_IDLE" || rowTotal >= pending.minStepCount || Date.now() - pending.at >= 15_000) {
        this.#pendingRuns.delete(id);
      } else {
        return { status: "CASCADE_RUN_STATUS_RUNNING", totalSteps: Math.max(totalSteps, pending.minStepCount), pendingDispatch: true };
      }
    }
    return { status: rowStatus, totalSteps, pendingDispatch: false };
  }

  async steps(id: string, before: number | undefined, limit: number): Promise<Obj> {
    const row = await this.#row(id);
    const rowTotal = Number.isSafeInteger(row.stepCount) ? row.stepCount : 0;
    let start: number;
    let items: Obj[];
    let observedTotal = rowTotal;
    if (before === undefined) {
      const initialStart = Math.max(0, rowTotal - limit);
      const rawItems = await this.#getSteps(id, initialStart, "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI");
      const overflow = Math.max(0, rawItems.length - limit);
      items = overflow > 0 ? rawItems.slice(overflow) : rawItems;
      start = initialStart + overflow;
      observedTotal = Math.max(rowTotal, initialStart + rawItems.length);
    } else {
      const end = Math.min(before, rowTotal);
      start = Math.max(0, end - limit);
      items = (await this.#getSteps(id, start, "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI")).slice(0, end - start);
    }
    const effective = this.#effectiveRowState(id, row, observedTotal);
    const waiting = Array.isArray(row.waitingSteps) ? row.waitingSteps : [];
    const uniquePending = new Map<string, Obj>();
    for (const entry of waiting) {
      const projected = pendingFromWaiting(entry);
      if (projected) uniquePending.set(`${projected.trajectoryId}:${projected.index}`, projected);
    }
    const pending = [...uniquePending.values()];
    const desktopQueued = extractDesktopQueuedSends(row, items, start);
    const desktopQueuedIndices = new Set(desktopQueued.flatMap((entry) => entry.stepIndex !== undefined ? [entry.stepIndex] : []));
    const steps = items.flatMap((step, i) => {
      const stepIndex = start + i;
      if (desktopQueuedIndices.has(stepIndex)) return [];
      const projected = projectStep(step, stepIndex);
      const matching = pending.find((value) => value.index === projected.index);
      return [matching ? { ...projected, pending: matching } : projected];
    });
    if (this.mediaStore) {
      await projectAntigravityMedia(this.mediaStore, id, row, items.filter((_, i) => !desktopQueuedIndices.has(start + i)), steps, undefined, this.mediaDataDir);
    }
    const historical = await this.#getHistoricalConfig(id, row).catch(() => null);
    const idle = effective.status === "CASCADE_RUN_STATUS_IDLE";
    const workspaces = sourceWorkspaceUris(row);
    const models = await this.#readModels().catch(() => []);
    const planner = historical && object(historical.config.plannerConfig) ? historical.config.plannerConfig : {};
    const chosenModel = typeof planner.planModel === "string" ? models.find((entry) => entry.model === planner.planModel) : undefined;
    const mode = object(planner.conversational) && typeof planner.conversational.plannerMode === "string" ? planner.conversational.plannerMode : null;
    const createAvailable = historical !== null && this.#state === "ready";
    return { id, status: effective.status, totalSteps: effective.totalSteps, steps, messages: steps.flatMap((step) => step.messages), pending,
      desktopQueuedSends: desktopQueued.map(({ stepIndex: _stepIndex, ...entry }) => entry),
      nextBefore: start > 0 ? start : null, sendAvailable: historical !== null && idle,
      queueAvailable: historical !== null,
      sendUnavailableReason: historical === null ? "未找到上次发送配置，请在电脑端处理。" : idle ? null : "会话正在运行，发送将自动排队。",
      createAvailable, createUnavailableReason: historical === null ? "未找到可沿用的设置，请换一个基础设置来源。" : this.#state !== "ready" ? "本机会话状态尚未同步。" : null,
      configuration: { modelId: chosenModel?.id ?? null, modelLabel: chosenModel?.label ?? null,
        workspaces: workspaces.map(workspaceLabel).filter(Boolean), ...(mode ? { mode } : {}),
        modelSelectionAvailable: historical !== null && models.length > 0 && planner.requestedModel === undefined
          && planner.modelName === undefined && planner.customModelInfoOverride === undefined },
      sendConfigDescription: historical === null ? null : historical.inherited ? "已自动沿用本机桌面默认发送配置" : "沿用此会话最近一次发送时的配置" };
  }

  async #getHistoricalConfig(id: string, row: Obj): Promise<{ config: Obj; agent?: Obj; inherited?: boolean } | null> {
    const version = String(row.stepCount ?? 0);
    const cached = this.#configs.get(id);
    if (cached?.version === version) return cached.value;
    const value = this.#resolveConversationConfig(id, Number.isSafeInteger(row.stepCount) ? row.stepCount : 0);
    if (!this.#configs.has(id) && this.#configs.size >= 200) this.#configs.delete(this.#configs.keys().next().value!);
    this.#configs.set(id, { version, value });
    try {
      const resolved = await value;
      // Never poison the cache with a null lookup; a transient error or newly active desktop session can recover later.
      if (resolved === null && this.#configs.get(id)?.value === value) this.#configs.delete(id);
      return resolved;
    } catch (error) {
      if (this.#configs.get(id)?.value === value) this.#configs.delete(id);
      throw error;
    }
  }

  #extractLatestUserConfig(steps: Obj[]): { config: Obj; agent?: Obj } | null {
    for (let i = steps.length - 1; i >= 0; i--) {
      const user = steps[i]?.userInput;
      if (object(user) && object(user.userConfig) && object(user.userConfig.plannerConfig)) {
        return { config: user.userConfig, ...(object(user.userAgentSpec) ? { agent: user.userAgentSpec } : {}) };
      }
    }
    return null;
  }

  async #latestUserConfig(id: string, total: number): Promise<{ config: Obj; agent?: Obj } | null> {
    let hitStart = false;
    let fullTooLarge = false;
    for (const window of [32, 128]) {
      const offset = Math.max(0, total - window);
      try {
        const values = await this.#getSteps(id, offset, "CLIENT_TRAJECTORY_VERBOSITY_FULL");
        const found = this.#extractLatestUserConfig(values);
        if (found) return found;
        if (offset === 0) {
          hitStart = true;
          break;
        }
      } catch (error) {
        const code = object(error) && typeof error.code === "string" ? error.code : "";
        if (code === "ANTIGRAVITY_NOT_FOUND") throw error;
        if (code === "ANTIGRAVITY_RESPONSE_TOO_LARGE") {
          fullTooLarge = true;
          break;
        }
        break;
      }
    }
    // For long sessions (>128 steps without recent user input), locate the exact latest user step via lightweight PROD_UI.
    if (!hitStart && !fullTooLarge && total > 128) {
      try {
        const light = await this.#getSteps(id, 0, "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI");
        let lastUserIndex = -1;
        for (let i = light.length - 1; i >= 0; i--) {
          if (object(light[i]?.userInput)) {
            lastUserIndex = i;
            break;
          }
        }
        if (lastUserIndex >= 0 && lastUserIndex < Math.max(0, total - 128)) {
          const full = await this.#getSteps(id, lastUserIndex, "CLIENT_TRAJECTORY_VERBOSITY_FULL");
          const found = this.#extractLatestUserConfig(full);
          if (found) return found;
        }
      } catch (error) {
        const code = object(error) && typeof error.code === "string" ? error.code : "";
        if (code === "ANTIGRAVITY_NOT_FOUND") throw error;
      }
    }
    return null;
  }

  async #getFallbackTemplateConfig(excludeId: string): Promise<{ config: Obj; agent?: Obj } | null> {
    if (this.#fallbackConfig && Date.now() - this.#fallbackConfig.at < 10 * 60_000) {
      return this.#fallbackConfig.value;
    }
    if (this.#fallbackConfigRequest) return this.#fallbackConfigRequest;
    const request = (async () => {
      const candidates = [...this.#rows.entries()]
        .filter(([candidateId, row]) => {
          if (candidateId === excludeId) return false;
          if (conversationHierarchy(candidateId, row).isSubagent) return false;
          return Number.isSafeInteger(row.stepCount) && row.stepCount > 0;
        })
        .sort((a, b) => String(b[1].lastModifiedTime ?? "").localeCompare(String(a[1].lastModifiedTime ?? "")))
        .slice(0, 8);
      for (const [candidateId, candidateRow] of candidates) {
        const total = Number.isSafeInteger(candidateRow.stepCount) ? candidateRow.stepCount : 0;
        try {
          const values = await this.#getSteps(candidateId, Math.max(0, total - 32), "CLIENT_TRAJECTORY_VERBOSITY_FULL");
          const found = this.#extractLatestUserConfig(values);
          if (found) {
            const cleanAgent = stripPlanExecuteAgent(found.agent);
            const clean: { config: Obj; agent?: Obj } = cleanAgent
              ? { config: stripPlanExecuteConfig(found.config), agent: cleanAgent }
              : { config: stripPlanExecuteConfig(found.config) };
            this.#fallbackConfig = { at: Date.now(), value: clean };
            return clean;
          }
        } catch {
          // Skip unreadable or oversized sibling conversations when probing for a template.
        }
      }
      return null;
    })();
    this.#fallbackConfigRequest = request;
    try { return await request; } finally { if (this.#fallbackConfigRequest === request) this.#fallbackConfigRequest = undefined; }
  }

  async #resolveConversationConfig(id: string, total: number): Promise<{ config: Obj; agent?: Obj; inherited?: boolean } | null> {
    const direct = await this.#latestUserConfig(id, total);
    if (direct) {
      // Refresh clean template cache opportunistically from any healthy desktop session.
      if (!this.#fallbackConfig || Date.now() - this.#fallbackConfig.at >= 10 * 60_000) {
        const cleanAgent = stripPlanExecuteAgent(direct.agent);
        this.#fallbackConfig = {
          at: Date.now(),
          value: { config: stripPlanExecuteConfig(direct.config), ...(cleanAgent ? { agent: cleanAgent } : {}) },
        };
      }
      return direct;
    }
    const metaResponse = await this.#read("GetConversationMetadata", { conversationId: id }).catch(() => null);
    const meta = object(metaResponse?.metadata) ? metaResponse.metadata : {};
    const staticCascade = object(meta.staticConfig) && object(meta.staticConfig.cascadeConfig) && object(meta.staticConfig.cascadeConfig.plannerConfig)
      ? meta.staticConfig.cascadeConfig as Obj
      : null;
    const template = await this.#getFallbackTemplateConfig(id).catch(() => null);
    if (template) {
      const staticModel = staticCascade && typeof staticCascade.plannerConfig.planModel === "string"
        ? staticCascade.plannerConfig.planModel
        : undefined;
      const mergedConfig = staticModel && object(template.config.plannerConfig)
        ? { ...template.config, plannerConfig: { ...template.config.plannerConfig, planModel: staticModel } }
        : template.config;
      return {
        config: mergedConfig,
        ...(template.agent ? { agent: template.agent } : {}),
        inherited: true,
      };
    }
    if (staticCascade) {
      return { config: staticCascade, inherited: true };
    }
    return null;
  }

  async #resolveModel(modelId: string): Promise<{ id: string; label: string; model: string }> {
    const model = (await this.#readModels()).find(entry => entry.id === modelId);
    if (!model) throw failure("ANTIGRAVITY_MODEL_UNAVAILABLE", "所选模型不在当前可用列表中。", 400);
    return model;
  }

  async #selectModel(config: Obj, modelId?: string): Promise<Obj> {
    if (modelId === undefined) return config;
    const model = await this.#resolveModel(modelId);
    const planner = config.plannerConfig;
    if (!object(planner) || planner.requestedModel !== undefined || planner.modelName !== undefined || planner.customModelInfoOverride !== undefined) {
      throw failure("ANTIGRAVITY_MODEL_UNAVAILABLE", "当前配置的模型设置无法安全替换，请在电脑端选择。", 409);
    }
    return { ...config, plannerConfig: { ...planner, planModel: model.model } };
  }

  async send(id: string, text: string, commandId: string, modelId?: string, attachments?: ResolvedAntigravityAttachment[], options?: AntigravitySendOptions): Promise<void> {
    if (this.#sending.has(id)) throw failure("ANTIGRAVITY_BUSY", "已有消息正在提交。", 409, true);
    this.#sending.add(id);
    try {
      const row = await this.#row(id);
      this.#requireLiveSummary();
      if (modelId !== undefined) await this.#resolveModel(modelId);
      const effective = this.#effectiveRowState(id, row);
      const injectRunning = options?.deliveryStrategy === "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION";
      if (!injectRunning && effective.status !== "CASCADE_RUN_STATUS_IDLE") {
        throw failure("ANTIGRAVITY_BUSY", "会话正在运行，请等待结束后发送。", 409, true);
      }
      const historical = await this.#getHistoricalConfig(id, row);
      if (!historical) throw failure("ANTIGRAVITY_SEND_UNAVAILABLE", "未找到上次发送配置，请在电脑端处理。", 503, true);
      const cascadeConfig = await this.#selectModel(historical.config, modelId);
      const baseStepCount = Number.isSafeInteger(row.stepCount) ? row.stepCount : 0;
      const prepared = buildDesktopAttachmentPayload(text, attachments);
      const hasAttachments = (attachments?.length ?? 0) > 0;
      await this.#write("SendUserCascadeMessage", {
        cascadeId: id,
        items: [{ text: prepared.text }],
        ...(prepared.media.length > 0 ? { media: prepared.media } : {}),
        cascadeConfig,
        ...(historical.agent ? { customAgentSpec: historical.agent } : {}),
        ...(options?.deliveryStrategy ? { deliveryStrategy: options.deliveryStrategy } : {}),
        clientMessageId: commandId,
      }, { "x-relay-allow-agentapi": modelId === undefined && !hasAttachments ? "1" : "0" });
      this.#pendingRuns.set(id, { at: Date.now(), minStepCount: baseStepCount + 1 });
    } finally {
      this.#sending.delete(id);
    }
  }
  async #creationProject(sourceId: string, workspaceUris: string[], inherit: boolean): Promise<Obj> {
    // Serialize lookup/create so simultaneous requests for a new folder share one project.
    const operation = this.#projectCreation.catch(() => {}).then(async () => {
      const list = await this.#read("ListProjects", {});
      if (!Array.isArray(list.projectIds)) throw failure("ANTIGRAVITY_CREATE_UNAVAILABLE", "无法读取反重力项目列表，请稍后重试。");
      const result = list.projectIds.length ? await this.#read("ReadProjects", { ids: list.projectIds }) : { projects: [] };
      if (!Array.isArray(result.projects) || result.failedIds?.length || result.notFoundIds?.length) {
        throw failure("ANTIGRAVITY_CREATE_UNAVAILABLE", "项目列表尚未完整同步，请稍后重试。");
      }
      const projects = result.projects.filter(object);
      const select = async (project: Obj, environmentId?: string) => {
        // Native folder selection also restores an archived project before adding a conversation.
        if (project.archived) await this.#write("UpdateProject", { project: { ...project, archived: false } });
        return { projectId: project.id, ...(environmentId ? { environmentId } : { defaultProjectEnvironment: {} }) };
      };
      if (inherit) {
        const { metadata } = await this.#read("GetConversationMetadata", { conversationId: sourceId });
        const original = projects.find((p: Obj) => p.id === metadata?.projectId);
        if (original && localProject(original) && original.id !== "outside-of-project") {
          return select(original, metadata.environmentId);
        }
      }
      const matches = projects.filter((p: Obj) => localProject(p) && sameWorkspaces(projectWorkspaceUris(p), workspaceUris));
      if (matches.length > 1) throw failure("ANTIGRAVITY_CREATE_UNAVAILABLE", "这个工作区对应多个反重力项目，请从目标项目的会话中新建。", 409);
      if (matches[0]) return select(matches[0]);
      // Match the native folder picker: a folder without a project becomes a local project.
      const baseName = workspaceUris.map(uri => basename(workspaceLabel(uri)) || workspaceLabel(uri)).join(" + ").slice(0, 450);
      let name = baseName, suffix = 2;
      while (projects.some((p: Obj) => p.name === name)) name = `${baseName} (${suffix++})`;
      const project = { id: crypto.randomUUID(), name, projectResources: { resources: workspaceUris.map(folderUri => ({ folderUri })) }, isWorkspaceOnly: false, settings: {} };
      await this.#write("CreateProject", { project });
      return { projectId: project.id, defaultProjectEnvironment: {} };
    });
    this.#projectCreation = operation;
    return operation;
  }

  async create(sourceId: string, text: string, commandId: string, modelId?: string, workspacePaths?: string[], attachments?: ResolvedAntigravityAttachment[]): Promise<string> {
    const source = await this.#row(sourceId);
    this.#requireLiveSummary();
    const workspaceUris = workspacePaths === undefined ? sourceWorkspaceUris(source) : await validateWorkspacePaths(workspacePaths);
    if (!workspaceUris.length) throw failure("ANTIGRAVITY_CREATE_UNAVAILABLE", "所选会话没有可继承的本地工作区。", 409, true);
    const historical = await this.#getHistoricalConfig(sourceId, source);
    if (!historical) throw failure("ANTIGRAVITY_CREATE_UNAVAILABLE", "所选会话没有可继承的发送配置。", 409, true);
    const cascadeConfig = await this.#selectModel(stripPlanExecuteConfig(historical.config), modelId);
    const customAgentSpec = stripPlanExecuteAgent(historical.agent);
    const projectEnvConfig = await this.#creationProject(sourceId, workspaceUris,
      workspacePaths === undefined || sameWorkspaces(workspaceUris, sourceWorkspaceUris(source)));
    const newId = crypto.randomUUID();
    const created = await this.#write("StartCascade", { cascadeId: newId, workspaceUris: [], projectEnvConfig,
      source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT" }, { "x-relay-allow-agentapi": "0" });
    if (created.cascadeId !== newId) throw failure("ANTIGRAVITY_OUTCOME_UNKNOWN", "新建结果未确认，请先检查会话列表。");
    const { metadata } = await this.#read("GetConversationMetadata", { conversationId: newId }).catch(() => {
      throw failure("ANTIGRAVITY_OUTCOME_UNKNOWN", `会话 ${newId} 已创建，但项目归属暂时无法回读，尚未发送首条消息。请先检查会话列表。`);
    });
    if (metadata?.projectId !== projectEnvConfig.projectId) {
      throw failure("ANTIGRAVITY_OUTCOME_UNKNOWN", "会话已创建，但项目归属未确认，尚未发送首条消息。请检查反重力会话列表。");
    }
    this.#projectIds.set(newId, metadata.projectId);
    this.#projectsAt = 0;
    const prepared = buildDesktopAttachmentPayload(text, attachments);
    await this.#write("SendUserCascadeMessage", {
      cascadeId: newId,
      items: [{ text: prepared.text }],
      ...(prepared.media.length > 0 ? { media: prepared.media } : {}),
      cascadeConfig,
      ...(customAgentSpec ? { customAgentSpec } : {}),
      clientMessageId: commandId,
    }, { "x-relay-allow-agentapi": "0" });
    this.#pendingRuns.set(newId, { at: Date.now(), minStepCount: 1 });
    // The native summary stream may arrive after the create response and immediate navigation.
    const summaryText = prepared.text || attachments?.[0]?.name || "新会话";
    if (!this.#rows.has(newId)) this.#rows.set(newId, { trajectoryMetadata: metadata, summary: summaryText.slice(0, 500),
      createdTime: metadata.createdAt, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 0 });
    return newId;
  }
  async stop(id: string): Promise<void> {
    await this.#row(id);
    this.#requireLiveSummary();
    await this.#write("CancelCascadeInvocation", { cascadeId: id, killBackgroundTasks: false, notifyParent: false });
  }
  async interaction(id: string, body: Obj): Promise<void> {
    if (body.kind !== "askQuestion") throw failure("ANTIGRAVITY_INTERACTION_UNAVAILABLE", "该审批请在电脑端处理。", 409, true);
    const row = await this.#row(id);
    this.#requireLiveSummary();
    const waiting = Array.isArray(row.waitingSteps) ? row.waitingSteps : [];
    const match = waiting.find((item: unknown) => {
      const pending = pendingFromWaiting(item);
      return pending !== null && pending.index === body.stepIndex && pending.trajectoryId === body.trajectoryId;
    });
    if (!object(match) || !object(match.step)) {
      throw failure("ANTIGRAVITY_PENDING_CHANGED", "待回答问题已变化，请刷新会话。", 409, true);
    }
    const questions = questionForStep(match.step)?.questions;
    if (!Array.isArray(questions) || !Array.isArray(body.responses) || questions.length !== body.responses.length || questions.length > 30) {
      throw failure("ANTIGRAVITY_INVALID_ANSWER", "问题答案无效。", 400, true);
    }
    const responses = questions.map((question: unknown, index: number) => {
      const answer = body.responses[index];
      if (!object(question) || !object(answer) || !Array.isArray(answer.selectedOptionIds)
          || answer.selectedOptionIds.length > 30 || typeof answer.writeInResponse !== "string" || answer.writeInResponse.length > 10_000
          || typeof answer.skipped !== "boolean") throw failure("ANTIGRAVITY_INVALID_ANSWER", "问题答案无效。", 400, true);
      const allowed = new Set((Array.isArray(question.options) ? question.options : []).filter(object).map((option: Obj) => option.id));
      if (answer.selectedOptionIds.some((selected: unknown) => typeof selected !== "string" || !allowed.has(selected))
          || (!question.isMultiSelect && answer.selectedOptionIds.length > 1)) throw failure("ANTIGRAVITY_INVALID_ANSWER", "问题选项无效。", 400, true);
      return { ...question, selectedOptionIds: answer.selectedOptionIds, writeInResponse: answer.writeInResponse, skipped: answer.skipped };
    });
    await this.#write("HandleCascadeUserInteraction", { cascadeId: id, interaction: { trajectoryId: body.trajectoryId,
      stepIndex: body.stepIndex, askQuestion: { responses, cancelled: false } } });
  }
  close(): void { this.#closed = true; this.#stream?.abort(); if (this.#restart) clearTimeout(this.#restart); }
}

async function validateWorkspacePaths(paths: string[]): Promise<string[]> {
  const uris = new Set<string>();
  for (const value of paths) {
    if (!/^[A-Za-z]:[\\/]/u.test(value) || /[\u0000-\u001f*?]/u.test(value)) throw failure("ANTIGRAVITY_WORKSPACE_INVALID", "请选择电脑上的本地文件夹，或填写完整盘符路径。", 400);
    try {
      const path = await realpath(value);
      if (path === parse(path).root || !(await stat(path)).isDirectory()) throw new Error("Not a workspace directory");
      uris.add(pathToFileURL(path).href);
    } catch { throw failure("ANTIGRAVITY_WORKSPACE_INVALID", "工作区不存在、不是文件夹，或无法访问。请选择具体文件夹。", 400); }
  }
  return [...uris];
}

/** Current Hub wraps the real question in requestedInteraction and generic payload. */
function sourceWorkspaceUris(source: Obj): string[] {
  const metadata = object(source.trajectoryMetadata) ? source.trajectoryMetadata : {};
  const candidates = [
    ...(Array.isArray(metadata.workspaceUris) ? metadata.workspaceUris : []),
    ...(Array.isArray(source.workspaces) ? source.workspaces.filter(object).map((entry: Obj) => entry.workspaceFolderAbsoluteUri) : []),
  ];
  const seen = new Set<string>();
  return candidates.flatMap((value: unknown) => {
    if (typeof value !== "string") return [];
    const path = workspaceLabel(value);
    if (!path) return [];
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    if (seen.has(key)) return [];
    seen.add(key);
    return [value];
  });
}

/** Keep the drive and directory so identically named projects remain distinct. */
function workspaceLabel(uri: string): string {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:" || url.hostname || url.search || url.hash) return "";
    const path = normalize(fileURLToPath(url));
    return isAbsolute(path) ? path : "";
  } catch { return ""; }
}

function localProject(project: Obj): boolean {
  return !project.sidecar && (project.backendType === undefined || project.backendType === 0 || project.backendType === 1
    || project.backendType === "BACKEND_TYPE_UNSPECIFIED" || project.backendType === "BACKEND_TYPE_LOCAL");
}

function projectWorkspaceUris(project: Obj): string[] {
  const resources = project.projectResources?.resources;
  return Array.isArray(resources) ? resources.flatMap((r: Obj) => {
    const uri = r.folderUri ?? r.gitFolder?.folderUri;
    return typeof uri === "string" && workspaceLabel(uri) ? [uri] : [];
  }) : [];
}

function sameWorkspaces(left: string[], right: string[]): boolean {
  const keys = (uris: string[]) => [...new Set(uris.map(uri => {
    const path = workspaceLabel(uri).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? path.toLowerCase() : path;
  }).filter(Boolean))].sort();
  const a = keys(left), b = keys(right);
  return a.length > 0 && a.length === b.length && a.every((path, index) => path === b[index]);
}

function questionForStep(step: Obj): Obj | null {
  const requested = object(step.requestedInteraction) ? step.requestedInteraction : {};
  if (object(requested.askQuestion)) return requested.askQuestion;
  const generic = object(step.generic) ? step.generic : {};
  const result = object(generic.result) ? generic.result : {};
  const payload = object(result.payload) ? result.payload : {};
  const nested = object(payload.requestedInteraction) ? payload.requestedInteraction : {};
  if (object(nested.askQuestion)) return nested.askQuestion;
  if (object(payload.askQuestion)) return payload.askQuestion;
  return object(step.askQuestion) ? step.askQuestion : null;
}

function pendingFromWaiting(value: unknown): Obj | null {
  if (!object(value) || !object(value.step) || !Number.isSafeInteger(value.stepIndex) || value.stepIndex < 0) return null;
  const step = value.step;
  if (typeof step.status !== "string" || !step.status.includes("WAITING")) return null;
  const source = object(step.metadata) && object(step.metadata.sourceTrajectoryStepInfo)
    ? step.metadata.sourceTrajectoryStepInfo : null;
  const question = questionForStep(step);
  if (!source || typeof source.trajectoryId !== "string" || !UUID.test(source.trajectoryId)
      || source.stepIndex !== value.stepIndex || !question || !Array.isArray(question.questions)) return null;
  return { kind: "askQuestion", index: value.stepIndex, trajectoryId: source.trajectoryId, questions: question.questions };
}

/**
 * Count only user-answerable askQuestion waiting steps, matching what steps()
 * can actually render on mobile. Filters out stale/CLI permission prompts
 * (e.g. requestedInteraction.permission) and duplicates so the home screen
 * never shows a phantom "waiting for reply" card with nothing inside.
 */
function countActionableWaitingSteps(row: Obj): number {
  const waiting = Array.isArray(row.waitingSteps) ? row.waitingSteps : [];
  const seen = new Set<string>();
  for (const entry of waiting) {
    if (!object(entry) || !object(entry.step) || !Number.isSafeInteger(entry.stepIndex) || entry.stepIndex < 0) continue;
    const step = entry.step;
    if (typeof step.status !== "string" || !step.status.includes("WAITING")) continue;
    const question = questionForStep(step);
    if (!question || !Array.isArray(question.questions) || question.questions.length === 0) continue;
    const source = object(step.metadata) && object(step.metadata.sourceTrajectoryStepInfo)
      ? step.metadata.sourceTrajectoryStepInfo : null;
    const traj = source && typeof source.trajectoryId === "string" ? source.trajectoryId : "";
    seen.add(`${traj}:${entry.stepIndex}`);
  }
  return seen.size;
}

type DesktopQueuedSend = {
  id: string;
  text: string;
  modelId: string | null;
  attachments: [];
  status: "queued";
  errorMessage: null;
  createdAt: string;
  source: "official-desktop";
  readOnly: true;
  stepIndex?: number;
};

function extractUserInputText(value: unknown): string {
  if (!object(value)) return "";
  const parts: string[] = [];
  if (Array.isArray(value.items)) {
    for (const item of value.items) {
      if (object(item) && typeof item.text === "string" && item.text.trim()) parts.push(item.text.trim());
    }
  }
  if (parts.length === 0 && typeof value.userResponse === "string" && value.userResponse.trim()) {
    parts.push(value.userResponse.trim());
  }
  if (parts.length === 0 && typeof value.text === "string" && value.text.trim()) {
    parts.push(value.text.trim());
  }
  return parts.join("\n").trim();
}

export function extractDesktopQueuedSends(row: Obj, items: Obj[], startIndex: number): DesktopQueuedSend[] {
  const result: DesktopQueuedSend[] = [];
  const seen = new Set<string>();
  const pushEntry = (id: string, text: string, createdAt: string, stepIndex?: number) => {
    const clean = text.trim();
    if (!clean || seen.has(id)) return;
    seen.add(id);
    result.push({
      id,
      text: clean,
      modelId: null,
      attachments: [],
      status: "queued",
      errorMessage: null,
      createdAt,
      source: "official-desktop",
      readOnly: true,
      ...(stepIndex !== undefined ? { stepIndex } : {}),
    });
  };
  const fallbackTime = typeof row.lastModifiedTime === "string" ? row.lastModifiedTime : new Date().toISOString();
  // 1. Check summary-level queued arrays if exposed by the desktop language server
  for (const key of ["queuedMessages", "queuedUserInputs", "queuedSends", "pendingUserMessages", "queuedSteps"] as const) {
    const list = row[key];
    if (!Array.isArray(list)) continue;
    list.forEach((entry, idx) => {
      if (typeof entry === "string") {
        pushEntry(`desktop-summary:${key}:${idx}`, entry, fallbackTime);
      } else if (object(entry)) {
        const text = extractUserInputText(entry.userInput ?? entry);
        const entryId = typeof entry.id === "string" && entry.id.trim() ? `desktop:${entry.id.trim()}` : `desktop-summary:${key}:${idx}`;
        const createdAt = typeof entry.createdAt === "string" ? entry.createdAt : fallbackTime;
        pushEntry(entryId, text, createdAt);
      }
    });
  }
  // 2. Check trajectory steps marked QUEUED or PENDING on user input steps
  items.forEach((step, idx) => {
    const type = typeof step.type === "string" ? step.type : "";
    const status = typeof step.status === "string" ? step.status : "";
    if (!/USER_INPUT|QUEUED_USER/u.test(type)) return;
    if (!/QUEUED|PENDING/u.test(status)) return;
    const text = extractUserInputText(step.userInput ?? step.queuedUserInput ?? step);
    const stepIndex = startIndex + idx;
    const meta = object(step.metadata) ? step.metadata : {};
    const createdAt = typeof meta.createdAt === "string" ? meta.createdAt : fallbackTime;
    pushEntry(`desktop-step:${stepIndex}`, text, createdAt, stepIndex);
  });
  return result;
}

export type StepChecklistStatus = "done" | "in_progress" | "pending" | "skipped" | "failed";
export type StepChecklistItem = { title: string; status: StepChecklistStatus };

const STEP_PREFIX_ZH: Readonly<Record<string, string>> = {
  ran: "运行",
  running: "正在运行",
  analyzed: "查看",
  read: "查看",
  viewed: "查看",
  created: "新建",
  wrote: "写入",
  edited: "修改",
  updated: "更新",
  modified: "修改",
  deleted: "删除",
  removed: "删除",
  searched: "搜索",
  found: "查找",
  listed: "列出",
  started: "启动",
  launched: "启动",
  called: "调用",
  checked: "检查",
  fetched: "获取",
  loaded: "加载",
  saved: "保存",
  errored: "出错",
  failed: "失败",
  canceled: "已取消",
  cancelled: "已取消",
  waiting: "等待中",
};

const TOOL_FALLBACK_ZH: Readonly<Record<string, string>> = {
  set_conversation_title: "更新会话标题",
  update_focus: "更新当前阶段",
  update_steps: "更新步骤清单",
  run_command: "运行命令",
  read_file: "查看文件",
  write_file: "写入文件",
  edit_file: "修改文件",
  search_web: "搜索网页",
  invoke_subagent: "启动子代理",
};

export function parseDurationSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value * 10) / 10;
  }
  if (typeof value !== "string") return null;
  const match = /^\s*(\d+(?:\.\d+)?)s\s*$/i.exec(value);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 10) / 10 : null;
}

export function parseChecklistMarkdown(markdown: unknown): StepChecklistItem[] {
  if (typeof markdown !== "string" || !markdown.trim()) return [];
  const items: StepChecklistItem[] = [];
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const match = /^\s*[-*]\s*\[([xX>\-~! ])\]\s+(.+?)\s*$/u.exec(rawLine);
    if (!match) continue;
    const marker = match[1]!;
    const title = match[2]!.trim().slice(0, 200);
    if (!title) continue;
    const status: StepChecklistStatus =
      marker === "x" || marker === "X" ? "done"
        : marker === ">" || marker === "~" ? "in_progress"
          : marker === "-" ? "skipped"
            : marker === "!" ? "failed"
              : "pending";
    items.push({ title, status });
    if (items.length >= 20) break;
  }
  return items;
}

function fileNameFromUri(uri: unknown): string {
  if (typeof uri !== "string" || !uri.trim()) return "";
  const local = workspaceLabel(uri);
  if (local) return basename(local);
  try {
    const decoded = decodeURIComponent(uri);
    const tail = decoded.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) ?? "";
    return tail.slice(0, 120);
  } catch {
    return "";
  }
}

function formatRenderTitleParts(parts: unknown): { text: string; hasAgent: boolean; subagentId?: string } {
  if (!Array.isArray(parts) || parts.length === 0) return { text: "", hasAgent: false };
  const pieces: string[] = [];
  let hasAgent = false;
  let subagentId: string | undefined;
  let seenFile = false;
  for (const part of parts) {
    if (!object(part)) continue;
    if (typeof part.text === "string" && part.text.trim()) {
      const text = part.text.trim()
        .replace(/·\s*Exited with code (\d+)/giu, "· 退出码 $1")
        .replace(/^Exited with code (\d+)$/iu, "退出码 $1")
        .slice(0, 200);
      pieces.push(text);
      continue;
    }
    if (object(part.agent)) {
      hasAgent = true;
      const agentTitle = typeof part.agent.title === "string" ? part.agent.title.trim().slice(0, 120) : "";
      if (agentTitle) pieces.push(agentTitle);
      if (typeof part.agent.conversationId === "string" && UUID.test(part.agent.conversationId)) {
        subagentId = part.agent.conversationId;
      }
      continue;
    }
    if (object(part.file)) {
      const name = fileNameFromUri(part.file.uri);
      if (name) {
        seenFile = true;
        const start = Number.isSafeInteger(part.file.startLine) && part.file.startLine > 0 ? part.file.startLine : null;
        const end = Number.isSafeInteger(part.file.endLine) && part.file.endLine > 0 ? part.file.endLine : null;
        const range = start !== null ? (end !== null && end !== start ? ` L${start}-${end}` : ` L${start}`) : "";
        pieces.push(`${name}${range}`);
      }
      continue;
    }
    if (object(part.fileDiff)) {
      const diffStats = object(part.fileDiff.diffStats) ? part.fileDiff.diffStats : {};
      const add = Number.isSafeInteger(diffStats.additions) && diffStats.additions > 0 ? diffStats.additions : 0;
      const del = Number.isSafeInteger(diffStats.deletions) && diffStats.deletions > 0 ? diffStats.deletions : 0;
      const statText = [add ? `+${add}` : "", del ? `-${del}` : ""].filter(Boolean).join("/");
      if (!seenFile) {
        const name = fileNameFromUri(part.fileDiff.uri);
        if (name) {
          seenFile = true;
          pieces.push(statText ? `${name} (${statText})` : name);
          continue;
        }
      }
      if (statText) pieces.push(`(${statText})`);
      continue;
    }
    if (object(part.url)) {
      const title = typeof part.url.title === "string" ? part.url.title.trim().slice(0, 120) : "";
      const href = typeof part.url.href === "string" ? part.url.href.trim() : "";
      if (title) pieces.push(title);
      else if (href) {
        try { pieces.push(new URL(href).hostname); } catch { pieces.push(href.slice(0, 80)); }
      }
    }
  }
  return { text: pieces.join(" ").trim(), hasAgent, ...(subagentId ? { subagentId } : {}) };
}

function translateStepPrefix(rawPrefix: string, hasAgent: boolean): string {
  const cleaned = rawPrefix.trim();
  if (!cleaned) return "";
  const key = cleaned.toLowerCase();
  if (hasAgent && (key === "started" || key === "launched")) return "启动子代理";
  return STEP_PREFIX_ZH[key] ?? cleaned;
}

export function projectStep(step: Obj, index: number): Obj {
  const type = typeof step.type === "string" ? step.type : "unknown";
  const status = typeof step.status === "string" ? step.status : "unknown";
  const messages: Obj[] = [];
  const add = (role: string, value: unknown) => { if (typeof value === "string" && value.trim()) messages.push({ role, text: value }); };
  if (object(step.userInput)) {
    if (Array.isArray(step.userInput.items)) for (const item of step.userInput.items) if (object(item)) add("user", item.text);
    if (messages.length === 0) add("user", step.userInput.userResponse);
  }
  let thinkingDurationSec: number | null = null;
  if (object(step.plannerResponse)) {
    add("reasoning", step.plannerResponse.thinking);
    add("assistant", step.plannerResponse.modifiedResponse || step.plannerResponse.response);
    thinkingDurationSec = parseDurationSeconds(step.plannerResponse.thinkingDuration);
  }
  if (object(step.errorMessage)) add("tool", step.errorMessage.error);
  if (object(step.systemMessage)) add("tool", step.systemMessage.message);
  const metadata = object(step.metadata) ? step.metadata : {};
  const call = object(metadata.toolCall) ? metadata.toolCall : {};
  const generic = object(step.generic) ? step.generic : {};
  const result = object(generic.result) ? generic.result : {};
  const payload = object(result.payload) ? result.payload : step;
  const render = object(result.stepRenderInfo) ? result.stepRenderInfo : {};
  const toolName = typeof call.name === "string" ? call.name.slice(0, 200) : "";
  const renderTitle = typeof render.title === "string" ? render.title.trim().slice(0, 300) : "";
  const renderPrefix = typeof render.titlePrefix === "string" ? render.titlePrefix.trim() : "";
  const parts = formatRenderTitleParts(render.titleParts);

  let kind: "focus" | "steps" | "tool" | undefined;
  let focus: string | undefined;
  let checklist: StepChecklistItem[] | undefined;
  let label = "";

  if (toolName === "update_focus") {
    kind = "focus";
    if (renderTitle) {
      focus = renderTitle;
      label = renderTitle;
    } else {
      label = TOOL_FALLBACK_ZH.update_focus ?? "更新当前阶段";
    }
  } else if (toolName === "update_steps") {
    kind = "steps";
    const parsedChecklist = parseChecklistMarkdown(render.markdown);
    if (parsedChecklist.length > 0) {
      checklist = parsedChecklist;
      const doneCount = parsedChecklist.filter((item) => item.status === "done").length;
      const activeItem = parsedChecklist.find((item) => item.status === "in_progress");
      label = activeItem
        ? `${activeItem.title}（${doneCount}/${parsedChecklist.length}）`
        : `步骤清单（已完成 ${doneCount}/${parsedChecklist.length}）`;
    } else {
      label = renderTitle || (TOOL_FALLBACK_ZH.update_steps ?? "更新步骤清单");
    }
  } else {
    const zhPrefix = translateStepPrefix(renderPrefix, parts.hasAgent);
    if (parts.text) {
      label = zhPrefix ? `${zhPrefix} · ${parts.text}` : parts.text;
    } else if (renderTitle) {
      label = zhPrefix ? `${zhPrefix} · ${renderTitle}` : renderTitle;
    } else if (toolName === "call_mcp_tool") {
      const mcpTool = object(step.mcpTool) ? step.mcpTool : object(payload.mcpTool) ? payload.mcpTool : null;
      const mcpName = object(mcpTool?.toolCall) && typeof mcpTool.toolCall.name === "string" ? mcpTool.toolCall.name.trim() : "";
      label = mcpName ? `调用工具 · ${TOOL_FALLBACK_ZH[mcpName] ?? mcpName}` : "调用工具";
    } else {
      const fallbackTool = TOOL_FALLBACK_ZH[toolName] ?? toolName;
      label = [zhPrefix, fallbackTool].filter(Boolean).join(" · ");
    }
    if (label) kind = "tool";
  }

  const tool = [payload.runCommand, payload.viewFile, payload.searchWeb, payload.codeAction].find(object) ?? {};
  const rawDetailParts = [
    tool.commandLine,
    tool.absolutePathUri,
    tool.query,
    tool.summary,
    tool.combinedOutput,
    tool.content,
    kind === "steps" && typeof render.markdown === "string" ? render.markdown : undefined,
  ];
  const detail = rawDetailParts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n")
    .slice(0, 12_000);

  return {
    index,
    type,
    status,
    messages,
    ...(kind ? { kind } : {}),
    ...(focus ? { focus } : {}),
    ...(checklist ? { checklist } : {}),
    ...(parts.subagentId ? { subagentId: parts.subagentId } : {}),
    ...(thinkingDurationSec !== null ? { thinkingDurationSec } : {}),
    ...(label ? { label } : {}),
    ...(detail ? { detail } : {}),
  };
}

function filterBuiltinObjects(list: unknown, key: "name" | "builtinName", excluded: ReadonlySet<string>): unknown {
  if (!Array.isArray(list)) return list;
  return list.filter((entry) => !object(entry) || typeof entry[key] !== "string" || !excluded.has(entry[key]));
}

export function stripPlanExecuteConfig(config: Obj): Obj {
  if (!object(config.plannerConfig)) return config;
  const { planExecuteConfig: _removed, ...restPlanner } = config.plannerConfig;
  if (object(restPlanner.declarativeMixinConfig)) {
    const mixin = restPlanner.declarativeMixinConfig;
    restPlanner.declarativeMixinConfig = {
      ...mixin,
      ...(mixin.promptSections !== undefined ? { promptSections: filterBuiltinObjects(mixin.promptSections, "builtinName", new Set(["plan_execute_protocol"])) } : {}),
      ...(mixin.tools !== undefined ? { tools: filterBuiltinObjects(mixin.tools, "name", new Set(["enter_plan_mode", "exit_plan_mode"])) } : {}),
      ...(mixin.preInvocationHooks !== undefined ? { preInvocationHooks: filterBuiltinObjects(mixin.preInvocationHooks, "name", new Set(["plan_mode_review"])) } : {}),
      ...(mixin.preToolHooks !== undefined ? { preToolHooks: filterBuiltinObjects(mixin.preToolHooks, "name", new Set(["plan_mode_gate"])) } : {}),
    };
  }
  return { ...config, plannerConfig: restPlanner };
}

export function stripPlanExecuteAgent(agent?: Obj): Obj | undefined {
  if (!agent) return undefined;
  if (!object(agent.builtinAgent) || !object(agent.builtinAgent.defaultAgent) || !("planExecute" in agent.builtinAgent.defaultAgent)) {
    return agent;
  }
  const { planExecute: _removed, ...restDefaultAgent } = agent.builtinAgent.defaultAgent;
  return {
    ...agent,
    builtinAgent: {
      ...agent.builtinAgent,
      defaultAgent: restDefaultAgent,
    },
  };
}

const idSchema = z.string().regex(UUID);
const commandSchema = z.object({ commandId: z.string().min(8).max(200) }).strict();
const attachmentListSchema = z.array(z.object({
  artifactId: idSchema,
  kind: z.enum(["image", "file"]),
}).strict()).max(10).optional();
const sendBodySchema = commandSchema.extend({
  text: z.string().trim().max(100_000).default(""),
  modelId: z.string().min(1).max(200).optional(),
  attachments: attachmentListSchema,
  queueWhenBusy: z.boolean().optional(),
  priority: z.enum(["normal", "front"]).optional(),
  delivery: z.enum(["default", "inject"]).optional(),
});
const sendSchema = sendBodySchema.refine(
  (value) => value.text.length > 0 || (value.attachments?.length ?? 0) > 0,
  { message: "消息内容或附件至少填写一项" },
);
const createSchema = sendBodySchema.extend({
  sourceId: idSchema,
  workspacePaths: z.array(z.string().trim().min(1).max(4096)).min(1).max(10).optional(),
}).refine(
  (value) => value.text.length > 0 || (value.attachments?.length ?? 0) > 0,
  { message: "消息内容或附件至少填写一项" },
);
const interactionSchema = commandSchema.extend({ trajectoryId: z.string().regex(UUID), stepIndex: z.number().int().nonnegative(), kind: z.enum(["askQuestion", "permission"]), responses: z.array(z.unknown()).optional(), allow: z.boolean().optional() }).strict();

/** Prefer live desktop bridge/hub transport whenever ready, falling back to ACP without closing legacy discovery. */
export function preferDesktopAntigravity(legacy: AntigravityBackend, acp: AntigravityBackend & { available: boolean }): AntigravityBackend {
  let closed = false;
  let active: AntigravityBackend | null = null;
  let checking: Promise<AntigravityBackend> | null = null;
  let checkedAt = 0;
  let consecutiveLegacyReady = 0;
  let firstReadyAt = 0;

  async function refreshSelection(): Promise<AntigravityBackend> {
    const now = Date.now();
    const summary = await legacy.summaries().catch(() => null);
    if (!closed && summary?.streamState === "ready") {
      if (active === acp) {
        if (consecutiveLegacyReady === 0) {
          consecutiveLegacyReady = 1;
          firstReadyAt = now;
          checkedAt = now;
          return acp;
        }
        if (now - firstReadyAt < 5_000) {
          checkedAt = now;
          return acp;
        }
      }
      consecutiveLegacyReady = 2;
      active = legacy;
      checkedAt = now;
      return legacy;
    }
    consecutiveLegacyReady = 0;
    firstReadyAt = 0;
    if (!closed && acp.available) {
      const local = await acp.summaries().catch(() => null);
      if (!closed && local?.streamState === "ready") {
        active = acp;
        checkedAt = now;
        return acp;
      }
    }
    active = legacy;
    checkedAt = now;
    return legacy;
  }

  function select(conversationId?: string): Promise<AntigravityBackend> {
    if (closed) return Promise.reject(failure("ANTIGRAVITY_UNAVAILABLE", "反重力连接已关闭。", 503, true));
    if (conversationId && acp.claims?.(conversationId)) return Promise.resolve(acp);
    const interval = active === acp ? 5_000 : 3_000;
    if (active && Date.now() - checkedAt <= interval) return Promise.resolve(active);
    if (active === acp) {
      // Avoid stalling active ACP requests on a 10s desktop CIM probe; evaluate recovery asynchronously.
      if (!checking) {
        checking = refreshSelection().finally(() => { checking = null; });
      }
      return Promise.resolve(active);
    }
    if (!checking) {
      checking = refreshSelection().finally(() => { checking = null; });
    }
    return checking;
  }

  const backgroundProbe = setInterval(() => {
    if (closed || checking || !active) return;
    if (Date.now() - checkedAt >= (active === acp ? 5_000 : 10_000)) {
      checking = refreshSelection().finally(() => { checking = null; });
    }
  }, 5_000);
  backgroundProbe.unref();

  return {
    summaries: async () => {
      if (active === acp && Date.now() - checkedAt >= 5_000 && !checking) {
        checking = refreshSelection().finally(() => { checking = null; });
        await checking;
        return active.summaries();
      }
      return (await select()).summaries();
    },
    steps: async (id, ...args) => (await select(id)).steps(id, ...args),
    usage: async (id, ...args) => (await select(id)).usage(id, ...args),
    send: async (id, ...args) => (await select(id)).send(id, ...args),
    stop: async (id, ...args) => (await select(id)).stop(id, ...args),
    interaction: async (id, ...args) => (await select(id)).interaction(id, ...args),
    create: async (...args) => (await select()).create(...args),
    models: async () => (await select()).models(),
    workspaces: async () => (await select()).workspaces(),
    acknowledge: async (id: string) => (await select(id)).acknowledge?.(id),
    claims: (id: string) => Boolean(acp.claims?.(id)),
    subscribeSummaryUpdates: (listener: AntigravitySummaryListener) => legacy.subscribeSummaryUpdates?.(listener) ?? (() => {}),
    close() {
      closed = true;
      clearInterval(backgroundProbe);
      legacy.close();
      acp.close();
    },
  };
}

/** Global Gateway hooks authenticate every route and validate CSRF for mutations. */
export function registerAntigravityLocal(
  app: FastifyInstance,
  suppliedBackend?: AntigravityBackend,
  mediaStore?: ThreadMediaStore,
  mediaDataDir?: string,
  controlToken?: string,
  database?: GatewayDatabase,
  resolveDeviceKey?: (request: FastifyRequest) => string,
  artifacts?: ArtifactStore,
): AntigravityBackend {
  const backend = suppliedBackend ?? preferDesktopAntigravity(
    new LocalAntigravityBackend(() => discoverBridgeOrHub(mediaDataDir, controlToken), mediaStore, mediaDataDir), new AntigravityAcpBackend(mediaStore, mediaDataDir),
  );
  const queue = new AntigravityQueueManager(backend, database, artifacts, mediaDataDir);
  queue.start();
  const commands = new Map<string, { signature: string; promise: Promise<unknown>; status: "in_progress" | "done" | "unknown" }>();
  const once = async <T>(request: FastifyRequest, id: string, operation: string, payload: unknown, run: () => Promise<T>): Promise<T> => {
    if (database !== undefined) {
      let deviceKey = "antigravity-local";
      if (resolveDeviceKey) {
        try { deviceKey = resolveDeviceKey(request); } catch { /* fallback for unauthenticated unit fixtures */ }
      }
      try {
        return await database.deduplicate(deviceKey, id, operation, payload, run);
      } catch (error) {
        if (error instanceof IdempotencyUnknownError) {
          throw failure("ANTIGRAVITY_OUTCOME_UNKNOWN", "请求结果未确认，请先检查会话后再操作。", 503);
        }
        throw error;
      }
    }
    const signature = JSON.stringify([operation, payload]);
    const existing = commands.get(id);
    if (existing) {
      if (existing.signature !== signature) throw failure("COMMAND_ID_CONFLICT", "此请求编号已用于其他操作。", 409, true);
      return existing.promise as Promise<T>;
    }
    if (commands.size >= 1_000) {
      for (const [key, entry] of commands) {
        if (entry.status === "done") {
          commands.delete(key);
          if (commands.size < 1_000) break;
        }
      }
    }
    const entry: { signature: string; promise: Promise<unknown>; status: "in_progress" | "done" | "unknown" } = {
      signature,
      promise: Promise.resolve(),
      status: "in_progress",
    };
    const promise = Promise.resolve().then(run).then((value) => {
      entry.status = "done";
      return value;
    }, (error) => {
      if (isPreDispatchError(error)) {
        commands.delete(id);
      } else {
        entry.status = "unknown";
      }
      throw error;
    });
    entry.promise = promise;
    commands.set(id, entry);
    return promise;
  };
  app.addHook("onClose", async () => {
    await queue.stop();
    backend.close();
  });
  app.get("/api/v1/antigravity/conversations", async () => ({ data: await backend.summaries() }));
  app.get("/api/v1/antigravity/models", async () => ({ data: await backend.models() }));
  app.get("/api/v1/antigravity/workspaces", async () => ({ data: await backend.workspaces() }));
  app.get("/api/v1/antigravity/conversations/:id/usage", async request => ({
    data: await backend.usage(idSchema.parse((request.params as Obj).id), (request.query as Obj).quota !== "0"),
  }));
  app.get("/api/v1/antigravity/conversations/:id/swarm", async (request) => ({
    data: await readAntigravitySwarm(idSchema.parse((request.params as Obj).id)),
  }));
  app.post("/api/v1/antigravity/conversations", async (request) => {
    const body = createSchema.parse(request.body);
    const resolvedAttachments = await resolveAntigravityAttachments(artifacts, body.attachments, mediaDataDir);
    const receipt = await once(request, body.commandId, "antigravity.create", {
      sourceId: body.sourceId,
      text: body.text,
      modelId: body.modelId ?? null,
      workspacePaths: body.workspacePaths ?? null,
      attachments: body.attachments ?? [],
    }, () => backend.create(body.sourceId, body.text, body.commandId, body.modelId, body.workspacePaths, resolvedAttachments));
    return { data: typeof receipt === "string" ? { accepted: true, id: receipt } : { accepted: true, ...receipt } };
  });
  app.get("/api/v1/antigravity/conversations/:id/steps", async (request) => {
    const id = idSchema.parse((request.params as Obj).id), query = request.query as Obj;
    const before = query.before === undefined ? undefined : z.coerce.number().int().nonnegative().parse(query.before);
    const limit = query.limit === undefined ? 30 : z.coerce.number().int().min(1).max(100).parse(query.limit);
    const page = await backend.steps(id, before, limit);
    const { desktopQueuedSends, ...restPage } = page;
    const relayQueued = queue.listForConversation(id).map((item) => ({ ...item, source: "relay" as const, readOnly: false as const }));
    const officialQueued = Array.isArray(desktopQueuedSends) ? desktopQueuedSends : [];
    return { data: { ...restPage, queuedSends: [...officialQueued, ...relayQueued] } };
  });
  app.post("/api/v1/antigravity/conversations/:id/send", async (request) => {
    const id = idSchema.parse((request.params as Obj).id), body = sendSchema.parse(request.body);
    const resolvedAttachments = await resolveAntigravityAttachments(artifacts, body.attachments, mediaDataDir);
    const queueWhenBusy = body.queueWhenBusy === true;
    const priority = body.priority === "front" ? "front" as const : "normal" as const;
    const injectNow = body.delivery === "inject";
    const result = await once(request, body.commandId, "antigravity.send", {
      id,
      text: body.text,
      modelId: body.modelId ?? null,
      attachments: body.attachments ?? [],
      ...(queueWhenBusy ? { queueWhenBusy: true } : {}),
      ...(priority === "front" ? { priority: "front" } : {}),
      ...(injectNow ? { delivery: "inject" } : {}),
    }, async () => {
      if (injectNow) {
        await backend.send(id, body.text, body.commandId, body.modelId, resolvedAttachments, {
          deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
        });
        return { accepted: true, queued: false, injected: true };
      }
      const enqueue = () => {
        const queued = queue.enqueue({
          id: body.commandId,
          conversationId: id,
          text: body.text,
          modelId: body.modelId ?? null,
          attachments: resolvedAttachments.map(({ artifactId, kind, name }) => ({ artifactId, kind, name })),
          priority,
        });
        return { accepted: true, queued: true, queueId: queued.id };
      };
      if (queueWhenBusy && queue.hasPending(id)) {
        return enqueue();
      }
      try {
        await backend.send(id, body.text, body.commandId, body.modelId, resolvedAttachments);
        return { accepted: true, queued: false };
      } catch (error) {
        const code = object(error) && typeof error.code === "string" ? error.code : "";
        if (queueWhenBusy && code === "ANTIGRAVITY_BUSY") {
          return enqueue();
        }
        throw error;
      }
    });
    return { data: result };
  });
  app.post("/api/v1/antigravity/conversations/:id/queue/:queueId/cancel", async (request) => {
    const params = request.params as Obj;
    const id = idSchema.parse(params.id);
    const queueId = z.string().min(8).max(200).parse(params.queueId);
    const body = commandSchema.parse(request.body);
    const cancelled = await once(request, body.commandId, "antigravity.queue.cancel", { id, queueId }, async () => queue.cancel(id, queueId));
    return { data: { cancelled, queueId } };
  });
  app.post("/api/v1/antigravity/conversations/:id/queue/:queueId/prioritize", async (request) => {
    const params = request.params as Obj;
    const id = idSchema.parse(params.id);
    const queueId = z.string().min(8).max(200).parse(params.queueId);
    const body = commandSchema.parse(request.body);
    const prioritized = await once(request, body.commandId, "antigravity.queue.prioritize", { id, queueId }, async () => queue.prioritize(id, queueId));
    return { data: { prioritized, queueId } };
  });
  app.post("/api/v1/antigravity/conversations/:id/queue/:queueId/inject", async (request) => {
    const params = request.params as Obj;
    const id = idSchema.parse(params.id);
    const queueId = z.string().min(8).max(200).parse(params.queueId);
    const body = commandSchema.parse(request.body);
    const injected = await once(request, body.commandId, "antigravity.queue.inject", { id, queueId }, () => queue.injectNow(id, queueId));
    return { data: { injected, queueId } };
  });
  app.post("/api/v1/antigravity/conversations/:id/stop", async (request) => {
    const id = idSchema.parse((request.params as Obj).id), body = commandSchema.parse(request.body);
    await once(request, body.commandId, "antigravity.stop", { id }, async () => {
      await backend.stop(id);
      queue.wake();
    });
    return { data: { accepted: true } };
  });
  app.post("/api/v1/antigravity/conversations/:id/interaction", async (request) => {
    const id = idSchema.parse((request.params as Obj).id), body = interactionSchema.parse(request.body);
    await once(request, body.commandId, "antigravity.interaction", { id, body }, () => backend.interaction(id, body));
    return { data: { accepted: true } };
  });
  app.post("/api/v1/antigravity/conversations/:id/acknowledge", async (request) => {
    const id = idSchema.parse((request.params as Obj).id), body = commandSchema.parse(request.body);
    await once(request, body.commandId, "antigravity.acknowledge", { id }, async () => {
      await backend.acknowledge?.(id);
    });
    return { data: { acknowledged: true } };
  });
  backend.hasQueuedWork = (id: string) => queue.hasPending(id);
  return backend;
}
