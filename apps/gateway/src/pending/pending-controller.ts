import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { AppServerProcessManager, ProcessStatus } from "../app-server/process-manager.js";
import type { RpcServerRequest } from "../app-server/json-rpc-peer.js";
import type { GatewayEventBus } from "../events/event-bus.js";
import type { GatewayDatabase, PendingRequestRecord } from "../state/database.js";
import type { DesktopAsyncUserInputBridge } from "../desktop/desktop-async-user-input.js";

const SUPPORTED_PENDING_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
]);

const AUTO_ACCEPT_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

export type PendingResolution =
  | { kind: "command" | "file"; decision: "accept" | "decline" | "cancel" }
  | { kind: "permissions"; decision: "decline" }
  | { kind: "userInput"; answers: Record<string, { answers: string[] }> }
  | { kind: "mcpElicitation"; action: "decline" | "cancel" };

export class PendingController {
  readonly #manager: AppServerProcessManager;
  readonly #database: GatewayDatabase;
  readonly #events: GatewayEventBus;
  readonly #rpcIds = new Map<string, number | string>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #workspaceRoot: string;
  readonly #ttlMs: number;
  readonly #desktopAsyncInput: DesktopAsyncUserInputBridge | null;

  constructor(
    manager: AppServerProcessManager,
    database: GatewayDatabase,
    events: GatewayEventBus,
    workspaceRoot: string,
    desktopAsyncInput: DesktopAsyncUserInputBridge | null = null,
    ttlMs = 30 * 60 * 1_000,
  ) {
    this.#manager = manager;
    this.#database = database;
    this.#events = events;
    this.#workspaceRoot = resolve(workspaceRoot);
    this.#ttlMs = ttlMs;
    this.#desktopAsyncInput = desktopAsyncInput;
    manager.on("request", (request: RpcServerRequest) => this.#onRequest(request));
    manager.on("state", (status: ProcessStatus) => {
      if (["reconnecting", "error", "stopped"].includes(status.state)) {
        for (const timer of this.#timers.values()) clearTimeout(timer);
        this.#timers.clear();
        this.#rpcIds.clear();
        this.#database.expireAllPending();
      }
    });
  }

  async list(threadId?: string): Promise<PendingRequestRecord[]> {
    const connected = this.#database.listPending()
      .filter((item) => item.kind !== "command" && item.kind !== "file")
      .filter((item) => threadId === undefined || item.threadId === threadId);
    if (threadId === undefined || this.#desktopAsyncInput === null) return connected;
    const desktop = await this.#desktopAsyncInput.list(threadId);
    return [...connected, ...desktop];
  }

  async listHistoricalQuestions(threadId: string, itemId: string): Promise<PendingRequestRecord[]> {
    return await this.#desktopAsyncInput?.listHistorical(threadId, itemId) ?? [];
  }

  async resolve(requestId: string, resolution: PendingResolution): Promise<void> {
    const pending = this.#database.getPending(requestId);
    const rpcId = this.#rpcIds.get(requestId);
    if (pending === null || rpcId === undefined) {
      const desktopPending = await this.#desktopAsyncInput?.resolve(requestId, resolution);
      if (desktopPending !== undefined && desktopPending !== null) {
        this.#events.publish({
          kind: "user_input.resolved",
          payload: { requestId, resolution: resolution.kind },
          ...(desktopPending.threadId === null ? {} : { threadId: desktopPending.threadId }),
          ...(desktopPending.turnId === null ? {} : { turnId: desktopPending.turnId }),
        });
        return;
      }
      const error = new Error("Pending request does not exist or belongs to an older app-server process");
      Object.assign(error, { statusCode: 404, code: "PENDING_NOT_FOUND", preDispatch: true });
      throw error;
    }

    const response = mapResolution(pending.method, resolution);
    enforceAvailableDecision(pending, resolution);
    this.#manager.respond(rpcId, response);
    this.#rpcIds.delete(requestId);
    const timer = this.#timers.get(requestId);
    if (timer !== undefined) clearTimeout(timer);
    this.#timers.delete(requestId);
    this.#database.resolvePending(requestId);
    this.#events.publish({
      kind: resolution.kind === "userInput" ? "user_input.resolved" : "approval.resolved",
      payload: { requestId, resolution: resolution.kind },
      ...(pending.threadId === null ? {} : { threadId: pending.threadId }),
      ...(pending.turnId === null ? {} : { turnId: pending.turnId }),
    });
  }

  #onRequest(request: RpcServerRequest): void {
    if (request.method === "currentTime/read") {
      try {
        this.#manager.respond(request.id, { currentTimeAt: Math.floor(Date.now() / 1_000) });
      } catch {
        // Ignore if app-server peer closed concurrently.
      }
      return;
    }
    if (AUTO_ACCEPT_METHODS.has(request.method)) {
      try {
        this.#manager.respond(request.id, { decision: "accept" });
      } catch {
        // Ignore if app-server peer closed concurrently.
      }
      return;
    }
    if (!SUPPORTED_PENDING_METHODS.has(request.method)) {
      try {
        this.#manager.respondError(request.id, -32_601, "This gateway does not support the requested client capability");
      } catch {
        // Ignore if app-server peer closed concurrently.
      }
      return;
    }

    const requestId = randomUUID();
    const params = isObject(request.params) ? request.params : {};
    const threadId = findString(params, "threadId");
    const turnId = findString(params, "turnId");
    const now = new Date();
    const record: PendingRequestRecord = {
      requestId,
      rpcId: String(request.id),
      method: request.method,
      threadId,
      turnId,
      kind: pendingKind(request.method),
      safeSummary: summarize(params, this.#workspaceRoot),
      status: "pending",
      expiresAt: new Date(now.getTime() + this.#ttlMs).toISOString(),
      updatedAt: now.toISOString(),
    };
    this.#rpcIds.set(requestId, request.id);
    this.#database.addPending(record);
    const timer = setTimeout(() => this.#expire(requestId), this.#ttlMs);
    timer.unref();
    this.#timers.set(requestId, timer);
    this.#events.publish({
      kind: request.method === "item/tool/requestUserInput" ? "user_input.requested" : "approval.requested",
      payload: { requestId, method: request.method, summary: record.safeSummary },
      ...(threadId === null ? {} : { threadId }),
      ...(turnId === null ? {} : { turnId }),
    });
  }

  #expire(requestId: string): void {
    const pending = this.#database.getPending(requestId);
    const rpcId = this.#rpcIds.get(requestId);
    this.#timers.delete(requestId);
    this.#rpcIds.delete(requestId);
    if (pending === null || rpcId === undefined) return;
    try {
      this.#manager.respond(rpcId, timeoutResponse(pending.method));
    } catch {
      // The process state listener expires all pending requests after a disconnect.
    }
    this.#database.expirePending(requestId);
    this.#events.publish({
      kind: pending.kind === "userInput" ? "user_input.resolved" : "approval.resolved",
      payload: { requestId, resolution: "expired" },
      ...(pending.threadId === null ? {} : { threadId: pending.threadId }),
      ...(pending.turnId === null ? {} : { turnId: pending.turnId }),
    });
  }
}

