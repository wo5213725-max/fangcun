import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGateway } from "../server.js";
import { CodexDesktopBridge, WindowsDesktopPipeTransport, encodeDesktopPipeFrame } from "./codex-desktop-bridge.js";

test("HTTP sends cross the current Windows app-tools pipe once and preserve known/unknown outcomes", { skip: process.platform !== "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-app-tools-http-"));
  const pipeName = `codex-app-tools-relay-test-${process.pid}-${randomUUID()}`;
  const writes: Array<Record<string, unknown>> = [];
  let mode: "accept" | "reject" | "disconnect" = "accept";
  const server = createServer((socket) => {
    let buffered = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 4 || buffered.length < buffered.readUInt32LE(0) + 4) return;
      const request = JSON.parse(buffered.subarray(4, buffered.readUInt32LE(0) + 4).toString("utf8"));
      const result = request.method === "tools/list"
        ? { tools: [{ namespace: "codex_app", name: "send_message_to_thread" }] }
        : { success: mode === "accept", contentItems: [] };
      if (request.method === "tools/call") {
        assert.equal(request.params.namespace, "codex_app");
        assert.equal(request.params.tool, "send_message_to_thread");
        assert.equal(request.params.callerSource, "codex");
        writes.push(request.params.arguments);
        if (mode === "disconnect") { socket.destroy(); return; }
      }
      socket.end(encodeDesktopPipeFrame({ jsonrpc: "2.0", id: request.id, result }));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(`\\\\.\\pipe\\${pipeName}`, resolve); });
  const windows = new WindowsDesktopPipeTransport();
  const bridge = new CodexDesktopBridge({ listPipeNames: async () => [pipeName], request: windows.request.bind(windows) });
  const originalSend = CodexDesktopBridge.prototype.sendThreadMessage;
  // The real HTTP/auth/dedup/adapter/pipe stack runs in this isolated test process.
  // Its only Desktop receiver is the named-pipe fixture above.
  CodexDesktopBridge.prototype.sendThreadMessage = originalSend.bind(bridge);
  const token = randomUUID();
  let gateway: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    gateway = await createGateway({
      host: "127.0.0.1", port: 43127, dataDir: directory, workspaceRoot: directory,
      codexPath: "codex", allowedOrigins: new Set(["http://127.0.0.1:43127"]), lanOrigins: new Set(),
      clientOrigins: { lan: [], public: [] }, controlToken: token, controlTokenPath: null, requestTimeoutMs: 1000,
    });
    Object.defineProperties(gateway.manager, {
      status: { configurable: true, value: { state: "ready", compatible: true } },
      canWrite: { configurable: true, value: true },
    });
    const send = (commandId: string) => gateway!.app.inject({
      method: "POST", url: "/api/v1/threads/fixture-thread/turns",
      headers: { authorization: `Bearer ${token}` },
      payload: { commandId, text: "fixture message", model: "gpt-6-astra", effort: "low" },
    });
    const accepted = randomUUID();
    assert.equal((await send(accepted)).statusCode, 200);
    assert.equal((await send(accepted)).statusCode, 200);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], { threadId: "fixture-thread", prompt: "fixture message", model: "gpt-6-astra", thinking: "low" });

    mode = "reject";
    const rejected = randomUUID();
    const refusal = await send(rejected);
    assert.equal(refusal.statusCode, 503);
    assert.equal(refusal.json().error.code, "DESKTOP_THREAD_UNAVAILABLE");
    mode = "accept";
    assert.equal((await send(rejected)).statusCode, 200);
    assert.equal(writes.length, 3);

    mode = "disconnect";
    const uncertain = randomUUID();
    const lost = await send(uncertain);
    assert.equal(lost.statusCode, 409);
    assert.equal(lost.json().error.code, "COMMAND_OUTCOME_UNKNOWN");
    mode = "accept";
    assert.equal((await send(uncertain)).statusCode, 409);
    assert.equal(writes.length, 4, "an uncertain write must not be replayed after recovery");
  } finally {
    CodexDesktopBridge.prototype.sendThreadMessage = originalSend;
    await gateway?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
