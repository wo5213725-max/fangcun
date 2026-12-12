import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { GatewayConfig } from "../config.js";
import type { GatewayEvent } from "../types.js";

export type NotificationSource = "antigravity" | "codex" | "dsh" | "system";
export type NotificationKind = "completed" | "action_required" | "failed" | "test";

export interface RelayNotification {
  seq: number;
  instanceId: string;
  id: string;
  source: NotificationSource;
  kind: NotificationKind;
  sessionId: string;
  title: string;
  body: string;
  route: string;
  occurredAt: string;
}

export interface AntigravitySummaryItem {
  id: string;
  title?: string;
  status?: string;
  stepCount?: number;
  waitingCount?: number;
  isSubagent?: boolean;
  parentId?: string | null;
  hasQueuedWork?: boolean;
}

export interface DshSessionSummaryItem {
  id: string;
  title?: string;
  running?: boolean;
  pendingCount?: number;
}

export interface NotificationHubOptions {
  /** Wait for a conversation to stay stably idle before firing a completion alert. */
  completedDebounceMs?: number;
  /** Brief debounce to suppress transient auto-approved waiting states. */
  actionDebounceMs?: number;
  /** Optional check for gateway-side queued messages on an Antigravity conversation. */
  isAntigravityQueued?: (conversationId: string) => boolean;
}

type AntigravityState = {
  running: boolean;
  waitingCount: number;
  stepCount: number;
  title: string;
  hasQueuedWork: boolean;
  awaitingSubagents: boolean;
};

type DshState = {
  running: boolean;
  pendingCount: number;
  title: string;
};

type PendingNotification = {
  timer: ReturnType<typeof setTimeout>;
  payload: Omit<RelayNotification, "seq" | "instanceId" | "occurredAt">;
};

const MAX_HISTORY = 200;
const MAX_DEDUPE_IDS = 600;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_COMPLETED_DEBOUNCE_MS = 8_000;
const DEFAULT_ACTION_DEBOUNCE_MS = 1_500;

