import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { ReasoningActivityTracker } from "./reasoning-activity.js";

test("tracks an active reasoning item from official lifecycle timestamps", () => {
  const source = new EventEmitter();
  const tracker = new ReasoningActivityTracker(source);
  source.emit("notification", { method: "item/started", params: { threadId: "thread", turnId: "turn", startedAtMs: 1_788_510_001_000, item: { id: "reason", type: "reasoning" } } });
  assert.deepEqual(tracker.get("thread"), { threadId: "thread", turnId: "turn", itemId: "reason", startedAtMs: 1_788_510_001_000 });
  source.emit("notification", { method: "item/completed", params: { threadId: "thread", turnId: "turn", completedAtMs: 1_788_510_002_500, item: { id: "reason", type: "reasoning" } } });
  assert.equal(tracker.get("thread"), null);
});

test("clears active reasoning when the app-server disconnects", () => {
  const source = new EventEmitter();
  const tracker = new ReasoningActivityTracker(source);
  source.emit("notification", { method: "item/started", params: { threadId: "thread", turnId: "turn", startedAtMs: 1_788_510_001_000, item: { id: "reason", type: "reasoning" } } });
  source.emit("state", { state: "reconnecting" });
  assert.equal(tracker.get("thread"), null);
});

test("keeps an active reasoning item through unrelated lifecycle notifications", () => {
  const source = new EventEmitter();
  const tracker = new ReasoningActivityTracker(source);
  const active = { threadId: "thread", turnId: "turn-live", startedAtMs: 1_788_510_001_000, item: { id: "reason-live", type: "reasoning" } };
  source.emit("notification", { method: "item/started", params: active });

  source.emit("notification", { method: "item/completed", params: { ...active, turnId: "turn-old", item: { id: "reason-live", type: "reasoning" }, completedAtMs: 1_788_510_002_000 } });
  source.emit("notification", { method: "item/completed", params: { ...active, item: { id: "command", type: "commandExecution" }, completedAtMs: 1_788_510_002_000 } });
  source.emit("notification", { method: "turn/completed", params: { threadId: "thread", turnId: "turn-old" } });
  assert.deepEqual(tracker.get("thread"), { threadId: "thread", turnId: "turn-live", itemId: "reason-live", startedAtMs: 1_788_510_001_000 });

  source.emit("notification", { method: "turn/completed", params: { threadId: "thread", turn: { id: "turn-live", status: "completed" } } });
  assert.equal(tracker.get("thread"), null);
});

test("does not treat a non-epoch number as a live reasoning start", () => {
  const source = new EventEmitter();
  const tracker = new ReasoningActivityTracker(source);
  source.emit("notification", { method: "item/started", params: { threadId: "thread", turnId: "turn", startedAtMs: 1_000, item: { id: "reason", type: "reasoning" } } });
  assert.equal(tracker.get("thread"), null);
});