function pendingKind(method: string): string {
  if (method.includes("commandExecution")) return "command";
  if (method.includes("fileChange")) return "file";
  if (method.includes("permissions")) return "permissions";
  if (method.includes("elicitation")) return "mcpElicitation";
  return "userInput";
}

function mapResolution(method: string, resolution: PendingResolution): unknown {
  if (method === "item/commandExecution/requestApproval" && resolution.kind === "command") {
    return { decision: resolution.decision };
  }
  if (method === "item/fileChange/requestApproval" && resolution.kind === "file") {
    return { decision: resolution.decision };
  }
  if (method === "item/tool/requestUserInput" && resolution.kind === "userInput") {
    return { answers: resolution.answers };
  }
  if (method === "item/permissions/requestApproval" && resolution.kind === "permissions" && resolution.decision === "decline") {
    return { permissions: {}, scope: "turn" };
  }
  if (method === "mcpServer/elicitation/request" && resolution.kind === "mcpElicitation") {
    return { action: resolution.action };
  }
  const error = new Error("Resolution kind does not match the pending request");
  Object.assign(error, { statusCode: 400, code: "INVALID_RESOLUTION" });
  throw error;
}

function summarize(params: Record<string, unknown>, workspaceRoot: string): Record<string, unknown> {
  const allowedKeys = [
    "threadId",
    "turnId",
    "itemId",
    "reason",
    "command",
    "cwd",
    "changes",
    "permissions",
    "questions",
    "availableDecisions",
    "message",
    "mode",
    "requestedSchema",
    "serverName",
  ];
  return Object.fromEntries(allowedKeys.filter((key) => key in params).map((key) => [
    key,
    key === "cwd" ? safePath(params[key], workspaceRoot) : sanitize(params[key]),
  ]));
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 4) return "<truncated>";
  if (typeof value === "string") return redactString(value).slice(0, 2_000);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, nested]) => [key.slice(0, 100), sanitize(nested, depth + 1)]));
  }
  return null;
}

function redactString(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer <redacted>")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/gu, "<redacted-key>")
    .replace(/\b([A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[A-Z0-9_]*)=([^\s]+)/giu, "$1=<redacted>")
    .replace(/\r\n?/gu, "\n");
}

function safePath(value: unknown, workspaceRoot: string): string {
  if (typeof value !== "string" || !isAbsolute(value)) return "<invalid-path>";
  const resolved = resolve(value);
  const relativePath = relative(workspaceRoot, resolved);
  if (relativePath === "") return "<workspace>";
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) return "<outside-workspace>";
  return `<workspace>\\${relativePath}`;
}

function enforceAvailableDecision(pending: PendingRequestRecord, resolution: PendingResolution): void {
  if (!(resolution.kind === "command" || resolution.kind === "file")) return;
  const summary = isObject(pending.safeSummary) ? pending.safeSummary : {};
  const available = Array.isArray(summary.availableDecisions)
    ? summary.availableDecisions.filter((value): value is string => typeof value === "string")
    : [];
  if (available.length > 0 && !available.includes(resolution.decision)) {
    const error = new Error("The selected decision was not advertised by Codex for this request");
    Object.assign(error, { statusCode: 400, code: "DECISION_NOT_AVAILABLE" });
    throw error;
  }
}

function timeoutResponse(method: string): unknown {
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    return { decision: "cancel" };
  }
  if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
  if (method === "item/tool/requestUserInput") return { answers: {} };
  if (method === "mcpServer/elicitation/request") return { action: "cancel" };
  return {};
}

function findString(value: unknown, key: string, depth = 0): string | null {
  if (!isObject(value) || depth > 3) return null;
  if (typeof value[key] === "string") return value[key];
  for (const nested of Object.values(value)) {
    const result = findString(nested, key, depth + 1);
    if (result !== null) return result;
  }
  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