function trimSnippet(value: string | undefined, fallback: string, maxLen = 72): string {
  const cleaned = (value ?? "").replace(/\s+/gu, " ").trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function isAntigravityRunning(status: string | undefined): boolean {
  return typeof status === "string" && /RUNNING|BUSY/u.test(status);
}

function isAntigravityCanceling(status: string | undefined): boolean {
  return typeof status === "string" && /CANCELING/u.test(status);
}

function isAntigravityIdle(status: string | undefined): boolean {
  return typeof status === "string" && /IDLE/u.test(status);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class NotificationHub extends EventEmitter {
  readonly instanceId: string;
  readonly #completedDebounceMs: number;
  readonly #actionDebounceMs: number;
  readonly #isAntigravityQueued: (conversationId: string) => boolean;
  #seq = 0;
  readonly #history: RelayNotification[] = [];
  readonly #seenIds = new Set<string>();
  readonly #seenIdOrder: string[] = [];
  readonly #antigravityStates = new Map<string, AntigravityState>();
  readonly #runningSubagentsByParent = new Map<string, Set<string>>();
  #antigravityInitialized = false;
  readonly #dshStates = new Map<string, DshState>();
  #dshInitialized = false;
  readonly #codexThreadTitles = new Map<string, string>();
  readonly #pendingCompleted = new Map<string, PendingNotification>();
  readonly #pendingAction = new Map<string, PendingNotification>();
  readonly #scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
  #subscriberCount = 0;
  #closed = false;

  constructor(instanceId: string = randomUUID(), options?: NotificationHubOptions) {
    super();
    this.instanceId = instanceId;
    this.#completedDebounceMs = Math.max(0, options?.completedDebounceMs ?? DEFAULT_COMPLETED_DEBOUNCE_MS);
    this.#actionDebounceMs = Math.max(0, options?.actionDebounceMs ?? DEFAULT_ACTION_DEBOUNCE_MS);
    this.#isAntigravityQueued = options?.isAntigravityQueued ?? (() => false);
    this.setMaxListeners(100);
  }

  get head(): number {
    return this.#seq;
  }

  get subscriberCount(): number {
    return this.#subscriberCount;
  }

  publish(input: Omit<RelayNotification, "seq" | "instanceId" | "occurredAt"> & { occurredAt?: string }): RelayNotification | null {
    if (this.#closed) return null;
    if (this.#seenIds.has(input.id)) return null;
    this.#rememberId(input.id);
    const item: RelayNotification = {
      seq: ++this.#seq,
      instanceId: this.instanceId,
      id: input.id,
      source: input.source,
      kind: input.kind,
      sessionId: input.sessionId,
      title: input.title,
      body: input.body,
      route: input.route,
      occurredAt: input.occurredAt ?? new Date().toISOString(),
    };
    this.#history.push(item);
    if (this.#history.length > MAX_HISTORY) {
      this.#history.splice(0, this.#history.length - MAX_HISTORY);
    }
    this.emit("notification", item);
    return item;
  }

  after(seq: number, clientInstanceId?: string | null): { reset: boolean; head: number; items: RelayNotification[] } {
    if (clientInstanceId && clientInstanceId !== this.instanceId) {
      return { reset: true, head: this.#seq, items: [] };
    }
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.#seq) {
      return { reset: true, head: this.#seq, items: [] };
    }
    if (seq === this.#seq) {
      return { reset: false, head: this.#seq, items: [] };
    }
    return {
      reset: false,
      head: this.#seq,
      items: this.#history.filter((entry) => entry.seq > seq),
    };
  }

  subscribe(listener: (notification: RelayNotification) => void): () => void {
    this.#subscriberCount += 1;
    this.on("notification", listener);
    this.emit("subscribers", this.#subscriberCount);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.off("notification", listener);
      this.#subscriberCount = Math.max(0, this.#subscriberCount - 1);
      this.emit("subscribers", this.#subscriberCount);
    };
  }

  rememberCodexThreadTitle(threadId: string, title: string | undefined): void {
    const cleaned = title?.trim();
    if (threadId && cleaned) {
      this.#codexThreadTitles.set(threadId, cleaned);
      if (this.#codexThreadTitles.size > 300) {
        const oldest = this.#codexThreadTitles.keys().next().value;
        if (oldest !== undefined) this.#codexThreadTitles.delete(oldest);
      }
    }
  }

  observeAntigravitySnapshot(conversations: readonly AntigravitySummaryItem[], isBaseline = false): RelayNotification[] {
    const emitted: RelayNotification[] = [];
    const baseline = isBaseline || !this.#antigravityInitialized;
    const touchedParents = new Set<string>();

    // First pass: track active subagents per parent conversation so a parent
    // waiting on background subagents does not falsely trigger "completed".
    for (const item of conversations) {
      if (!item || typeof item.id !== "string" || !item.id || !item.isSubagent) continue;
      const parentId = typeof item.parentId === "string" && item.parentId ? item.parentId : null;
      if (!parentId) continue;
      const running = isAntigravityRunning(item.status);
      let activeSet = this.#runningSubagentsByParent.get(parentId);
      if (running) {
        if (!activeSet) {
          activeSet = new Set<string>();
          this.#runningSubagentsByParent.set(parentId, activeSet);
        }
        activeSet.add(item.id);
        this.#cancelPendingCompleted(`ag:${parentId}`);
      } else if (activeSet && activeSet.delete(item.id)) {
        if (activeSet.size === 0) {
          this.#runningSubagentsByParent.delete(parentId);
          touchedParents.add(parentId);
        }
      }
    }

    // Second pass: evaluate main conversations.
    for (const item of conversations) {
      if (!item || typeof item.id !== "string" || !item.id || item.isSubagent) continue;
      const key = `ag:${item.id}`;
      const running = isAntigravityRunning(item.status);
      const canceling = isAntigravityCanceling(item.status);
      const idle = isAntigravityIdle(item.status);
      const waitingCount = typeof item.waitingCount === "number" && Number.isFinite(item.waitingCount)
        ? Math.max(0, Math.floor(item.waitingCount))
        : 0;
      const stepCount = typeof item.stepCount === "number" && Number.isFinite(item.stepCount)
        ? Math.max(0, Math.floor(item.stepCount))
        : 0;
      const hasQueuedWork = Boolean(item.hasQueuedWork) || this.#isAntigravityQueued(item.id);
      const hasActiveSubagents = this.#hasRunningSubagents(item.id);
      const title = trimSnippet(item.title, "反重力会话");
      const previous = this.#antigravityStates.get(item.id);

      if (running || hasQueuedWork || hasActiveSubagents || canceling) {
        this.#cancelPendingCompleted(key);
      }
      if (waitingCount === 0) {
        this.#cancelPendingAction(key);
      }

      let awaitingSubagents = previous?.awaitingSubagents ?? false;
      if (running) awaitingSubagents = false;
      const nextState: AntigravityState = {
        running,
        waitingCount,
        stepCount,
        title,
        hasQueuedWork,
        awaitingSubagents,
      };
      this.#antigravityStates.set(item.id, nextState);

      if (!baseline) {
        if (waitingCount > 0 && (previous === undefined || waitingCount > previous.waitingCount)) {
          this.#cancelPendingCompleted(key);
          const sent = this.#scheduleOrEmitAction(key, {
            id: `ag:action:${item.id}:${stepCount}:${waitingCount}`,
            source: "antigravity",
            kind: "action_required",
            sessionId: item.id,
            title: "反重力等你处理",
            body: `「${title}」有问题等待你确认或回答`,
            route: `/antigravity/${encodeURIComponent(item.id)}`,
          });
          if (sent) emitted.push(sent);
        } else if (previous?.running && idle && !canceling && waitingCount === 0) {
          if (hasActiveSubagents || hasQueuedWork) {
            nextState.awaitingSubagents = hasActiveSubagents;
          } else {
            nextState.awaitingSubagents = false;
            const sent = this.#scheduleOrEmitCompleted(key, {
              id: `ag:completed:${item.id}:${stepCount}`,
              source: "antigravity",
              kind: "completed",
              sessionId: item.id,
              title: "反重力已全部完成",
              body: `「${title}」已完成，点按查看结果`,
              route: `/antigravity/${encodeURIComponent(item.id)}`,
            }, () => {
              const latest = this.#antigravityStates.get(item.id);
              return Boolean(
                latest
                && !latest.running
                && latest.waitingCount === 0
                && !latest.hasQueuedWork
                && !this.#hasRunningSubagents(item.id)
                && !this.#isAntigravityQueued(item.id),
              );
            });
            if (sent) emitted.push(sent);
          }
        }
      }
    }

    // If a parent had gone idle while waiting on subagents and the last subagent just finished,
    // schedule its debounced completion (which will cancel automatically if the parent wakes up to summarize).
    if (!baseline) {
      for (const parentId of touchedParents) {
        const parentState = this.#antigravityStates.get(parentId);
        if (!parentState || !parentState.awaitingSubagents || parentState.running || parentState.waitingCount > 0) {
          continue;
        }
        if (this.#hasRunningSubagents(parentId) || parentState.hasQueuedWork || this.#isAntigravityQueued(parentId)) {
          continue;
        }
        parentState.awaitingSubagents = false;
        const sent = this.#scheduleOrEmitCompleted(`ag:${parentId}`, {
          id: `ag:completed:${parentId}:${parentState.stepCount}`,
          source: "antigravity",
          kind: "completed",
          sessionId: parentId,
          title: "反重力已全部完成",
          body: `「${parentState.title}」已完成，点按查看结果`,
          route: `/antigravity/${encodeURIComponent(parentId)}`,
        }, () => {
          const latest = this.#antigravityStates.get(parentId);
          return Boolean(
            latest
            && !latest.running
            && latest.waitingCount === 0
            && !latest.hasQueuedWork
            && !this.#hasRunningSubagents(parentId)
            && !this.#isAntigravityQueued(parentId),
          );
        });
        if (sent) emitted.push(sent);
      }
    }

    this.#antigravityInitialized = true;
    return emitted;
  }

  observeCodexEvent(event: GatewayEvent): RelayNotification | null {
    const payload = asRecord(event.payload);
    if (event.kind === "thread.snapshot" && event.threadId && payload) {
      const thread = asRecord(payload.thread);
      const name = typeof payload.name === "string"
        ? payload.name
        : typeof thread?.name === "string"
          ? thread.name
          : typeof thread?.preview === "string"
            ? thread.preview
            : undefined;
      this.rememberCodexThreadTitle(event.threadId, name);
      return null;
    }

    const threadId = event.threadId;
    if (!threadId) return null;
    const key = `codex:${threadId}`;
    const title = trimSnippet(this.#codexThreadTitles.get(threadId), "Codex 会话");
    const route = `/threads/${encodeURIComponent(threadId)}`;

    if (event.kind === "turn.started") {
      this.#cancelPendingCompleted(key);
      return null;
    }

    if (event.kind === "turn.completed") {
      const turn = asRecord(payload?.turn);
      const status = typeof turn?.status === "string" ? turn.status : null;
      if (status !== "completed" || !event.turnId) return null;
      return this.#scheduleOrEmitCompleted(key, {
        id: `turn_completed:${threadId}:${event.turnId}`,
        source: "codex",
        kind: "completed",
        sessionId: threadId,
        title: "Codex 已全部完成",
        body: `「${title}」已完成，点按查看结果`,
        route,
      });
    }

    if (event.kind === "turn.failed") {
      this.#cancelPendingCompleted(key);
      const turnId = event.turnId ?? event.eventId;
      const errObj = asRecord(payload?.error);
      const detail = typeof errObj?.message === "string" ? trimSnippet(errObj.message, "") : "";
      return this.publish({
        id: `turn_failed:${threadId}:${turnId}`,
        source: "codex",
        kind: "failed",
        sessionId: threadId,
        title: "Codex 任务失败",
        body: detail ? `「${title}」：${detail}` : `「${title}」执行失败，点按查看详情`,
        route,
      });
    }

    if (event.kind === "user_input.requested" || event.kind === "approval.requested") {
      this.#cancelPendingCompleted(key);
      const requestId = typeof payload?.requestId === "string" && payload.requestId
        ? payload.requestId
        : event.turnId ?? event.eventId;
      return this.publish({
        id: `action_required:${threadId}:${requestId}`,
        source: "codex",
        kind: "action_required",
        sessionId: threadId,
        title: event.kind === "approval.requested" ? "Codex 请求确认" : "Codex 等你回答",
        body: `「${title}」有问题等待你处理，点按打开继续`,
        route,
      });
    }

    return null;
  }

  observeDshSessions(sessions: readonly DshSessionSummaryItem[], isBaseline = false): RelayNotification[] {
    const emitted: RelayNotification[] = [];
    const baseline = isBaseline || !this.#dshInitialized;
    for (const session of sessions) {
      if (!session || typeof session.id !== "string" || !session.id) continue;
      const key = `dsh:${session.id}`;
      const running = Boolean(session.running);
      const pendingCount = typeof session.pendingCount === "number" && Number.isFinite(session.pendingCount)
        ? Math.max(0, Math.floor(session.pendingCount))
        : 0;
      const title = trimSnippet(session.title, "DSH 会话");
      const previous = this.#dshStates.get(session.id);

      if (running) this.#cancelPendingCompleted(key);
      if (pendingCount === 0) this.#cancelPendingAction(key);
      this.#dshStates.set(session.id, { running, pendingCount, title });

      if (!baseline) {
        if (pendingCount > 0 && (previous === undefined || pendingCount > previous.pendingCount)) {
          this.#cancelPendingCompleted(key);
          const sent = this.#scheduleOrEmitAction(key, {
            id: `dsh:action:${session.id}:${pendingCount}:${Date.now()}`,
            source: "dsh",
            kind: "action_required",
            sessionId: session.id,
            title: "DSH 等你处理",
            body: `「${title}」有问题等待你回答`,
            route: `/dsh-workspace/${encodeURIComponent(session.id)}`,
          });
          if (sent) emitted.push(sent);
        } else if (previous?.running && !running && pendingCount === 0) {
          const sent = this.#scheduleOrEmitCompleted(key, {
            id: `dsh:completed:${session.id}:${Date.now()}`,
            source: "dsh",
            kind: "completed",
            sessionId: session.id,
            title: "DSH 已全部完成",
            body: `「${title}」已完成，点按查看结果`,
            route: `/dsh-workspace/${encodeURIComponent(session.id)}`,
          }, () => {
            const latest = this.#dshStates.get(session.id);
            return Boolean(latest && !latest.running && latest.pendingCount === 0);
          });
          if (sent) emitted.push(sent);
        }
      }
    }
    this.#dshInitialized = true;
    return emitted;
  }

  scheduleTestNotification(delayMs = 0, message?: string): { scheduled: true; delayMs: number; testId: string } {
    const boundedDelay = Math.max(0, Math.min(30_000, Math.floor(delayMs)));
    const testId = `test:${randomUUID()}`;
    const body = trimSnippet(
      message,
      boundedDelay > 0
        ? `延迟 ${Math.round(boundedDelay / 1000)} 秒的后台推送测试已送达，手机切后台通道正常。`
        : "实时推送通道工作正常，切到后台也能收到任务提醒。",
      120,
    );
    const emitNow = () => {
      this.publish({
        id: testId,
        source: "system",
        kind: "test",
        sessionId: "settings",
        title: "方寸推送测试",
        body,
        route: "/settings",
      });
    };
    if (boundedDelay === 0) {
      emitNow();
    } else {
      const timer = setTimeout(() => {
        this.#scheduledTimers.delete(timer);
        emitNow();
      }, boundedDelay);
      timer.unref();
      this.#scheduledTimers.add(timer);
    }
    return { scheduled: true, delayMs: boundedDelay, testId };
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pendingCompleted.values()) clearTimeout(pending.timer);
    this.#pendingCompleted.clear();
    for (const pending of this.#pendingAction.values()) clearTimeout(pending.timer);
    this.#pendingAction.clear();
    for (const timer of this.#scheduledTimers) clearTimeout(timer);
    this.#scheduledTimers.clear();
    this.removeAllListeners();
  }

  #hasRunningSubagents(parentId: string): boolean {
    const active = this.#runningSubagentsByParent.get(parentId);
    return active !== undefined && active.size > 0;
  }

  #scheduleOrEmitCompleted(
    key: string,
    payload: Omit<RelayNotification, "seq" | "instanceId" | "occurredAt">,
    stillValid?: () => boolean,
  ): RelayNotification | null {
    this.#cancelPendingCompleted(key);
    if (this.#completedDebounceMs === 0) {
      return stillValid && !stillValid() ? null : this.publish(payload);
    }
    const timer = setTimeout(() => {
      const current = this.#pendingCompleted.get(key);
      if (current?.timer !== timer) return;
      this.#pendingCompleted.delete(key);
      if (stillValid && !stillValid()) return;
      this.publish(payload);
    }, this.#completedDebounceMs);
    timer.unref();
    this.#pendingCompleted.set(key, { timer, payload });
    return null;
  }

  #scheduleOrEmitAction(
    key: string,
    payload: Omit<RelayNotification, "seq" | "instanceId" | "occurredAt">,
  ): RelayNotification | null {
    this.#cancelPendingAction(key);
    if (this.#actionDebounceMs === 0) {
      return this.publish(payload);
    }
    const timer = setTimeout(() => {
      const current = this.#pendingAction.get(key);
      if (current?.timer !== timer) return;
      this.#pendingAction.delete(key);
      this.publish(payload);
    }, this.#actionDebounceMs);
    timer.unref();
    this.#pendingAction.set(key, { timer, payload });
    return null;
  }

  #cancelPendingCompleted(key: string): void {
    const pending = this.#pendingCompleted.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pendingCompleted.delete(key);
    }
  }

  #cancelPendingAction(key: string): void {
    const pending = this.#pendingAction.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pendingAction.delete(key);
    }
  }

  #rememberId(id: string): void {
    this.#seenIds.add(id);
    this.#seenIdOrder.push(id);
    while (this.#seenIdOrder.length > MAX_DEDUPE_IDS) {
      const oldest = this.#seenIdOrder.shift();
      if (oldest !== undefined) this.#seenIds.delete(oldest);
    }
  }
}

