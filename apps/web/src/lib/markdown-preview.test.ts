import assert from "node:assert/strict";
import test from "node:test";
import { markdownPreviewHref, markdownPreviewTarget } from "./markdown-preview";

test("creates an internal preview link for a controlled Markdown document", () => {
  const href = markdownPreviewHref("/api/v1/threads/thread-1/media/opaque?filename=01_%E5%AF%BC%E6%BC%94%E9%98%90%E8%BF%B0.md");
  assert.ok(href?.startsWith("/markdown-preview?"));
  assert.deepEqual(markdownPreviewTarget(new URL(href!, "https://relay.test").search), {
    source: "/api/v1/threads/thread-1/media/opaque?filename=01_%E5%AF%BC%E6%BC%94%E9%98%90%E8%BF%B0.md",
    name: "01_导演阐述.md",
  });
});

test("rejects external, non-Markdown, and untrusted local paths", () => {
  assert.equal(markdownPreviewHref("https://example.com/readme.md"), null);
  assert.equal(markdownPreviewHref("C:\\private\\readme.md"), null);
  assert.equal(markdownPreviewHref("/api/v1/threads/thread-1/media/opaque?filename=report.pdf"), null);
  assert.equal(markdownPreviewTarget("?source=%2Fapi%2Fv1%2Fadmin%2Fdevices&name=readme.md"), null);
});
