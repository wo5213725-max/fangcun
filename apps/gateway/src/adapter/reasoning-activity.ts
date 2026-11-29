import type { RpcNotification } from "../app-server/json-rpc-peer.js";

export interface LiveReasoningActivity {
  threadId: string;
  turnId: string;
  itemId: string;
  startedAtMs: number;
}

interface NotificationSource {
  on(event: "notification", listener: (notification: RpcNotification) => void): unknown;
  on(event: "state", listener: (status: { state: string }) => void): unknown;
}

// `item/started.startedAtMs` is specified by app-server as a Unix timestamp in
// milliseconds. Rejecting other numeric values prevents a malformed or stale
// producer from making the client render an enormous elapsed duration.
const MIN_UNIX_EPOCH_MS = Date.UTC(2000, 0, 1);

/** Tracks only the currently active official reasoning item; completed time is read from durable rollout data. */
export class ReasoningActivityTracker {
  readonly #activeByThread = new Map<string, LiveReasoningActivity>();

  constructor(source: NotificationSource) {
    source.on("notification", (notification) => this.#onNotification(notification));
    source.on("state", (status) => {
      if (["reconnecting", "error", "stopped"].includes(status.state)) this.#activeByThread.clear();
    });
  }

  get(threadId: string): LiveReasoningActivity | null {
    return this.#activeByThread.get(threadId) ?? null;
  }

  #onNotification(notification: RpcNotification): void {
    const params = record(notification.params);
    const threadId = stringValue(params.threadId);
    const turnId = stringValue(params.turnId);
    if (threadId === null) return;
    if (notification.method === "item/started") {
      const item = record(params.item);
      const itemId = stringValue(item.id);
      const startedAtMs = unixEpochMilliseconds(params.startedAtMs);
      if (String(item.type).toLowerCase() === "reasoning" && turnId !== null && itemId !== null && startedAtMs !== null) {
        this.#activeByThread.set(threadId, { threadId, turnId, itemId, startedAtMs });
      }
      return;
    }
    if (notification.method === "item/completed") {
      const active = this.#activeByThread.get(threadId);
      const itemId = stringValue(record(params.item).id);
      if (active !== undefined && turnId === active.turnId && itemId === active.itemId) this.#activeByThread.delete(threadId);
      return;
    }
    const terminalTurnId = turnId ?? stringValue(record(params.turn).id);
    if (["turn/completed", "turn/failed"].includes(notification.method) && this.#activeByThread.get(threadId)?.turnId === terminalTurnId) {
      this.#activeByThread.delete(threadId);
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function unixEpochMilliseconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_UNIX_EPOCH_MS ? value : null;
}