export function startDshNotificationWatcher(
  hub: NotificationHub,
  settings: GatewayConfig["dsh"],
  pollIntervalMs = 8_000,
): () => void {
  if (!settings) return () => {};
  try {
    const url = new URL(settings.origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return () => {};
  } catch {
    return () => {};
  }
  const tokenHeader = settings.headerName ?? "x-fangcun-token";
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void pollOnce();
    }, delayMs);
    timer.unref();
  };

  const pollOnce = async () => {
    if (stopped || running) return;
    if (hub.subscriberCount === 0) {
      schedule(Math.max(pollIntervalMs, 15_000));
      return;
    }
    running = true;
    let nextDelay = pollIntervalMs;
    try {
      const token = (await readFile(settings.tokenPath, "utf8")).trim();
      if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) {
        nextDelay = 30_000;
        return;
      }
      const response = await fetch(`${settings.origin}/api/rpc`, {
        method: "POST",
        headers: {
          [tokenHeader]: token,
          "content-type": "application/json",
          origin: settings.origin,
        },
        body: JSON.stringify({ method: "session.list", params: {} }),
        signal: AbortSignal.timeout(4_000),
        redirect: "error",
      });
      if (!response.ok) {
        nextDelay = 30_000;
        return;
      }
      const body = (await response.json()) as unknown;
      const root = asRecord(body);
      const rawList = Array.isArray(root?.result)
        ? root.result
        : Array.isArray(asRecord(root?.result)?.sessions)
          ? (asRecord(root?.result)?.sessions as unknown[])
          : Array.isArray(root?.sessions)
            ? root.sessions
            : [];
      const items: DshSessionSummaryItem[] = [];
      for (const entry of rawList) {
        const rec = asRecord(entry);
        if (!rec || typeof rec.id !== "string") continue;
        const statusText = typeof rec.status === "string" ? rec.status : "";
        const isRunning = rec.running === true
          || rec.isRunning === true
          || /running|busy|streaming|working/iu.test(statusText);
        const pendingCount = typeof rec.pendingCount === "number"
          ? rec.pendingCount
          : typeof rec.pendingQuestionCount === "number"
            ? rec.pendingQuestionCount
            : rec.hasPendingQuestion === true
              ? 1
              : 0;
        const title = typeof rec.title === "string"
          ? rec.title
          : typeof rec.name === "string"
            ? rec.name
            : undefined;
        items.push({
          id: rec.id,
          ...(title === undefined ? {} : { title }),
          running: isRunning,
          pendingCount,
        });
      }
      hub.observeDshSessions(items);
    } catch {
      nextDelay = 30_000;
    } finally {
      running = false;
      schedule(nextDelay);
    }
  };

  const onSubscribers = (count: number) => {
    if (count > 0 && !stopped) schedule(500);
  };
  hub.on("subscribers", onSubscribers);
  schedule(2_000);

  return () => {
    stopped = true;
    hub.off("subscribers", onSubscribers);
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
}

