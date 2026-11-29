import assert from "node:assert/strict";
import test from "node:test";
import { latestAntigravityTurn } from "./antigravity-reply";

const step = (index: number, role: string, text: string) => ({ index, messages: [{ role, text }] });

test("pairs the newest user message with the beginning of its visible reply", () => {
  assert.deepEqual(latestAntigravityTurn([
    step(1, "user", "Old question"),
    step(2, "assistant", "Old reply"),
    step(3, "user", "New\nquestion"),
    step(4, "reasoning", "Thinking"),
    step(5, "assistant", "Reply begins"),
    step(6, "tool", "Tool"),
    step(7, "assistant", "Reply continues"),
  ]), { text: "New question", reply: 5 });
});

test("never points a pending user message at a reply from an older turn", () => {
  assert.deepEqual(latestAntigravityTurn([
    step(1, "user", "Old question"),
    step(2, "assistant", "Old reply"),
    step(3, "user", "New question"),
    step(4, "reasoning", "Thinking"),
  ]), { text: "New question", reply: null });
  assert.equal(latestAntigravityTurn([step(5, "assistant", "User message is in earlier history")]), null);
});

test("an attachment-only input starts a new turn", () => {
  assert.deepEqual(latestAntigravityTurn([
    step(1, "assistant", "Old reply"),
    { index: 2, type: "CORTEX_STEP_TYPE_USER_INPUT", attachments: [{ displayName: "参考图.png" }] },
  ]), { text: "参考图.png", reply: null });
});
