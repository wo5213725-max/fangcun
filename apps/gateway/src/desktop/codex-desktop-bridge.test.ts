import assert from "node:assert/strict";
import test from "node:test";
import { CodexDesktopBridge, type DesktopPipeTransport } from "./codex-desktop-bridge.js";

class FakePipeTransport implements DesktopPipeTransport {
  readonly calls: Array<{ pipeName: string; request: Record<string, unknown>; timeoutMs?: number }> = [];

  constructor(
    private readonly pipes: string[],
    private readonly handler: (pipeName: string, request: Record<string, unknown>) => unknown,
  ) {}

  async listPipeNames(): Promise<string[]> {
    return this.pipes;
  }

  async request(pipeName: string, request: Record<string, unknown>, _timeoutMs?: number): Promise<unknown> {
    if (request.method === "tools/call") {
      assert.equal((request.params as Record<string, unknown>).callerSource, "codex",
        "Desktop 26.924 requires the caller source on every tool invocation");
    }
    this.calls.push({ pipeName, request, ...(_timeoutMs === undefined ? {} : { timeoutMs: _timeoutMs }) });
    return this.handler(pipeName, request);
  }
}

test("live activity reads the owning Desktop snapshot without resuming the task", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], (_pipe, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "wait_threads" }] };
    const params = request.params as Record<string, unknown>;
    if (params.tool === "list_threads") return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({
      threads: [{ id: "other-task", kind: "codex", hostId: "local", status: "idle" }],
    }) }] };
    assert.equal(params.tool, "wait_threads");
    assert.equal(params.threadId, "other-task");
    assert.deepEqual(params.arguments, { targets: [{ threadId: "old-task", hostId: "local" }], timeoutMs: 0 });
    return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ polls: [{
      thread: { id: "old-task", hostId: "local", status: { type: "notLoaded" } },
      latestTurn: { id: "abandoned-turn", status: "interrupted" },
    }] }) }] };
  });
  const bridge = new CodexDesktopBridge(transport);
  const snapshots = await Promise.all([bridge.readThreadActivity("old-task"), bridge.readThreadActivity("old-task")]);
  assert.deepEqual(snapshots[0], { status: "notLoaded", turnId: "abandoned-turn", turnStatus: "interrupted" });
  assert.deepEqual(snapshots[1], snapshots[0]);
  assert.equal(transport.calls.length, 3);
});

test("unreachable Desktop and failed snapshots never imply a running task", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], () => { throw new Error("offline"); });
  assert.equal(await new CodexDesktopBridge(transport).readThreadActivity("old-task"), null);
});

test("current app-tools endpoint takes priority for status, creation, sends, replies and archiving", async () => {
  const appPipe = "\\\\.\\pipe\\codex-app-tools-current";
  const transport = new FakePipeTransport(["codex-browser-use-browser-only", "unrelated", appPipe], (pipe, request) => {
    assert.equal(pipe, appPipe, "current Desktop app tools must not be probed on browser-only endpoints");
    if (request.method === "tools/list") return { tools: ["wait_threads", "create_thread", "send_message_to_thread", "set_thread_archived"].map(name => ({ namespace: "codex_app", name })) };
    const params = request.params as Record<string, unknown>;
    const result = params.tool === "list_threads" ? { threads: [{ id: "other-task", kind: "codex", hostId: "local", status: "idle" }] }
      : params.tool === "wait_threads" ? { polls: [{ thread: { id: "target", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "last-turn", status: "completed" } }] }
        : params.tool === "create_thread" ? { threadId: "created" } : {};
    return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] };
  });
  const bridge = new CodexDesktopBridge(transport);
  assert.deepEqual(await bridge.readThreadActivity("target"), { status: "idle", turnId: "last-turn", turnStatus: "completed" });
  assert.deepEqual(await bridge.createThread({ prompt: "create", sourceThreadIds: ["source"] }), { threadId: "created", pipeName: appPipe });
  assert.equal(await bridge.sendThreadMessage({ threadId: "target", prompt: "follow up" }), true);
  assert.equal(await bridge.sendAsyncUserInputReply({ threadId: "target", prompt: "answer" }), true);
  assert.equal(await bridge.setThreadArchived("target", true), true);
  assert.ok(transport.calls.every(call => call.pipeName === appPipe));
});

