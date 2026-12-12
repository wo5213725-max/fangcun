import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface StoredCommand {
  fingerprint: string;
  result_json: string;
  status: "in_progress" | "complete" | "unknown";
}

export interface PendingRequestRecord {
  requestId: string;
  rpcId: string;
  method: string;
  threadId: string | null;
  turnId: string | null;
  kind: string;
  safeSummary: unknown;
  status: "pending" | "resolved" | "expired";
  expiresAt: string;
  updatedAt: string;
}

export interface DeviceRecord {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  /** Empty means permanent; retained for compatibility with the desktop bridge. */
  expiresAt: string;
  revokedAt: string | null;
}

export interface ArtifactRecord {
  id: string;
  threadId: string | null;
  hostPath: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
}

export interface ArtifactUsageRecord extends ArtifactRecord {
  turnId: string;
  kind: "image" | "file";
}

export interface QueuedSendAttachment {
  artifactId: string;
  kind: "image" | "file";
  name: string;
  path: string;
}

export interface QueuedSendRecord {
  id: string;
  threadId: string;
  text: string;
  attachments: QueuedSendAttachment[];
  options: {
    model?: string | undefined;
    effort?: string | undefined;
    personality?: "none" | "friendly" | "pragmatic" | undefined;
    serviceTierForTurn?: string | undefined;
  };
  status: "queued" | "delivering" | "delivered" | "unknown";
  createdAt: string;
  updatedAt: string;
  nativeQueueId: string | null;
  deliveredTurnId: string | null;
}

export interface AntigravityQueuedSendAttachment {
  artifactId: string;
  kind: "image" | "file";
  name: string;
}

