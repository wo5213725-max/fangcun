import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { GatewayDatabase, IdempotencyConflictError, IdempotencyUnknownError, PreDispatchError } from "./database.js";

test("existing expired devices become permanent while revoked devices stay revoked", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-permanent-device-test-"));
  const legacy = new DatabaseSync(join(directory, "gateway.sqlite"));
  const oldTime = "2000-01-01T00:00:00.000Z";
  legacy.exec(`CREATE TABLE devices (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hmac TEXT NOT NULL UNIQUE,
    csrf_hmac TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL, revoked_at TEXT
  )`);
  const insert = legacy.prepare("INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("old-phone", "Old phone", "old-token", "old-csrf", oldTime, oldTime, oldTime, null);
  insert.run("revoked-phone", "Revoked phone", "revoked-token", "revoked-csrf", oldTime, oldTime, oldTime, oldTime);
  legacy.close();
  let database = new GatewayDatabase(directory);
  try {
    assert.equal(database.findActiveDeviceByTokenHmac("old-token")?.expiresAt, "");
    assert.equal(database.findActiveDeviceByTokenHmac("old-token")?.csrfHmac, "old-csrf");
    assert.equal(database.findActiveDeviceByTokenHmac("revoked-token"), null);
    assert.equal(database.listDevices().length, 2);
    assert.equal(database.listDevices().find((device) => device.id === "revoked-phone")?.revokedAt, oldTime);
    const newDevice = database.createDevice("new-phone", "New phone", "new-token", "new-csrf");
    assert.equal(newDevice.expiresAt, "");
    database.close();
    database = new GatewayDatabase(directory);
    assert.equal(database.findActiveDeviceByTokenHmac("old-token")?.expiresAt, "");
    assert.equal(database.findActiveDeviceByTokenHmac("new-token")?.expiresAt, "");
    assert.equal(database.findActiveDeviceByTokenHmac("revoked-token"), null);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("idempotency coalesces concurrent duplicate commands and persists the result", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-db-test-"));
  const database = new GatewayDatabase(directory);
  let executions = 0;
  try {
    const execute = async () => {
      executions += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { accepted: true };
    };
    const [first, second] = await Promise.all([
      database.deduplicate("device", "command", "turn.start", { text: "hello" }, execute),
      database.deduplicate("device", "command", "turn.start", { text: "hello" }, execute),
    ]);
    const third = await database.deduplicate("device", "command", "turn.start", { text: "hello" }, execute);
    assert.equal(executions, 1);
    assert.deepEqual(first, { accepted: true });
    assert.deepEqual(second, first);
    assert.deepEqual(third, first);
    await assert.rejects(
      database.deduplicate("device", "command", "turn.start", { text: "different" }, execute),
      IdempotencyConflictError,
    );
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("idempotency persists unknown outcome and refuses replay after failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-db-failure-test-"));
  const database = new GatewayDatabase(directory);
  let executions = 0;
  const execute = async () => {
    executions += 1;
    throw new Error("response lost after dispatch");
  };
  try {
    await assert.rejects(database.deduplicate("device", "uncertain", "turn.start", { text: "hello" }, execute));
    await assert.rejects(
      database.deduplicate("device", "uncertain", "turn.start", { text: "hello" }, execute),
      IdempotencyUnknownError,
    );
    assert.equal(executions, 1);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("artifact usage keeps only safe thread and turn association", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-artifact-test-"));
  const database = new GatewayDatabase(directory);
  try {
    const now = new Date();
    database.createArtifact({
      id: "artifact-1",
      threadId: null,
      hostPath: join(directory, "artifact.upload"),
      displayName: "notes.pdf",
      mimeType: "application/pdf",
      sizeBytes: 123,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    });
    database.bindArtifactUsages([
      { artifactId: "artifact-1", threadId: "thread-1", turnId: "turn-1", kind: "file" },
      { artifactId: "artifact-1", threadId: "thread-1", turnId: "turn-2", kind: "file" },
    ]);
    const usages = database.listArtifactUsages("thread-1");
    assert.deepEqual(usages.map((usage) => [usage.turnId, usage.kind]), [["turn-1", "file"], ["turn-2", "file"]]);
    assert.equal(database.listArtifactUsages("other-thread").length, 0);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("artifact usage migration preserves old records and accepts a second turn for the same artifact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-artifact-migration-test-"));
  const legacy = new DatabaseSync(join(directory, "gateway.sqlite"));
  try {
    legacy.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        host_path TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE artifact_usages (
        artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('image', 'file'))
      );
    `);
    const now = new Date();
    legacy.prepare(`INSERT INTO artifacts(id, thread_id, host_path, display_name, mime_type, size_bytes, created_at, expires_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`)
      .run("legacy-artifact", join(directory, "legacy.upload"), "legacy.txt", "text/plain", 1, now.toISOString(), new Date(now.getTime() + 60_000).toISOString());
    legacy.prepare("INSERT INTO artifact_usages(artifact_id, thread_id, turn_id, kind) VALUES (?, ?, ?, ?)")
      .run("legacy-artifact", "thread-1", "turn-1", "file");
  } finally {
    legacy.close();
  }

  const database = new GatewayDatabase(directory);
  try {
    database.bindArtifactUsages([{ artifactId: "legacy-artifact", threadId: "thread-1", turnId: "turn-2", kind: "file" }]);
    assert.deepEqual(database.listArtifactUsages("thread-1").map((usage) => usage.turnId), ["turn-1", "turn-2"]);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("confirmed Desktop non-delivery permits the same command after recovery, then deduplicates success", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-retry-test-"));
  let database = new GatewayDatabase(directory);
  try {
    for (const code of ["DESKTOP_THREAD_UNAVAILABLE", "DESKTOP_SOURCE_CONTEXT_UNAVAILABLE", "DESKTOP_PROTOCOL_INCOMPATIBLE"]) {
      let executions = 0;
      const unavailable = () => { executions++; throw Object.assign(new Error("not dispatched"), { code }); };
      const results = await Promise.allSettled([
        database.deduplicate("device", code, "turns.start", { text: "hello" }, unavailable),
        database.deduplicate("device", code, "turns.start", { text: "hello" }, unavailable),
      ]);
      assert.ok(results.every(result => result.status === "rejected" && result.reason.code === code));
      assert.equal(executions, 1);
      database.close();
      database = new GatewayDatabase(directory);
      const accepted = await database.deduplicate("device", code, "turns.start", { text: "hello" }, async () => {
        executions++;
        return { accepted: true };
      });
      const replay = await database.deduplicate("device", code, "turns.start", { text: "hello" }, async () => {
        throw new Error("must not send twice");
      });
      assert.deepEqual(accepted, { accepted: true });
      assert.deepEqual(replay, accepted);
      assert.equal(executions, 2);
    }
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a transport error with a retryable status still cannot replay an uncertain write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-uncertain-test-"));
  let database = new GatewayDatabase(directory);
  try {
    await assert.rejects(database.deduplicate("device", "lost-response", "turns.start", {}, async () => {
      throw Object.assign(new Error("response lost"), { statusCode: 503, code: "COMMAND_OUTCOME_UNKNOWN" });
    }));
    database.close();
    database = new GatewayDatabase(directory);
    await assert.rejects(database.deduplicate("device", "lost-response", "turns.start", {}, async () => {
      assert.fail("uncertain write must never replay");
    }), IdempotencyUnknownError);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a queued write interrupted by restart becomes unknown and is not replayed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-queued-send-test-"));
  let database = new GatewayDatabase(directory);
  try {
    database.enqueueQueuedSend({
      id: "queued-1",
      threadId: "desktop-thread",
      text: "send after desktop finishes",
      attachments: [{ artifactId: "artifact-1", kind: "file", name: "notes.txt", path: join(directory, "notes.txt") }],
      options: { effort: "high" },
    });
    database.bindQueuedSendToNativeQueue("queued-1", "native-queued-1");
    assert.equal(database.claimQueuedSend("queued-1"), true);
    database.close();
    database = new GatewayDatabase(directory);

    assert.equal(database.listQueuedSends("desktop-thread").length, 0);
    const queued = database.listUncertainQueuedSends("desktop-thread");
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.status, "unknown");
    assert.equal(queued[0]?.attachments[0]?.artifactId, "artifact-1");
    assert.equal(queued[0]?.options.effort, "high");
    assert.equal(queued[0]?.nativeQueueId, "native-queued-1");
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("PreDispatchError rolls back dedup and undefined execution result stays complete without unknown lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-predispatch-test-"));
  const database = new GatewayDatabase(directory);
  try {
    await assert.rejects(
      database.deduplicate("device", "pre-1", "turns.start", { text: "a" }, async () => {
        throw new PreDispatchError("DESKTOP_REQUEST_TOO_LARGE", "too large", 413);
      }),
      PreDispatchError,
    );
    const recovered = await database.deduplicate("device", "pre-1", "turns.start", { text: "a" }, async () => ({ ok: true }));
    assert.deepEqual(recovered, { ok: true });

    const voidResult = await database.deduplicate("device", "void-1", "threads.rename", {}, async () => undefined);
    assert.equal(voidResult, undefined);
    const replayedVoid = await database.deduplicate("device", "void-1", "threads.rename", {}, async () => {
      throw new Error("must not replay completed void command");
    });
    assert.equal(replayedVoid, null);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
