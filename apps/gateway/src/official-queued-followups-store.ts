import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const STATE_FILE_NAME = ".codex-global-state.json";
const RETRY_DELAY_MS = 25;

export interface OfficialQueuedFollowup {
  id: string;
  text: string;
  createdAt: string;
  source: "official-desktop";
  readOnly: true;
}

export interface OfficialQueuedFollowupsStoreOptions {
  /** Test seam; production reads the official desktop state file with fs promises. */
  readStateFile?: (path: string) => Promise<string>;
  retryDelayMs?: number;
}

/**
 * Read-only projection of desktop-owned queued follow-ups. It deliberately
 * exposes none of the desktop item's execution context or workspace details.
 */
export class OfficialQueuedFollowupsStore {
  readonly #statePath: string;
  readonly #readStateFile: (path: string) => Promise<string>;
  readonly #retryDelayMs: number;

  constructor(codexHome: string, options: OfficialQueuedFollowupsStoreOptions = {}) {
    this.#statePath = join(resolve(codexHome), STATE_FILE_NAME);
    this.#readStateFile = options.readStateFile ?? ((path) => readFile(path, "utf8"));
    this.#retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  }

  async list(threadId: string): Promise<OfficialQueuedFollowup[]> {
    if (!isThreadId(threadId)) return [];

    const state = await this.#readStateWithRetry();
    if (state === null || !isRecord(state)) return [];
    const queuedByThread = state["queued-follow-ups"];
    if (!isRecord(queuedByThread)) return [];
    const entries = queuedByThread[threadId];
    if (!Array.isArray(entries)) return [];

    return entries.flatMap(toPublicFollowup);
  }

  async #readStateWithRetry(): Promise<unknown | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return JSON.parse(await this.#readStateFile(this.#statePath)) as unknown;
      } catch {
        if (attempt === 0) await delay(this.#retryDelayMs);
      }
    }
    return null;
  }
}

function toPublicFollowup(value: unknown): OfficialQueuedFollowup[] {
  if (!isRecord(value)) return [];
  const id = value.id;
  const text = value.text;
  const createdAt = toIsoTimestamp(value.createdAt);
  if (!isSafeId(id) || !isText(text) || createdAt === null) return [];
  return [{
    id: `official:${id}`,
    text,
    createdAt,
    source: "official-desktop",
    readOnly: true,
  }];
}

function isThreadId(value: string): boolean {
  return value.trim().length > 0 && value.length <= 200;
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 100_000;
}

function toIsoTimestamp(value: unknown): string | null {
  const date = typeof value === "number" || typeof value === "string" ? new Date(value) : null;
  return date !== null && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
