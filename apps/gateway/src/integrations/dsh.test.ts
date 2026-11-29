import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import type { GatewayConfig } from "../config.js";
import { createGateway } from "../server.js";
import { adaptDshHtml } from "./dsh.js";

async function fixture(run: (gateway: Awaited<ReturnType<typeof createGateway>>, seen: Array<{ url: string; headers: import("node:http").IncomingHttpHeaders; body: string }>, setOffline: (offline: boolean) => void, restart: () => Promise<Awaited<ReturnType<typeof createGateway>>>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "relay-dsh-http-"));
  const token = "d".repeat(43), seen: Array<{ url: string; headers: import("node:http").IncomingHttpHeaders; body: string }> = [];
  let offline = false;
  const upstream = createServer(async (request, response) => {
    let body = ""; for await (const part of request) body += part;
    seen.push({ url: request.url!, headers: request.headers, body });
    if (request.headers["x-fangcun-token"] !== token) { response.writeHead(401).end(); return; }
    if (offline) { response.writeHead(503).end("not ready"); return; }
    if (request.url === "/") { response.setHeader("content-type", "text/html"); response.end('<html><head></head><body><header><div class="brand">DSH Desktop</div></header><script>fetch("/api/rpc");new EventSource(\'/api/session/stream?sessionId=x\');(async()=>{await loadSessions();await openRecentSession()})()</script><img src="/brand-logo/light"></body></html>'); }
    else if (request.url === "/app-icon") { response.writeHead(404).end(); }
    else if (request.url?.startsWith("/api/session/stream")) { response.setHeader("content-type", "text/event-stream"); response.end('event: snapshot\ndata: {"hello":"world"}\n\n'); }
    else { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ ok: true, value: { items: [{ sessionId: "sample" }] } })); }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(upstream.address() as import("node:net").AddressInfo).port}`;
  const tokenPath = join(directory, "dsh-token"); await writeFile(tokenPath, token);
  const config: GatewayConfig = { host: "127.0.0.1", port: 43127, dataDir: directory, workspaceRoot: directory, codexPath: "codex", webRoot: directory,
    allowedOrigins: new Set(["https://relay.example.test"]), lanOrigins: new Set(), clientOrigins: { lan: [], public: ["https://relay.example.test"] }, controlToken: "h".repeat(48), controlTokenPath: null, requestTimeoutMs: 500,
    dsh: { origin, tokenPath } };
  let gateway = await createGateway(config);
  try { await run(gateway, seen, (value) => { offline = value; }, async () => { await gateway.close(); gateway = await createGateway(config); return gateway; }); }
  finally { await gateway.close(); upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
}
const host = { authorization: `Bearer ${"h".repeat(48)}` };

test("DSH routes require Relay authorization and block desktop/admin and untrusted origins", async () => {
  await fixture(async (gateway, seen) => {
    for (const url of ["/dsh/", "/dsh/api/status", "/api/v1/integrations/dsh/status"]) assert.equal((await gateway.app.inject({ url })).statusCode, 401);
    assert.equal(seen.length, 0);
    assert.equal((await gateway.app.inject({ url: "/dsh/", headers: { ...host, origin: "https://evil.example" } })).statusCode, 403);
    for (const url of ["/dsh/desktop", "/dsh/desktop/status", "/dsh/pair", "/dsh/api/admin", "/dsh/api/rpc?to=http://evil.test"]) {
      assert.equal((await gateway.app.inject({ url, headers: host })).statusCode, 404);
    }
    assert.equal(seen.length, 0);
  });
});
test("DSH UI, RPC and SSE keep their namespace and never forward Relay credentials", async () => {
  await fixture(async (gateway, seen) => {
    const page = await gateway.app.inject({ url: "/dsh/", headers: host });
    assert.equal(page.statusCode, 200); assert.match(page.body, /\/dsh\/api\/rpc/); assert.match(page.body, /\/dsh\/api\/session\/stream/); assert.match(page.body, /\/dsh\/brand-logo\/light/);
    assert.match(page.body, /X-CSRF-Token/); assert.equal(page.headers["cache-control"], "no-store");
    assert.match(page.body, /<nav class="relay-app-nav" aria-label="主导航">/);
    assert.match(page.body, /href="\/antigravity"[\s\S]*href="\/dsh\/" aria-current="page"[\s\S]*href="\/threads"[\s\S]*<small>Codex<\/small>[\s\S]*href="\/settings"/);
    assert.match(page.body, /body\.chat-open \.relay-app-nav\{display:none\}/);
    assert.match(page.body, /data-relay-theme|relayTheme/);
    assert.match(page.body, /data-relay-embed|relayEmbed/);
    assert.match(page.headers["content-security-policy"] as string, /frame-ancestors 'self'/);
    assert.equal(page.body.includes("openRecentSession()"), false);
    assert.equal(page.body.includes("relay-dsh-connect"), false);
    const icon = await gateway.app.inject({ url: "/dsh/app-icon", headers: host });
    assert.equal(icon.statusCode, 302);
    assert.equal(icon.headers.location, "/icon.svg");
    assert.equal(page.body.includes("d".repeat(43)), false); assert.equal(page.body.includes("h".repeat(48)), false);
    const rpc = await gateway.app.inject({ method: "POST", url: "/dsh/api/rpc", headers: { ...host, cookie: "arbitrary=private" }, payload: { method: "session.history", payload: { sessionId: "sample" } } });
    assert.equal(rpc.statusCode, 200); assert.deepEqual(JSON.parse(seen.at(-1)!.body), { method: "session.history", payload: { sessionId: "sample" } });
    assert.equal(seen.at(-1)!.headers.authorization, undefined); assert.equal(seen.at(-1)!.headers.cookie, undefined);
    assert.equal(seen.at(-1)!.headers["x-fangcun-token"], "d".repeat(43));
    const stream = await gateway.app.inject({ url: "/dsh/api/session/stream?sessionId=sample", headers: host });
    assert.equal(stream.statusCode, 200); assert.match(stream.body, /event: snapshot/); assert.equal(stream.headers["x-accel-buffering"], "no");
  });
});
test("paired devices must supply their own CSRF, and recover after DSH becomes available again", async () => {
  await fixture(async (gateway, _seen, setOffline) => {
    const pairing = await gateway.app.inject({ method: "POST", url: "/api/v1/admin/pairing", headers: host, payload: {} });
    const complete = await gateway.app.inject({ method: "POST", url: "/api/v1/pairing/complete", headers: { origin: "https://relay.example.test" }, payload: { code: pairing.json().data.code, deviceName: "DSH test phone" } });
    assert.equal(complete.statusCode, 200);
    const cookie = String(complete.headers["set-cookie"]).split(";", 1)[0]!;
    const device = { cookie, origin: "https://relay.example.test" };
    const payload = { method: "session.list", payload: {} };
    assert.equal((await gateway.app.inject({ method: "POST", url: "/dsh/api/rpc", headers: device, payload })).statusCode, 403);
    const allowed = { ...device, "x-csrf-token": complete.json().data.csrfToken };
    assert.equal((await gateway.app.inject({ method: "POST", url: "/dsh/api/rpc", headers: allowed, payload })).statusCode, 200);
    setOffline(true);
    assert.equal((await gateway.app.inject({ url: "/api/v1/integrations/dsh/status", headers: device })).json().data.available, false);
    const recovery = await gateway.app.inject({ url: "/dsh/", headers: device });
    assert.equal(recovery.statusCode, 503); assert.match(recovery.body, /正在连接 DSH/); assert.match(recovery.body, /location.reload/);
    assert.match(recovery.body, /href="\/pair\?next=dsh"/);
    setOffline(false);
    assert.equal((await gateway.app.inject({ url: "/api/v1/integrations/dsh/status", headers: device })).json().data.available, true);
    assert.equal((await gateway.app.inject({ method: "POST", url: "/dsh/api/rpc", headers: allowed, payload })).statusCode, 200);
    const revoked = await gateway.app.inject({ method: "DELETE", url: `/api/v1/devices/${complete.json().data.device.id}`, headers: host, payload: { commandId: crypto.randomUUID() } });
    assert.equal(revoked.statusCode, 200);
    assert.equal((await gateway.app.inject({ url: "/dsh/", headers: device })).statusCode, 401);
  });
});
test("HTML adapter leaves protocol-relative/external URLs and JSON message data alone", () => {
  const result = adaptDshHtml('<head></head><script>fetch("/api/status");fetch("https://other.test/api/status");const x="//cdn.test/a"</script>');
  assert.match(result, /fetch\("\/dsh\/api\/status"\)/); assert.match(result, /https:\/\/other.test\/api\/status/); assert.match(result, /\/\/cdn.test\/a/);
});

test("a Relay device retains DSH access across a complete Gateway recreation", async () => {
  await fixture(async (gateway, _seen, _setOffline, restart) => {
    const pairing = await gateway.app.inject({ method: "POST", url: "/api/v1/admin/pairing", headers: host, payload: {} });
    const complete = await gateway.app.inject({ method: "POST", url: "/api/v1/pairing/complete", headers: { origin: "https://relay.example.test" }, payload: { code: pairing.json().data.code, deviceName: "isolated restart fixture" } });
    const headers = { cookie: String(complete.headers["set-cookie"]).split(";", 1)[0]!, origin: "https://relay.example.test", "x-csrf-token": complete.json().data.csrfToken };
    const next = await restart();
    assert.equal((await next.app.inject({ url: "/dsh/", headers })).statusCode, 200);
    assert.equal((await next.app.inject({ method: "POST", url: "/dsh/api/rpc", headers, payload: { method: "session.list", payload: {} } })).statusCode, 200);
    assert.equal((await next.app.inject({ url: "/dsh/" })).statusCode, 401);
  });
});

test("startup read errors refresh snapshots after recovery without replaying a message", async () => {
  const script = adaptDshHtml("<head></head>").match(/<script>([\s\S]*?)<\/script>/u)![1]!;
  let status = 400, now = 10000, refreshes = 0;
  let scheduled: (() => Promise<void>) | undefined;
  const calls: string[] = [];
  const sandbox = {
    URL, Headers, Date: { now: () => now },
    location: { href: "https://relay.test/dsh/", origin: "https://relay.test" },
    localStorage: { getItem: () => "fixture-csrf" }, document: { hidden: false, getElementById: () => null },
    setTimeout: (callback: () => Promise<void>) => { scheduled = callback; },
    loadWorkspaces: async () => { refreshes++; }, loadSessions: async () => { refreshes++; }, loadHistory: async () => { refreshes++; },
    window: { fetch: async (input: string) => { calls.push(input); return { status, ok: status === 200 }; } },
  };
  vm.runInNewContext(script, sandbox);
  const fetchAdapter = sandbox.window.fetch as unknown as (url: string, init?: unknown) => Promise<unknown>;
  await fetchAdapter("/dsh/api/rpc", { method: "POST", body: '{"method":"session.list"}' });
  status = 200; await fetchAdapter("/dsh/api/status");
  assert.equal(typeof scheduled, "function"); await scheduled!(); assert.equal(refreshes, 3);
  scheduled = undefined; now += 6000; status = 400;
  await fetchAdapter("/dsh/api/rpc", { method: "POST", body: '{"method":"session.prompt"}' });
  status = 200; await fetchAdapter("/dsh/api/status");
  assert.equal(scheduled, undefined); assert.equal(calls.length, 4); assert.equal(refreshes, 3);
});
