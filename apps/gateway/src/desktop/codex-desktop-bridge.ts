import { readdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { PreDispatchError } from "../state/database.js";

const PIPE_DIRECTORY = "\\\\.\\pipe\\";
// Desktop 26.1013 moved app tools out of the browser-use service. Prefer the
// dedicated app endpoint while retaining compatibility with older Desktop builds.
const PIPE_PREFIXES = ["codex-app-tools-", "codex-browser-use-"] as const;
const MAX_FRAME_BYTES = 1_048_576;
const READ_REQUEST_TIMEOUT_MS = 5_000;
// Desktop can take longer than a pipe probe to create or wake a task. Keep a
// single write alive long enough to receive its authoritative result; never
// retry a write whose outcome is uncertain.
const WRITE_REQUEST_TIMEOUT_MS = 60_000;
const MAX_SOURCE_THREADS = 12;

export interface DesktopThreadCreateRequest {
  prompt: string;
  projectId?: string | undefined;
  model?: string | undefined;
  thinking?: string | undefined;
  sourceThreadIds: string[];
}

export interface DesktopThreadCreateResult {
  threadId: string;
  pipeName: string;
}

export interface DesktopThreadBridge {
  createThread(request: DesktopThreadCreateRequest): Promise<DesktopThreadCreateResult | null>;
}

/** A Desktop-owned thread must receive follow-ups through the same Desktop host. */
export interface DesktopThreadMessageRequest {
  threadId: string;
  prompt: string;
  model?: string | undefined;
  thinking?: string | undefined;
}

export interface DesktopThreadMessageBridge {
  sendThreadMessage(request: DesktopThreadMessageRequest): Promise<boolean>;
}

export interface DesktopThreadArchiveBridge {
  setThreadArchived(threadId: string, archived: boolean): Promise<boolean>;
}

export interface DesktopThreadStatusBridge {
  readThreadActivity(threadId: string, options?: { bypassCache?: boolean }): Promise<DesktopThreadActivity | null>;
}

export interface DesktopThreadActivity {
  status: string;
  turnId: string | null;
  turnStatus: string | null;
}

export interface DesktopAsyncUserInputReplyBridge {
  sendAsyncUserInputReply(request: { threadId: string; prompt: string }): Promise<boolean>;
}

export interface DesktopPipeTransport {
  listPipeNames(): Promise<string[]>;
  request(pipeName: string, request: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

/**
 * Uses the official Codex Desktop app-tools pipe, never its SQLite state.
 * A null result means Desktop is unavailable or has no usable source context.
 */
export class CodexDesktopBridge implements DesktopThreadBridge, DesktopThreadMessageBridge, DesktopThreadArchiveBridge, DesktopAsyncUserInputReplyBridge, DesktopThreadStatusBridge {
  readonly #transport: DesktopPipeTransport;
  readonly #statuses = new Map<string, { at: number; value: DesktopThreadActivity | null }>();
  readonly #statusRequests = new Map<string, Promise<DesktopThreadActivity | null>>();
  #statusSources: string[] = [];

  constructor(transport: DesktopPipeTransport = new WindowsDesktopPipeTransport()) {
    this.#transport = transport;
  }

  async readThreadActivity(threadId: string, options?: { bypassCache?: boolean }): Promise<DesktopThreadActivity | null> {
    const bypassCache = options?.bypassCache === true;
    if (!bypassCache) {
      const cached = this.#statuses.get(threadId);
      if (cached !== undefined && Date.now() - cached.at < 1_000) return cached.value;
      const pending = this.#statusRequests.get(threadId);
      if (pending !== undefined) return pending;
    }
    const request = this.#loadThreadActivity(threadId);
    if (!bypassCache) this.#statusRequests.set(threadId, request);
    try {
      const value = await request;
      if (this.#statuses.size > 500) this.#statuses.clear();
      this.#statuses.set(threadId, { at: Date.now(), value });
      return value;
    } finally {
      if (!bypassCache && this.#statusRequests.get(threadId) === request) {
        this.#statusRequests.delete(threadId);
      }
    }
  }

  async #loadThreadActivity(threadId: string): Promise<DesktopThreadActivity | null> {
    try {
      for (const pipeName of desktopPipeNames(await this.#transport.listPipeNames())) {
        try {
          const tools = await this.#transport.request(pipeName, jsonRpcRequest("tools/list", { threadStartKind: "all" }));
          if (hasCodexAppTool(tools, "read_thread") && desktopPipeRank(pipeName) === 0) {
            const result = await this.#transport.request(pipeName, jsonRpcRequest("tools/call", {
              arguments: { threadId, turnLimit: 1, includeOutputs: false },
              namespace: "codex_app", tool: "read_thread",
              threadId, callId: crypto.randomUUID(), turnId: crypto.randomUUID(),
            }));
            for (const page of desktopResultObjects(result)) {
              if (!isObject(page.thread) || page.thread.id !== threadId || page.thread.hostId !== "local") continue;
              const status = isObject(page.thread.status) ? page.thread.status.type : page.thread.status;
              if (typeof status !== "string") continue;
              const turn = Array.isArray(page.turns) && isObject(page.turns[0]) ? page.turns[0] : {};
              return { status, turnId: typeof turn.id === "string" ? turn.id : null, turnStatus: typeof turn.status === "string" ? turn.status : null };
            }
          }
          if (!hasCodexAppTool(tools, "wait_threads")) continue;
          // wait_threads rejects waiting on its calling task. Obtain a real,
          // different caller from Desktop rather than inventing a task context.
          let sourceId = this.#statusSources.find((id) => id !== threadId);
          if (sourceId === undefined) {
            const sources = await this.#transport.request(pipeName, jsonRpcRequest("tools/call", {
              arguments: { limit: 2 }, namespace: "codex_app", tool: "list_threads",
              threadId, callId: crypto.randomUUID(), turnId: crypto.randomUUID(),
            }));
            for (const page of desktopResultObjects(sources)) {
              if (!Array.isArray(page.threads)) continue;
              const threads = [...page.threads, ...(Array.isArray(page.pinnedThreads) ? page.pinnedThreads : [])]
                .filter((thread) => isObject(thread) && thread.kind === "codex" && thread.hostId === "local");
              this.#statusSources = threads.flatMap((thread) => typeof thread.id === "string" ? [thread.id] : []);
              sourceId = this.#statusSources.find((id) => id !== threadId);
              if (sourceId === undefined) {
                const only = threads.find((thread) => thread.id === threadId);
                if (only !== undefined && typeof only.status === "string") return { status: only.status, turnId: null, turnStatus: null };
              }
            }
          }
          if (sourceId === undefined) continue;
          const result = await this.#transport.request(pipeName, jsonRpcRequest("tools/call", {
            arguments: { targets: [{ threadId, hostId: "local" }], timeoutMs: 0 },
            namespace: "codex_app", tool: "wait_threads",
            threadId: sourceId, callId: crypto.randomUUID(), turnId: crypto.randomUUID(),
          }));
          if (!isObject(result) || result.success !== true || !Array.isArray(result.contentItems)) continue;
          for (const item of result.contentItems) {
            if (!isObject(item) || item.type !== "inputText" || typeof item.text !== "string") continue;
            const page = tryParseJson(item.text);
            if (!isObject(page) || !Array.isArray(page.polls)) continue;
            for (const poll of page.polls) {
              if (!isObject(poll) || !isObject(poll.thread) || poll.thread.id !== threadId || poll.thread.hostId !== "local") continue;
              const status = isObject(poll.thread.status) ? poll.thread.status.type : poll.thread.status;
              if (typeof status !== "string") continue;
              const turn = isObject(poll.latestTurn) ? poll.latestTurn : {};
              return { status, turnId: typeof turn.id === "string" ? turn.id : null, turnStatus: typeof turn.status === "string" ? turn.status : null };
            }
          }
        } catch {
          // Read-only probe: another pipe may belong to a different Desktop window.
        }
      }
    } catch {
      // An unavailable owner cannot prove that a historical task is still running.
    }
    return null;
  }

  async createThread(request: DesktopThreadCreateRequest): Promise<DesktopThreadCreateResult | null> {
    const prompt = request.prompt.trim();
    if (prompt === "") return null;
    const model = request.model?.trim();
    const sourceThreadIds = uniqueNonempty(request.sourceThreadIds).slice(0, MAX_SOURCE_THREADS);
    if (sourceThreadIds.length === 0) return null;

    let pipes: string[];
    try {
      pipes = desktopPipeNames(await this.#transport.listPipeNames());
    } catch {
      return null;
    }

    let compatibleDesktopFound = false;
    for (const pipeName of pipes) {
      try {
        const tools = await this.#transport.request(pipeName, jsonRpcRequest("tools/list", { threadStartKind: "all" }));
        if (!hasCreateThreadTool(tools)) continue;
        compatibleDesktopFound = true;
        for (const sourceThreadId of sourceThreadIds) {
          let result: unknown;
          try {
            result = await this.#transport.request(pipeName, jsonRpcRequest("tools/call", {
              arguments: {
                prompt,
                target: request.projectId === undefined
                  ? { type: "projectless" }
                  : { type: "project", projectId: request.projectId, environment: { type: "local" } },
                ...(model === undefined || model === "" ? {} : { model }),
                ...(request.thinking === undefined || request.thinking.trim() === "" ? {} : { thinking: request.thinking }),
              },
              callId: crypto.randomUUID(),
              namespace: "codex_app",
              threadId: sourceThreadId,
              tool: "create_thread",
              turnId: crypto.randomUUID(),
            }), WRITE_REQUEST_TIMEOUT_MS);
          } catch (error) {
            if (isProtocolRejection(error)) throw error;
            // A create request may have reached Desktop even though its response
            // was lost. Never repeat it with another source context or fall back
            // to app-server, because either action can create a duplicate task.
            throw commandOutcomeUnknown("Desktop may have created this thread; inspect Desktop before retrying", error);
          }
          const threadId = createdThreadId(result);
          if (threadId !== null) return { threadId, pipeName };
          if (isSuccessfulToolResult(result)) {
            throw commandOutcomeUnknown("Desktop accepted thread creation but returned no thread id; inspect Desktop before retrying");
          }
          if (!isObject(result) || result.success !== false) {
            throw commandOutcomeUnknown("Desktop returned an unrecognized creation result; inspect Desktop before retrying");
          }
          // A completed tool result with success:false confirms this source
          // context did not create anything, so another source is safe to try.
        }
      } catch (error) {
        if (isBlockingDesktopBridgeError(error)) throw error;
        // Pipes are short-lived as Desktop windows reload; try another one.
      }
    }
    if (compatibleDesktopFound) {
      const error = new Error("Codex Desktop is available but none of the known Relay threads is loaded in a Desktop context");
      Object.assign(error, { statusCode: 503, code: "DESKTOP_SOURCE_CONTEXT_UNAVAILABLE" });
      throw error;
    }
    return null;
  }

  async sendAsyncUserInputReply(request: { threadId: string; prompt: string }): Promise<boolean> {
    return this.sendThreadMessage(request);
  }

  async sendThreadMessage(request: DesktopThreadMessageRequest): Promise<boolean> {
    const threadId = request.threadId.trim();
    const prompt = request.prompt.trim();
    const model = request.model?.trim();
    const thinking = request.thinking?.trim();
    if (threadId === "" || prompt === "" || threadId.length > 200 || prompt.length > 100_000) return false;
    let pipes: string[];
    try {
      pipes = desktopPipeNames(await this.#transport.listPipeNames());
    } catch {
      return false;
    }
    let compatiblePipe: string | null = null;
    for (const pipeName of pipes) {
      try {
        const tools = await this.#transport.request(pipeName, jsonRpcRequest("tools/list", { threadStartKind: "all" }));
        if (hasCodexAppTool(tools, "send_message_to_thread")) {
          compatiblePipe = pipeName;
          break;
        }
      } catch {
        // Probing is read-only. A pipe may close while Desktop reloads.
      }
    }
    if (compatiblePipe === null) return false;

    // This request can have reached Desktop even if its pipe response is lost.
    // Do not issue it to another pipe or retry it here: the caller must preserve
    // an unknown command outcome and read the official thread state.
    try {
      const result = await this.#transport.request(compatiblePipe, jsonRpcRequest("tools/call", {
        arguments: {
          threadId,
          prompt,
          ...(model === undefined || model === "" ? {} : { model }),
          ...(thinking === undefined || thinking === "" ? {} : { thinking }),
        },
        callId: crypto.randomUUID(),
        namespace: "codex_app",
        threadId,
        tool: "send_message_to_thread",
        turnId: crypto.randomUUID(),
      }), WRITE_REQUEST_TIMEOUT_MS);
      if (isSuccessfulToolResult(result)) return true;
      if (isObject(result) && result.success === false) return false;
      throw commandOutcomeUnknown("Desktop returned an unrecognized send result; inspect the thread before retrying");
    } catch (error) {
      if (isProtocolRejection(error)) throw error;
      throw commandOutcomeUnknown("Desktop may have received this reply; inspect the thread before retrying", error);
    }
  }

  async setThreadArchived(threadIdValue: string, archived: boolean): Promise<boolean> {
    const threadId = threadIdValue.trim();
    if (threadId === "" || threadId.length > 200) return false;
    let pipes: string[];
    try {
      pipes = desktopPipeNames(await this.#transport.listPipeNames());
    } catch {
      return false;
    }
    let compatiblePipe: string | null = null;
    for (const pipeName of pipes) {
      try {
        const tools = await this.#transport.request(pipeName, jsonRpcRequest("tools/list", { threadStartKind: "all" }));
        if (hasCodexAppTool(tools, "set_thread_archived")) {
          compatiblePipe = pipeName;
          break;
        }
      } catch {
        // Probing is read-only. A pipe may close while Desktop reloads.
      }
    }
    if (compatiblePipe === null) return false;
    try {
      const result = await this.#transport.request(compatiblePipe, jsonRpcRequest("tools/call", {
        arguments: { threadId, archived, source: "codex", hostId: "local" },
        callId: crypto.randomUUID(),
        namespace: "codex_app",
        threadId,
        tool: "set_thread_archived",
        turnId: crypto.randomUUID(),
      }), WRITE_REQUEST_TIMEOUT_MS);
      if (isSuccessfulToolResult(result)) return true;
      if (isObject(result) && result.success === false) return false;
      throw commandOutcomeUnknown("Desktop returned an unrecognized archive result; inspect the thread before retrying");
    } catch (error) {
      if (isProtocolRejection(error)) throw error;
      throw commandOutcomeUnknown("Desktop may have changed the archive state; inspect the thread before retrying", error);
    }
  }
}

