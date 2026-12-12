import type { ArtifactStore } from "../files/artifact-store.js";
import { isPreDispatchError, type AntigravityQueuedSendAttachment, type AntigravityQueuedSendRecord, type GatewayDatabase } from "../state/database.js";
import { resolveAntigravityAttachments, type ResolvedAntigravityAttachment } from "./antigravity-attachments.js";

export type PublicAntigravityQueuedSend = {
  id: string;
  text: string;
  modelId: string | null;
  attachments: AntigravityQueuedSendAttachment[];
  status: "queued" | "delivering" | "unknown";
  errorMessage: string | null;
  createdAt: string;
};

export type AntigravitySendOptions = {
  deliveryStrategy?: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION" | "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE";
};

interface QueueBackend {
  summaries(): Promise<{ conversations: Array<Record<string, any>>; streamState: string }>;
  send(
    id: string,
    text: string,
    commandId: string,
    modelId?: string,
    attachments?: ResolvedAntigravityAttachment[],
    options?: AntigravitySendOptions,
  ): Promise<void>;
}

interface QueueStore {
  enqueue(record: {
    id: string;
    conversationId: string;
    text: string;
    modelId: string | null;
    attachments: AntigravityQueuedSendAttachment[];
    priority?: "normal" | "front";
  }): AntigravityQueuedSendRecord;
  get(id: string): AntigravityQueuedSendRecord | null;
  prioritize(id: string, conversationId: string): boolean;
  listActive(conversationId?: string): AntigravityQueuedSendRecord[];
  listVisible(conversationId: string): AntigravityQueuedSendRecord[];
  claim(id: string): boolean;
  requeue(id: string): void;
  markDelivered(id: string): void;
  markUnknown(id: string, errorMessage?: string | null): void;
  delete(id: string, conversationId?: string): boolean;
}

function earlierMemoryIso(earliestIso: string | undefined, nowIso: string): string {
  const nowMs = Date.parse(nowIso);
  const earliestMs = earliestIso ? Date.parse(earliestIso) : Number.NaN;
  const baseMs = Number.isFinite(earliestMs) ? Math.min(earliestMs, nowMs) : nowMs;
  return new Date(baseMs - 1_000).toISOString();
}

