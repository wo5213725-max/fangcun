import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAntigravityMarkdown } from "./antigravity-markdown";

test("native carousel presents every image in order as normal Markdown", () => {
  const result = normalizeAntigravityMarkdown("before\n````carousel\n![new](/new.jpg)\n<!-- slide -->\n![old](/old.jpg)\n````\nafter");
  assert.equal(result.includes("carousel"), false);
  assert.equal(result.includes("<!--"), false);
  assert.match(result, /!\[new\].*!?\n/u);
  assert.ok(result.indexOf("new.jpg") < result.indexOf("old.jpg"));
  assert.ok(result.startsWith("before\n") && result.endsWith("\nafter"));
});

test("ordinary code examples and incomplete carousel syntax remain literal", () => {
  const code = "`````markdown\n````carousel\n![literal](/example.png)\n````\n`````";
  assert.equal(normalizeAntigravityMarkdown(code), code);
  const unfinished = "````carousel\n![literal](/example.png)";
  assert.equal(normalizeAntigravityMarkdown(unfinished), unfinished);
});
