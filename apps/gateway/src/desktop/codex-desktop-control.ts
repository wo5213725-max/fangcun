import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";

const IPC_PIPE_PATH = "\\\\.\\pipe\\codex-ipc";
const CONTROL_TIMEOUT_MS = 5_000;
const INITIALIZING_CLIENT_ID = "initializing-client";

interface IpcResponse {
  requestId?: unknown;
  resultType?: unknown;
  method?: unknown;
  handledByClientId?: unknown;
  result?: unknown;
  error?: unknown;
}

interface DesktopControlSession {
  request(message: Record<string, unknown>, timeoutMs: number): Promise<IpcResponse>;
  close(): void;
}

interface DesktopControlTransport {
  connect(): Promise<DesktopControlSession>;
}

/**
 * Sends a single interrupt request through Codex Desktop's existing local
 * client-coordination pipe. It never starts the router or claims ownership.
 */
export class CodexDesktopControl {
  readonly #transport: DesktopControlTransport;

  constructor(transport: DesktopControlTransport = new WindowsDesktopControlTransport()) {
    this.#transport = transport;
  }

  async interruptThread(threadId: string, turnId: string): Promise<void> {
    if (!isId(threadId) || !isId(turnId)) {
      throw desktopControlError("DESKTOP_INTERRUPT_REJECTED", "A Desktop thread and active turn id are required", 400, true);
    }

    let session: DesktopControlSession;
    try {
      session = await this.#transport.connect();
    } catch (error) {
      throw desktopControlError("DESKTOP_CONTROL_UNAVAILABLE", `Codex Desktop control is unavailable: ${messageOf(error)}`, 503, true);
    }

    try {
      const clientId = await this.#initialize(session);
      const ownerId = await this.#findOwner(session, clientId, threadId);
      await this.#interruptOwner(session, clientId, ownerId, threadId, turnId);
    } finally {
      session.close();
    }
  }

  async #initialize(session: DesktopControlSession): Promise<string> {
    let response: IpcResponse;
    try {
      response = await session.request({
        type: "request",
        requestId: randomUUID(),
        sourceClientId: INITIALIZING_CLIENT_ID,
        version: 0,
        method: "initialize",
        params: { clientType: "relay" },
      }, CONTROL_TIMEOUT_MS);
    } catch (error) {
      throw desktopControlError("DESKTOP_CONTROL_UNAVAILABLE", `Codex Desktop control initialization failed: ${messageOf(error)}`, 503, true);
    }
    const clientId = isObject(response.result) ? response.result.clientId : undefined;
    if (response.resultType !== "success" || response.method !== "initialize" || !isId(clientId)) {
      throw desktopControlError("DESKTOP_CONTROL_UNAVAILABLE", `Codex Desktop control initialization was rejected: ${responseError(response)}`, 503, true);
    }
    return clientId;
  }

  async #findOwner(session: DesktopControlSession, clientId: string, threadId: string): Promise<string> {
    let response: IpcResponse;
    try {
      response = await session.request({
        type: "request",
        requestId: randomUUID(),
        sourceClientId: clientId,
        version: 1,
        method: "thread-owner-discovery",
        params: { hostId: "local", conversationId: threadId },
        timeoutMs: CONTROL_TIMEOUT_MS,
      }, CONTROL_TIMEOUT_MS);
    } catch (error) {
      throw desktopControlError("DESKTOP_CONTROL_UNAVAILABLE", `Codex Desktop owner discovery failed: ${messageOf(error)}`, 503, true);
    }
    const ownerId = response.handledByClientId;
    if (response.resultType !== "success" || !isId(ownerId)) {
      throw desktopControlError("DESKTOP_CONTROL_UNAVAILABLE", `Codex Desktop has no owner for this thread: ${responseError(response)}`, 503, true);
    }
    return ownerId;
  }

  async #interruptOwner(session: DesktopControlSession, clientId: string, ownerId: string, threadId: string, turnId: string): Promise<void> {
    let response: IpcResponse;
    try {
      response = await session.request({
        type: "request",
        requestId: randomUUID(),
        sourceClientId: clientId,
        version: 4,
        method: "thread-follower-interrupt-turn",
        params: { conversationId: threadId, mode: "user-stop", expectedTurnId: turnId },
        targetClientId: ownerId,
        timeoutMs: CONTROL_TIMEOUT_MS,
      }, CONTROL_TIMEOUT_MS);
    } catch (error) {
      // The request may have reached the Desktop owner before this connection
      // failed. The caller must read Desktop state instead of retrying it.
      throw desktopControlError("COMMAND_OUTCOME_UNKNOWN", `Desktop interrupt outcome is unknown: ${messageOf(error)}`, 409);
    }

    const result = isObject(response.result) ? response.result : undefined;
    if (response.resultType === "success" && result?.ok === true && result.interruptedTurnId === turnId) return;
    if (isUnknownInterruptResponse(response)) {
      throw desktopControlError("COMMAND_OUTCOME_UNKNOWN", `Desktop interrupt outcome is unknown: ${responseError(response)}`, 409);
    }
    throw desktopControlError("DESKTOP_INTERRUPT_REJECTED", `Desktop did not interrupt the requested active turn: ${responseError(response)}`, 409);
  }
}

