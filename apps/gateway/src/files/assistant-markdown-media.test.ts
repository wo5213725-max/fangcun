import assert from "node:assert/strict";
import test from "node:test";
import { localAssistantAssets, localMarkdownAssets, rewriteAssistantMarkdownMedia, rewriteLocalHtmlImages, rewriteLocalMarkdownAssets } from "./assistant-markdown-media.js";

test("extracts local Windows image and document links only", () => {
  assert.deepEqual(localMarkdownAssets([
    "![one](G:\\work\\frame.png)",
    "![two](<D:\\film stills\\frame two.jpg>)",
    "[report](<D:\\film docs\\report.docx>)",
    "![remote](https://example.com/image.png)",
  ].join("\n")), [
    { label: "one", path: "G:\\work\\frame.png", kind: "image" },
    { label: "two", path: "D:\\film stills\\frame two.jpg", kind: "image" },
    { label: "report", path: "D:\\film docs\\report.docx", kind: "file" },
  ]);
});

test("rewrites registered assistant assets and redacts unavailable host paths", () => {
  const source = "![frame](<D:\\project\\frame one.png>) [report](<D:\\project\\report.pdf>) [secret](C:\\Windows\\secret.txt)";
  const rewritten = rewriteLocalMarkdownAssets(source, (path) => path.includes("project") ? `/api/v1/threads/t/media/${path.endsWith("pdf") ? "doc" : "image"}` : null);
  assert.equal(rewritten, "![frame](/api/v1/threads/t/media/image) [report](/api/v1/threads/t/media/doc) *secret无法打开*");
  assert.equal(rewritten.includes("D:\\"), false);
  assert.equal(rewritten.includes("C:\\"), false);
});

test("extracts and converts raw assistant HTML local images without enabling HTML rendering", () => {
  const source = '<section><img alt="画面" src="C:\\\\project\\\\frame.png"><img src="https://example.test/remote.png"></section>';
  assert.deepEqual(localAssistantAssets(source), [
    { label: "画面", path: "C:\\\\project\\\\frame.png", kind: "image" },
  ]);
  const rewritten = rewriteLocalHtmlImages(source, (path) => path === "C:\\\\project\\\\frame.png" ? "/api/v1/threads/t/media/frame" : null);
  assert.equal(rewritten, '<section>\n\n![画面](/api/v1/threads/t/media/frame)\n\n<img src="https://example.test/remote.png"></section>');
  assert.equal(rewriteLocalHtmlImages('<img src="C:\\Windows\\secret.png">', () => null), "\n\n*本地图片无法读取*\n\n");
  assert.equal(rewriteLocalHtmlImages("<img src=C:\\project\\frame.png>", () => "/api/v1/threads/t/media/frame"), "\n\n![本地图片](/api/v1/threads/t/media/frame)\n\n");
});

test("rewrites image, document, and HTML preview links in both turn projections", () => {
  const text = "![frame](G:\\project\\frame.png) [report](<G:\\project\\report.pdf>) [preview](<G:\\project\\preview.html>)";
  const result = rewriteAssistantMarkdownMedia(
    [{ id: "turn-1", items: [{ id: "assistant-1", type: "agentMessage", text }] }],
    [{ turnId: "turn-1", item: { id: "assistant-1", type: "agentMessage", text } }],
    [
      { candidate: { turnId: "turn-1", itemId: "assistant-1", markdownPath: "G:\\project\\frame.png" }, media: { url: "/api/v1/threads/thread-1/media/image" } },
      { candidate: { turnId: "turn-1", itemId: "assistant-1", markdownPath: "G:\\project\\report.pdf" }, media: { url: "/api/v1/threads/thread-1/media/doc" } },
      { candidate: { turnId: "turn-1", itemId: "assistant-1", markdownPath: "G:\\project\\preview.html" }, media: { url: "/api/v1/threads/thread-1/media/html", previewUrl: "/api/v1/threads/thread-1/media/html/preview" } },
    ],
  );
  const expected = "![frame](/api/v1/threads/thread-1/media/image) [report](/api/v1/threads/thread-1/media/doc) [preview](/api/v1/threads/thread-1/media/html/preview)";
  assert.equal((result.turns[0] as { items: Array<{ text: string }> }).items[0]?.text, expected);
  assert.equal(((result.items[0] as { item: { text: string } }).item.text), expected);
});

test("expands one registered assistant folder link into image embeds and document links", () => {
  const text = "[全部测试图与提示词](D:\\project\\assets)";
  const result = rewriteAssistantMarkdownMedia(
    [{ id: "turn-1", items: [{ id: "assistant-1", type: "agentMessage", text }] }],
    [{ turnId: "turn-1", item: { id: "assistant-1", type: "agentMessage", text } }],
    [
      { candidate: { turnId: "turn-1", itemId: "assistant-1", markdownPath: "D:\\project\\assets", directoryEntry: true }, media: { url: "/api/v1/threads/thread-1/media/image", kind: "image", displayName: "frame.png" } },
      { candidate: { turnId: "turn-1", itemId: "assistant-1", markdownPath: "D:\\project\\assets", directoryEntry: true }, media: { url: "/api/v1/threads/thread-1/media/prompt", kind: "file", displayName: "prompt.txt" } },
    ],
  );
  const expected = "**全部测试图与提示词**\n\n![frame.png](/api/v1/threads/thread-1/media/image)\n\n[prompt.txt](/api/v1/threads/thread-1/media/prompt)";
  assert.equal((result.turns[0] as { items: Array<{ text: string }> }).items[0]?.text, expected);
  assert.equal((result.items[0] as { item: { text: string } }).item.text, expected);
});
