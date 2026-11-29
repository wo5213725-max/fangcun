import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { createLanListener } from "./lan-listener.js";
import { createGateway } from "./server.js";

async function eventually(fn: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("listener did not become available");
}
async function get(url: string, headers?: Record<string, string>) {
  try {
    return await fetch(url, headers ? { headers } : {});
  } catch {
    return undefined;
  }
}
function websocket(url: string, origin: string, token?: string): Promise<boolean> {
  return new Promise(resolve => {
    const ws = new WebSocket(url, ["codex-gateway-v1"], { origin, headers: token ? { authorization: `Bearer ${token}` } : {} });
    ws.once("open", () => {
      ws.close();
      resolve(true);
    });
    ws.once("error", () => resolve(false));
  });
}
test("LAN retry survives a temporarily unavailable port, then closes without rebinding", async () => {
  const blocker = createServer();
  await new Promise<void>(r => blocker.listen(0, "127.0.0.1", r));
  const port = (blocker.address() as { port: number }).port;
  const lan = createLanListener("127.0.0.1", port, (_req, res) => res.end("ok"), () => {}, 30);
  lan.start();
  lan.start();
  await new Promise(r => setTimeout(r, 100));
  await new Promise<void>(r => blocker.close(() => r()));
  await eventually(async () => (await get(`http://127.0.0.1:${port}`))?.status === 200);
  const socket = connect(port, "127.0.0.1");
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await lan.close();
  await closed;
  await new Promise(r => setTimeout(r, 120));
  assert.equal(await get(`http://127.0.0.1:${port}`), undefined);
});
test("an unavailable configured address does not crash and can be closed while retrying", async () => {
  const lan = createLanListener("192.168.255.254", 43127, (_req, res) => res.end(), () => {}, 30);
  lan.start();
  await new Promise(r => setTimeout(r, 120));
  await lan.close();
});
test("gateway loopback and private listener share HTTP and websocket authentication", async t => {
  const ip = Object.values(networkInterfaces()).flat().find(x => x && x.family === "IPv4" && !x.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(x.address))?.address;
  if (!ip) return t.skip("no private IPv4 interface");
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as {port: number}).port;
  await new Promise<void>(r => probe.close(() => r()));
  const dir = await mkdtemp(join(tmpdir(), "gateway-lan-"));
  const webRoot = join(dir, "web");
  await mkdir(webRoot);
  await writeFile(join(webRoot, "index.html"), "gateway");
  const origin = `http://${ip}:${port}`;
  const local = `http://127.0.0.1:${port}`;
  const token = "x".repeat(48);
  const gateway = await createGateway({
    host: "127.0.0.1",
    port,
    dataDir: dir,
    workspaceRoot: dir,
    webRoot,
    codexPath: join(dir, "missing-codex"),
    allowedOrigins: new Set([origin, local]),
    lanOrigins: new Set([origin]),
    clientOrigins: { lan: [origin], public: [] },
    controlToken: token,
    controlTokenPath: null,
    requestTimeoutMs: 1000,
  });
  try {
    await gateway.start();
    await eventually(async () => (await get(origin))?.status === 200);
    assert.equal((await get(local))?.status, 200);
    assert.equal(await get(`http://127.0.0.2:${port}`), undefined);
    assert.equal((await get(`${origin}/api/v1/health`))?.status, 401);
    assert.equal((await get(`${origin}/api/v1/health`, {authorization:`Bearer ${token}`,origin}))?.status, 200);
    assert.equal((await get(`${origin}/api/v1/health`, {authorization:`Bearer ${token}`,origin:"https://evil.test"}))?.status, 403);
    assert.equal(await websocket(`ws://${ip}:${port}/api/v1/events`, origin), false);
    assert.equal(await websocket(`ws://${ip}:${port}/api/v1/events`, "https://evil.test", token), false);
    assert.equal(await websocket(`ws://${ip}:${port}/api/v1/events`, origin, token), true);
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.equal(await get(origin), undefined);
  assert.equal(await get(local), undefined);
});