test("read-only app-tools probe failure can fall back to a compatible legacy endpoint", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-legacy", "codex-app-tools-closing"], (pipe, request) => {
    if (pipe === "codex-app-tools-closing") throw new Error("pipe closed");
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "send_message_to_thread" }] };
    return { success: true, contentItems: [] };
  });
  assert.equal(await new CodexDesktopBridge(transport).sendThreadMessage({ threadId: "target", prompt: "follow up" }), true);
  assert.deepEqual(transport.calls.map(call => `${call.pipeName}:${call.request.method}`), [
    "codex-app-tools-closing:tools/list", "codex-browser-use-legacy:tools/list", "codex-browser-use-legacy:tools/call",
  ]);
});

test("current Desktop activity uses its authoritative read_thread snapshot without a watcher context", async () => {
  const transport = new FakePipeTransport(["codex-app-tools-current"], (_pipe, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "read_thread" }] };
    const params = request.params as Record<string, unknown>;
    assert.equal(params.tool, "read_thread");
    assert.deepEqual(params.arguments, { threadId: "target", turnLimit: 1, includeOutputs: false });
    return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({
      thread: { id: "target", hostId: "local", status: { type: "idle" } },
      turns: [{ id: "latest", status: "interrupted" }, { id: "older", status: "completed" }],
    }) }] };
  });
  assert.deepEqual(await new CodexDesktopBridge(transport).readThreadActivity("target"), { status: "idle", turnId: "latest", turnStatus: "interrupted" });
  assert.deepEqual(transport.calls.map(call => call.request.method), ["tools/list", "tools/call"]);
});

test("a lost app-tools write response never retries another current or legacy endpoint", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-legacy", "codex-app-tools-first", "codex-app-tools-second"], (_pipe, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "send_message_to_thread" }] };
    throw new Error("response lost after send");
  });
  await assert.rejects(new CodexDesktopBridge(transport).sendThreadMessage({ threadId: "target", prompt: "follow up" }), { code: "COMMAND_OUTCOME_UNKNOWN" });
  assert.deepEqual(transport.calls.map(call => `${call.pipeName}:${call.request.method}`), ["codex-app-tools-first:tools/list", "codex-app-tools-first:tools/call"]);
});

test("creates through a Desktop pipe after retrying another recent Relay thread context", async () => {
  const transport = new FakePipeTransport(["unrelated", "codex-browser-use-live"], (_pipeName, request) => {
    if (request.method === "tools/list") {
      return { tools: [{ namespace: "codex_app", name: "create_thread" }] };
    }
    assert.equal(request.method, "tools/call");
    const params = request.params as Record<string, unknown>;
    if (params.threadId === "stale-context") return { success: false, contentItems: [] };
    return { success: true, contentItems: [{ type: "inputText", text: '{"threadId":"desktop-created"}' }] };
  });

  const bridge = new CodexDesktopBridge(transport);
  const result = await bridge.createThread({
    prompt: "Start this in the official Desktop",
    projectId: "project-1",
    model: "gpt-5.6-sol",
    sourceThreadIds: ["stale-context", "live-context"],
  });

  assert.deepEqual(result, { threadId: "desktop-created", pipeName: "codex-browser-use-live" });
  assert.deepEqual(transport.calls.map((call) => call.request.method), ["tools/list", "tools/call", "tools/call"]);
  const callParams = transport.calls[1]!.request.params as Record<string, unknown>;
  assert.deepEqual(callParams.arguments, {
    prompt: "Start this in the official Desktop",
    target: { type: "project", projectId: "project-1", environment: { type: "local" } },
    model: "gpt-5.6-sol",
  });
  assert.equal(callParams.namespace, "codex_app");
  assert.equal(callParams.tool, "create_thread");
  assert.equal(callParams.threadId, "stale-context");
  assert.equal(typeof callParams.callId, "string");
  assert.equal(typeof callParams.turnId, "string");
  assert.equal(transport.calls[1]?.timeoutMs, 60_000);
});

test("uses the Desktop default model when no model was selected", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], (_pipeName, request) => {
    if (request.method === "tools/list") {
      return { tools: [{ namespace: "codex_app", name: "create_thread" }] };
    }
    return { success: true, contentItems: [{ type: "inputText", text: '{"threadId":"desktop-default"}' }] };
  });

  const result = await new CodexDesktopBridge(transport).createThread({
    prompt: "Use the Desktop default",
    sourceThreadIds: ["live-context"],
  });

  assert.deepEqual(result, { threadId: "desktop-default", pipeName: "codex-browser-use-live" });
  const call = transport.calls.find((entry) => entry.request.method === "tools/call");
  const params = call?.request.params as Record<string, unknown>;
  assert.deepEqual(params.arguments, {
    prompt: "Use the Desktop default",
    target: { type: "projectless" },
  });
});