export interface AntigravityQueuedSendRecord {
  id: string;
  conversationId: string;
  text: string;
  modelId: string | null;
  attachments: AntigravityQueuedSendAttachment[];
  status: "queued" | "delivering" | "delivered" | "unknown";
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export class GatewayDatabase {
  readonly #db: DatabaseSync;
  readonly #inflight = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();
  #lastDedupCleanupAt = 0;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.#db = new DatabaseSync(join(dataDir, "gateway.sqlite"));
    this.#db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=4194304;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hmac TEXT NOT NULL UNIQUE,
        csrf_hmac TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        id TEXT PRIMARY KEY,
        code_hmac TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS thread_meta (
        thread_id TEXT PRIMARY KEY,
        alias TEXT,
        ownership TEXT NOT NULL DEFAULT 'external-or-unknown',
        last_known_state TEXT,
        last_event_sequence INTEGER,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_requests (
        request_id TEXT PRIMARY KEY,
        rpc_id TEXT NOT NULL,
        method TEXT NOT NULL,
        thread_id TEXT,
        turn_id TEXT,
        kind TEXT NOT NULL,
        safe_summary_json TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS command_dedup (
        device_id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        result_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'complete',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (device_id, command_id)
      );

      CREATE TABLE IF NOT EXISTS media_references (thread_id TEXT NOT NULL, media_id TEXT NOT NULL, record_json TEXT NOT NULL, PRIMARY KEY(thread_id,media_id));

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        host_path TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifact_usages (
        artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('image', 'file')),
        PRIMARY KEY (artifact_id, thread_id, turn_id)
      );
      CREATE INDEX IF NOT EXISTS artifact_usages_thread_id ON artifact_usages(thread_id);

      CREATE TABLE IF NOT EXISTS queued_sends (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued', 'delivering', 'delivered', 'unknown')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        native_queue_id TEXT,
        delivered_turn_id TEXT
      );
      CREATE INDEX IF NOT EXISTS queued_sends_pending_order
        ON queued_sends(thread_id, status, created_at);
    `);
    const deviceColumns = this.#db.prepare("PRAGMA table_info(devices)").all() as Array<{ name: string }>;
    if (!deviceColumns.some((column) => column.name === "expires_at")) {
      this.#db.exec("ALTER TABLE devices ADD COLUMN expires_at TEXT");
    }
    // Keep the legacy column and wire field readable by installed desktop hosts.
    // All existing devices become permanent without restoring revoked access.
    this.#db.prepare("UPDATE devices SET expires_at = '' WHERE expires_at IS NULL OR expires_at != ''").run();
    const commandColumns = this.#db.prepare("PRAGMA table_info(command_dedup)").all() as Array<{ name: string }>;
    if (!commandColumns.some((column) => column.name === "status")) {
      this.#db.exec("ALTER TABLE command_dedup ADD COLUMN status TEXT NOT NULL DEFAULT 'complete'");
    }
    const queuedSendColumns = this.#db.prepare("PRAGMA table_info(queued_sends)").all() as Array<{ name: string }>;
    if (!queuedSendColumns.some((column) => column.name === "native_queue_id")) {
      this.#db.exec("ALTER TABLE queued_sends ADD COLUMN native_queue_id TEXT");
    }
    const queuedSendSql = this.#db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'queued_sends'")
      .get() as { sql?: string } | undefined;
    if (!queuedSendSql?.sql?.includes("'unknown'")) {
      this.#db.exec(`
        BEGIN;
        DROP INDEX IF EXISTS queued_sends_pending_order;
        ALTER TABLE queued_sends RENAME TO queued_sends_legacy;
        CREATE TABLE queued_sends (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          text TEXT NOT NULL,
          attachments_json TEXT NOT NULL,
          options_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('queued', 'delivering', 'delivered', 'unknown')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          native_queue_id TEXT,
          delivered_turn_id TEXT
        );
        INSERT INTO queued_sends(
          id, thread_id, text, attachments_json, options_json, status, created_at, updated_at, native_queue_id, delivered_turn_id
        ) SELECT
          id, thread_id, text, attachments_json, options_json, status, created_at, updated_at, native_queue_id, delivered_turn_id
        FROM queued_sends_legacy;
        DROP TABLE queued_sends_legacy;
        CREATE INDEX queued_sends_pending_order ON queued_sends(thread_id, status, created_at);
        COMMIT;
      `);
    }
    const artifactUsageColumns = this.#db.prepare("PRAGMA table_info(artifact_usages)").all() as Array<{ name: string; pk: number }>;
    const hasCompositeArtifactUsageKey = artifactUsageColumns.some((column) => column.name === "artifact_id" && column.pk === 1)
      && artifactUsageColumns.some((column) => column.name === "thread_id" && column.pk === 2)
      && artifactUsageColumns.some((column) => column.name === "turn_id" && column.pk === 3);
    if (!hasCompositeArtifactUsageKey) {
      this.#db.exec(`
        BEGIN;
        DROP INDEX IF EXISTS artifact_usages_thread_id;
        ALTER TABLE artifact_usages RENAME TO artifact_usages_legacy;
        CREATE TABLE artifact_usages (
          artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('image', 'file')),
          PRIMARY KEY (artifact_id, thread_id, turn_id)
        );
        INSERT INTO artifact_usages(artifact_id, thread_id, turn_id, kind)
          SELECT artifact_id, thread_id, turn_id, kind FROM artifact_usages_legacy;
        DROP TABLE artifact_usages_legacy;
        CREATE INDEX artifact_usages_thread_id ON artifact_usages(thread_id);
        COMMIT;
      `);
    }
    this.#db.prepare("UPDATE command_dedup SET status = 'unknown' WHERE status = 'in_progress'").run();
    // A gateway can stop after Desktop accepts a write but before acknowledgement.
    // Preserve the message for inspection; automatic replay could duplicate it.
    this.#db.prepare("UPDATE queued_sends SET status = 'unknown', updated_at = ? WHERE status = 'delivering'")
      .run(new Date().toISOString());
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS antigravity_queued_sends (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        text TEXT NOT NULL,
        model_id TEXT,
        attachments_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'delivering', 'delivered', 'unknown')),
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS antigravity_queued_sends_order
        ON antigravity_queued_sends(conversation_id, status, created_at);
    `);
    this.#db.prepare("UPDATE antigravity_queued_sends SET status = 'unknown', updated_at = ? WHERE status = 'delivering'")
      .run(new Date().toISOString());
  }

  saveMediaReference(threadId: string, mediaId: string, value: unknown): void {
    this.#db.prepare("INSERT INTO media_references(thread_id,media_id,record_json) VALUES(?,?,?) ON CONFLICT(thread_id,media_id) DO UPDATE SET record_json=excluded.record_json WHERE media_references.record_json != excluded.record_json").run(threadId,mediaId,JSON.stringify(value));
  }
  mediaReference(threadId: string, mediaId: string): unknown {
    const row = this.#db.prepare("SELECT record_json FROM media_references WHERE thread_id=? AND media_id=?").get(threadId,mediaId) as {record_json:string}|undefined;
    return row ? JSON.parse(row.record_json) : null;
  }

  close(): void {
    try {
      this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Ignore checkpoint failures if the handle is read-only or already closing.
    }
    this.#db.close();
  }

  createPairingCode(codeHmac: string, expiresAt: string): void {
    this.#db.prepare(`
      INSERT INTO pairing_codes(id, code_hmac, attempts, expires_at, consumed_at)
      VALUES ('active', ?, 0, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        code_hmac=excluded.code_hmac,
        attempts=0,
        expires_at=excluded.expires_at,
        consumed_at=NULL
    `).run(codeHmac, expiresAt);
  }

  consumePairingCode(codeHmac: string): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db.prepare(`
        SELECT code_hmac, attempts, expires_at, consumed_at
        FROM pairing_codes WHERE id = 'active'
      `).get() as { code_hmac: string; attempts: number; expires_at: string; consumed_at: string | null } | undefined;
      const valid = row !== undefined
        && row.consumed_at === null
        && row.attempts < 10
        && row.expires_at > new Date().toISOString()
        && row.code_hmac === codeHmac;
      if (valid) {
        this.#db.prepare("UPDATE pairing_codes SET consumed_at = ? WHERE id = 'active'").run(new Date().toISOString());
      } else if (row !== undefined && row.consumed_at === null) {
        this.#db.prepare("UPDATE pairing_codes SET attempts = attempts + 1 WHERE id = 'active'").run();
      }
      this.#db.exec("COMMIT");
      return valid;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  createDevice(id: string, name: string, tokenHmac: string, csrfHmac: string): DeviceRecord {
    const now = new Date().toISOString();
    const expiresAt = "";
    this.#db.prepare(`
      INSERT INTO devices(id, name, token_hmac, csrf_hmac, created_at, last_seen_at, expires_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(id, name, tokenHmac, csrfHmac, now, now, expiresAt);
    return { id, name, createdAt: now, lastSeenAt: now, expiresAt, revokedAt: null };
  }

  findActiveDeviceByTokenHmac(tokenHmac: string): (DeviceRecord & { csrfHmac: string }) | null {
    const row = this.#db.prepare(`
      SELECT id, name, csrf_hmac, created_at, last_seen_at, expires_at, revoked_at
      FROM devices WHERE token_hmac = ? AND revoked_at IS NULL
    `).get(tokenHmac) as Record<string, string | null> | undefined;
    if (row === undefined) return null;
    return {
      id: row.id!,
      name: row.name!,
      csrfHmac: row.csrf_hmac!,
      createdAt: row.created_at!,
      lastSeenAt: row.last_seen_at!,
      expiresAt: row.expires_at!,
      revokedAt: row.revoked_at ?? null,
    };
  }

  touchDevice(id: string): void {
    this.#db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), id);
  }

  rotateDeviceCsrf(id: string, csrfHmac: string): boolean {
    const result = this.#db.prepare(
      "UPDATE devices SET csrf_hmac = ?, last_seen_at = ? WHERE id = ? AND revoked_at IS NULL",
    ).run(csrfHmac, new Date().toISOString(), id);
    return result.changes === 1;
  }

  listDevices(): DeviceRecord[] {
    const rows = this.#db.prepare(`
      SELECT id, name, created_at, last_seen_at, expires_at, revoked_at
      FROM devices ORDER BY created_at DESC
    `).all() as Array<Record<string, string | null>>;
    return rows.map((row) => ({
      id: row.id!,
      name: row.name!,
      createdAt: row.created_at!,
      lastSeenAt: row.last_seen_at!,
      expiresAt: row.expires_at!,
      revokedAt: row.revoked_at ?? null,
    }));
  }

  revokeDevicesByName(name: string): number {
    const result = this.#db.prepare("UPDATE devices SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), name);
    return Number(result.changes);
  }

  revokeDevice(id: string): boolean {
    const result = this.#db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), id);
    return result.changes > 0;
  }

  createArtifact(record: ArtifactRecord): void {
    this.#db.prepare(`
      INSERT INTO artifacts(
        id, thread_id, host_path, display_name, mime_type, size_bytes, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.threadId,
      record.hostPath,
      record.displayName,
      record.mimeType,
      record.sizeBytes,
      record.createdAt,
      record.expiresAt,
    );
  }

  bindArtifactUsages(usages: Array<{ artifactId: string; threadId: string; turnId: string; kind: "image" | "file" }>): void {
    if (usages.length === 0) return;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const statement = this.#db.prepare(`
        INSERT INTO artifact_usages(artifact_id, thread_id, turn_id, kind)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(artifact_id, thread_id, turn_id) DO UPDATE SET
          kind=excluded.kind
      `);
      for (const usage of usages) {
        statement.run(usage.artifactId, usage.threadId, usage.turnId, usage.kind);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  listArtifactUsages(threadId: string): ArtifactUsageRecord[] {
    const rows = this.#db.prepare(`
      SELECT a.id, a.thread_id, a.host_path, a.display_name, a.mime_type,
             a.size_bytes, a.created_at, a.expires_at, u.turn_id, u.kind
      FROM artifact_usages u
      JOIN artifacts a ON a.id = u.artifact_id
      WHERE u.thread_id = ? AND a.expires_at > ?
      ORDER BY a.created_at ASC
    `).all(threadId, new Date().toISOString()) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id),
      threadId: row.thread_id === null ? null : String(row.thread_id),
      hostPath: String(row.host_path),
      displayName: String(row.display_name),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      turnId: String(row.turn_id),
      kind: row.kind === "image" ? "image" : "file",
    }));
  }

  getArtifact(id: string): ArtifactRecord | null {
    const row = this.#db.prepare(`
      SELECT id, thread_id, host_path, display_name, mime_type, size_bytes, created_at, expires_at
      FROM artifacts WHERE id = ? AND expires_at > ?
    `).get(id, new Date().toISOString()) as Record<string, string | number | null> | undefined;
    if (row === undefined) return null;
    return {
      id: String(row.id),
      threadId: row.thread_id === null ? null : String(row.thread_id),
      hostPath: String(row.host_path),
      displayName: String(row.display_name),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    };
  }

  listExpiredArtifacts(): ArtifactRecord[] {
    const rows = this.#db.prepare(`
      SELECT id, thread_id, host_path, display_name, mime_type, size_bytes, created_at, expires_at
      FROM artifacts WHERE expires_at <= ?
    `).all(new Date().toISOString()) as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id),
      threadId: row.thread_id === null ? null : String(row.thread_id),
      hostPath: String(row.host_path),
      displayName: String(row.display_name),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    }));
  }

  listArtifacts(): ArtifactRecord[] {
    const rows = this.#db.prepare(`
      SELECT id, thread_id, host_path, display_name, mime_type, size_bytes, created_at, expires_at
      FROM artifacts
    `).all() as Array<Record<string, string | number | null>>;
    return rows.map((row) => ({
      id: String(row.id),
      threadId: row.thread_id === null ? null : String(row.thread_id),
      hostPath: String(row.host_path),
      displayName: String(row.display_name),
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    }));
  }

  deleteArtifact(id: string): void {
    this.#db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
  }

  markThread(threadId: string, ownership: "managed" | "desktop" | "imported-idle" | "external-or-unknown", state: string): void {
    const updatedAt = new Date().toISOString();
    this.#db.prepare(`
      INSERT INTO thread_meta(thread_id, ownership, last_known_state, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        ownership=excluded.ownership,
        last_known_state=excluded.last_known_state,
        updated_at=excluded.updated_at
    `).run(threadId, ownership, state, updatedAt);
  }

  ownershipFor(threadId: string): string {
    const row = this.#db.prepare("SELECT ownership FROM thread_meta WHERE thread_id = ?").get(threadId) as
      | { ownership: string }
      | undefined;
    return row?.ownership ?? "external-or-unknown";
  }

  addPending(record: PendingRequestRecord): void {
    this.#db.prepare(`
      INSERT OR REPLACE INTO pending_requests(
        request_id, rpc_id, method, thread_id, turn_id, kind,
        safe_summary_json, status, expires_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.requestId,
      record.rpcId,
      record.method,
      record.threadId,
      record.turnId,
      record.kind,
      JSON.stringify(record.safeSummary),
      record.status,
      record.expiresAt,
      record.updatedAt,
    );
  }

  listPending(): PendingRequestRecord[] {
    const now = new Date().toISOString();
    this.#db.prepare("UPDATE pending_requests SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?")
      .run(now, now);
    const retentionCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1_000).toISOString();
    this.#db.prepare("DELETE FROM pending_requests WHERE status != 'pending' AND updated_at < ?").run(retentionCutoff);
    const rows = this.#db.prepare(`
      SELECT request_id, rpc_id, method, thread_id, turn_id, kind,
             safe_summary_json, status, expires_at, updated_at
      FROM pending_requests WHERE status = 'pending' ORDER BY updated_at ASC
    `).all() as Array<Record<string, string | null>>;
    return rows.map((row) => ({
      requestId: row.request_id!,
      rpcId: row.rpc_id!,
      method: row.method!,
      threadId: row.thread_id ?? null,
      turnId: row.turn_id ?? null,
      kind: row.kind!,
      safeSummary: JSON.parse(row.safe_summary_json!),
      status: row.status as PendingRequestRecord["status"],
      expiresAt: row.expires_at!,
      updatedAt: row.updated_at!,
    }));
  }

  getPending(requestId: string): PendingRequestRecord | null {
    return this.listPending().find((item) => item.requestId === requestId) ?? null;
  }

  resolvePending(requestId: string): void {
    this.#db.prepare("UPDATE pending_requests SET status = 'resolved', updated_at = ? WHERE request_id = ?")
      .run(new Date().toISOString(), requestId);
  }

  expirePending(requestId: string): void {
    this.#db.prepare("UPDATE pending_requests SET status = 'expired', updated_at = ? WHERE request_id = ?")
      .run(new Date().toISOString(), requestId);
  }

  expireAllPending(): void {
    this.#db.prepare("UPDATE pending_requests SET status = 'expired', updated_at = ? WHERE status = 'pending'")
      .run(new Date().toISOString());
  }

  enqueueQueuedSend(
    record: Omit<QueuedSendRecord, "status" | "createdAt" | "updatedAt" | "nativeQueueId" | "deliveredTurnId"> & {
      priority?: "normal" | "front";
    },
  ): QueuedSendRecord {
    const now = new Date().toISOString();
    let createdAt = now;
    if (record.priority === "front") {
      const earliest = this.#db.prepare(`
        SELECT MIN(created_at) AS min_created_at
        FROM queued_sends
        WHERE thread_id = ? AND status = 'queued'
      `).get(record.threadId) as { min_created_at?: string | null } | undefined;
      createdAt = earlierIsoTimestamp(earliest?.min_created_at, now);
    }
    this.#db.prepare(`
      INSERT INTO queued_sends(
        id, thread_id, text, attachments_json, options_json, status, created_at, updated_at, native_queue_id, delivered_turn_id
      ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, NULL, NULL)
      ON CONFLICT(id) DO NOTHING
    `).run(record.id, record.threadId, record.text, JSON.stringify(record.attachments), JSON.stringify(record.options), createdAt, now);
    const queued = this.getQueuedSend(record.id);
    if (queued === null) throw new Error("Could not persist queued send");
    return queued;
  }

  prioritizeQueuedSend(id: string, threadId: string): boolean {
    const target = this.getQueuedSend(id);
    if (target === null || target.threadId !== threadId || target.status !== "queued") return false;
    const earliest = this.#db.prepare(`
      SELECT id, created_at
      FROM queued_sends
      WHERE thread_id = ? AND status = 'queued'
      ORDER BY created_at ASC
      LIMIT 1
    `).get(threadId) as { id?: string; created_at?: string } | undefined;
    if (!earliest || earliest.id === id) return true;
    const now = new Date().toISOString();
    const frontCreatedAt = earlierIsoTimestamp(earliest.created_at, now);
    const result = this.#db.prepare(`
      UPDATE queued_sends SET created_at = ?, updated_at = ?
      WHERE id = ? AND thread_id = ? AND status = 'queued'
    `).run(frontCreatedAt, now, id, threadId);
    return result.changes === 1;
  }

  getQueuedSend(id: string): QueuedSendRecord | null {
    const row = this.#db.prepare(`
      SELECT id, thread_id, text, attachments_json, options_json, status, created_at, updated_at, native_queue_id, delivered_turn_id
      FROM queued_sends WHERE id = ?
    `).get(id) as Record<string, string | null> | undefined;
    return row === undefined ? null : queuedSendFromRow(row);
  }

  listQueuedSends(threadId?: string): QueuedSendRecord[] {
    const rows = this.#db.prepare(`
      SELECT id, thread_id, text, attachments_json, options_json, status, created_at, updated_at, native_queue_id, delivered_turn_id
      FROM queued_sends
      WHERE status IN ('queued', 'delivering') ${threadId === undefined ? "" : "AND thread_id = ?"}
      ORDER BY created_at ASC
    `).all(...(threadId === undefined ? [] : [threadId])) as Array<Record<string, string | null>>;
    return rows.map(queuedSendFromRow);
  }

  listUncertainQueuedSends(threadId?: string): QueuedSendRecord[] {
    const rows = this.#db.prepare(`
      SELECT id, thread_id, text, attachments_json, options_json, status, created_at, updated_at, native_queue_id, delivered_turn_id
      FROM queued_sends
      WHERE status = 'unknown' ${threadId === undefined ? "" : "AND thread_id = ?"}
      ORDER BY created_at ASC
    `).all(...(threadId === undefined ? [] : [threadId])) as Array<Record<string, string | null>>;
    return rows.map(queuedSendFromRow);
  }

  claimQueuedSend(id: string): boolean {
    const result = this.#db.prepare(`
      UPDATE queued_sends SET status = 'delivering', updated_at = ? WHERE id = ? AND status = 'queued'
    `).run(new Date().toISOString(), id);
    return result.changes === 1;
  }

  requeueQueuedSend(id: string): void {
    this.#db.prepare(`UPDATE queued_sends SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'delivering'`)
      .run(new Date().toISOString(), id);
  }

  markQueuedSendOutcomeUnknown(id: string): void {
    this.#db.prepare(`UPDATE queued_sends SET status = 'unknown', updated_at = ? WHERE id = ? AND status = 'delivering'`)
      .run(new Date().toISOString(), id);
  }

  bindQueuedSendToNativeQueue(id: string, nativeQueueId: string): void {
    this.#db.prepare(`
      UPDATE queued_sends SET native_queue_id = ?, updated_at = ?
      WHERE id = ? AND status IN ('queued', 'delivering')
    `).run(nativeQueueId, new Date().toISOString(), id);
  }

  deleteQueuedSend(id: string): boolean {
    return this.#db.prepare("DELETE FROM queued_sends WHERE id = ? AND status IN ('queued', 'delivering', 'unknown')")
      .run(id).changes === 1;
  }

  markQueuedSendDelivered(id: string, turnId: string): void {
    this.#db.prepare(`
      UPDATE queued_sends SET status = 'delivered', delivered_turn_id = ?, updated_at = ? WHERE id = ? AND status = 'delivering'
    `).run(turnId, new Date().toISOString(), id);
  }

  enqueueAntigravityQueuedSend(record: {
    id: string;
    conversationId: string;
    text: string;
    modelId: string | null;
    attachments: AntigravityQueuedSendAttachment[];
    priority?: "normal" | "front";
  }): AntigravityQueuedSendRecord {
    const now = new Date().toISOString();
    let createdAt = now;
    if (record.priority === "front") {
      const earliest = this.#db.prepare(`
        SELECT MIN(created_at) AS min_created_at
        FROM antigravity_queued_sends
        WHERE conversation_id = ? AND status = 'queued'
      `).get(record.conversationId) as { min_created_at?: string | null } | undefined;
      createdAt = earlierIsoTimestamp(earliest?.min_created_at, now);
    }
    this.#db.prepare(`
      INSERT INTO antigravity_queued_sends(
        id, conversation_id, text, model_id, attachments_json, status, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(record.id, record.conversationId, record.text, record.modelId, JSON.stringify(record.attachments), createdAt, now);
    const saved = this.getAntigravityQueuedSend(record.id);
    if (saved === null) throw new Error("Could not persist Antigravity queued send");
    return saved;
  }

  prioritizeAntigravityQueuedSend(id: string, conversationId: string): boolean {
    const target = this.getAntigravityQueuedSend(id);
    if (target === null || target.conversationId !== conversationId || target.status !== "queued") return false;
    const earliest = this.#db.prepare(`
      SELECT id, created_at
      FROM antigravity_queued_sends
      WHERE conversation_id = ? AND status = 'queued'
      ORDER BY created_at ASC
      LIMIT 1
    `).get(conversationId) as { id?: string; created_at?: string } | undefined;
    if (!earliest || earliest.id === id) return true;
    const now = new Date().toISOString();
    const frontCreatedAt = earlierIsoTimestamp(earliest.created_at, now);
    const result = this.#db.prepare(`
      UPDATE antigravity_queued_sends SET created_at = ?, updated_at = ?
      WHERE id = ? AND conversation_id = ? AND status = 'queued'
    `).run(frontCreatedAt, now, id, conversationId);
    return result.changes === 1;
  }

  getAntigravityQueuedSend(id: string): AntigravityQueuedSendRecord | null {
    const row = this.#db.prepare(`
      SELECT id, conversation_id, text, model_id, attachments_json, status, error_message, created_at, updated_at
      FROM antigravity_queued_sends WHERE id = ?
    `).get(id) as Record<string, string | null> | undefined;
    return row === undefined ? null : antigravityQueuedSendFromRow(row);
  }

  listAntigravityQueuedSends(conversationId?: string): AntigravityQueuedSendRecord[] {
    const rows = this.#db.prepare(`
      SELECT id, conversation_id, text, model_id, attachments_json, status, error_message, created_at, updated_at
      FROM antigravity_queued_sends
      WHERE status IN ('queued', 'delivering') ${conversationId === undefined ? "" : "AND conversation_id = ?"}
      ORDER BY created_at ASC
    `).all(...(conversationId === undefined ? [] : [conversationId])) as Array<Record<string, string | null>>;
    return rows.map(antigravityQueuedSendFromRow);
  }

  listAntigravityVisibleQueuedSends(conversationId: string): AntigravityQueuedSendRecord[] {
    const rows = this.#db.prepare(`
      SELECT id, conversation_id, text, model_id, attachments_json, status, error_message, created_at, updated_at
      FROM antigravity_queued_sends
      WHERE conversation_id = ? AND status IN ('queued', 'delivering', 'unknown')
      ORDER BY created_at ASC
    `).all(conversationId) as Array<Record<string, string | null>>;
    return rows.map(antigravityQueuedSendFromRow);
  }

  claimAntigravityQueuedSend(id: string): boolean {
    const result = this.#db.prepare(`
      UPDATE antigravity_queued_sends SET status = 'delivering', error_message = NULL, updated_at = ?
      WHERE id = ? AND status = 'queued'
    `).run(new Date().toISOString(), id);
    return result.changes === 1;
  }

  requeueAntigravityQueuedSend(id: string): void {
    this.#db.prepare(`
      UPDATE antigravity_queued_sends SET status = 'queued', updated_at = ?
      WHERE id = ? AND status = 'delivering'
    `).run(new Date().toISOString(), id);
  }

  markAntigravityQueuedSendDelivered(id: string): void {
    this.#db.prepare(`
      UPDATE antigravity_queued_sends SET status = 'delivered', error_message = NULL, updated_at = ?
      WHERE id = ? AND status = 'delivering'
    `).run(new Date().toISOString(), id);
  }

  markAntigravityQueuedSendUnknown(id: string, errorMessage?: string | null): void {
    this.#db.prepare(`
      UPDATE antigravity_queued_sends SET status = 'unknown', error_message = ?, updated_at = ?
      WHERE id = ? AND status = 'delivering'
    `).run(errorMessage ?? null, new Date().toISOString(), id);
  }

  deleteAntigravityQueuedSend(id: string, conversationId?: string): boolean {
    const result = conversationId === undefined
      ? this.#db.prepare("DELETE FROM antigravity_queued_sends WHERE id = ? AND status IN ('queued', 'delivering', 'unknown')").run(id)
      : this.#db.prepare("DELETE FROM antigravity_queued_sends WHERE id = ? AND conversation_id = ? AND status IN ('queued', 'delivering', 'unknown')").run(id, conversationId);
    return result.changes === 1;
  }

  assertCommandAcceptingNewUpload(deviceId: string, commandId: string): void {
    const nowIso = new Date().toISOString();
    const existing = this.#db.prepare(`
      SELECT status FROM command_dedup
      WHERE device_id = ? AND command_id = ? AND expires_at > ?
    `).get(deviceId, commandId, nowIso) as { status: string } | undefined;
    if (existing !== undefined && existing.status !== "complete") {
      throw new IdempotencyUnknownError();
    }
  }

  async deduplicate<T>(
    deviceId: string,
    commandId: string,
    operation: string,
    payload: unknown,
    execute: () => Promise<T>,
  ): Promise<T> {
    const key = `${deviceId}\u0000${commandId}`;
    const fingerprint = createHash("sha256").update(`${operation}\n${stableJson(payload)}`).digest("hex");
    const inflight = this.#inflight.get(key);
    if (inflight !== undefined) {
      if (inflight.fingerprint !== fingerprint) {
        throw new IdempotencyConflictError();
      }
      return inflight.promise as Promise<T>;
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (nowMs - this.#lastDedupCleanupAt >= 60_000) {
      this.#lastDedupCleanupAt = nowMs;
      this.#db.prepare("DELETE FROM command_dedup WHERE expires_at <= ?").run(nowIso);
    } else {
      this.#db.prepare("DELETE FROM command_dedup WHERE device_id = ? AND command_id = ? AND expires_at <= ?")
        .run(deviceId, commandId, nowIso);
    }
    const existing = this.#db.prepare(`
      SELECT fingerprint, result_json, status FROM command_dedup
      WHERE device_id = ? AND command_id = ? AND expires_at > ?
    `).get(deviceId, commandId, nowIso) as StoredCommand | undefined;
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        throw new IdempotencyConflictError();
      }
      if (existing.status !== "complete") {
        throw new IdempotencyUnknownError();
      }
      return JSON.parse(existing.result_json) as T;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1_000);
    this.#db.prepare(`
      INSERT INTO command_dedup(
        device_id, command_id, operation, fingerprint, result_json, status, created_at, expires_at
      ) VALUES (?, ?, ?, ?, '{}', 'in_progress', ?, ?)
    `).run(deviceId, commandId, operation, fingerprint, now.toISOString(), expiresAt.toISOString());

    const promise = Promise.resolve().then(execute).then((result) => {
      try {
        this.#db.prepare(`
          UPDATE command_dedup SET result_json = ?, status = 'complete'
          WHERE device_id = ? AND command_id = ?
        `).run(JSON.stringify(result ?? null), deviceId, commandId);
      } catch (dbError) {
        console.error("Failed to persist completed command dedup result:", dbError);
      }
      return result;
    }).catch((error: unknown) => {
      if (isPreDispatchError(error)) {
        this.#db.prepare("DELETE FROM command_dedup WHERE device_id = ? AND command_id = ?")
          .run(deviceId, commandId);
      } else {
        this.#db.prepare(`
          UPDATE command_dedup SET status = 'unknown'
          WHERE device_id = ? AND command_id = ?
        `).run(deviceId, commandId);
      }
      throw error;
    }).finally(() => {
      this.#inflight.delete(key);
    });
    this.#inflight.set(key, { fingerprint, promise });
    return promise;
  }
}

export class PreDispatchError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly preDispatch = true;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "PreDispatchError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isPreDispatchError(error: unknown): boolean {
  if (error instanceof PreDispatchError) return true;
  if (typeof error === "object" && error !== null) {
    if ((error as { preDispatch?: unknown }).preDispatch === true) return true;
    const code = (error as { code?: unknown }).code;
    if (
      code === "DESKTOP_THREAD_UNAVAILABLE"
      || code === "DESKTOP_SOURCE_CONTEXT_UNAVAILABLE"
      || code === "DESKTOP_PROTOCOL_INCOMPATIBLE"
    ) {
      return true;
    }
  }
  return false;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("The commandId was already used with a different operation or payload");
    this.name = "IdempotencyConflictError";
  }
}

export class IdempotencyUnknownError extends Error {
  constructor() {
    super("The command may already have reached Codex; inspect authoritative thread state before using a new commandId");
    this.name = "IdempotencyUnknownError";
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function earlierIsoTimestamp(earliestIso: string | null | undefined, nowIso: string): string {
  const nowMs = Date.parse(nowIso);
  const earliestMs = typeof earliestIso === "string" ? Date.parse(earliestIso) : Number.NaN;
  const baseMs = Number.isFinite(earliestMs) ? Math.min(earliestMs, nowMs) : nowMs;
  return new Date(baseMs - 1_000).toISOString();
}

function queuedSendFromRow(row: Record<string, string | null>): QueuedSendRecord {
  return {
    id: row.id!,
    threadId: row.thread_id!,
    text: row.text!,
    attachments: JSON.parse(row.attachments_json!) as QueuedSendAttachment[],
    options: JSON.parse(row.options_json!) as QueuedSendRecord["options"],
    status: row.status as QueuedSendRecord["status"],
    createdAt: row.created_at!,
    updatedAt: row.updated_at!,
    nativeQueueId: row.native_queue_id ?? null,
    deliveredTurnId: row.delivered_turn_id ?? null,
  };
}

function antigravityQueuedSendFromRow(row: Record<string, string | null>): AntigravityQueuedSendRecord {
  return {
    id: row.id!,
    conversationId: row.conversation_id!,
    text: row.text!,
    modelId: row.model_id ?? null,
    attachments: JSON.parse(row.attachments_json!) as AntigravityQueuedSendAttachment[],
    status: row.status as AntigravityQueuedSendRecord["status"],
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at!,
    updatedAt: row.updated_at!,
  };
}