function createMemoryQueueStore(): QueueStore {
  const rows = new Map<string, AntigravityQueuedSendRecord>();
  const ordered = () => [...rows.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return {
    enqueue(record) {
      const existing = rows.get(record.id);
      if (existing) return existing;
      const now = new Date().toISOString();
      let createdAt = now;
      if (record.priority === "front") {
        const earliest = ordered().find((row) => row.conversationId === record.conversationId && row.status === "queued");
        createdAt = earlierMemoryIso(earliest?.createdAt, now);
      }
      const created: AntigravityQueuedSendRecord = {
        id: record.id,
        conversationId: record.conversationId,
        text: record.text,
        modelId: record.modelId,
        attachments: record.attachments,
        status: "queued",
        errorMessage: null,
        createdAt,
        updatedAt: now,
      };
      rows.set(record.id, created);
      return created;
    },
    get(id) {
      return rows.get(id) ?? null;
    },
    prioritize(id, conversationId) {
      const row = rows.get(id);
      if (!row || row.conversationId !== conversationId || row.status !== "queued") return false;
      const earliest = ordered().find((entry) => entry.conversationId === conversationId && entry.status === "queued");
      if (!earliest || earliest.id === id) return true;
      const now = new Date().toISOString();
      row.createdAt = earlierMemoryIso(earliest.createdAt, now);
      row.updatedAt = now;
      return true;
    },
    listActive(conversationId) {
      return ordered().filter((row) =>
        (row.status === "queued" || row.status === "delivering")
        && (conversationId === undefined || row.conversationId === conversationId));
    },
    listVisible(conversationId) {
      return ordered().filter((row) =>
        row.conversationId === conversationId
        && (row.status === "queued" || row.status === "delivering" || row.status === "unknown"));
    },
    claim(id) {
      const row = rows.get(id);
      if (!row || row.status !== "queued") return false;
      row.status = "delivering";
      row.errorMessage = null;
      row.updatedAt = new Date().toISOString();
      return true;
    },
    requeue(id) {
      const row = rows.get(id);
      if (!row || row.status !== "delivering") return;
      row.status = "queued";
      row.updatedAt = new Date().toISOString();
    },
    markDelivered(id) {
      const row = rows.get(id);
      if (!row || row.status !== "delivering") return;
      row.status = "delivered";
      row.errorMessage = null;
      row.updatedAt = new Date().toISOString();
    },
    markUnknown(id, errorMessage) {
      const row = rows.get(id);
      if (!row || row.status !== "delivering") return;
      row.status = "unknown";
      row.errorMessage = errorMessage ?? null;
      row.updatedAt = new Date().toISOString();
    },
    delete(id, conversationId) {
      const row = rows.get(id);
      if (!row) return false;
      if (conversationId !== undefined && row.conversationId !== conversationId) return false;
      if (!["queued", "delivering", "unknown"].includes(row.status)) return false;
      return rows.delete(id);
    },
  };
}

function createDatabaseQueueStore(database: GatewayDatabase): QueueStore {
  return {
    enqueue: (record) => database.enqueueAntigravityQueuedSend(record),
    get: (id) => database.getAntigravityQueuedSend(id),
    prioritize: (id, conversationId) => database.prioritizeAntigravityQueuedSend(id, conversationId),
    listActive: (conversationId) => database.listAntigravityQueuedSends(conversationId),
    listVisible: (conversationId) => database.listAntigravityVisibleQueuedSends(conversationId),
    claim: (id) => database.claimAntigravityQueuedSend(id),
    requeue: (id) => database.requeueAntigravityQueuedSend(id),
    markDelivered: (id) => database.markAntigravityQueuedSendDelivered(id),
    markUnknown: (id, errorMessage) => database.markAntigravityQueuedSendUnknown(id, errorMessage),
    delete: (id, conversationId) => database.deleteAntigravityQueuedSend(id, conversationId),
  };
}

function isRetryableQueueError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  if (code === "ANTIGRAVITY_BUSY" || code === "ANTIGRAVITY_UNAVAILABLE") return true;
  return false;
}

export class AntigravityQueueManager {
  readonly #store: QueueStore;
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #stopped = false;
  #activeDispatch: Promise<void> | null = null;
  readonly #cancelled = new Set<string>();

  constructor(
    private readonly backend: QueueBackend,
    database?: GatewayDatabase,
    private readonly artifacts?: ArtifactStore,
    private readonly dataDir?: string,
    private readonly intervalMs = 1_250,
  ) {
    this.#store = database ? createDatabaseQueueStore(database) : createMemoryQueueStore();
  }

