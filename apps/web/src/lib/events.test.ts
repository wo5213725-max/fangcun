import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { androidNotificationFor, desktopNotificationFor, needsPairingRecovery, refreshPlanFor, backendConnection, refreshThreadLists, refreshThreadDetails } from "./events";

test("repeated background polls preserve a slow list response instead of restarting it", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let reads = 0;
  let finish!: (rows: string[]) => void;
  const response = new Promise<string[]>((resolve) => { finish = resolve; });
  const observer = new QueryObserver(client, {
    queryKey: ["threads", false, ""],
    initialData: ["previous"],
    staleTime: Infinity,
    queryFn: () => { reads += 1; return response; },
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    const first = refreshThreadLists(client);
    const second = refreshThreadLists(client);
    const third = refreshThreadLists(client);
    assert.equal(reads, 1);
    assert.deepEqual(observer.getCurrentResult().data, ["previous"]);
    finish(["updated"]);
    await Promise.all([first, second, third]);
    assert.deepEqual(observer.getCurrentResult().data, ["updated"]);
    assert.equal(observer.getCurrentResult().isFetching, false);
  } finally {
    finish([]);
    unsubscribe();
    client.clear();
  }
});

test("streaming events preserve a slow open-thread read", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let reads = 0;
  let finish!: (value: string) => void;
  const response = new Promise<string>((resolve) => { finish = resolve; });
  const observer = new QueryObserver(client, {
    queryKey: ["thread", "sample"],
    initialData: "previous",
    staleTime: Infinity,
    queryFn: () => { reads += 1; return response; },
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    const poll = refreshThreadDetails(client);
    const event = refreshThreadDetails(client, "sample");
    assert.equal(reads, 1);
    finish("latest history");
    await Promise.all([poll, event]);
    assert.equal(observer.getCurrentResult().data, "latest history");
  } finally {
    finish("");
    unsubscribe();
    client.clear();
  }
});

test("a connected socket is not a ready Codex backend", () => {
  assert.equal(backendConnection("live", "error"), "offline");
  assert.equal(backendConnection("live", "codex-starting"), "reconnecting");
  assert.equal(backendConnection("live", "ready"), "live");
  assert.equal(backendConnection("offline", "ready"), "offline");
});

test("recovers a paired phone whose browser security token was lost", () => {
  assert.equal(needsPairingRecovery(false, null), true);
  assert.equal(needsPairingRecovery(false, "csrf-token"), false);
  assert.equal(needsPairingRecovery(true, null), false);
});

test("maps only reliable Gateway event kinds to desktop notifications", () => {
  assert.deepEqual(desktopNotificationFor({ protocol: "gateway.v1", kind: "turn.completed", threadId: "thread", turnId: "turn", resyncRequired: false }), { event: "turn_completed", threadId: "thread", turnId: "turn" });
  assert.deepEqual(desktopNotificationFor({ protocol: "gateway.v1", kind: "user_input.requested", threadId: "thread", turnId: "turn", resyncRequired: false }), { event: "user_input_requested", threadId: "thread", turnId: "turn" });
  assert.equal(desktopNotificationFor({ protocol: "gateway.v1", kind: "warning", threadId: "thread", turnId: "turn", resyncRequired: false }), null);
  assert.equal(desktopNotificationFor({ protocol: "gateway.v1", kind: "turn.failed", threadId: "thread", resyncRequired: false }), null);
  assert.equal(desktopNotificationFor({ protocol: "gateway.v1", kind: "turn.completed", threadId: "thread", turnId: "turn", replayed: true, resyncRequired: false }), null);
});

test("Android notifies a successful live or replayed completion", () => {
  const base = { protocol: "gateway.v1" as const, kind: "turn.completed" as const, threadId: "thread", turnId: "turn", resyncRequired: false };
  assert.deepEqual(androidNotificationFor({ ...base, payload: { turn: { status: "completed" } } }), { event: "turn_completed", threadId: "thread", turnId: "turn" });
  assert.equal(androidNotificationFor({ ...base, payload: { turn: { status: "interrupted" } } }), null);
  assert.equal(androidNotificationFor({ ...base, payload: { turn: { status: "failed" } } }), null);
  assert.deepEqual(androidNotificationFor({ ...base, payload: { turn: { status: "completed" } }, replayed: true }), { event: "turn_completed", threadId: "thread", turnId: "turn" });
});

test("refreshes only the data affected by each Gateway event", () => {
  assert.deepEqual(refreshPlanFor({ kind: "host.state.changed" }), { health: true, threads: true });
  assert.deepEqual(refreshPlanFor({ kind: "thread.snapshot", threadId: "thread" }), { threads: true, threadId: "thread" });
  assert.deepEqual(refreshPlanFor({ kind: "turn.completed", threadId: "thread" }), { threads: true, threadId: "thread" });
  assert.deepEqual(refreshPlanFor({ kind: "approval.requested", threadId: "thread" }), { pending: true, threadId: "thread" });
  assert.deepEqual(refreshPlanFor({ kind: "user_input.resolved", threadId: "thread" }), { pending: true, threadId: "thread" });
  assert.deepEqual(refreshPlanFor({ kind: "message.delta", threadId: "thread" }), { threadId: "thread", trailing: true });
  assert.deepEqual(refreshPlanFor({ kind: "tool.progress", threadId: "thread" }), { threadId: "thread", trailing: true });
  assert.deepEqual(refreshPlanFor({ kind: "usage.updated", threadId: "thread" }), { usage: true, threadId: "thread", trailing: true });
  assert.deepEqual(refreshPlanFor({ kind: "usage.updated" }), { usage: true });
  assert.equal(refreshPlanFor({ kind: "message.delta" }), null);
  assert.equal(refreshPlanFor({ kind: "warning", threadId: "thread" }), null);
});