const testNotificationSchema = z.object({
  delayMs: z.number().int().min(0).max(30_000).optional(),
  message: z.string().max(200).optional(),
}).strict();

export function registerNotificationRoutes(
  app: FastifyInstance,
  hub: NotificationHub,
  sessionStillActive: (request: FastifyRequest) => () => boolean,
  options?: { heartbeatMs?: number; onStreamConnected?: () => void },
): void {
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const activeStreams = new Set<() => void>();
  app.addHook("onClose", async () => {
    for (const closeStream of [...activeStreams]) {
      closeStream();
    }
    activeStreams.clear();
  });

  app.get("/api/v1/notifications/recent", async (request) => {
    const query = request.query as { after?: string; instance?: string };
    const afterSeq = query.after !== undefined ? Number(query.after) : hub.head;
    const result = hub.after(Number.isFinite(afterSeq) ? afterSeq : hub.head, query.instance ?? null);
    return {
      data: {
        instanceId: hub.instanceId,
        head: result.head,
        reset: result.reset,
        items: result.items,
      },
    };
  });

  app.post("/api/v1/notifications/test", async (request) => {
    const body = testNotificationSchema.parse(request.body ?? {});
    const receipt = hub.scheduleTestNotification(body.delayMs ?? 0, body.message);
    return { data: receipt };
  });

  app.get("/api/v1/notifications/stream", async (request, reply) => {
    const query = request.query as { after?: string; instance?: string };
    const rawAfter = query.after;
    const hasAfter = rawAfter !== undefined && rawAfter !== "";
    const parsedAfter = hasAfter ? Number(rawAfter) : hub.head;
    const clientInstance = typeof query.instance === "string" && query.instance ? query.instance : null;
    const activeCheck = sessionStillActive(request);

    reply.hijack();
    request.raw.setTimeout(0);
    reply.raw.setTimeout(0);
    reply.raw.socket?.setKeepAlive(true, heartbeatMs);
    reply.raw.socket?.setNoDelay(true);

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    reply.raw.flushHeaders?.();

    let closed = false;
    const writeChunk = (chunk: string) => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) return;
      try {
        reply.raw.write(chunk);
      } catch {
        cleanup();
      }
    };

    const writeEvent = (eventName: string, payload: unknown, id?: number) => {
      const idLine = id !== undefined ? `id: ${id}\n` : "";
      writeChunk(`${idLine}event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    let unsubscribe: (() => void) | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let validityTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeStreams.delete(cleanup);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (validityTimer) clearInterval(validityTimer);
      unsubscribe?.();
      unsubscribe = undefined;
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        try { reply.raw.end(); } catch { /* ignore */ }
      }
    };
    activeStreams.add(cleanup);

    request.raw.once("close", cleanup);
    request.raw.once("error", cleanup);
    reply.raw.once("close", cleanup);
    reply.raw.once("error", cleanup);

    const replay = hasAfter && Number.isFinite(parsedAfter)
      ? hub.after(parsedAfter, clientInstance)
      : { reset: false, head: hub.head, items: [] };

    writeEvent("hello", {
      instanceId: hub.instanceId,
      head: hub.head,
      reset: replay.reset,
    });

    for (const missed of replay.items) {
      writeEvent("notification", missed, missed.seq);
    }

    unsubscribe = hub.subscribe((notification) => {
      writeEvent("notification", notification, notification.seq);
    });

    options?.onStreamConnected?.();

    heartbeatTimer = setInterval(() => {
      writeChunk(`: ping ${Date.now()}\n\n`);
    }, heartbeatMs);
    heartbeatTimer.unref();

    validityTimer = setInterval(() => {
      if (!activeCheck()) cleanup();
    }, 5_000);
    validityTimer.unref();
  });
}
