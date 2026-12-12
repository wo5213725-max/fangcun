import type { StartTurnOptions } from "./adapter/codex-adapter.js";
import type { GatewayDatabase, QueuedSendRecord } from "./state/database.js";

interface QueuedSendAdapter {
  findMaterializedUserMessage?(threadId: string, clientUserMessageId: string): Promise<string | null>;
  tryStartDesktopTurn(threadId: string, options: StartTurnOptions): Promise<unknown | null>;
  listQueuedTurns(threadId: string): Promise<Array<{ id: string; clientUserMessageId: string }>>;
  deleteQueuedTurn(threadId: string, queuedSubmissionId: string): Promise<{ deleted: boolean }>;
}

/** Delivers durable phone sends through Desktop without starting an app-server writer. */
export class QueuedSendDispatcher {
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #stopped = false;
  #activeDispatch: Promise<void> | null = null;
  readonly #cancelled = new Set<string>();

  constructor(
    private readonly adapter: QueuedSendAdapter,
    private readonly database: GatewayDatabase,
    private readonly intervalMs = 1_250,
  ) {}

  start(): void {
    this.#stopped = false;
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => { void this.dispatch(); }, this.intervalMs);
    void this.dispatch();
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

  prioritize(threadId: string, clientUserMessageId: string): boolean {
    const prioritized = this.database.prioritizeQueuedSend(clientUserMessageId, threadId);
    if (prioritized) this.wake();
    return prioritized;
  }

  async cancel(threadId: string, clientUserMessageId: string): Promise<boolean> {
    this.#cancelled.add(clientUserMessageId);
    try {
      const local = this.database.getQueuedSend(clientUserMessageId);
      let nativeQueueId = local?.nativeQueueId ?? null;
      if (nativeQueueId === null) {
        nativeQueueId = (await this.adapter.listQueuedTurns(threadId))
          .find((candidate) => candidate.clientUserMessageId === clientUserMessageId)?.id ?? null;
      }
      let deletedNative = false;
      if (nativeQueueId !== null) {
        deletedNative = (await this.adapter.deleteQueuedTurn(threadId, nativeQueueId)).deleted;
      }
      const deletedLocal = this.database.deleteQueuedSend(clientUserMessageId);
      return deletedNative || deletedLocal;
    } finally {
      const timer = setTimeout(() => this.#cancelled.delete(clientUserMessageId), 60_000);
      timer.unref();
    }
  }

  async dispatch(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    const run = (async () => {
      const firstPerThread = new Set<string>();
      for (const queued of this.database.listQueuedSends()) {
        if (this.#stopped) break;
        // FIFO is meaningful within a thread; an unrelated idle thread need not wait.
        if (firstPerThread.has(queued.threadId)) continue;
        firstPerThread.add(queued.threadId);
        await this.#tryDeliver(queued);
      }
    })().finally(() => {
      this.#running = false;
      if (this.#activeDispatch === run) this.#activeDispatch = null;
    });
    this.#activeDispatch = run;
    await run;
  }

  async #tryDeliver(queued: QueuedSendRecord): Promise<void> {
    if (this.#cancelled.has(queued.id)) {
      this.database.deleteQueuedSend(queued.id);
      return;
    }
    if (!this.database.claimQueuedSend(queued.id)) return;
    try {
      const materializedTurnId = await this.adapter.findMaterializedUserMessage?.(queued.threadId, queued.id) ?? null;
      if (materializedTurnId !== null) {
        this.database.markQueuedSendDelivered(queued.id, materializedTurnId);
        return;
      }
      const delivered = await this.adapter.tryStartDesktopTurn(queued.threadId, {
        text: queued.text,
        attachments: queued.attachments.map(({ kind, name, path }) => ({ kind, name, path })),
        ...queued.options,
      });
      if (delivered === null) {
        this.database.requeueQueuedSend(queued.id);
        return;
      }
      this.database.markQueuedSendDelivered(queued.id, "official-desktop");
    } catch (error) {
      if (isUnknownDesktopDelivery(error)) {
        // A completed pipe write may have reached Desktop. Never replay it.
        this.database.markQueuedSendOutcomeUnknown(queued.id);
        return;
      }
      // Known rejection or temporary Desktop unavailability can be retried later.
      this.database.requeueQueuedSend(queued.id);
    }
  }
}

function isUnknownDesktopDelivery(error: unknown): boolean {
  return typeof error === "object" && error !== null
    && "code" in error
    && error.code === "COMMAND_OUTCOME_UNKNOWN";
}
