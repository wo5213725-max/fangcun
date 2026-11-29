import type { RpcNotification } from "../app-server/json-rpc-peer.js";
import type { GatewayEventKind, JsonObject } from "../types.js";

export interface MappedCodexEvent {
  kind: GatewayEventKind;
  payload: JsonObject;
  threadId?: string;
  turnId?: string;
}

const METHOD_TO_KIND: Readonly<Record<string, GatewayEventKind>> = {
  "thread/started": "thread.snapshot",
  "thread/status/changed": "thread.state.changed",
  "thread/name/updated": "thread.snapshot",
  "thread/archived": "thread.state.changed",
  "thread/unarchived": "thread.state.changed",
  "turn/started": "turn.started",
  "turn/completed": "turn.completed",
  // Codex emits this only for a terminal turn failure. Warnings stay warnings
  // so the desktop does not claim every warning is a failed task.
  "turn/failed": "turn.failed",
  "item/agentMessage/delta": "message.delta",
  "item/completed": "message.completed",
  "turn/plan/updated": "plan.updated",
  "turn/diff/updated": "diff.updated",
  "item/commandExecution/outputDelta": "tool.progress",
  "item/fileChange/outputDelta": "tool.progress",
  "item/fileChange/patchUpdated": "diff.updated",
  "item/mcpToolCall/progress": "tool.progress",
  "thread/tokenUsage/updated": "usage.updated",
  "account/rateLimits/updated": "usage.updated",
  warning: "warning",
  error: "warning",
  configWarning: "warning",
  deprecationNotice: "warning",
};

export function mapCodexNotification(notification: RpcNotification): MappedCodexEvent | null {
  if (notification.method === "item/started" && itemType(notification.params) === "reasoning") {
    return mapped("reasoning.started", notification.params);
  }
  if (notification.method === "item/completed" && itemType(notification.params) === "reasoning") {
    return mapped("reasoning.completed", notification.params);
  }
  const kind = METHOD_TO_KIND[notification.method];
  if (kind === undefined) {
    if (notification.method === "item/started") {
      return mapped("tool.started", notification.params);
    }
    return null;
  }
  return mapped(kind, notification.params);
}

function itemType(value: unknown): string | null {
  if (!isObject(value) || !isObject(value.item) || typeof value.item.type !== "string") return null;
  return value.item.type.toLowerCase();
}

function mapped(kind: GatewayEventKind, params: unknown): MappedCodexEvent {
  const payload = isObject(params) ? params : { value: params };
  const threadId = findString(payload, "threadId");
  const turnId = findString(payload, "turnId");
  return {
    kind,
    payload,
    ...(threadId === null ? {} : { threadId }),
    ...(turnId === null ? {} : { turnId }),
  };
}

function findString(value: unknown, key: string, depth = 0): string | null {
  if (!isObject(value) || depth > 3) {
    return null;
  }
  if (typeof value[key] === "string") {
    return value[key];
  }
  for (const nested of Object.values(value)) {
    const found = findString(nested, key, depth + 1);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
