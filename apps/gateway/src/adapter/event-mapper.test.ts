import assert from "node:assert/strict";
import test from "node:test";
import { mapCodexNotification } from "./event-mapper.js";

test("maps only the terminal turn failure notification to turn.failed", () => {
  assert.equal(mapCodexNotification({ method: "turn/failed", params: { threadId: "thread", turnId: "turn" } })?.kind, "turn.failed");
  assert.equal(mapCodexNotification({ method: "error", params: { threadId: "thread", turnId: "turn" } })?.kind, "warning");
});

test("maps both thread context and account limit updates to usage.updated", () => {
  assert.deepEqual(mapCodexNotification({ method: "thread/tokenUsage/updated", params: { threadId: "thread", turnId: "turn" } }), {
    kind: "usage.updated",
    payload: { threadId: "thread", turnId: "turn" },
    threadId: "thread",
    turnId: "turn",
  });
  assert.deepEqual(mapCodexNotification({ method: "account/rateLimits/updated", params: { rateLimits: { planType: "pro" } } }), {
    kind: "usage.updated",
    payload: { rateLimits: { planType: "pro" } },
  });
});

test("keeps reasoning lifecycle distinct from tool activity", () => {
  const params = { threadId: "thread", turnId: "turn", startedAtMs: 1_000, item: { id: "reason", type: "reasoning" } };
  assert.equal(mapCodexNotification({ method: "item/started", params })?.kind, "reasoning.started");
  assert.equal(mapCodexNotification({ method: "item/completed", params })?.kind, "reasoning.completed");
  assert.equal(mapCodexNotification({ method: "item/started", params: { ...params, item: { id: "tool", type: "commandExecution" } } })?.kind, "tool.started");
});
