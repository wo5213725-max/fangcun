import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../config.js";
import { createGateway } from "../server.js";

test("explicit thread references reach authenticated detail and signed nested preview routes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-root-route-"));
  const approved = join(directory, "research", "approved");
  const gallery = join(approved, "round2", "gallery.html");
  const image = join(approved, "round2", "image.png");
  const thread = "01a1ce49-20ed-7a40-b477-f8067c356482";
  const other = "01a1ce49-20ed-7a40-b477-f8067c356483";
  const token = "h".repeat(48);
  const before = { data: process.env.FANGCUN_DATA_DIR, token: process.env.FANGCUN_CONTROL_TOKEN, web: process.env.FANGCUN_WEB_ROOT };
  process.env.FANGCUN_DATA_DIR = directory;
  process.env.FANGCUN_CONTROL_TOKEN = token;
  process.env.FANGCUN_WEB_ROOT = directory;
  try {
    await mkdir(join(approved, "round2"), { recursive: true });
    await writeFile(gallery, '<html><body><img src="image.png"></body></html>');
    await writeFile(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(directory, "thread-media-roots.json"), JSON.stringify({ [thread]: [approved] }));
    const config = loadConfig();
    const gateway = await createGateway(config);
    Object.defineProperty(gateway.manager, "request", { value: async (method: string, args: { threadId: string }) => {
      if (method === "thread/read") return { thread: { id: args.threadId, cwd: join(directory, "unrelated", "workspace") } };
      if (method === "thread/turns/list") return { data: [{ id: "turn", items: [{ id: "answer", type: "agentMessage", text: `[review](<${gallery}>)` }] }], nextCursor: null };
      if (method === "thread/queue/list") return { data: [], nextCursor: null };
      throw new Error(`Unexpected RPC: ${method}`);
    } });
    try {
      const headers = { authorization: `Bearer ${token}`, host: new URL([...config.allowedOrigins][0]!).host };
      assert.equal((await gateway.app.inject({ url: `/api/v1/threads/${thread}` })).statusCode, 401);
      const detail = await gateway.app.inject({ url: `/api/v1/threads/${thread}`, headers });
      assert.equal(detail.statusCode, 200);
      const text = detail.json().data.result.turns[0].items[0].text as string;
      const preview = /\((\/api\/v1\/threads\/[^)]+)\)/u.exec(text)?.[1];
      assert.ok(preview, "authorized HTML link is rewritten to an opaque media URL");
      const media = await gateway.app.inject({ url: preview, headers });
      assert.equal(media.statusCode, 200);
      const inner = /src="([^"]+)"/u.exec(media.body)?.[1]?.replaceAll("&amp;", "&");
      assert.ok(inner);
      assert.equal((await gateway.app.inject({ url: new URL(inner).pathname + new URL(inner).search })).statusCode, 200);
      const denied = await gateway.app.inject({ url: `/api/v1/threads/${other}`, headers });
      assert.equal(denied.statusCode, 200);
      const otherText = denied.json().data.result.turns[0].items[0].text as string;
      assert.match(otherText, /\/api\/v1\/threads\//u);
      const id = /\/media\/([0-9a-f]{40})/u.exec(preview)?.[1];
      assert.ok(id);
      const crossThread = await gateway.app.inject({ url: `/api/v1/threads/${other}/media/${id}`, headers });
      assert.equal(crossThread.statusCode, 404);
    } finally {
      await gateway.close();
    }
  } finally {
    for (const [key, value] of Object.entries({ FANGCUN_DATA_DIR: before.data, FANGCUN_CONTROL_TOKEN: before.token, FANGCUN_WEB_ROOT: before.web })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
