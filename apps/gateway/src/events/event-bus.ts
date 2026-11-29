import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { GatewayEvent, GatewayEventKind, JsonObject } from "../types.js";

export interface PublishEvent {
  kind: GatewayEventKind;
  payload?: JsonObject;
  threadId?: string;
  turnId?: string;
  resyncRequired?: boolean;
}

const TERMINAL_NOTIFICATION_KINDS = new Set<GatewayEventKind>([
  "turn.completed",
  "turn.failed",
  "user_input.requested",
]);

export class GatewayEventBus extends EventEmitter {
  readonly #capacity: number;
  readonly #events: GatewayEvent[] = [];
  readonly instanceId: string;
  #sequence = 0;

  constructor(capacity = 2_000, instanceId: string = randomUUID()) {
    super();
    this.#capacity = capacity;
    this.instanceId = instanceId;
  }

  get head(): number {
    return this.#sequence;
  }

  publish(input: PublishEvent): GatewayEvent {
    const event: GatewayEvent = {
      protocol: "gateway.v1",
      eventId: randomUUID(),
      sequence: ++this.#sequence,
      occurredAt: new Date().toISOString(),
      kind: input.kind,
      payload: input.payload ?? {},
      resyncRequired: input.resyncRequired ?? false,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    };
    this.#events.push(event);
    if (this.#events.length > this.#capacity) {
      this.#events.splice(0, this.#events.length - this.#capacity);
    }
    this.emit("event", event);
    return event;
  }

  after(sequence: number): { events: GatewayEvent[]; resyncRequired: boolean } {
    if (sequence > this.#sequence) {
      return { events: [], resyncRequired: true };
    }
    if (this.#events.length === 0) {
      return { events: [], resyncRequired: false };
    }
    const oldest = this.#events[0]!.sequence;
    if (sequence > 0 && sequence < oldest - 1) {
      return { events: [], resyncRequired: true };
    }
    return {
      events: this.#events.filter((event) => event.sequence > sequence),
      resyncRequired: false,
    };
  }

  recentTerminalNotifications(maxAgeMs = 5 * 60_000, maxItems = 20): GatewayEvent[] {
    const cutoff = Date.now() - maxAgeMs;
    const recent: GatewayEvent[] = [];
    for (let i = this.#events.length - 1; i >= 0 && recent.length < maxItems; i -= 1) {
      const event = this.#events[i]!;
      const ts = Date.parse(event.occurredAt);
      if (Number.isFinite(ts) && ts < cutoff) break;
      if (TERMINAL_NOTIFICATION_KINDS.has(event.kind)) {
        recent.push(event);
      }
    }
    return recent.reverse();
  }
}

