import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import type { GatewayConfig } from "../config.js";
import { createGateway } from "../server.js";
import {
  HostAppsManager,
  registerHostAppsIntegration,
  resolveHostAppsConfig,
  type DesktopLaunchTarget,
} from "./host-apps.js";

function createFakeChild(pid = 4242): ChildProcess & EventEmitter {
  const emitter = new EventEmitter() as ChildProcess & EventEmitter;
  Object.defineProperty(emitter, "pid", { value: pid, configurable: true });
  return emitter;
}

test("resolveHostAppsConfig supports .exe, .lnk, and MSIX AUMID while rejecting unsafe values", () => {
  const existing = new Set([
    "C:\\Users\\Demo\\Desktop\\Antigravity Proxy.lnk",
    "C:\\Program Files\\DSH Desktop\\DSH Desktop.exe",
    "C:\\Users\\Demo\\AppData\\Local\\Packages\\OpenAI.Codex_2p2nqsd0c76g0",
    "D:\\Tools\\windows-mcp.exe",
  ]);
  const resolved = resolveHostAppsConfig(
    "C:\\Data",
    { origin: "http://127.0.0.1:43135", tokenPath: "C:\\Data\\token.txt" },
    {
      env: {
        ProgramFiles: "C:\\Program Files",
        LOCALAPPDATA: "C:\\Users\\Demo\\AppData\\Local",
      },
      exists: (p) => existing.has(p),
      readConfigFile: () =>
        JSON.stringify({
          antigravity: { launchPath: "C:\\Users\\Demo\\Desktop\\Antigravity Proxy.lnk" },
          dsh: { executablePath: "relative\\bad.exe" },
          windowsMcp: { executablePath: "D:\\Tools\\windows-mcp.exe", port: 8123 },
        }),
    },
  );
  assert.deepEqual(resolved.antigravityTarget, {
    kind: "path",
    path: "C:\\Users\\Demo\\Desktop\\Antigravity Proxy.lnk",
  });
  assert.deepEqual(resolved.dshTarget, {
    kind: "path",
    path: "C:\\Program Files\\DSH Desktop\\DSH Desktop.exe",
  });
  assert.equal(resolved.dshPort, 43135);
  assert.deepEqual(resolved.codexTarget, {
    kind: "aumid",
    aumid: "OpenAI.Codex_2p2nqsd0c76g0!App",
  });
  assert.equal(resolved.windowsMcpExecutable, "D:\\Tools\\windows-mcp.exe");
  assert.equal(resolved.windowsMcpPort, 8123);

  const invalid = resolveHostAppsConfig(
    "C:\\Data",
    undefined,
    {
      env: {},
      exists: () => true,
      readConfigFile: () =>
        JSON.stringify({
          antigravity: { launchPath: "C:\\Tools\\script.ps1" },
          dsh: { executablePath: "C:\\Tools\\script.bat" },
          codex: { appUserModelId: "bad aumid & calc" },
          windowsMcp: { executablePath: "C:\\Tools\\missing.cmd", port: 80 },
        }),
    },
  );
  assert.equal(invalid.antigravityTarget, null);
  assert.equal(invalid.dshTarget, null);
  assert.equal(invalid.codexTarget, null);
  assert.equal(invalid.windowsMcpExecutable, null);
  assert.equal(invalid.windowsMcpPort, 8000);
});