class WindowsDesktopControlTransport implements DesktopControlTransport {
  async connect(): Promise<DesktopControlSession> {
    return SocketControlSession.connect(IPC_PIPE_PATH, CONTROL_TIMEOUT_MS);
  }
}

class SocketControlSession implements DesktopControlSession {
  readonly #socket: Socket;
  #buffer = Buffer.alloc(0);
  readonly #pending = new Map<string, { resolve: (response: IpcResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  #closed = false;

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.on("error", (error: Error) => this.#failAll(error));
    socket.on("close", () => this.#failAll(new Error("connection closed")));
  }

  static async connect(path: string, timeoutMs: number): Promise<SocketControlSession> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      const timeout = setTimeout(() => finish(new Error("connection timed out")), timeoutMs);
      const finish = (error?: Error): void => {
        clearTimeout(timeout);
        socket.off("connect", connected);
        socket.off("error", failed);
        if (error === undefined) resolve(new SocketControlSession(socket));
        else {
          socket.destroy();
          reject(error);
        }
      };
      const connected = (): void => finish();
      const failed = (error: Error): void => finish(error);
      socket.once("connect", connected);
      socket.once("error", failed);
    });
  }

  request(message: Record<string, unknown>, timeoutMs: number): Promise<IpcResponse> {
    const requestId = message.requestId;
    if (this.#closed || !isId(requestId)) return Promise.reject(new Error("IPC session is unavailable"));
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const frame = Buffer.allocUnsafe(4 + body.length);
    frame.writeUInt32LE(body.length, 0);
    body.copy(frame, 4);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new Error("request timed out"));
      }, timeoutMs);
      this.#pending.set(requestId, { resolve, reject, timer });
      try {
        this.#socket.write(frame, (error) => {
          if (error !== null && error !== undefined) this.#rejectRequest(requestId, error);
        });
      } catch (error) {
        this.#rejectRequest(requestId, asError(error));
      }
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.destroy();
    this.#failAll(new Error("session closed"));
  }

  #onData(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 4) {
      const size = this.#buffer.readUInt32LE(0);
      if (size === 0 || size > 1_048_576) {
        this.#failAll(new Error("invalid IPC frame"));
        this.close();
        return;
      }
      if (this.#buffer.length < 4 + size) return;
      const body = this.#buffer.subarray(4, 4 + size);
      this.#buffer = this.#buffer.subarray(4 + size);
      let response: IpcResponse;
      try {
        response = JSON.parse(body.toString("utf8")) as IpcResponse;
      } catch {
        this.#failAll(new Error("invalid IPC response"));
        this.close();
        return;
      }
      if (!isId(response.requestId)) continue;
      const pending = this.#pending.get(response.requestId);
      if (pending === undefined) continue;
      this.#pending.delete(response.requestId);
      clearTimeout(pending.timer);
      pending.resolve(response);
    }
  }

  #rejectRequest(requestId: string, error: Error): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    this.#pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  #failAll(error: Error): void {
    if (this.#closed && this.#pending.size === 0) return;
    for (const [requestId, pending] of this.#pending) {
      this.#pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

function isUnknownInterruptResponse(response: IpcResponse): boolean {
  const error = typeof response.error === "string" ? response.error : "";
  return error === "request-timeout" || error === "client-disconnected" || error === "server-closed";
}

function desktopControlError(code: string, message: string, statusCode: number, preDispatch = false): Error {
  return Object.assign(new Error(message), { code, statusCode, ...(preDispatch ? { preDispatch: true } : {}) });
}

function responseError(response: IpcResponse): string {
  return typeof response.error === "string" ? response.error : "unexpected response";
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= 200;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
