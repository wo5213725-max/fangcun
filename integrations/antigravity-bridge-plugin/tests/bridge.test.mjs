import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBridgeHandler, extractLatestHttpPorts, parseLoopbackPort, readDaemonHubPorts, SERVICE_PREFIX } from "../sidecars/bridge/bridge-core.mjs";

const CASCADE_ID = "01a1ce49-20ed-7a40-b477-f8067c356482";
const CONTROL_TOKEN = "bridge-test-control-token-1234567890abcd";
const CSRF_TOKEN = "upstream-secret-csrf-token-abcdef";

function frame(payload) {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(5);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
}

async function withBridgeFixture(run, options = {}) {
  const tempDir = await mkdtemp(join(tmpdir(), "ag-bridge-test-"));
  const tokenPath = join(tempDir, "control-token.txt");
  await writeFile(tokenPath, `${CONTROL_TOKEN}\n`, "utf8");

  let serverConfigStatus = options.serverConfigStatus ?? 200;
  let sendStatus = options.sendStatus ?? 200;
  let expectedCsrf = options.csrf ?? CSRF_TOKEN;
  const agentApiCalls = [];
  const upstreamCalls = [];
  let staleCount = 0;

  const upstream = http.createServer(async (req, res) => {
    const method = (req.url ?? "").split("/").at(-1);
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (req.headers["x-codeium-csrf-token"] !== expectedCsrf) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    upstreamCalls.push({ method, body });

    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({ updates: { [CASCADE_ID]: { summary: "桌面会话", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 2 } } }));
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write(frame({ updates: { [CASCADE_ID]: { summary: "桌面会话已更新", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 3 } } }));
        }
      }, 20);
      return;
    }
    if (method === "GetServerConfiguration") {
      res.writeHead(serverConfigStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
      return;
    }
    if (method === "SendUserCascadeMessage") {
      res.writeHead(sendStatus, { "content-type": "application/json" });
      res.end(sendStatus === 200 ? "{}" : JSON.stringify({ error: "restricted" }));
      return;
    }
    if (method === "HandleCascadeUserInteraction") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "interaction forbidden" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, method }));
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  const handler = createBridgeHandler({
    dataDir: tempDir,
    controlTokenPath: tokenPath,
    logPaths: options.logPaths ?? [],
    daemonDir: options.daemonDir !== undefined ? options.daemonDir : "",
    isPidAlive: options.isPidAlive,
    staleConfirmDelayMs: options.staleConfirmDelayMs ?? 10,
    env: {
      ANTIGRAVITY_LS_ADDRESS: `localhost:${options.initialPort ?? upstreamPort}`,
      ANTIGRAVITY_CSRF_TOKEN: options.envCsrf !== undefined ? options.envCsrf : CSRF_TOKEN,
    },
    onStaleCredentials: () => {
      staleCount += 1;
    },
    sendViaAgentApi: async (cascadeId, text) => {
      agentApiCalls.push({ cascadeId, text });
    },
  });

  const bridge = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const bridgePort = bridge.address().port;

  try {
    await run({
      bridgeUrl: `http://127.0.0.1:${bridgePort}`,
      upstreamPort,
      agentApiCalls,
      upstreamCalls,
      getStaleCount: () => staleCount,
      setServerConfigStatus: (next) => { serverConfigStatus = next; },
      setSendStatus: (next) => { sendStatus = next; },
      setExpectedCsrf: (next) => { expectedCsrf = next; },
    });
  } finally {
    bridge.closeAllConnections();
    await new Promise((resolve) => bridge.close(resolve));
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("rejects unauthenticated requests, rejects disallowed methods, and forwards allowlisted JSON RPCs", async () => {
  await withBridgeFixture(async ({ bridgeUrl, upstreamCalls }) => {
    const health = await fetch(`${bridgeUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const unauth = await fetch(`${bridgeUrl}${SERVICE_PREFIX}GetServerConfiguration`, { method: "POST", body: "{}" });
    assert.equal(unauth.status, 401);

    const wrongToken = await fetch(`${bridgeUrl}${SERVICE_PREFIX}GetServerConfiguration`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(wrongToken.status, 401);

    const forbidden = await fetch(`${bridgeUrl}${SERVICE_PREFIX}JetboxWriteState`, {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(forbidden.status, 403);

    const ok = await fetch(`${bridgeUrl}${SERVICE_PREFIX}GetServerConfiguration`, {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(ok.status, 200);
    const json = await ok.json();
    assert.equal(json.config.subclientType, "hub");
    assert.equal(upstreamCalls.some((item) => item.method === "GetServerConfiguration"), true);
    assert.equal(upstreamCalls.some((item) => item.method === "JetboxWriteState"), false);
  });
});

test("streams Connect JetboxSubscribeToSummaries frames transparently", async () => {
  await withBridgeFixture(async ({ bridgeUrl }) => {
    const controller = new AbortController();
    const res = await fetch(`${bridgeUrl}${SERVICE_PREFIX}JetboxSubscribeToSummaries`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/connect+json",
        "connect-protocol-version": "1",
      },
      body: Buffer.from([0, 0, 0, 0, 2, 123, 125]),
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    let buffer = Buffer.alloc(0);
    const frames = [];
    while (frames.length < 2) {
      const part = await reader.read();
      assert.equal(part.done, false);
      buffer = Buffer.concat([buffer, Buffer.from(part.value)]);
      while (buffer.length >= 5) {
        const len = buffer.readUInt32BE(1);
        if (buffer.length < 5 + len) break;
        frames.push(JSON.parse(buffer.subarray(5, 5 + len).toString("utf8")));
        buffer = buffer.subarray(5 + len);
      }
    }
    controller.abort();
    assert.equal(frames[0].updates[CASCADE_ID].summary, "桌面会话");
    assert.equal(frames[1].updates[CASCADE_ID].stepCount, 3);
  });
});

test("falls back to agentapi only when explicitly allowed via x-relay-allow-agentapi=1", async () => {
  await withBridgeFixture(async ({ bridgeUrl, agentApiCalls }) => {
    const blocked = await fetch(`${bridgeUrl}${SERVICE_PREFIX}SendUserCascadeMessage`, {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        cascadeId: CASCADE_ID,
        items: [{ text: "切换了模型不应静默降级" }],
      }),
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.headers.get("x-bridge-dispatched"), "false");
    assert.equal(agentApiCalls.length, 0);

    const res = await fetch(`${bridgeUrl}${SERVICE_PREFIX}SendUserCascadeMessage`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        "content-type": "application/json",
        "x-relay-allow-agentapi": "1",
      },
      body: JSON.stringify({
        cascadeId: CASCADE_ID,
        items: [{ text: "来自手机端的测试消息" }],
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {});
    assert.deepEqual(agentApiCalls, [{ cascadeId: CASCADE_ID, text: "来自手机端的测试消息" }]);

    const interaction = await fetch(`${bridgeUrl}${SERVICE_PREFIX}HandleCascadeUserInteraction`, {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ cascadeId: CASCADE_ID }),
    });
    assert.equal(interaction.status, 403);
  }, { sendStatus: 403 });
});

test("triggers stale-credentials callback when upstream rotates CSRF token and prevents missing-csrf storm", async () => {
  await withBridgeFixture(async ({ bridgeUrl, getStaleCount }) => {
    const readyz = await fetch(`${bridgeUrl}/readyz`, { headers: { authorization: `Bearer ${CONTROL_TOKEN}` } });
    assert.equal(readyz.status, 200);
    assert.equal((await readyz.json()).state, "no-credentials");

    const res = await fetch(`${bridgeUrl}${SERVICE_PREFIX}ListProjects`, {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("x-bridge-dispatched"), "false");
    assert.equal(getStaleCount(), 0);
  }, { envCsrf: "" });

  await withBridgeFixture(async ({ bridgeUrl, getStaleCount, setExpectedCsrf }) => {
    const readyBefore = await fetch(`${bridgeUrl}/readyz`, { headers: { authorization: `Bearer ${CONTROL_TOKEN}` } });
    assert.equal((await readyBefore.json()).state, "ready");

    setExpectedCsrf("newer-generation-token");
    const readyStale = await fetch(`${bridgeUrl}/readyz`, { headers: { authorization: `Bearer ${CONTROL_TOKEN}` } });
    assert.equal((await readyStale.json()).state, "stale");

    const res = await fetch(`${bridgeUrl}${SERVICE_PREFIX}ListProjects`, {
      method: "POST",
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("x-bridge-dispatched"), "false");
    assert.equal(getStaleCount(), 1);
  });
});

test("parses loopback addresses and latest log ports accurately", () => {
  assert.equal(parseLoopbackPort("localhost:53654"), 53654);
  assert.equal(parseLoopbackPort("http://127.0.0.1:43127"), 43127);
  assert.equal(parseLoopbackPort("https://127.0.0.1:43127"), null);
  assert.equal(parseLoopbackPort("192.168.1.3:53654"), null);
  assert.deepEqual(
    extractLatestHttpPorts("listening on random port at 50001 for HTTP\nother\nlistening on random port at 50002 for HTTP\nlistening on random port at 50001 for HTTP"),
    [50001, 50002],
  );
});

test("recovers upstream HTTP port from daemon/hub_*.json when log tail no longer contains startup line", async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), "ag-daemon-test-"));
  try {
    await withBridgeFixture(async ({ bridgeUrl, upstreamPort }) => {
      // Write a dead PID descriptor and a live PID descriptor pointing at the real upstream port.
      await writeFile(join(daemonDir, "hub_59999.json"), JSON.stringify({ pid: 999991, httpPort: 59999, csrfToken: "dead" }), "utf8");
      await writeFile(join(daemonDir, `hub_${upstreamPort}.json`), JSON.stringify({ pid: process.pid, httpPort: upstreamPort, csrfToken: CSRF_TOKEN }), "utf8");

      const ports = await readDaemonHubPorts(daemonDir, (pid) => pid === process.pid);
      assert.deepEqual(ports, [upstreamPort]);

      // Initial port is unreachable (closed), logPaths is empty, so bridge must recover via daemonDir.
      const ready = await fetch(`${bridgeUrl}/readyz`, { headers: { authorization: `Bearer ${CONTROL_TOKEN}` } });
      assert.equal(ready.status, 200);
      assert.equal((await ready.json()).state, "ready");

      const res = await fetch(`${bridgeUrl}${SERVICE_PREFIX}ListProjects`, {
        method: "POST",
        headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(res.status, 200);
    }, { initialPort: 1, daemonDir, isPidAlive: (pid) => pid === process.pid });
  } finally {
    await rm(daemonDir, { recursive: true, force: true });
  }
});
