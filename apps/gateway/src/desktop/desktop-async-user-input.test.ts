import assert from "node:assert/strict";
import test from "node:test";
import { DesktopAsyncUserInputBridge, desktopAsyncReplyText, type DesktopAsyncUserInputSource } from "./desktop-async-user-input.js";
import type { DesktopAsyncUserInputReplyBridge } from "./codex-desktop-bridge.js";

const threadId = "desktop-thread";
const questionText = "Which source should I use?";
const questionItemId = JSON.stringify(["request_user_input_async", "async-message", 0]);

class FakeSource implements DesktopAsyncUserInputSource {
  activeTurnId: string | null = "turn-question";
  readonly turns: Array<Record<string, unknown>> = [{
    id: "turn-question",
    status: "inProgress",
    items: [{
      id: "async-message",
      type: "agentMessage",
      delivery: "async",
      questions: [{ title: questionText, options: ["Use A", "Use B"] }],
    }],
  }];
  async listTurns(): Promise<{ data: unknown[] }> {
    return { data: [...this.turns].reverse() };
  }
  async readActiveTurnId(): Promise<string | null> {
    return this.activeTurnId;
  }
}

class FakeReplyBridge implements DesktopAsyncUserInputReplyBridge {
  readonly submitted: string[] = [];

  constructor(private readonly source: FakeSource, private readonly materialize = true) {}

  async sendAsyncUserInputReply(request: { threadId: string; prompt: string }): Promise<boolean> {
    assert.equal(request.threadId, threadId);
    const { prompt } = request;
    this.submitted.push(prompt);
    if (this.materialize) {
      this.source.turns.push({
        id: "turn-answer",
        items: [{
          id: "reply-message",
          type: "userMessage",
          content: [{ type: "text", text: prompt }],
        }],
      });
    }
    return true;
  }
}

test("projects Desktop async choices and submits the exact native reply envelope", async () => {
  const source = new FakeSource();
  const reply = new FakeReplyBridge(source);
  const bridge = new DesktopAsyncUserInputBridge(source, reply);
  const [pending] = await bridge.list(threadId);
  assert.ok(pending);
  assert.equal(pending.method, "desktop/asyncUserInput");
  assert.deepEqual(pending.safeSummary, {
    message: questionText,
    questions: [{
      id: questionItemId,
      header: questionText,
      question: questionText,
      options: [{ label: "Use A" }, { label: "Use B" }],
    }],
  });

  await bridge.resolve(pending.requestId, {
    kind: "userInput",
    answers: { [questionItemId]: { answers: ["Use B"] } },
  });

  assert.deepEqual(reply.submitted, [
    `<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"async-message\\",0]","question":"Which source should I use?","answer":"Use B"}]\n</send_user_message_question_reply>`,
  ]);
  assert.deepEqual(await bridge.list(threadId), []);
});

test("does not report success when Desktop history still has the same unanswered item", async () => {
  const source = new FakeSource();
  const bridge = new DesktopAsyncUserInputBridge(source, new FakeReplyBridge(source, false));
  const [pending] = await bridge.list(threadId);
  assert.ok(pending);
  await assert.rejects(
    bridge.resolve(pending.requestId, {
      kind: "userInput",
      answers: { [questionItemId]: { answers: ["Use A"] } },
    }),
    (error: unknown) => (error as { code?: string }).code === "DESKTOP_ASYNC_INPUT_UNCONFIRMED",
  );
});

test("missed choices leave automatic alerts but can be reopened and answered once", async () => {
  for (const status of ["completed", "failed", "interrupted"]) {
    const source = new FakeSource();
    const reply = new FakeReplyBridge(source);
    const bridge = new DesktopAsyncUserInputBridge(source, reply);
    const [pending] = await bridge.list(threadId);
    assert.ok(pending);
    source.turns[0]!.status = status;
    source.activeTurnId = null;
    assert.deepEqual(await bridge.list(threadId), []);
    const reopened = await bridge.listHistorical(threadId, "async-message");
    assert.equal(reopened[0]?.requestId, pending.requestId);
    assert.ok(await bridge.resolve(pending.requestId, { kind: "userInput", answers: { [questionItemId]: { answers: ["Use A"] } } }));
    assert.deepEqual(await bridge.listHistorical(threadId, "async-message"), []);
    assert.equal(await bridge.resolve(pending.requestId, { kind: "userInput", answers: { [questionItemId]: { answers: ["Use B"] } } }), null);
    assert.equal(reply.submitted.length, 1);
  }
});

test("manual reopening paginates to the selected question and respects newer-page answers", async () => {
  const source = new FakeSource();
  source.activeTurnId = null;
  const newerItems: unknown[] = [];
  const calls: Array<string | undefined> = [];
  source.listTurns = async (_threadId?: string, cursor?: string) => {
    calls.push(cursor);
    return cursor === undefined
      ? { data: [{ id: "newer", items: newerItems }], nextCursor: "older" }
      : { data: source.turns, nextCursor: null };
  };
  const reply = new FakeReplyBridge(source);
  const bridge = new DesktopAsyncUserInputBridge(source, reply);
  const [pending] = await bridge.listHistorical(threadId, "async-message");
  assert.ok(pending);
  assert.deepEqual(calls, [undefined, "older"]);
  newerItems.push({ type: "userMessage", content: [{ type: "text", text: `<send_user_message_question_reply>\n${JSON.stringify([{ questionItemId, question: questionText, answer: "Use A" }])}\n</send_user_message_question_reply>` }] });
  assert.deepEqual(await bridge.listHistorical(threadId, "async-message"), []);
  assert.equal(await bridge.resolve(pending.requestId, { kind: "userInput", answers: { [questionItemId]: { answers: ["Use B"] } } }), null);
  assert.equal(reply.submitted.length, 0);
});

