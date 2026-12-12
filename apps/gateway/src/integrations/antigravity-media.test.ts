import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { ThreadMediaStore } from "../files/thread-media-store.js";
import { projectAntigravityMedia, provenGeneratedPaths, renderAntigravityMarkdown } from "./antigravity-media.js";

const id = "01a1ce49-20ed-7a40-b477-f8067c356482";
const other = "01a1ce49-20ed-7a40-b477-f8067c356483";
const uri = (path: string) => pathToFileURL(path).href;

test("registers explicit files across directories and rewrites Markdown to thread-scoped URLs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-media-"));
  try {
    const root = join(directory, "workspace", "film");
    const outside = join(directory, "outside", "secret.png");
    const document = join(root, "docs", "中文 review.md");
    const image = join(root, "docs", "画面.png");
    const generated = join(directory, "generated", "approved", "export.html");
    const notProven = join(directory, "generated", "private", "secret.html");
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(directory, "generated", "approved"), { recursive: true });
    await mkdir(join(directory, "generated", "private"), { recursive: true });
    await mkdir(join(directory, "outside"), { recursive: true });
    await writeFile(document, "document"); await writeFile(image, "image"); await writeFile(outside, "private");
    await writeFile(generated, "<html>ok</html>"); await writeFile(notProven, "private");
    await symlink(join(directory, "outside"), join(root, "escape"), "junction");
    const escape = join(root, "escape", "secret.png");
    const row = { trajectoryMetadata: { workspaceUris: [uri(root)] } };
    const raw = [{ plannerResponse: {} }, { status: "CORTEX_STEP_STATUS_DONE", generic: { result: { payload: { codeAction: { actionResult: { edit: { absoluteUri: uri(generated) } } } } } } }];
    const text = `[doc](<${uri(document)}>) ![img](<${uri(image)}>) [export](<${uri(generated)}>) [outside](<${uri(notProven)}>) ![escape](<${uri(escape)}>) ![missing](<${uri(join(root, "missing.png"))}>)`;
    const projected: Array<Record<string, any>> = [{ index: 0, messages: [{ role: "assistant", text }] }, { index: 1, messages: [] }];
    const store = new ThreadMediaStore();
    await projectAntigravityMedia(store, id, row, raw, projected, provenGeneratedPaths(raw));
    const result = projected[0]!.messages[0]!.text;
    assert.equal((result.match(/\/api\/v1\/threads\/ag-/g) ?? []).length, 6);
    assert.doesNotMatch(result, /无法打开|无法读取/);
    assert.equal(projected[0]!.attachments.length, 6);
    const missing = projected[0]!.attachments.find((entry: {displayName: string}) => entry.displayName === "missing.png");
    assert.ok(missing);
    assert.equal((await store.status(`ag-${id}`, missing.id)).status, "missing");
    await assert.rejects(store.get(`ag-${id}`, missing.id), (error: unknown) => (error as {code?: string}).code === "SOURCE_FILE_MISSING");
    const mediaId = projected[0]!.attachments[0]!.id;
    await assert.rejects(store.get(`ag-${other}`, mediaId), /not found/);
    const noEvidence = [{ index: 0, messages: [{ role: "assistant", text: `[private](<${uri(generated)}>)` }] }];
    await projectAntigravityMedia(store, other, { trajectoryMetadata: {} }, [raw[0]!], noEvidence);
    assert.match(noEvidence[0]!.messages[0]!.text, /\/api\/v1\/threads\/ag-/);
    await assert.rejects(store.get(`ag-${other}`, mediaId), /not found/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("raster inline data is bounded, content-addressed and registered only with valid magic", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-inline-"));
  try {
    const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);
    const row = { trajectoryMetadata: {} };
    const raw = [{ userInput: { media: [
      { mimeType: "image/png", inlineData: png.toString("base64") },
      { mimeType: "image/png", inlineData: Buffer.from("not a PNG").toString("base64") },
      { mimeType: "image/svg+xml", inlineData: Buffer.from("<svg/>").toString("base64") },
      { mimeType: "image/png", inlineData: "a".repeat(14 * 1024 * 1024 + 1) },
    ] } }];
    const projected: Array<Record<string, any>> = [{ index: 0, messages: [] }];
    const store = new ThreadMediaStore();
    await projectAntigravityMedia(store, id, row, raw, projected, new Set(), directory);
    assert.equal(projected[0]!.attachments.length, 1);
    const record = await store.get(`ag-${id}`, projected[0]!.attachments[0]!.id);
    assert.deepEqual(await readFile(record.hostPath), png);
    const again: Array<Record<string, any>> = [{ index: 0, messages: [] }];
    await projectAntigravityMedia(store, id, row, raw, again, new Set(), directory);
    assert.equal(again[0]!.attachments[0]!.id, projected[0]!.attachments[0]!.id);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Markdown preview rewrites relative and absolute explicit images and documents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-md-"));
  try {
    const root = join(directory, "project", "research"), docs = join(root, "docs");
    await mkdir(docs, { recursive: true });
    const markdown = join(docs, "report.md"), png = join(docs, "图.png"), document = join(docs, "other.md");
    await writeFile(png, "image"); await writeFile(document, "child");
    await writeFile(markdown, `![relative](<图.png>) ![absolute](<${png}>) [child](other.md) [anchor](#section) [escape](../../secret.md)`);
    const store = new ThreadMediaStore();
    const [registration] = await store.register(`ag-${id}`, [{ turnId: "1", path: markdown, displayName: "report.md", hintedKind: "file", allowedRoot: root }]);
    const record = await store.get(`ag-${id}`, registration!.media.id);
    const preview = (await renderAntigravityMarkdown(record, store)).toString("utf8");
    assert.equal((preview.match(/\/api\/v1\/threads\/ag-/g) ?? []).length, 4);
    assert.match(preview, /\[anchor\]\(#section\)/); assert.match(preview, /\[escape\]\(\/api\/v1\/threads\/ag-/);
    assert.match(await readFile(markdown, "utf8"), /<图.png>/);
    await assert.rejects(renderAntigravityMarkdown({ ...record, threadId: "other" }, store));
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("native media render blocks and image inputs register explicit files across directories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-native-media-"));
  try {
    const workspace = join(directory, "project");
    await mkdir(workspace);
    const image = join(workspace, "real.png");
    const outside = join(directory, "private.png");
    await writeFile(image, "image");
    await writeFile(outside, "private");
    const step = { generic: { result: {
      payload: { generateImage: { imagePaths: [image, outside] } },
      stepRenderInfo: { contentBlocks: [{ media: { uri: uri(image), mimeType: "image/png" } }] },
    } } };
    const projected: Array<Record<string, any>> = [{ index: 0, messages: [] }];
    await projectAntigravityMedia(new ThreadMediaStore(), id, { trajectoryMetadata: { workspaceUris: [uri(workspace)] } }, [step], projected);
    assert.equal(projected[0]!.attachments.length, 2);
    assert.deepEqual(projected[0]!.attachments.map((item: { displayName: string }) => item.displayName).sort(), ["private.png", "real.png"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Markdown previews resolve explicit references across directories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-roots-"));
  try {
    const workspace = join(directory, "work");
    const generated = join(directory, "generated");
    await mkdir(workspace); await mkdir(generated);
    const image = join(workspace, "image.png");
    const privateImage = join(directory, "private.png");
    const markdown = join(generated, "report.markdown");
    await writeFile(image, "image"); await writeFile(privateImage, "private");
    await writeFile(markdown, `![valid](<${uri(image)}>) ![private](<${uri(privateImage)}>)`);
    const store = new ThreadMediaStore();
    await projectAntigravityMedia(store, id, { trajectoryMetadata: { workspaceUris: [uri(workspace)] } }, [], []);
    const [entry] = await store.register(`ag-${id}`, [{ turnId: "1", path: markdown, displayName: "report.markdown", hintedKind: "file", allowedRoot: generated }]);
    const preview = (await renderAntigravityMarkdown(await store.get(`ag-${id}`, entry!.media.id), store)).toString();
    assert.match(preview, /!\[valid\]\(\/api\/v1\/threads\/ag-/);
    assert.match(preview, /!\[private\]\(\/api\/v1\/threads\/ag-/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("explicit media registration is independent of workspace root shape", async (context) => {
  if (process.platform !== "win32") return context.skip("Windows workspace paths");
  const directory = await mkdtemp(join(homedir(), "ag-root-test-"));
  try {
    const image = join(directory, "image.png");
    await writeFile(image, "image");
    const drive = parse(directory).root;
    const workspace = join(drive, relative(drive, directory).split(sep)[0]!);
    const raw = [{ userInput: { media: [{ uri: uri(image), mimeType: "image/png" }] } }];
    const valid: Array<Record<string, any>> = [{ index: 0, messages: [] }];
    await projectAntigravityMedia(new ThreadMediaStore(), id, { trajectoryMetadata: { workspaceUris: [uri(workspace)] } }, raw, valid);
    assert.equal(valid[0]!.attachments.length, 1);
    const invalid: Array<Record<string, any>> = [{ index: 0, messages: [] }];
    await projectAntigravityMedia(new ThreadMediaStore(), other, { trajectoryMetadata: { workspaceUris: [uri(drive)] } }, raw, invalid);
    assert.equal(invalid[0]!.attachments.length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("explicit references remain thread scoped even when root metadata is malformed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-thread-grant-"));
  try {
    const granted = join(directory, "explicit", "gallery");
    const dataDir = join(directory, "data");
    await mkdir(granted, { recursive: true }); await mkdir(dataDir);
    const image = join(granted, "image.png");
    const doc = join(granted, "report.md");
    await writeFile(image, "image");
    await writeFile(doc, "![image](image.png)");
    await writeFile(join(dataDir, "thread-media-roots.json"), JSON.stringify({ [id]: [granted] }));
    const raw = [{ plannerResponse: {} }];
    const view: Array<Record<string, any>> = [{ index: 0, messages: [{ role: "assistant", text: `[report](<${uri(doc)}>)` }] }];
    const store = new ThreadMediaStore();
    await projectAntigravityMedia(store, id, {}, raw, view, new Set(), dataDir);
    assert.equal(view[0]!.attachments.length, 1);
    const record = await store.get(`ag-${id}`, view[0]!.attachments[0]!.id);
    const preview = (await renderAntigravityMarkdown(record, store)).toString();
    assert.match(preview, /!\[image\]\(\/api\/v1\/threads\/ag-/);
    const denied: Array<Record<string, any>> = [{ index: 0, messages: [{ role: "assistant", text: `[report](<${uri(doc)}>)` }] }];
    await projectAntigravityMedia(store, other, {}, raw, denied, new Set(), dataDir);
    assert.match(denied[0]!.messages[0]!.text, /\/api\/v1\/threads\/ag-/);
    await assert.rejects(store.get(`ag-${other}`, view[0]!.attachments[0]!.id), /not found/);
    await writeFile(join(dataDir, "thread-media-roots.json"), "invalid");
    const malformed: Array<Record<string, any>> = [{ index: 0, messages: [{ role: "assistant", text: `[report](<${uri(doc)}>)` }] }];
    await projectAntigravityMedia(store, id, {}, raw, malformed, new Set(), dataDir);
    assert.match(malformed[0]!.messages[0]!.text, /\/api\/v1\/threads\/ag-/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("explicit Antigravity links and HTML images work across aliases and directories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-alias-"));
  try {
    const sync = join(directory, "sync", "film"), local = join(directory, "local", "film"), outside = join(directory, "private");
    for (const root of [sync, local, outside]) await mkdir(root, { recursive: true });
    const image = join(sync, "frame.png"), secret = join(outside, "secret.png"), html = join(local, "review.html");
    await writeFile(image, "image"); await writeFile(secret, "private");
    await writeFile(html, `<img src="${uri(image)}"><img src="${uri(secret)}">`);
    const mappings = [{ from: sync, to: local, mode: "alias" as const }, { from: local, to: sync, mode: "alias" as const }];
    await writeFile(join(directory, "media-root-mappings.json"), JSON.stringify(mappings));
    const store = new ThreadMediaStore(mappings);
    const view: Array<Record<string, any>> = [{ index: 0, messages: [{ role: "assistant", text: `[review](<${uri(html)}>) ![secret](<${uri(secret)}>)` }] }];
    await projectAntigravityMedia(store, id, { trajectoryMetadata: { workspaceUris: [uri(sync)] } }, [{}], view, new Set(), directory);
    assert.equal(view[0]!.attachments.length, 2);
    assert.match(view[0]!.messages[0].text, /!\[secret\]\(\/api\/v1\/threads\/ag-/);
    const record = await store.get(`ag-${id}`, view[0]!.attachments[0].id);
    const preview = (await store.renderHtmlPreview(record)).toString();
    assert.match(preview, /src="\/api\/v1\/threads\//);
    assert.equal((preview.match(/src="\/api\/v1\/threads\//g) ?? []).length, 2);
    const portable = (await store.renderPortableHtml(record)).toString();
    assert.match(portable, /data:image\/png;base64/);
    const unrelated: Array<Record<string, any>> = [{ index: 0, messages: [{ role: "assistant", text: `[review](<${uri(html)}>)` }] }];
    await projectAntigravityMedia(store, other, {}, [{}], unrelated, new Set(), directory);
    assert.equal(unrelated[0]!.attachments.length, 1);
    await assert.rejects(store.get(`ag-${other}`, view[0]!.attachments[0].id), /not found/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("sidecar html-preview and excel-viewer links rewrite to protected routes and subdirectory HTML resolves workspace sibling assets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-sidecar-html-"));
  try {
    const workspace = join(directory, "project");
    const reviewDir = join(workspace, "06_审核页");
    const imageDir = join(workspace, "02_出图");
    const outsideDir = join(directory, "outside");
    for (const dir of [reviewDir, imageDir, outsideDir]) await mkdir(dir, { recursive: true });
    const htmlPath = join(reviewDir, "终审页.html");
    const xlsxPath = join(workspace, "分镜表.xlsx");
    const shotPath = join(imageDir, "shot.png");
    const secretPath = join(outsideDir, "secret.png");
    await writeFile(shotPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await writeFile(secretPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await writeFile(xlsxPath, "spreadsheet");
    await writeFile(htmlPath, `<!doctype html><html><head></head><body><img src="../02_出图/shot.png"><img src="../../outside/secret.png"></body></html>`);

    const htmlSidecar = `sidecar://html-preview/html/?file=${encodeURIComponent(htmlPath)}`;
    const xlsxSidecar = `sidecar://excel-viewer/excel/?file=${encodeURIComponent(xlsxPath)}&sheet=Sheet1`;
    const swarmSidecar = "sidecar://swarm/swarm_board/?auto_open=false";
    const view: Array<Record<string, any>> = [{
      index: 0,
      messages: [{ role: "assistant", text: `[预览 终审页.html](${htmlSidecar}) [预览 分镜表.xlsx](${xlsxSidecar}) [板](${swarmSidecar})` }],
    }];
    const store = new ThreadMediaStore([], undefined, [], directory);
    await projectAntigravityMedia(store, id, { trajectoryMetadata: { workspaceUris: [uri(workspace)] } }, [{}], view, new Set(), directory);

    assert.equal(view[0]!.attachments.length, 2);
    const rewritten = view[0]!.messages[0]!.text as string;
    assert.match(rewritten, /\[预览 终审页\.html\]\(\/api\/v1\/threads\/ag-[0-9a-f-]+\/media\/[0-9a-f]{40}\/preview\?/u);
    assert.match(rewritten, /\[预览 分镜表\.xlsx\]\(\/api\/v1\/threads\/ag-[0-9a-f-]+\/media\/[0-9a-f]{40}\?/u);
    assert.ok(rewritten.includes(swarmSidecar));

    const htmlAtt = view[0]!.attachments.find((item: { displayName: string }) => item.displayName === "终审页.html");
    assert.ok(htmlAtt);
    const record = await store.get(`ag-${id}`, htmlAtt.id);
    const { html } = await store.renderOnlineHtmlWithMeta(record, "http://192.168.1.3:43127", "host-control-token");
    const rendered = html.toString("utf8");
    assert.match(rendered, /\/api\/v1\/view-resources\/ag-[0-9a-f-]+\/[0-9a-f]{40}\?[^"]*filename=shot\.png/u);
    assert.match(rendered, /越权或受保护路径已拦截：secret\.png/u);
    assert.match(rendered, /memStore=/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("extracts inline-media show_media MCP tool steps into inlineMedia with titles, captions, and stream URLs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ag-show-media-"));
  try {
    const dir = join(directory, "中文目录");
    await mkdir(dir, { recursive: true });
    const clip = join(dir, "01_雪崩.mp4");
    const track = join(dir, "02_配乐.mp3");
    const missingClip = join(dir, "03_missing.mp4");
    await writeFile(clip, Buffer.from("00000018ftypmp4200000000mp42isom"));
    await writeFile(track, Buffer.from("ID3dummy"));

    const raw = [
      {
        type: "CORTEX_STEP_TYPE_MCP_TOOL",
        status: "CORTEX_STEP_STATUS_DONE",
        mcpTool: {
          serverName: "inline-media_player",
          toolCall: {
            id: "call_1",
            name: "show_media",
            argumentsJson: JSON.stringify({
              title: "第三幕 480P 样片",
              items: [
                { path: clip, title: "01｜雪崩扑帐 6s", caption: "寒月雪崩吞没孤帐", kind: "video" },
                { path: track, title: "02｜主题配乐", caption: "测试音频", kind: "audio" },
                { path: missingClip, title: "03｜缺失样本", kind: "video" },
              ],
            }),
          },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        status: "CORTEX_STEP_STATUS_DONE",
        plannerResponse: {},
      },
    ];
    const view: Array<Record<string, any>> = [
      { index: 10, messages: [] },
      { index: 11, messages: [{ role: "assistant", text: `![误写图片语法的视频](<${uri(clip)}>)` }] },
    ];
    const store = new ThreadMediaStore();
    await projectAntigravityMedia(store, id, {}, raw, view);

    const inlineMedia = view[0]!.inlineMedia;
    assert.ok(inlineMedia);
    assert.equal(inlineMedia.title, "第三幕 480P 样片");
    assert.equal(inlineMedia.items.length, 3);
    assert.equal(inlineMedia.items[0].kind, "video");
    assert.equal(inlineMedia.items[0].title, "01｜雪崩扑帐 6s");
    assert.equal(inlineMedia.items[0].caption, "寒月雪崩吞没孤帐");
    assert.match(inlineMedia.items[0].streamUrl, /disposition=inline$/u);
    assert.match(inlineMedia.items[0].downloadUrl, /disposition=attachment$/u);
    assert.equal(inlineMedia.items[0].missing, undefined);
    assert.equal(inlineMedia.items[1].kind, "audio");
    assert.equal(inlineMedia.items[2].missing, true);

    const record = await store.get(`ag-${id}`, inlineMedia.items[0].id);
    assert.equal(record.mimeType, "video/mp4");

    // Markdown image syntax pointing to an mp4 must remain kind "file", never "image".
    assert.equal(view[1]!.attachments[0].kind, "file");
    assert.equal(view[1]!.attachments[0].mimeType, "video/mp4");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
