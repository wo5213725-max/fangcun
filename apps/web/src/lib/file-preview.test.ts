import assert from "node:assert/strict";
import test from "node:test";
import { filePreviewHref, filePreviewKind, filePreviewTarget } from "./file-preview";

test("routes opaque screenshot links into preview with a separate original download", () => {
  const href = filePreviewHref("/api/v1/threads/task/media/opaque?filename=%E5%AE%9E%E6%B5%8B.png", "查看截图");
  const target = filePreviewTarget(new URL(href!, "https://relay.test").search)!;
  assert.equal(target.kind, "image");
  assert.equal(target.name, "实测.png");
  assert.match(target.download, /disposition=attachment$/u);
  assert.match(target.previewSource, /disposition=inline$/u);
});

test("preserves Office originals for native opening and supports uploaded Markdown", () => {
  const office = filePreviewHref("/api/v1/artifacts/doc", "设计稿.docx")!;
  const target = filePreviewTarget(new URL(office, "https://relay.test").search)!;
  assert.match(target.previewSource, /^\/api\/v1\/artifacts\/doc\?/u);
  assert.equal(target.previewSource.includes("document-preview"), false);
  assert.equal(target.download.includes("document-preview"), false);
  assert.equal(filePreviewTarget("?source=/api/v1/artifacts/md&name=README.md")?.kind, "markdown");
  assert.equal(filePreviewTarget("?source=/api/v1/threads/t/media/h/preview&name=页面")?.kind, "html");
});

test("does not turn arbitrary routes or external addresses into credentialed document fetches", () => {
  for (const source of ["https://evil.test/a.pdf", "//evil.test/a.pdf", "/api/v1/admin/devices", "C:\\private\\a.pdf", "/api/v1/artifacts/../../admin/devices"]) {
    assert.equal(filePreviewHref(source), null);
  }
  assert.equal(filePreviewKind("archive.zip"), "unsupported");
  assert.equal(filePreviewKind("demo.mkv"), "video");
});

test("Antigravity Markdown preview rewrites local resources without changing original downloads", () => {
  const target = filePreviewTarget("?source=/api/v1/threads/ag-00000000-0000-4000-8000-000000000001/media/opaque&name=notes.md")!;
  assert.equal(target.kind, "markdown");
  assert.match(target.previewSource, /render=markdown$/u);
  assert.equal(target.download.includes("render="), false);
  assert.equal(target.source.includes("render="), false);
});
