import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type RpcId = number | string;

export interface RpcNotification {
  method: string;
  params?: unknown;
}

export interface RpcServerRequest extends RpcNotification {
  id: RpcId;
}

interface RpcSuccess {
  id: RpcId;
  result: unknown;
}

interface RpcFailure {
  id: RpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export class RpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
    readonly rpcData?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export class RpcTransportError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "RpcTransportError";
  }
}

export class JsonRpcPeer extends EventEmitter {
  readonly #input: Readable;
  readonly #output: Writable;
  readonly #requestTimeoutMs: number;
  readonly #pending = new Map<RpcId, PendingRequest>();
  #nextId = 1;
  #closed = false;

  constructor(input: Readable, output: Writable, requestTimeoutMs = 30_000, private readonly jsonrpc?: "2.0") {
    super();
    this.#input = input;
    this.#output = output;
    this.#requestTimeoutMs = requestTimeoutMs;

    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on("line", (line) => this.#handleLine(line));
    lines.on("close", () => this.close(new RpcTransportError("Codex app-server output closed")));
    input.on("error", (error) => this.close(new RpcTransportError("Codex app-server output failed", error)));
    output.on("error", (error) => this.close(new RpcTransportError("Codex app-server input failed", error)));
  }

  get closed(): boolean {
    return this.#closed;
  }

  request<T>(method: string, params: unknown = {}, timeoutMs = this.#requestTimeoutMs): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new RpcTransportError("Codex app-server connection is closed"));
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RpcTransportError(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      timer.unref();
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.#write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.#write(params === undefined ? { method } : { method, params });
  }

  respond(id: RpcId, result: unknown): void {
    this.#write({ id, result });
  }

  respondError(id: RpcId, code: number, message: string, data?: unknown): void {
    this.#write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  close(reason = new RpcTransportError("Codex app-server connection closed")): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.#pending.clear();
    this.emit("closed", reason);
  }

  #write(message: object): void {
    if (this.#closed) {
      throw new RpcTransportError("Codex app-server connection is closed");
    }
    this.#output.write(`${JSON.stringify(this.jsonrpc ? { jsonrpc: this.jsonrpc, ...message } : message)}\n`);
  }

  #handleLine(line: string): void {
    if (this.#closed || line.trim() === "") {
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.close(new RpcTransportError("Codex app-server emitted malformed JSON", error));
      return;
    }
    if (this.#closed) {
      return;
    }
    if (!isObject(message)) {
      this.close(new RpcTransportError("Codex app-server emitted a non-object frame"));
      return;
    }

    if ("id" in message && (typeof message.id === "number" || typeof message.id === "string")) {
      if (typeof message.method === "string") {
        if (!this.#closed) {
          this.emit("request", message as unknown as RpcServerRequest);
        }
        return;
      }
      const pending = this.#pending.get(message.id);
      if (pending === undefined) {
        this.emit("orphanResponse", message);
        return;
      }
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if ("error" in message && isRpcFailure(message)) {
        pending.reject(new RpcError(message.error.code, message.error.message, message.error.data));
        return;
      }
      if ("result" in message) {
        pending.resolve((message as unknown as RpcSuccess).result);
        return;
      }
      pending.reject(new RpcTransportError("Codex app-server response has neither result nor error"));
      return;
    }

    if (typeof message.method === "string") {
      this.emit("notification", message as unknown as RpcNotification);
      return;
    }
    this.emit("unknownFrame", message);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcFailure(value: Record<string, unknown>): value is Record<string, unknown> & RpcFailure {
  if (!isObject(value.error)) {
    return false;
  }
  return typeof value.error.code === "number" && typeof value.error.message === "string";
}