test("HostAppsManager starts Antigravity, DSH, and Codex Desktop idempotently and refuses remote stop for AI clients", async () => {
  const launchedTargets: DesktopLaunchTarget[] = [];
  let agRunning = false;
  let dshProcessUp = false;
  let dshPortUp = false;
  let codexPipeUp = false;
  let codexGuiUp = false;

  const manager = new HostAppsManager("C:\\Data", undefined, {
    env: {},
    exists: (p) =>
      p === "C:\\Users\\Demo\\Desktop\\Antigravity Proxy.lnk" ||
      p === "C:\\Program Files\\DSH Desktop\\DSH Desktop.exe",
    readConfigFile: () =>
      JSON.stringify({
        antigravity: { launchPath: "C:\\Users\\Demo\\Desktop\\Antigravity Proxy.lnk" },
        dsh: { executablePath: "C:\\Program Files\\DSH Desktop\\DSH Desktop.exe" },
        codex: { appUserModelId: "OpenAI.Codex_2p2nqsd0c76g0!App" },
      }),
    probeTcp: async (_host, port) => (port === 43130 ? dshPortUp : false),
    probePipe: async () => codexPipeUp,
    isProcessRunning: async (imageName) => {
      if (imageName === "Antigravity.exe") return agRunning;
      if (imageName === "DSH Desktop.exe") return dshProcessUp;
      if (imageName === "ChatGPT.exe") return codexGuiUp;
      return false;
    },
    launchDetachedTarget: async (target) => {
      launchedTargets.push(target);
      if (target.kind === "aumid") {
        codexGuiUp = true;
      } else if (target.path.includes("Antigravity")) {
        agRunning = true;
      } else {
        dshProcessUp = true;
      }
    },
    sleep: async () => undefined,
    startWaitTimeoutMs: 500,
  });

  const agStarted = await manager.start("antigravity");
  assert.equal(agStarted.running, true);
  assert.equal(agStarted.state, "running");

  const dshStarted = await manager.start("dsh");
  assert.equal(dshStarted.running, true);
  assert.equal(dshStarted.state, "starting");
  dshPortUp = true;
  const dshSecond = await manager.start("dsh");
  assert.equal(dshSecond.state, "running");

  const codexStarted = await manager.start("codex");
  assert.equal(codexStarted.running, true);
  assert.equal(codexStarted.state, "starting");
  codexPipeUp = true;
  const codexSecond = await manager.start("codex");
  assert.equal(codexSecond.state, "running");

  assert.equal(launchedTargets.length, 3);
  assert.deepEqual(launchedTargets[2], { kind: "aumid", aumid: "OpenAI.Codex_2p2nqsd0c76g0!App" });

  for (const id of ["antigravity", "dsh", "codex"] as const) {
    await assert.rejects(
      () => manager.stop(id),
      (error: Error & { statusCode?: number; code?: string }) =>
        error.statusCode === 400 && error.code === "HOST_APP_STOP_UNSUPPORTED",
    );
  }
});

