import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { NotificationHub, registerNotificationRoutes, type RelayNotification } from "./notification-hub.js";

test("Antigravity baseline does not emit notifications, transitions emit completed and action_required while filtering subagents", () => {
  const hub = new NotificationHub("inst-1", { completedDebounceMs: 0, actionDebounceMs: 0 });
  const baseline = hub.observeAntigravitySnapshot([
    { id: "conv-1", title: "剧本分镜整理", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 10, waitingCount: 0, isSubagent: false },
    { id: "conv-2", title: "安卓推送修复", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5, waitingCount: 0, isSubagent: false },
    { id: "sub-1", title: "子代理任务", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2, waitingCount: 0, isSubagent: true, parentId: "conv-2" },
  ], true);
  assert.equal(baseline.length, 0);
  assert.equal(hub.head, 0);

  const waiting = hub.observeAntigravitySnapshot([
    { id: "conv-2", title: "安卓推送修复", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 6, waitingCount: 1, isSubagent: false },
    { id: "sub-1", title: "子代理任务", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3, waitingCount: 0, isSubagent: true, parentId: "conv-2" },
  ]);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]!.source, "antigravity");
  assert.equal(waiting[0]!.kind, "action_required");
  assert.equal(waiting[0]!.route, "/antigravity/conv-2");
  assert.match(waiting[0]!.body, /安卓推送修复/);

  const resumed = hub.observeAntigravitySnapshot([
    { id: "conv-2", title: "安卓推送修复", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 7, waitingCount: 0, isSubagent: false },
  ]);
  assert.equal(resumed.length, 0);

  const completed = hub.observeAntigravitySnapshot([
    { id: "conv-2", title: "安卓推送修复", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 8, waitingCount: 0, isSubagent: false },
  ]);
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.kind, "completed");
  assert.equal(completed[0]!.title, "反重力已全部完成");
  assert.equal(completed[0]!.route, "/antigravity/conv-2");

  // Duplicate snapshot with same stepCount should not emit again.
  const duplicate = hub.observeAntigravitySnapshot([
    { id: "conv-2", title: "安卓推送修复", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 8, waitingCount: 0, isSubagent: false },
  ]);
  assert.equal(duplicate.length, 0);
  hub.close();
});

test("Debouncing suppresses brief idle flickers, active-subagent pauses, queued work, and transient waiting states", async () => {
  let queued = false;
  const hub = new NotificationHub("inst-debounce", {
    completedDebounceMs: 60,
    actionDebounceMs: 30,
    isAntigravityQueued: () => queued,
  });
  const received: RelayNotification[] = [];
  hub.subscribe((item) => received.push(item));

  // Baseline: running parent
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 1, waitingCount: 0, isSubagent: false },
  ], true);

  // 1. Brief idle flicker followed by resume within debounce window -> suppressed.
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 2, waitingCount: 0, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 3, waitingCount: 0, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(received.length, 0);

  // 2. Transient waitingCount that clears before actionDebounceMs -> suppressed.
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 4, waitingCount: 1, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 10));
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5, waitingCount: 0, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, 0);

  // 3. Parent goes idle while subagent is still running -> suppressed until everything finishes.
  hub.observeAntigravitySnapshot([
    { id: "s1", title: "子代理", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 1, waitingCount: 0, isSubagent: true, parentId: "p1" },
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6, waitingCount: 0, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(received.length, 0);

  // 4. Subagent finishes, parent wakes up to write summary, then stays stably idle -> emits single completion.
  hub.observeAntigravitySnapshot([
    { id: "s1", title: "子代理", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 2, waitingCount: 0, isSubagent: true, parentId: "p1" },
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 7, waitingCount: 0, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  // Queued follow-up still blocks premature completion.
  queued = true;
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 8, waitingCount: 0, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(received.length, 0);

  // Queue drained, final turn finishes and stays stably idle -> fires exactly once.
  queued = false;
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 9, waitingCount: 0, isSubagent: false },
  ]);
  hub.observeAntigravitySnapshot([
    { id: "p1", title: "长任务", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 10, waitingCount: 0, isSubagent: false },
  ]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(received.length, 1);
  assert.equal(received[0]!.kind, "completed");
  assert.equal(received[0]!.sessionId, "p1");
  hub.close();
});