export class WindowsDesktopPipeTransport implements DesktopPipeTransport {
  async listPipeNames(): Promise<string[]> {
    if (process.platform !== "win32") return [];
    return readdir(PIPE_DIRECTORY);
  }

  request(pipeName: string, request: Record<string, unknown>, timeoutMs = READ_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!isDesktopPipeName(pipeName)) return Promise.reject(new Error("Unsupported Desktop pipe name"));
    return requestDesktopPipe(joinPipePath(pipeName), request, timeoutMs);
  }
}

export function encodeDesktopPipeFrame(value: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length === 0 || payload.length > MAX_FRAME_BYTES) {
    throw new PreDispatchError("DESKTOP_REQUEST_TOO_LARGE", "Desktop pipe request exceeds the frame limit", 413);
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function requestDesktopPipe(pipePath: string, request: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const expectedId = request.id;
  let frame: Buffer;
  try {
    frame = encodeDesktopPipeFrame(request);
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: pipePath });
    let buffered = Buffer.alloc(0);
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("Desktop pipe request timed out")), timeoutMs);
    timeout.unref();

    function finish(error?: Error, value?: unknown): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error !== undefined) reject(error);
      else resolve(value);
    }

    socket.once("error", (error) => finish(error));
    socket.once("close", () => { if (!settled) finish(new Error("Desktop pipe closed before responding")); });
    socket.once("connect", () => {
      try {
        socket.write(frame, (error) => {
          if (error !== null) finish(error);
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error("Desktop pipe write failed"));
      }
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4) {
        const size = buffered.readUInt32LE(0);
        if (size === 0 || size > MAX_FRAME_BYTES) {
          finish(new Error("Desktop pipe emitted an invalid frame length"));
          return;
        }
        if (buffered.length < size + 4) return;
        const frame = buffered.subarray(4, size + 4);
        buffered = buffered.subarray(size + 4);
        let message: unknown;
        try {
          message = JSON.parse(frame.toString("utf8"));
        } catch {
          finish(new Error("Desktop pipe emitted malformed JSON"));
          return;
        }
        if (!isObject(message) || message.id !== expectedId) continue;
        if (isObject(message.error)) {
          const error = new Error(typeof message.error.message === "string" ? message.error.message : "Desktop tool request failed");
          if (message.error.code === -32602 && error.message === "Invalid app tool request") {
            Object.assign(error, { statusCode: 503, code: "DESKTOP_PROTOCOL_INCOMPATIBLE" });
          }
          finish(error);
          return;
        }
        if (!("result" in message)) {
          finish(new Error("Desktop pipe response has no result"));
          return;
        }
        finish(undefined, message.result);
        return;
      }
    });
  });
}