test("does not retry or fall back after a Desktop create response is lost", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-first", "codex-browser-use-second"], (pipeName, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "create_thread" }] };
    if (pipeName === "codex-browser-use-first") throw new Error("response lost after create");
    return { success: true, contentItems: [{ type: "inputText", text: '{"threadId":"duplicate"}' }] };
  });

  await assert.rejects(
    new CodexDesktopBridge(transport).createThread({ prompt: "new task", sourceThreadIds: ["live-context"] }),
    (error: unknown) => (error as { code?: string }).code === "COMMAND_OUTCOME_UNKNOWN",
  );
  assert.deepEqual(transport.calls.map((call) => `${call.pipeName}:${call.request.method}`), [
    "codex-browser-use-first:tools/list",
    "codex-browser-use-first:tools/call",
  ]);
});

test("does not fall back when Desktop is available but has no loaded source context", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], (_pipeName, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "create_thread" }] };
    return { success: false, contentItems: [] };
  });

  await assert.rejects(
    new CodexDesktopBridge(transport).createThread({ prompt: "new task", sourceThreadIds: ["unloaded-context"] }),
    (error: unknown) => (error as { code?: string }).code === "DESKTOP_SOURCE_CONTEXT_UNAVAILABLE",
  );
  assert.deepEqual(transport.calls.map((call) => call.request.method), ["tools/list", "tools/call"]);
});

test("sends a native async-question reply through the official Desktop tool surface", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], (_pipeName, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "send_message_to_thread" }] };
    assert.equal(request.method, "tools/call");
    return { success: true, contentItems: [] };
  });
  const bridge = new CodexDesktopBridge(transport);
  const sent = await bridge.sendAsyncUserInputReply({
    threadId: "desktop-thread",
    prompt: "<send_user_message_question_reply>\n[]\n</send_user_message_question_reply>",
  });
  assert.equal(sent, true);
  assert.deepEqual(transport.calls.map((call) => call.request.method), ["tools/list", "tools/call"]);
  const params = transport.calls[1]!.request.params as Record<string, unknown>;
  assert.deepEqual(params.arguments, {
    threadId: "desktop-thread",
    prompt: "<send_user_message_question_reply>\n[]\n</send_user_message_question_reply>",
  });
  assert.equal(params.namespace, "codex_app");
  assert.equal(params.tool, "send_message_to_thread");
  assert.equal(params.threadId, "desktop-thread");
});

test("passes model and thinking through the Desktop message tool", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], (_pipeName, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "send_message_to_thread" }] };
    return { success: true, contentItems: [] };
  });

  const sent = await new CodexDesktopBridge(transport).sendThreadMessage({
    threadId: "desktop-thread",
    prompt: "continue",
    model: "gpt-5.6-sol",
    thinking: "xhigh",
  });

  assert.equal(sent, true);
  const params = transport.calls[1]!.request.params as Record<string, unknown>;
  assert.deepEqual(params.arguments, {
    threadId: "desktop-thread",
    prompt: "continue",
    model: "gpt-5.6-sol",
    thinking: "xhigh",
  });
  assert.equal(transport.calls[1]?.timeoutMs, 60_000);
});

test("changes archive state through the official Desktop tool with an explicit value", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], (_pipeName, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "set_thread_archived" }] };
    return { success: true, contentItems: [] };
  });
  const bridge = new CodexDesktopBridge(transport);
  assert.equal(await bridge.setThreadArchived("desktop-thread", true), true);
  assert.equal(await bridge.setThreadArchived("desktop-thread", false), true);
  const calls = transport.calls.filter((call) => call.request.method === "tools/call");
  assert.deepEqual(calls.map((call) => (call.request.params as Record<string, unknown>).arguments), [
    { threadId: "desktop-thread", archived: true, source: "codex", hostId: "local" },
    { threadId: "desktop-thread", archived: false, source: "codex", hostId: "local" },
  ]);
  assert.ok(calls.every((call) => (call.request.params as Record<string, unknown>).tool === "set_thread_archived"));
  assert.ok(calls.every((call) => call.timeoutMs === 60_000));
});

