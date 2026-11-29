import assert from "node:assert/strict";
import test from "node:test";
import { isUserActionablePending, pendingResolutionAllowed, userInputAnswerPayload, userInputQuestions } from "../App";

test("keeps pending writes closed until the current live connection has refreshed", () => {
  assert.equal(pendingResolutionAllowed("live", true, 1, 1), true);
  assert.equal(pendingResolutionAllowed("offline", true, 1, 1), false);
  assert.equal(pendingResolutionAllowed("live", true, 2, 1), false);
  assert.equal(pendingResolutionAllowed("live", true, 2, 2), true);
  assert.equal(pendingResolutionAllowed("live", false, 2, 2), false);
});

test("only user input and MCP elicitation remain visible as pending work", () => {
  assert.equal(isUserActionablePending({ kind: "userInput", status: "pending" }), true);
  assert.equal(isUserActionablePending({ kind: "mcpElicitation", status: "pending" }), true);
  assert.equal(isUserActionablePending({ kind: "command", status: "pending" }), false);
  assert.equal(isUserActionablePending({ kind: "file", status: "pending" }), false);
  assert.equal(isUserActionablePending({ kind: "permissions", status: "pending" }), false);
  assert.equal(isUserActionablePending({ kind: "userInput", status: "resolved" }), false);
});

test("normalizes every request_user_input question and preserves its options", () => {
  const questions = userInputQuestions({ questions: [
    { id: "route", header: "路径", question: "选择路径", options: [{ label: "A", description: "第一条" }, { label: "B", description: "第二条" }] },
    { id: "note", question: "补充说明", options: null, isSecret: true },
  ] });
  assert.deepEqual(questions, [
    { id: "route", header: "路径", question: "选择路径", options: [{ label: "A", description: "第一条" }, { label: "B", description: "第二条" }], isSecret: false },
    { id: "note", header: "", question: "补充说明", options: [], isSecret: true },
  ]);
});

test("builds answers for all request_user_input questions", () => {
  const questions = userInputQuestions({ questions: [
    { id: "route", question: "选择路径", options: [{ label: "A", description: "第一条" }] },
    { id: "note", question: "补充说明" },
  ] });
  assert.deepEqual(userInputAnswerPayload(questions, { route: "A", note: "  自定义回答  " }), {
    route: { answers: ["A"] },
    note: { answers: ["自定义回答"] },
  });
});

test("shows desktop asynchronous question titles and string options", () => {
  const questions = userInputQuestions({ questions: [{ title: "选择输出格式", options: ["PDF", "Word"] }] });
  assert.equal(questions[0]?.question, "选择输出格式");
  assert.deepEqual(questions[0]?.options, [{ label: "PDF", description: "" }, { label: "Word", description: "" }]);
  assert.deepEqual(userInputAnswerPayload(questions, { "answer-1": "Word" }), { "answer-1": { answers: ["Word"] } });
});