function jsonRpcRequest(method: string, params: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id: crypto.randomUUID(), method,
    params: method === "tools/call" ? { ...params, callerSource: "codex" } : params };
}

function joinPipePath(name: string): string {
  return name.startsWith(PIPE_DIRECTORY) ? name : `${PIPE_DIRECTORY}${name}`;
}

function isDesktopPipeName(name: string): boolean {
  const bareName = name.startsWith(PIPE_DIRECTORY) ? name.slice(PIPE_DIRECTORY.length) : name;
  return PIPE_PREFIXES.some((prefix) => bareName.startsWith(prefix)) && bareName.length <= 256 && !bareName.includes("\\");
}

function desktopPipeNames(names: string[]): string[] {
  return names.filter(isDesktopPipeName).sort((left, right) => desktopPipeRank(left) - desktopPipeRank(right));
}

function desktopPipeRank(name: string): number {
  const bareName = name.startsWith(PIPE_DIRECTORY) ? name.slice(PIPE_DIRECTORY.length) : name;
  return PIPE_PREFIXES.findIndex((prefix) => bareName.startsWith(prefix));
}

function hasCreateThreadTool(value: unknown): boolean {
  return hasCodexAppTool(value, "create_thread");
}

function hasCodexAppTool(value: unknown, name: string): boolean {
  const tools = isObject(value) && Array.isArray(value.tools) ? value.tools : Array.isArray(value) ? value : [];
  return tools.some((tool) => isObject(tool) && (
    (tool.namespace === "codex_app" && tool.name === name) || tool.name === `codex_app.${name}`
  ));
}