test("an explicit Desktop archive refusal is known non-delivery", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-live"], (_pipeName, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "set_thread_archived" }] };
    return { success: false, contentItems: [] };
  });
  assert.equal(await new CodexDesktopBridge(transport).setThreadArchived("desktop-thread", true), false);
  assert.deepEqual(transport.calls.map((call) => call.request.method), ["tools/list", "tools/call"]);
});

test("does not retry archive after the selected Desktop pipe loses its response", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-first", "codex-browser-use-second"], (pipeName, request) => {
    if (request.method === "tools/list") return { tools: [{ namespace: "codex_app", name: "set_thread_archived" }] };
    if (pipeName === "codex-browser-use-first") throw new Error("response lost after archive");
    return { success: true, contentItems: [] };
  });
  await assert.rejects(
    new CodexDesktopBridge(transport).setThreadArchived("desktop-thread", true),
    (error: unknown) => (error as { code?: string }).code === "COMMAND_OUTCOME_UNKNOWN",
  );
  assert.deepEqual(transport.calls.map((call) => `${call.pipeName}:${call.request.method}`), [
    "codex-browser-use-first:tools/list",
    "codex-browser-use-first:tools/call",
  ]);
});

test("does not retry an async reply after its selected Desktop pipe loses the response", async () => {
  const transport = new FakePipeTransport([
    "codex-browser-use-first",
    "codex-browser-use-second",
  ], (pipeName, request) => {
    if (request.method === "tools/list") {
      return { tools: [{ namespace: "codex_app", name: "send_message_to_thread" }] };
    }
    if (pipeName === "codex-browser-use-first") throw new Error("response lost after send");
    return { success: true, contentItems: [] };
  });

  await assert.rejects(
    new CodexDesktopBridge(transport).sendAsyncUserInputReply({ threadId: "desktop-thread", prompt: "reply" }),
    (error: unknown) => (error as { code?: string }).code === "COMMAND_OUTCOME_UNKNOWN",
  );
  assert.deepEqual(transport.calls.map((call) => `${call.pipeName}:${call.request.method}`), [
    "codex-browser-use-first:tools/list",
    "codex-browser-use-first:tools/call",
  ]);
});

test("reports unavailable when no compatible Desktop pipe can be probed", async () => {
  const transport = new FakePipeTransport(["codex-browser-use-old"], () => ({ tools: [] }));
  const result = await new CodexDesktopBridge(transport).createThread({
    prompt: "new task",
    sourceThreadIds: ["relay-thread"],
  });
  assert.equal(result, null);
  assert.deepEqual(transport.calls.map((call) => call.request.method), ["tools/list"]);
});

test("protocol rejection is definitive and never retried or wrapped as unknown", async () => {
  const rejection = Object.assign(new Error("Invalid app tool request"), {
    code: "DESKTOP_PROTOCOL_INCOMPATIBLE", statusCode: 503,
  });
  const transport = new FakePipeTransport(["codex-browser-use-first", "codex-browser-use-second"], (_pipe, request) => {
    if (request.method === "tools/list") return { tools: [
      { namespace: "codex_app", name: "send_message_to_thread" },
      { namespace: "codex_app", name: "create_thread" },
    ] };
    throw rejection;
  });
  const bridge = new CodexDesktopBridge(transport);
  await assert.rejects(bridge.sendThreadMessage({ threadId: "target", prompt: "hello" }), error => error === rejection);
  await assert.rejects(bridge.createThread({ prompt: "hello", sourceThreadIds: ["source"] }), error => error === rejection);
  assert.equal(transport.calls.filter(call => call.request.method === "tools/call").length, 2);
});

test("malformed Desktop write acknowledgements remain unknown rather than enabling a duplicate", async () => {
  for (const result of [null, {}, { accepted: true }]) {
    const transport = new FakePipeTransport(["codex-browser-use-first"], (_pipe, request) => {
      if (request.method === "tools/list") return { tools: [
        { namespace: "codex_app", name: "send_message_to_thread" },
        { namespace: "codex_app", name: "create_thread" },
      ] };
      return result;
    });
    const bridge = new CodexDesktopBridge(transport);
    for (const action of [() => bridge.sendThreadMessage({ threadId: "target", prompt: "hello" }),
      () => bridge.createThread({ prompt: "hello", sourceThreadIds: ["source"] })]) {
      await assert.rejects(action, error => (error as { code?: string }).code === "COMMAND_OUTCOME_UNKNOWN");
    }
  }
});