test("concurrent submissions deliver only one native reply", async () => {
  const source = new FakeSource();
  let release!: () => void;
  const wait = new Promise<void>((done) => { release = done; });
  const reply = new FakeReplyBridge(source);
  const bridge = new DesktopAsyncUserInputBridge(source, { async sendAsyncUserInputReply(request) {
    await wait;
    return reply.sendAsyncUserInputReply(request);
  } });
  const [pending] = await bridge.listHistorical(threadId, "async-message");
  assert.ok(pending);
  const resolution = { kind: "userInput" as const, answers: { [questionItemId]: { answers: ["Use A"] } } };
  const first = bridge.resolve(pending.requestId, resolution);
  await assert.rejects(bridge.resolve(pending.requestId, resolution), (error: unknown) => (error as { code?: string }).code === "DESKTOP_ASYNC_INPUT_IN_FLIGHT");
  release();
  await first;
  assert.equal(reply.submitted.length, 1);
});

test("live active choices survive stale terminal history status", async () => {
  for (const status of ["completed", "failed", "interrupted"]) {
    const source = new FakeSource();
    source.turns[0]!.status = status;
    const reply = new FakeReplyBridge(source);
    const bridge = new DesktopAsyncUserInputBridge(source, reply);
    const [pending] = await bridge.list(threadId);
    assert.ok(pending);
    assert.equal(pending.turnId, source.activeTurnId);
    await bridge.resolve(pending.requestId, {
      kind: "userInput", answers: { [questionItemId]: { answers: ["Use B"] } },
    });
    assert.equal(reply.submitted.length, 1);
    assert.deepEqual(await bridge.list(threadId), []);
  }
});

test("a new active turn does not revive unanswered choices from an earlier turn", async () => {
  const source = new FakeSource();
  source.activeTurnId = "turn-new";
  source.turns.push({ id: "turn-new", status: "inProgress", items: [{ id: "new-async", type: "agentMessage", delivery: "async", questions: [{ title: "Current question", options: ["Yes", "No"] }] }] });
  const pending = await new DesktopAsyncUserInputBridge(source, new FakeReplyBridge(source)).list(threadId);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.turnId, "turn-new");
});

test("turn expiration during submission is not proof that Desktop recorded an answer", async () => {
  const source = new FakeSource();
  const bridge = new DesktopAsyncUserInputBridge(source, { async sendAsyncUserInputReply() {
    source.activeTurnId = null;
    source.turns[0]!.status = "completed";
    return true;
  } });
  const [pending] = await bridge.list(threadId);
  assert.ok(pending);
  await assert.rejects(bridge.resolve(pending.requestId, { kind: "userInput", answers: { [questionItemId]: { answers: ["Use A"] } } }), (error: unknown) => (error as { code?: string }).code === "DESKTOP_ASYNC_INPUT_UNCONFIRMED");
});

test("allows Desktop's free-text response even when choices were offered", async () => {
  const source = new FakeSource();
  const reply = new FakeReplyBridge(source);
  const bridge = new DesktopAsyncUserInputBridge(source, reply);
  const [pending] = await bridge.list(threadId);
  assert.ok(pending);
  await bridge.resolve(pending.requestId, {
    kind: "userInput",
    answers: { [questionItemId]: { answers: ["A custom answer"] } },
  });
  assert.match(reply.submitted[0]!, /"answer":"A custom answer"/u);
});

test("does not treat an earlier marked message as an answer to a later async question", async () => {
  const source = new FakeSource();
  source.turns.unshift({
    id: "turn-earlier",
    items: [{
      id: "early-reply",
      type: "userMessage",
      content: [{
        type: "text",
        text: `<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"async-message\\",0]","question":"${questionText}","answer":"Use A"}]\n</send_user_message_question_reply>`,
      }],
    }],
  });
  const pending = await new DesktopAsyncUserInputBridge(source, new FakeReplyBridge(source)).list(threadId);
  assert.equal(pending.length, 1);
});

test("confirms the real Desktop active-task delegation and preserves escaped answer text", async () => {
  const source = new FakeSource();
  const bridge = new DesktopAsyncUserInputBridge(source, {
    async sendAsyncUserInputReply({ prompt }) {
      const escaped = prompt.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
      const item = { type: "functionCallOutput", namespace: "codex_app", name: "send_message_to_thread", output: `<codex_delegation>\n <source_thread_id>${threadId}</source_thread_id>\n <input>${escaped}</input>\n</codex_delegation>` };
      assert.equal(desktopAsyncReplyText(item), prompt);
      source.turns[0]!.items = [...source.turns[0]!.items as unknown[], item];
      return true;
    },
  });
  const [pending] = await bridge.list(threadId);
  await bridge.resolve(pending!.requestId, { kind: "userInput", answers: { [questionItemId]: { answers: ['B & <value>'] } } });
  assert.deepEqual(await bridge.list(threadId), []);
  assert.equal(desktopAsyncReplyText({ type: "functionCallOutput", namespace: "other", name: "send_message_to_thread", output: '<input>ignored</input>' }), null);
});