  start(): void {
    this.#stopped = false;
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => { void this.dispatch(); }, this.intervalMs);
    this.#timer.unref();
    if (this.#store.listActive().length > 0) {
      void this.dispatch();
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#activeDispatch !== null) {
      await this.#activeDispatch.catch(() => undefined);
    }
  }

  wake(): void {
    if (this.#stopped) return;
    void this.dispatch();
  }

  enqueue(record: {
    id: string;
    conversationId: string;
    text: string;
    modelId: string | null;
    attachments: AntigravityQueuedSendAttachment[];
    priority?: "normal" | "front";
  }): AntigravityQueuedSendRecord {
    const saved = this.#store.enqueue(record);
    this.wake();
    return saved;
  }

  prioritize(conversationId: string, queueId: string): boolean {
    const prioritized = this.#store.prioritize(queueId, conversationId);
    if (prioritized) this.wake();
    return prioritized;
  }

  async injectNow(conversationId: string, queueId: string): Promise<boolean> {
    const existing = this.#store.get(queueId);
    if (!existing || existing.conversationId !== conversationId || existing.status !== "queued") {
      return false;
    }
    if (this.#cancelled.has(queueId)) return false;
    if (!this.#store.claim(queueId)) return false;
    try {
      const resolvedAttachments = await resolveAntigravityAttachments(
        this.artifacts,
        existing.attachments.map(({ artifactId, kind }) => ({ artifactId, kind })),
        this.dataDir,
      );
      if (this.#cancelled.has(queueId)) {
        this.#store.delete(queueId, conversationId);
        return false;
      }
      await this.backend.send(
        conversationId,
        existing.text,
        existing.id,
        existing.modelId ?? undefined,
        resolvedAttachments,
        { deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION" },
      );
      this.#store.markDelivered(queueId);
      return true;
    } catch (error) {
      if (this.#cancelled.has(queueId)) {
        this.#store.delete(queueId, conversationId);
        return false;
      }
      if (isPreDispatchError(error) || isRetryableQueueError(error)) {
        this.#store.requeue(queueId);
        throw error;
      }
      const message = error instanceof Error && error.message.trim()
        ? error.message.trim()
        : "插入发送结果未确认，请先检查会话后再决定是否重发。";
      this.#store.markUnknown(queueId, message);
      throw error;
    }
  }

  hasPending(conversationId: string): boolean {
    return this.#store.listActive(conversationId).length > 0;
  }

  listForConversation(conversationId: string): PublicAntigravityQueuedSend[] {
    return this.#store.listVisible(conversationId).map((row) => ({
      id: row.id,
      text: row.text,
      modelId: row.modelId,
      attachments: row.attachments,
      status: row.status === "delivered" ? "queued" : row.status,
      errorMessage: row.errorMessage,
      createdAt: row.createdAt,
    }));
  }

  cancel(conversationId: string, queueId: string): boolean {
    this.#cancelled.add(queueId);
    const deleted = this.#store.delete(queueId, conversationId);
    const timer = setTimeout(() => this.#cancelled.delete(queueId), 60_000);
    timer.unref();
    return deleted;
  }

  async dispatch(): Promise<void> {
    if (this.#running || this.#stopped) return;
    const active = this.#store.listActive();
    if (active.length === 0) return;
    this.#running = true;
    const run = (async () => {
      const summary = await this.backend.summaries().catch(() => null);
      if (!summary || summary.streamState !== "ready" || this.#stopped) return;
      const byId = new Map(summary.conversations.map((conv) => [String(conv.id), conv]));
      const seenConversations = new Set<string>();
      for (const queued of this.#store.listActive()) {
        if (this.#stopped) break;
        // Strict FIFO per conversation; unrelated conversations proceed independently.
        if (seenConversations.has(queued.conversationId)) continue;
        seenConversations.add(queued.conversationId);
        if (queued.status !== "queued") continue;
        const conv = byId.get(queued.conversationId);
        if (!conv) continue;
        const status = typeof conv.status === "string" ? conv.status : "";
        const waitingCount = typeof conv.waitingCount === "number" ? conv.waitingCount : 0;
        if (status !== "CASCADE_RUN_STATUS_IDLE" || waitingCount > 0) continue;
        await this.#tryDeliver(queued);
      }
    })().finally(() => {
      this.#running = false;
      if (this.#activeDispatch === run) this.#activeDispatch = null;
    });
    this.#activeDispatch = run;
    await run;
  }

  async #tryDeliver(queued: AntigravityQueuedSendRecord): Promise<void> {
    if (this.#cancelled.has(queued.id)) {
      this.#store.delete(queued.id, queued.conversationId);
      return;
    }
    if (!this.#store.claim(queued.id)) return;
    try {
      const resolvedAttachments = await resolveAntigravityAttachments(
        this.artifacts,
        queued.attachments.map(({ artifactId, kind }) => ({ artifactId, kind })),
        this.dataDir,
      );
      if (this.#cancelled.has(queued.id)) {
        this.#store.delete(queued.id, queued.conversationId);
        return;
      }
      await this.backend.send(
        queued.conversationId,
        queued.text,
        queued.id,
        queued.modelId ?? undefined,
        resolvedAttachments,
      );
      this.#store.markDelivered(queued.id);
    } catch (error) {
      if (this.#cancelled.has(queued.id)) {
        this.#store.delete(queued.id, queued.conversationId);
        return;
      }
      if (isRetryableQueueError(error)) {
        this.#store.requeue(queued.id);
        return;
      }
      const message = error instanceof Error && error.message.trim()
        ? error.message.trim()
        : isPreDispatchError(error)
          ? "排队消息未能发出，请移除后重试。"
          : "发送结果未确认，请先检查会话后再决定是否重发。";
      this.#store.markUnknown(queued.id, message);
    }
  }
}
