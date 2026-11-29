import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppServerProcessManager } from "../app-server/process-manager.js";
import type { RpcServerRequest } from "../app-server/json-rpc-peer.js";
import { GatewayEventBus } from "../events/event-bus.js";
import { GatewayDatabase } from "../state/database.js";
import { PendingController } from "./pending-controller.js";

class FakeManager extends EventEmitter {
  readonly responses: Array<{ id: number | string; value: unknown }> = [];
  respond(id: number | string, value: unknown): void {
    this.responses.push({ id, value });
  }
  respondError(): void {
    throw new Error("unexpected response error");
  }
}

test("full-access execution approvals are accepted without creating pending work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-pending-test-"));
  const database = new GatewayDatabase(directory);
  const manager = new FakeManager();
  const events = new GatewayEventBus();
  try {
    const controller = new PendingController(manager as unknown as AppServerProcessManager, database, events, directory);
    manager.emit("request", {
      id: 7,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1", command: "pnpm test" },
    } satisfies RpcServerRequest);
    assert.deepEqual(manager.responses, [{ id: 7, value: { decision: "accept" } }]);
    assert.deepEqual(await controller.list(), []);
    assert.deepEqual(events.after(0).events, []);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