function isSuccessfulToolResult(value: unknown): boolean {
  return isObject(value) && value.success === true;
}

function commandOutcomeUnknown(message: string, cause?: unknown): Error {
  const error = new Error(message, { cause });
  Object.assign(error, { statusCode: 409, code: "COMMAND_OUTCOME_UNKNOWN" });
  return error;
}

function isBlockingDesktopBridgeError(error: unknown): boolean {
  return isProtocolRejection(error) || isObject(error) && (error.code === "COMMAND_OUTCOME_UNKNOWN" || error.code === "DESKTOP_SOURCE_CONTEXT_UNAVAILABLE");
}

function isProtocolRejection(error: unknown): boolean {
  return isObject(error) && error.code === "DESKTOP_PROTOCOL_INCOMPATIBLE";
}

function createdThreadId(value: unknown): string | null {
  if (!isObject(value) || value.success !== true || !Array.isArray(value.contentItems)) return null;
  for (const item of value.contentItems) {
    if (!isObject(item) || item.type !== "inputText" || typeof item.text !== "string") continue;
    const parsed = tryParseJson(item.text);
    const fromJson = findThreadId(parsed);
    if (fromJson !== null) return fromJson;
    const match = /["']?threadId["']?\s*[:=]\s*["']([^"'\s]{1,200})["']/iu.exec(item.text);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function desktopResultObjects(result: unknown): Record<string, unknown>[] {
  if (!isObject(result) || result.success !== true || !Array.isArray(result.contentItems)) return [];
  return result.contentItems.flatMap((item) => {
    if (!isObject(item) || item.type !== "inputText" || typeof item.text !== "string") return [];
    const parsed = tryParseJson(item.text);
    return isObject(parsed) ? [parsed] : [];
  });
}

function findThreadId(value: unknown): string | null {
  if (!isObject(value) || typeof value.threadId !== "string") return null;
  const threadId = value.threadId.trim();
  return threadId.length > 0 && threadId.length <= 200 ? threadId : null;
}

function uniqueNonempty(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0 && value.length <= 200))];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
