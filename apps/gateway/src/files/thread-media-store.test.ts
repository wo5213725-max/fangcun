import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Script } from "node:vm";
import { ThreadMediaStore } from "./thread-media-store.js";

test("historical thread media is projected without exposing its host path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-thread-media-test-"));
  try {
    const path = join(directory, "frame.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await writeFile(path, bytes);
    const store = new ThreadMediaStore();
    const projected = await store.register("thread-1", [{
      turnId: "turn-1",
      path,
      displayName: "frame.png",
      hintedKind: "image",
    }]);
    assert.equal(projected.length, 1);
    assert.equal(projected[0]?.media.kind, "image");
    assert.equal(projected[0]?.media.mimeType, "image/png");
    assert.match(projected[0]?.media.url ?? "", /^\/api\/v1\/threads\/thread-1\/media\/[0-9a-f]{40}\?filename=frame.png$/u);
    assert.equal(JSON.stringify(projected[0]?.media).includes(directory), false);

    const record = await store.get("thread-1", projected[0]!.media.id);
    const chunks: Buffer[] = [];
    for await (const chunk of await store.openStream(record)) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), bytes);
    await assert.rejects(store.get("other-thread", projected[0]!.media.id), /not found/u);

    const documentPath = join(directory, "report.docx");
    await writeFile(documentPath, Buffer.from("document fixture"));
    const document = await store.register("thread-1", [{
      turnId: "turn-1",
      path: documentPath,
      displayName: "report.docx",
      hintedKind: "file",
    }]);
    assert.equal(document[0]?.media.kind, "file");
    assert.equal(document[0]?.media.mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");

    const markdownPath = join(directory, "notes.md");
    await writeFile(markdownPath, Buffer.from("# Notes"));
    const markdown = await store.register("thread-1", [{ turnId: "turn-1", path: markdownPath, displayName: "notes.md", hintedKind: "file" }]);
    assert.equal(markdown[0]?.media.mimeType, "text/plain");

    const htmlPath = join(directory, "preview.html");
    await writeFile(htmlPath, Buffer.from("<h1>Preview</h1>"));
    const html = await store.register("thread-1", [{ turnId: "turn-1", path: htmlPath, displayName: "preview.html", hintedKind: "file" }]);
    assert.equal(html[0]?.media.mimeType, "text/html");
    assert.match(html[0]?.media.previewUrl ?? "", /^\/api\/v1\/threads\/thread-1\/media\/[0-9a-f]{40}\/preview\?filename=preview.html$/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("expands an explicitly linked directory and registers explicit files across directories", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codex-thread-media-directory-test-")));
  try {
    const approved = join(directory, "approved");
    const folder = join(approved, "assets");
    const outside = join(directory, "outside.png");
    await mkdir(folder, { recursive: true });
    await Promise.all([
      writeFile(join(folder, "01-frame.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      writeFile(join(folder, "prompt.txt"), "A prompt", "utf8"),
      writeFile(join(folder, "notes.md"), "# Notes", "utf8"),
      writeFile(join(folder, "review.html"), "<h1>Review</h1>", "utf8"),
      writeFile(join(folder, "skip.pdf"), "unsupported", "utf8"),
      writeFile(outside, Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    ]);
    const store = new ThreadMediaStore();
    const registrations = await store.register("thread-directory", [{
      turnId: "turn-directory",
      itemId: "assistant-directory",
      path: folder,
      markdownPath: "D:\\approved\\assets",
      displayName: "assets",
      hintedKind: "file",
      allowedRoot: approved,
    }]);
    assert.deepEqual(registrations.map((registration) => registration.media.displayName), ["01-frame.png", "notes.md", "prompt.txt", "review.html"]);
    assert.ok(registrations.every((registration) => registration.candidate.directoryEntry === true));
    assert.deepEqual(registrations.map((registration) => registration.media.kind), ["image", "file", "file", "file"]);
    assert.ok(registrations[3]?.media.previewUrl);
    const deniedOutsideRoot = await store.register("thread-directory", [{
      turnId: "turn-directory",
      itemId: "assistant-directory",
      path: outside,
      markdownPath: "D:\\outside.png",
      displayName: "outside.png",
      hintedKind: "image",
      allowedRoot: approved,
    }]);
    assert.equal(deniedOutsideRoot.length, 1);
    assert.equal((await store.get("thread-directory", deniedOutsideRoot[0]!.media.id)).hostPath, outside);
    await assert.rejects(store.get("unrelated-thread", deniedOutsideRoot[0]!.media.id), /not found/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rewrites approved HTML preview image resources to opaque same-origin media", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-thread-media-preview-test-"));
  try {
    const approved = join(directory, "approved");
    const images = join(approved, "images");
    await mkdir(images, { recursive: true });
    const imagePath = join(images, "frame.png");
    const outsidePath = join(directory, "outside.png");
    await Promise.all([
      writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      writeFile(outsidePath, Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    ]);
    const htmlPath = join(approved, "preview.html");
    await writeFile(htmlPath, [
      '<img src="images/frame.png" srcset="https://example.test/one.png 1x">',
      '<img src="../outside.png">',
      '<img src="https://example.test/remote.png">',
      '<img src="data:image/png;base64,AA==">',
    ].join(""), "utf8");
    const store = new ThreadMediaStore();
    const [registration] = await store.register("thread-html", [{
      turnId: "turn-html",
      path: htmlPath,
      displayName: "preview.html",
      hintedKind: "file",
      allowedRoot: approved,
    }]);
    assert.ok(registration);
    const preview = (await store.renderHtmlPreview(await store.get("thread-html", registration.media.id))).toString("utf8");
    assert.match(preview, /src="\/api\/v1\/threads\/thread-html\/media\/[0-9a-f]{40}\?filename=frame.png"/u);
    assert.equal(preview.includes("images/frame.png"), false);
    assert.equal(preview.includes("srcset="), false);
    assert.equal(preview.includes("../outside.png"), false);
    assert.equal(preview.includes("https://example.test/remote.png"), false);
    assert.match(preview, /src="data:image\/png;base64,AA=="/u);
    const mediaUrl = /src="([^"]*\/media\/[^"]+)"/u.exec(preview)?.[1];
    assert.ok(mediaUrl);
    const mediaId = /\/media\/([0-9a-f]{40})/u.exec(mediaUrl!)?.[1];
    assert.ok(mediaId);
    const image = await store.get("thread-html", mediaId!);
    assert.equal(image.mimeType, "image/png");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("renders image-heavy HTML above the former 5 MB preview limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-thread-media-large-html-test-"));
  try {
    const path = join(directory, "review.html");
    const html = `<html><body><img src="data:image/png;base64,${"A".repeat(6 * 1024 * 1024)}"></body></html>`;
    await writeFile(path, html, "utf8");
    const store = new ThreadMediaStore();
    const [registration] = await store.register("thread-large-html", [{
      turnId: "turn-large-html",
      path,
      displayName: "review.html",
      hintedKind: "file",
      allowedRoot: directory,
    }]);
    assert.ok(registration);
    const preview = await store.renderHtmlPreview(await store.get("thread-large-html", registration.media.id));
    assert.equal(preview.byteLength, Buffer.byteLength(html));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("portable HTML carries approved originals in attributes and gallery JSON without changing the source", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-portable-html-test-"));
  try {
    const approved = join(directory, "approved");
    await mkdir(approved);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    await writeFile(join(approved, "原图.png"), bytes);
    await writeFile(join(directory, "outside.png"), "private file");
    const source = '<html><body><img src="%E5%8E%9F%E5%9B%BE.png"><script>const data={"original":"%E5%8E%9F%E5%9B%BE.png","outside":"../outside.png"};</script></body></html>';
    const path = join(approved, "gallery.html");
    await writeFile(path, source);
    const store = new ThreadMediaStore();
    const [registration] = await store.register("thread-portable", [{ turnId: "turn-portable", path, displayName: "gallery.html", hintedKind: "file", allowedRoot: approved }]);
    assert.ok(registration);
    const record = await store.get("thread-portable", registration.media.id);
    const portable = (await store.renderPortableHtml(record)).toString("utf8");
    const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
    assert.ok(portable.includes(`src="${dataUrl}"`));
    assert.ok(portable.includes(`"original":"${dataUrl}"`));
    assert.ok(portable.includes(`data:image/png;base64,${Buffer.from("private file").toString("base64")}`));
    assert.ok(portable.includes("URL.createObjectURL"));
    const chunks: Buffer[] = [];
    for await (const chunk of await store.openStream(record)) chunks.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(chunks).toString("utf8"), source);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("portable HTML embeds explicitly referenced moved images and cross-directory videos", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-portable-video-"));
  try {
    const oldRoot = join(directory, "old", "film");
    const approved = join(directory, "current", "film");
    await mkdir(approved, { recursive: true });
    const videoBytes = Buffer.from("local mp4 fixture");
    const imageBytes = Buffer.from("image fixture");
    await writeFile(join(approved, "clip.mp4"), videoBytes);
    await writeFile(join(approved, "frame.png"), imageBytes);
    await writeFile(join(directory, "outside.mp4"), "private video");
    const path = join(approved, "review.html");
    await writeFile(path, `<html><body><img src="${join(oldRoot, "frame.png")}"><video controls src="clip.mp4"></video><video src="../../outside.mp4"></video></body></html>`);
    const store = new ThreadMediaStore([{ from: oldRoot, to: approved }]);
    const [registration] = await store.register("video-thread", [{ turnId: "video-turn", path, displayName: "review.html", hintedKind: "file", allowedRoot: approved }]);
    assert.ok(registration);
    const record = await store.get("video-thread", registration.media.id);
    const portable = (await store.renderPortableHtml(record)).toString("utf8");
    assert.ok(portable.includes(`data:image/png;base64,${imageBytes.toString("base64")}`));
    assert.ok(portable.includes(`data:video/mp4;base64,${videoBytes.toString("base64")}`));
    assert.ok(portable.includes(Buffer.from("private video").toString("base64")));
    const script = /<script>([\s\S]*?)<\/script>/u.exec(portable)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Script(script));
    const preview = (await store.renderHtmlPreview(record)).toString("utf8");
    assert.match(preview, /<video controls src="\/api\/v1\/threads\/video-thread\/media\/[0-9a-f]{40}\?filename=clip.mp4">/u);
    assert.match(preview, /<video src="\/api\/v1\/threads\/video-thread\/media\/[0-9a-f]{40}\?filename=outside.mp4"><\/video>/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("keeps HTML above the media cap downloadable and offers local viewing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-thread-media-huge-html-test-"));
  try {
    const path = join(directory, "huge.html");
    const handle = await open(path, "w");
    try {
      await handle.writeFile("<!doctype html>");
      await handle.truncate(101 * 1024 * 1024);
    } finally {
      await handle.close();
    }
    const store = new ThreadMediaStore();
    const [registration] = await store.register("thread-huge-html", [{
      turnId: "turn-huge-html",
      path,
      displayName: "huge.html",
      hintedKind: "file",
      allowedRoot: directory,
    }]);
    assert.ok(registration);
    const record = await store.get("thread-huge-html", registration.media.id);
    assert.equal(record.sizeBytes, 101 * 1024 * 1024);
    const preview = (await store.renderHtmlPreview(record)).toString("utf8");
    assert.match(preview, /下载原文件/u);
    const stream = await store.openStream(record);
    for await (const chunk of stream) {
      assert.match(Buffer.from(chunk).toString("utf8"), /^<!doctype html>/u);
      break;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