test("Codex events map completed, failed, and action_required with remembered thread title and debounce next-turn cancellation", async () => {
  const hub = new NotificationHub("inst-codex", { completedDebounceMs: 40, actionDebounceMs: 0 });
  const received: RelayNotification[] = [];
  hub.subscribe((item) => received.push(item));

  hub.observeCodexEvent({
    protocol: "gateway.v1",
    eventId: "e-0",
    sequence: 1,
    occurredAt: new Date().toISOString(),
    threadId: "thread-1",
    kind: "thread.snapshot",
    payload: { name: "修复登录状态" },
    resyncRequired: false,
  });

  // Turn 1 completes, but Turn 2 starts immediately -> Turn 1 completion is cancelled.
  hub.observeCodexEvent({
    protocol: "gateway.v1",
    eventId: "e-1",
    sequence: 2,
    occurredAt: new Date().toISOString(),
    threadId: "thread-1",
    turnId: "turn-1",
    kind: "turn.completed",
    payload: { turn: { status: "completed" } },
    resyncRequired: false,
  });
  hub.observeCodexEvent({
    protocol: "gateway.v1",
    eventId: "e-1b",
    sequence: 3,
    occurredAt: new Date().toISOString(),
    threadId: "thread-1",
    turnId: "turn-2",
    kind: "turn.started",
    payload: {},
    resyncRequired: false,
  });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(received.length, 0);

  // Turn 2 completes and stays quiet -> emits completed.
  hub.observeCodexEvent({
    protocol: "gateway.v1",
    eventId: "e-2",
    sequence: 4,
    occurredAt: new Date().toISOString(),
    threadId: "thread-1",
    turnId: "turn-2",
    kind: "turn.completed",
    payload: { turn: { status: "completed" } },
    resyncRequired: false,
  });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(received.length, 1);
  assert.equal(received[0]!.source, "codex");
  assert.equal(received[0]!.kind, "completed");
  assert.equal(received[0]!.route, "/threads/thread-1");
  assert.match(received[0]!.body, /修复登录状态/);

  const interrupted = hub.observeCodexEvent({
    protocol: "gateway.v1",
    eventId: "e-3",
    sequence: 5,
    occurredAt: new Date().toISOString(),
    threadId: "thread-1",
    turnId: "turn-3",
    kind: "turn.completed",
    payload: { turn: { status: "interrupted" } },
    resyncRequired: false,
  });
  assert.equal(interrupted, null);

  const failed = hub.observeCodexEvent({
    protocol: "gateway.v1",
    eventId: "e-4",
    sequence: 6,
    occurredAt: new Date().toISOString(),
    threadId: "thread-1",
    turnId: "turn-4",
    kind: "turn.failed",
    payload: { error: { message: "构建脚本报错" } },
    resyncRequired: false,
  });
  assert.ok(failed);
  assert.equal(failed.kind, "failed");
  assert.match(failed.body, /构建脚本报错/);

  const inputReq = hub.observeCodexEvent({
    protocol: "gateway.v1",
    eventId: "e-5",
    sequence: 7,
    occurredAt: new Date().toISOString(),
    threadId: "thread-1",
    turnId: "turn-5",
    kind: "user_input.requested",
    payload: { requestId: "req-99" },
    resyncRequired: false,
  });
  assert.ok(inputReq);
  assert.equal(inputReq.kind, "action_required");
  assert.equal(inputReq.id, "action_required:thread-1:req-99");
  hub.close();
});

test("DSH transitions emit action_required and completed without firing on baseline", () => {
  const hub = new NotificationHub("inst-dsh", { completedDebounceMs: 0, actionDebounceMs: 0 });
  assert.equal(
    hub.observeDshSessions([{ id: "s-1", title: "分镜打磨", running: true, pendingCount: 0 }], true).length,
    0,
  );
  const ask = hub.observeDshSessions([{ id: "s-1", title: "分镜打磨", running: true, pendingCount: 1 }]);
  assert.equal(ask.length, 1);
  assert.equal(ask[0]!.kind, "action_required");
  assert.equal(ask[0]!.route, "/dsh-workspace/s-1");

  const done = hub.observeDshSessions([{ id: "s-1", title: "分镜打磨", running: false, pendingCount: 0 }]);
  assert.equal(done.length, 1);
  assert.equal(done[0]!.kind, "completed");
  hub.close();
});

test("SSE stream replays missed events and delivers live notifications", async () => {
  const app = Fastify();
  const hub = new NotificationHub("inst-sse");
  registerNotificationRoutes(app, hub, () => () => true, { heartbeatMs: 60_000 });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    hub.publish({
      id: "pre-1",
      source: "antigravity",
      kind: "completed",
      sessionId: "c1",
      title: "反重力已全部完成",
      body: "提前完成的任务",
      route: "/antigravity/c1",
    });

    const controller = new AbortController();
    const response = await fetch(`${address}/api/v1/notifications/stream?after=0&instance=inst-sse`, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";

    const testRes = await fetch(`${address}/api/v1/notifications/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delayMs: 0, message: "实时送达验证" }),
    });
    assert.equal(testRes.status, 200);

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (!collected.includes("pre-1") || !collected.includes("实时送达验证"))) {
      const chunk = await reader.read();
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();

    assert.match(collected, /event: hello/);
    assert.match(collected, /"id":"pre-1"/);
    assert.match(collected, /实时送达验证/);

    const recentRes = await fetch(`${address}/api/v1/notifications/recent?after=0&instance=inst-sse`);
    assert.equal(recentRes.status, 200);
    const recentJson = (await recentRes.json()) as { data: { head: number; items: Array<{ id: string }> } };
    assert.equal(recentJson.data.head, 2);
    assert.equal(recentJson.data.items.length, 2);
  } finally {
    hub.close();
    await app.close();
  }
});
