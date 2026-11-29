import assert from "node:assert/strict";
import test from "node:test";
import { normalizeChatMarkdown } from "./chat-markdown";

test("removes Codex writing wrappers while preserving their Markdown content", () => {
  assert.equal(
    normalizeChatMarkdown(':::writing{variant="chat_message" id="58314"}\n# 已完成\n\n正文。\n:::'),
    "# 已完成\n\n正文。\n",
  );
});

test("preserves directives outside the Codex writing wrapper and in code fences", () => {
  assert.equal(
    normalizeChatMarkdown(':::note\n保留\n:::\n\n```md\n:::writing{variant="chat_message"}\n示例\n:::\n```'),
    ':::note\n保留\n:::\n\n```md\n:::writing{variant="chat_message"}\n示例\n:::\n```',
  );
});
