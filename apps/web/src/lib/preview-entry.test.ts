import assert from "node:assert/strict";
import test from "node:test";
import { previewEntryKey, readPreviewEntry, writePreviewEntry } from "./preview-entry";

test("preview history entries preserve independent reading and PDF state", () => {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) } });
  writePreviewEntry("parent", { top: 480, left: 12, zoom: 1.5, sourceMode: true, pdfPage: 5, pdfZoom: 1.2, htmlTop: 85 });
  writePreviewEntry("child", { top: 7, left: 0, zoom: 1, sourceMode: false });
  assert.deepEqual(readPreviewEntry("parent"), { top: 480, left: 12, zoom: 1.5, sourceMode: true, pdfPage: 5, pdfZoom: 1.2, htmlTop: 85 });
  assert.equal(readPreviewEntry("child")?.top, 7);
  data.set("fangcun.preview-entry.v1.bad", '{"top":1,"left":0,"zoom":99,"sourceMode":true}');
  assert.equal(readPreviewEntry("bad"), null);
});


test("default history entries are scoped by source, while repeated history entries stay separate", () => {
  const first = previewEntryKey("default", "/api/v1/artifacts/a?filename=a.pdf");
  const second = previewEntryKey("default", "/api/v1/artifacts/b?filename=b.pdf");
  const repeated = previewEntryKey("another-entry", "/api/v1/artifacts/a?filename=a.pdf");
  assert.notEqual(first, second);
  assert.notEqual(first, repeated);
  writePreviewEntry(first, { top: 99, left: 0, zoom: 2, sourceMode: false, pdfPage: 5 });
  assert.equal(readPreviewEntry(first)?.pdfPage, 5);
  assert.equal(readPreviewEntry(second), null);
  assert.equal(readPreviewEntry(repeated), null);
});