test("HostAppsManager starts windows-mcp with telemetry disabled, stops managed tree cleanly, and refuses stopping unmanaged external instance", async () => {
  let mcpPortUp = false;
  const spawnedCalls: Array<{ exe: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const killedPids: number[] = [];
  let currentChild: (ChildProcess & EventEmitter) | null = null;

  const manager = new HostAppsManager("C:\\Data", undefined, {
    env: { SYSTEMROOT: "C:\\Windows" },
    exists: (p) => p === "D:\\Tools\\windows-mcp.exe",
    readConfigFile: () =>
      JSON.stringify({ windowsMcp: { executablePath: "D:\\Tools\\windows-mcp.exe", port: 8000 } }),
    probeTcp: async (_host, port) => (port === 8000 ? mcpPortUp : false),
    probePipe: async () => false,
    isProcessRunning: async () => false,
    spawnManagedService: (exe, args, env) => {
      spawnedCalls.push({ exe, args, env });
      currentChild = createFakeChild(7788);
      mcpPortUp = true;
      return currentChild;
    },
    killProcessTree: async (pid) => {
      killedPids.push(pid);
      mcpPortUp = false;
      currentChild?.emit("exit", 0);
    },
    sleep: async () => undefined,
    now: () => "2026-11-30T08:00:00.000Z",
    startWaitTimeoutMs: 500,
    stopWaitTimeoutMs: 500,
  });

  const started = await manager.start("windows-mcp");
  assert.equal(started.running, true);
  assert.equal(started.state, "running");
  assert.equal(started.managed, true);
  assert.equal(started.startedAt, "2026-11-30T08:00:00.000Z");
  assert.equal(spawnedCalls.length, 1);
  assert.deepEqual(spawnedCalls[0]?.args, [
    "serve",
    "--transport",
    "streamable-http",
    "--host",
    "127.0.0.1",
    "--port",
    "8000",
  ]);
  assert.equal(spawnedCalls[0]?.env.ANONYMIZED_TELEMETRY, "false");
  assert.equal(spawnedCalls[0]?.env.PYTHONIOENCODING, "utf-8");

  const stopped = await manager.stop("windows-mcp");
  assert.deepEqual(killedPids, [7788]);
  assert.equal(stopped.running, false);
  assert.equal(stopped.managed, false);

  mcpPortUp = true;
  await assert.rejects(
    () => manager.stop("windows-mcp"),
    (error: Error & { statusCode?: number; code?: string }) =>
      error.statusCode === 409 && error.code === "HOST_APP_UNMANAGED",
  );
  assert.deepEqual(killedPids, [7788]);
});

test("HostAppsManager reports early exit when windows-mcp crashes during startup", async () => {
  const manager = new HostAppsManager("C:\\Data", undefined, {
    env: {},
    exists: (p) => p === "D:\\Tools\\windows-mcp.exe",
    readConfigFile: () =>
      JSON.stringify({ windowsMcp: { executablePath: "D:\\Tools\\windows-mcp.exe" } }),
    probeTcp: async () => false,
    probePipe: async () => false,
    isProcessRunning: async () => false,
    spawnManagedService: () => {
      const child = createFakeChild(9001);
      setImmediate(() => child.emit("exit", 2));
      return child;
    },
    sleep: async () => new Promise((resolve) => setTimeout(resolve, 10)),
    startWaitTimeoutMs: 500,
  });

  await assert.rejects(
    () => manager.start("windows-mcp"),
    (error: Error & { statusCode?: number; code?: string }) =>
      error.statusCode === 502 && error.code === "HOST_APP_EXITED_EARLY",
  );
});

test("registerHostAppsIntegration cleans up managed process on Fastify close and rejects unknown appId", async () => {
  const killedPids: number[] = [];
  let portUp = false;
  const app = Fastify({ logger: false });
  registerHostAppsIntegration(app, "C:\\Data", undefined, {
    env: {},
    exists: (p) => p === "D:\\Tools\\windows-mcp.exe",
    readConfigFile: () =>
      JSON.stringify({ windowsMcp: { executablePath: "D:\\Tools\\windows-mcp.exe" } }),
    probeTcp: async (_host, port) => (port === 8000 ? portUp : false),
    probePipe: async () => false,
    isProcessRunning: async () => false,
    spawnManagedService: () => {
      portUp = true;
      return createFakeChild(5566);
    },
    killProcessTree: async (pid) => {
      killedPids.push(pid);
      portUp = false;
    },
    sleep: async () => undefined,
  });

  const unknown = await app.inject({ method: "POST", url: "/api/v1/host-apps/calc/start" });
  assert.equal(unknown.statusCode, 404);

  const started = await app.inject({ method: "POST", url: "/api/v1/host-apps/windows-mcp/start" });
  assert.equal(started.statusCode, 200);
  assert.equal(JSON.parse(started.body).data.app.running, true);

  await app.close();
  assert.deepEqual(killedPids, [5566]);
});

test("Gateway host-apps routes require Relay authentication and return all four apps", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-host-apps-"));
  const config: GatewayConfig = {
    host: "127.0.0.1",
    port: 43127,
    dataDir: directory,
    workspaceRoot: directory,
    codexPath: "codex",
    webRoot: directory,
    allowedOrigins: new Set(["https://relay.example.test"]),
    lanOrigins: new Set(),
    clientOrigins: { lan: [], public: ["https://relay.example.test"] },
    controlToken: "h".repeat(48),
    controlTokenPath: null,
    requestTimeoutMs: 500,
  };
  const gateway = await createGateway(config);
  try {
    assert.equal((await gateway.app.inject({ url: "/api/v1/host-apps" })).statusCode, 401);
    assert.equal(
      (await gateway.app.inject({ method: "POST", url: "/api/v1/host-apps/codex/start", headers: { "content-type": "application/json" }, payload: "{}" })).statusCode,
      401,
    );
    const authorized = await gateway.app.inject({
      url: "/api/v1/host-apps",
      headers: { authorization: `Bearer ${"h".repeat(48)}` },
    });
    assert.equal(authorized.statusCode, 200);
    const parsed = JSON.parse(authorized.body) as { data: { apps: Array<{ id: string }> } };
    assert.deepEqual(
      parsed.data.apps.map((a) => a.id),
      ["antigravity", "dsh", "codex", "windows-mcp"],
    );
  } finally {
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  }
});
