import assert from "node:assert/strict";
import test from "node:test";
import {
  dshProcessPreview,
  dshSessionTitle,
  dshTodosOf,
  dshTokenUsageOf,
  groupDshTimeline,
  isDshRunning,
  parseDshMessages,
} from "./dsh";

test("parseDshMessages reconstructs user messages, streaming deltas, and tool results", () => {
  const events = [
    { seq: 1, event: { type: "turn/start", time: 1000 } },
    { seq: 2, event: { type: "user/message", data: { message: { source: { kind: "user" }, content: [{ type: "text", text: "检查素材清单" }] } } } },
    { seq: 3, event: { type: "assistant/chunk", data: { turn: 1, step: 0, chunk: { type: "reasoning-delta", index: 0, text: "先读取配置" } } } },
    { seq: 4, event: { type: "assistant/chunk", data: { turn: 1, step: 0, chunk: { type: "reasoning-delta", index: 0, delta: "并核对目录" } } } },
    { seq: 5, event: { type: "tool/call", data: { turn: 1, step: 0, callId: "c1", name: "read_file", arguments: '{"path":"a.json"}' } } },
    { seq: 6, event: { type: "tool/result", data: { turn: 1, step: 0, message: { content: [{ type: "tool-result", toolCallId: "c1", content: [{ type: "text", text: "ok" }] }] } } } },
    { seq: 7, event: { type: "assistant/message", data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "核对完毕，没有缺口。" }] } } } },
    { seq: 8, event: { type: "turn/end", time: 2000 } },
  ];

  const messages = parseDshMessages(events);
  assert.equal(messages.length, 3);
  assert.equal(messages[0]?.role, "user");
  assert.equal(messages[1]?.blocks[0]?.kind, "reasoning");
  if (messages[1]?.blocks[0]?.kind === "reasoning") {
    assert.equal(messages[1].blocks[0].text, "先读取配置并核对目录");
  }
  assert.equal(messages[1]?.blocks[1]?.kind, "tool");
  if (messages[1]?.blocks[1]?.kind === "tool") {
    assert.equal(messages[1].blocks[1].status, "done");
    assert.equal(messages[1].blocks[1].result, "ok");
  }

  const segments = groupDshTimeline(messages);
  assert.deepEqual(segments.map((s) => s.kind), ["user", "process", "text"]);
  const proc = segments[1];
  assert.equal(proc?.kind, "process");
  if (proc?.kind === "process") {
    const preview = dshProcessPreview(proc.blocks, false);
    assert.equal(preview.length, 2);
    assert.equal(preview[0]?.label, "先读取配置并核对目录");
    assert.equal(preview[1]?.label, "read_file");
  }
  assert.equal(isDshRunning(events).running, false);
});

test("extracts DSH title, todos, and tokenUsage safely from projections", () => {
  const projections = {
    values: {
      title: "镜头复查",
      todos: [
        { content: "核对第一幕", status: "completed" },
        { content: "补齐缺失图", status: "in_progress" },
        { content: "无效项", status: "unknown" },
      ],
      tokenUsage: { uncachedInputTokens: 1200, outputTokens: 340, cacheReadTokens: 8900, cacheWriteTokens: 0 },
    },
  };
  assert.equal(dshSessionTitle({ sessionId: "s1", updatedAt: 1, running: false, blank: false, projections }), "镜头复查");
  assert.equal(dshTodosOf(projections).length, 2);
  assert.deepEqual(dshTokenUsageOf(projections), {
    uncachedInputTokens: 1200,
    outputTokens: 340,
    cacheReadTokens: 8900,
    cacheWriteTokens: 0,
  });
});
