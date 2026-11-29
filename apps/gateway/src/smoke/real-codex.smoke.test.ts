import assert from "node:assert/strict";
import { mkdtemp, opendir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexAdapter } from "../adapter/codex-adapter.js";
import { AppServerProcessManager } from "../app-server/process-manager.js";
import type { GatewayConfig } from "../config.js";
import { GatewayDatabase } from "../state/database.js";

const enabled = process.env.CODEX_GATEWAY_SMOKE === "1";
const threadId = process.env.CODEX_SMOKE_THREAD_ID;

test("real Codex read-only history smoke", { skip: !enabled, timeout: 120_000 }, async (context) => {
  if (threadId === undefined || threadId.trim() === "") {
    context.skip("CODEX_SMOKE_THREAD_ID must identify an existing thread");
    return;
  }
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const sessionPath = await findSession(join(codexHome, "sessions"), threadId);
  assert.notEqual(sessionPath, null, "The requested thread must have a local JSONL session file");
  const before = await stat(sessionPath!);
  const dataDir = await mkdtemp(join(tmpdir(), "codex-gateway-smoke-"));
  const config: GatewayConfig = {
    host: "127.0.0.1",
    port: 43_127,
    dataDir,
    workspaceRoot: process.cwd(),
    codexPath: process.env.FANGCUN_CODEX_PATH ?? "codex",
    allowedOrigins: new Set(),
    lanOrigins: new Set(),
    clientOrigins: { lan: [], public: [] },
    controlToken: "smoke-test-token-never-used-outside-process",
    controlTokenPath: null,
    requestTimeoutMs: 60_000,
  };
  const database = new GatewayDatabase(dataDir);
  const manager = new AppServerProcessManager(config);
  const adapter = new CodexAdapter(manager, database, config.workspaceRoot);
  try {
    await manager.start();
    const lists = await adapter.listEveryThread();
    const all = [...lists.nonArchived, ...lists.archived] as Array<{ id?: unknown }>;
    assert.ok(all.some((thread) => thread.id === threadId), "thread/list must return the configured thread");
    const read = await adapter.readThread(threadId);
    assert.equal(extractThreadId(read), threadId);
  } finally {
    await manager.stop();
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  }
  const after = await stat(sessionPath!);
  assert.equal(after.size, before.size, "read-only smoke must not change the session size");
  assert.equal(after.mtimeMs, before.mtimeMs, "read-only smoke must not change the session mtime");
});

async function findSession(root: string, id: string): Promise<string | null> {
  const directory = await opendir(root);
  for await (const entry of directory) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const found = await findSession(path, id);
      if (found !== null) return found;
    } else if (entry.isFile() && entry.name.endsWith(`${id}.jsonl`)) {
      return path;
    }
  }
  return null;
}

function extractThreadId(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const thread = (value as Record<string, unknown>).thread;
  if (typeof thread !== "object" || thread === null || Array.isArray(thread)) return null;
  const id = (thread as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}
