import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QueuedSendDispatcher } from "./queued-send-dispatcher.js";
import { GatewayDatabase } from "./state/database.js";

async function withDispatcher(
  run: (database: GatewayDatabase, dispatcher: QueuedSendDispatcher) => Promise<void>,
  adapter: ConstructorParameters<typeof QueuedSendDispatcher>[0],
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "codex-queued-dispatcher-test-"));
  const database = new GatewayDatabase(directory);
  const dispatcher = new QueuedSendDispatcher(adapter, database, 60_000);
  try {
    await run(database, dispatcher);
  } finally {
    dispatcher.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function enqueue(database: GatewayDatabase): void {
  database.enqueueQueuedSend({
    id: "phone-command",
    threadId: "desktop-thread",
    text: "send through the official client",
    attachments: [],
    options: { effort: "high" },
  });
}

test("durable sends use the Desktop bridge and never call native queue start", async () => {
  const delivered: Array<{ threadId: string; text: string; effort?: string }> = [];
  await withDispatcher(async (database, dispatcher) => {
    enqueue(database);
    await dispatcher.dispatch();
    assert.deepEqual(delivered, [{ threadId: "desktop-thread", text: "send through the official client", effort: "high" }]);
    assert.equal(database.listQueuedSends("desktop-thread").length, 0);
    assert.equal(database.getQueuedSend("phone-command")?.deliveredTurnId, "official-desktop");
  }, {
    async tryStartDesktopTurn(threadId, options) {
      delivered.push({
        threadId,
        text: options.text,
        ...(options.effort === undefined ? {} : { effort: options.effort }),
      });
      return { deliveredBy: "official-desktop" };
    },
    async listQueuedTurns() { throw new Error("native queue must not be read while dispatching"); },
    async deleteQueuedTurn() { return { deleted: true }; },
  });
});

test("a known unavailable Desktop leaves the durable send queued without native fallback", async () => {
  let calls = 0;
  await withDispatcher(async (database, dispatcher) => {
    enqueue(database);
    await dispatcher.dispatch();
    assert.equal(calls, 1);
    assert.equal(database.getQueuedSend("phone-command")?.status, "queued");
  }, {
    async tryStartDesktopTurn() { calls += 1; return null; },
    async listQueuedTurns() { throw new Error("native queue must not be read while dispatching"); },
    async deleteQueuedTurn() { return { deleted: true }; },
  });
});

test("an unknown Desktop write result is terminal and is never replayed", async () => {
  let calls = 0;
  await withDispatcher(async (database, dispatcher) => {
    enqueue(database);
    await dispatcher.dispatch();
    await dispatcher.dispatch();
    assert.equal(calls, 1);
    assert.equal(database.listQueuedSends("desktop-thread").length, 0);
    assert.equal(database.listUncertainQueuedSends("desktop-thread")[0]?.status, "unknown");
  }, {
    async tryStartDesktopTurn() {
      calls += 1;
      const error = new Error("Desktop may have received this reply");
      Object.assign(error, { code: "COMMAND_OUTCOME_UNKNOWN" });
      throw error;
    },
    async listQueuedTurns() { throw new Error("native queue must not be read while dispatching"); },
    async deleteQueuedTurn() { return { deleted: true }; },
  });
});

test("cancelling an old native queue record still removes its local marker", async () => {
  const deleted: string[] = [];
  await withDispatcher(async (database, dispatcher) => {
    enqueue(database);
    database.bindQueuedSendToNativeQueue("phone-command", "native-cancel");
    assert.equal(await dispatcher.cancel("desktop-thread", "phone-command"), true);
    assert.deepEqual(deleted, ["native-cancel"]);
    assert.equal(database.getQueuedSend("phone-command"), null);
  }, {
    async tryStartDesktopTurn() { throw new Error("not used"); },
    async listQueuedTurns() { return []; },
    async deleteQueuedTurn(_threadId, queuedSubmissionId) {
      deleted.push(queuedSubmissionId);
      return { deleted: true };
    },
  });
});
