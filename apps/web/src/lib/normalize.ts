import type { QueuedSend, ThreadAttachment, ThreadFullData } from "./contracts";

export interface DisplayThread {
  id: string;
  title: string;
  preview: string;
  workspace: string;
  updated: string;
  state: "running" | "waiting" | "idle" | "done" | "unknown" | "error";
  projectId: string | null;
  unread?: boolean;
  raw: Record<string, unknown>;
}

export type DisplayThreadState = DisplayThread["state"];

export interface DisplayProject {
  id: string;
  name: string;
  roots: string[];
}

export interface ThreadProjectGroup {
  id: string | null;
  name: string;
  threads: DisplayThread[];
}

export interface RelayCompletionTransition {
  threadId: string;
  turnId: string;
}

export function relayCompletionTransitions(
  previousRunning: ReadonlyMap<string, string>,
  threads: readonly DisplayThread[],
): { running: Map<string, string>; completed: RelayCompletionTransition[] } {
  const running = new Map<string, string>();
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  for (const thread of threads) {
    const activity = record(thread.raw.relayActivity);
    const activeTurnId = text(activity.activeTurnId);
    if (activeTurnId !== "") running.set(thread.id, activeTurnId);
  }
  const completed: RelayCompletionTransition[] = [];
  for (const [threadId, turnId] of previousRunning) {
    if (running.has(threadId)) continue;
    const current = byId.get(threadId);
    if (current === undefined) continue;
    const activity = record(current.raw.relayActivity);
    if (text(activity.terminalStatus) === "completed" && text(activity.terminalTurnId) === turnId) {
      completed.push({ threadId, turnId });
    }
  }
  return { running, completed };
}

export type TimelineItemModel =
  | { id: string; type: "user"; text: string; time: string; turnId?: string; attachments?: TimelineAttachmentModel[] }
  | { id: string; type: "assistant"; text: string; time: string; turnId?: string; unansweredQuestionIds?: string[] }
  | { id: string; type: "reasoning"; title: string; text: string; time: string; turnId?: string; durationMs?: number; activeStartedAtMs?: number; turnReasoningDurationMs?: number; turnStartedAtMs?: number; turnDurationMs?: number; turnStatus?: string }
  | { id: string; type: "tool"; title: string; detail: string; state: string; time: string; turnId?: string; turnReasoningDurationMs?: number; turnStartedAtMs?: number; turnDurationMs?: number; turnStatus?: string };

export type TimelineTurnSegment<T extends { id: string; type: string; turnId?: string }> =
  | { kind: "message"; item: T }
  | { kind: "activity"; turnId: string | null; items: T[] };

export interface TimelineAttachmentModel {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: "image" | "file";
  url?: string;
}

/** A submit notice is visible only while that exact native queue item exists. */
export function hasQueuedSend(queuedSends: readonly QueuedSend[] | undefined, clientMessageId: string | null): boolean {
  return clientMessageId !== null && (queuedSends ?? []).some((queued) => queued.id === clientMessageId);
}

/**
 * React Query keeps reverse-paginated pages newest first.  The timeline needs
 * the opposite order, while its current thread metadata must always come from
 * that newest page.
 */
export function composeThreadPages(pages: readonly ThreadFullData[]): ThreadFullData | undefined {
  const newest = pages[0];
  if (newest === undefined) return undefined;
  const chronological = [...pages].reverse();
  const attachments = new Map<string, ThreadAttachment>();
  const turns: unknown[] = [];
  const seenTurns = new Set<string>();
  const items: unknown[] = [];
  const seenItems = new Set<string>();
  for (const page of chronological) {
    for (const attachment of page.attachments ?? []) attachments.set(attachment.id, attachment);
    for (const turn of page.result.turns) {
      const id = text(record(turn).id);
      if (id !== "") {
        if (seenTurns.has(id)) continue;
        seenTurns.add(id);
      }
      turns.push(turn);
    }
    for (const item of page.result.items) {
      const id = text(record(item).id);
      if (id !== "") {
        if (seenItems.has(id)) continue;
        seenItems.add(id);
      }
      items.push(item);
    }
  }
  return {
    ...newest,
    result: {
      ...newest.result,
      turns,
      items,
    },
    attachments: [...attachments.values()],
  };
}

export function normalizeThread(value: unknown): DisplayThread | null {
  const item = record(value);
  const id = text(item.id);
  if (id === "") return null;
  const preview = text(item.preview).trim();
  const name = text(item.name).trim();
  const cwd = text(item.cwd);
  const status = threadState(item.status);
  return {
    id,
    title: name || firstLine(preview) || "未命名会话",
    preview: preview || stateCopy(status),
    workspace: basename(cwd) || "Codex",
    updated: relativeTime(timestamp(item.recencyAt) ?? timestamp(item.updatedAt) ?? timestamp(item.createdAt)),
    state: status,
    projectId: text(item.projectId) || null,
    raw: item,
  };
}

/** Keep every running-task view derived from the normalized display state. */
export function isRunningThread(thread: Pick<DisplayThread, "state">): boolean {
  return thread.state === "running";
}

export function threadDetailState(state: DisplayThreadState, activeTurn: string | null, waitingForUser: boolean): DisplayThreadState {
  if (waitingForUser) return "waiting";
  if (activeTurn !== null) return "running";
  if (state === "running") return "unknown";
  return state === "waiting" ? "idle" : state;
}

export function runningThreads(threads: readonly DisplayThread[]): DisplayThread[] {
  return threads.filter(isRunningThread);
}

export function normalizeProject(value: unknown): DisplayProject | null {
  const item = record(value);
  const id = text(item.id);
  if (id === "") return null;
  const name = text(item.name).trim() || text(item.displayName).trim() || text(item.title).trim();
  const roots = Array.isArray(item.roots)
    ? item.roots.map((root) => typeof root === "string" ? root : text(record(root).path)).filter(Boolean)
    : [];
  return name === "" ? null : { id, name, roots };
}

export function groupThreadsByProject(threads: DisplayThread[], projects: DisplayProject[]): ThreadProjectGroup[] {
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const groups = new Map<string, ThreadProjectGroup>(projects.map((project) => [
    `project:${project.id}`,
    { id: project.id, name: project.name, threads: [] },
  ]));
  for (const thread of threads) {
    const directId = thread.projectId !== null && names.has(thread.projectId) ? thread.projectId : null;
    const inferredId = directId === null ? projectForWorkspace(text(thread.raw.cwd), projects)?.id ?? null : null;
    const id = directId ?? inferredId;
    const projectName = id === null ? undefined : names.get(id);
    const key = id === null ? "other" : `project:${id}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { id, name: projectName ?? "其他会话", threads: [] };
      groups.set(key, group);
    }
    group.threads.push(thread);
  }
  return [...groups.values()];
}

function projectForWorkspace(cwd: string, projects: DisplayProject[]): DisplayProject | null {
  if (cwd.trim() === "") return null;
  let best: { project: DisplayProject; rootLength: number } | null = null;
  for (const project of projects) {
    for (const root of project.roots) {
      if (!pathBelongsToRoot(cwd, root)) continue;
      const rootLength = normalizedPath(root).length;
      if (best === null || rootLength > best.rootLength) best = { project, rootLength };
    }
  }
  return best?.project ?? null;
}

function pathBelongsToRoot(path: string, root: string): boolean {
  const child = normalizedPath(path);
  const parent = normalizedPath(root);
  if (child === "" || parent === "") return false;
  return child === parent || child.startsWith(`${parent}/`);
}

function normalizedPath(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/\/+$/u, "").toLocaleLowerCase("en-US");
}

export function normalizeTimeline(full: ThreadFullData): TimelineItemModel[] {
  const serverTime = finiteNonNegativeNumber(full.serverTimeMs);
  const receivedAt = finiteNonNegativeNumber(full.receivedAtMs);
  const clockOffset = serverTime !== null && receivedAt !== null ? receivedAt - serverTime : 0;
  const direct = Array.isArray(full.result.items) ? full.result.items : [];
  const fromTurns = full.result.turns.flatMap((turn) => {
    const item = record(turn);
    const value = item.items;
    const turnId = text(item.id);
    return Array.isArray(value) ? value.map((entry) => ({ turnId, item: entry,
      turnStatus: item.status, turnStartedAt: item.startedAt, turnDurationMs: item.durationMs,
      turnReasoningDurationMs: item.reasoningDurationMs,
    })) : [];
  });
  const values = direct.length > 0 ? direct : fromTurns;
  const answeredQuestions = new Map<string, number>();
  values.forEach((value, index) => {
    const outer = record(value);
    const item = Object.keys(record(outer.item)).length > 0 ? record(outer.item) : outer;
    if (item.type !== "userMessage" && item.type !== "steeringUserMessage") return;
    const content = item.type === "userMessage" ? item.content : item.input;
    const parts = Array.isArray(content) ? content : [];
    const message = parts.map((part) => text(record(part).text)).filter(Boolean).join("\n");
    for (const reply of nativeQuestionReplies(message)) {
      if (typeof reply.questionItemId === "string") answeredQuestions.set(reply.questionItemId, index);
    }
  });
  const live = full.liveReasoning ? { ...full.liveReasoning, startedAtMs: full.liveReasoning.startedAtMs + clockOffset } : null;
  const timeline = values.flatMap((value, index) => normalizeItem(value, index, full.attachments ?? [], live, clockOffset, answeredQuestions));
  // A newly started item may not yet be included in the persisted item page.
  if (live !== null && activeTurnId(full) === live.turnId && !timeline.some((item) => item.turnId === live.turnId && item.id === live.itemId)) {
    timeline.push({ id: live.itemId, type: "reasoning", title: "思考过程", text: "正在思考…", time: "", turnId: live.turnId, activeStartedAtMs: live.startedAtMs, turnStatus: "inProgress" });
  }
  const activeId = activeTurnId(full);
  if (activeId !== null && !timeline.some((item) => item.turnId === activeId && isActivityType(item.type))) {
    const turn = full.result.turns.map(record).find((item) => item.id === activeId);
    const startedAt = finiteNonNegativeNumber(turn?.startedAt);
    timeline.push({ id: `turn-progress-${activeId}`, type: "reasoning", title: "任务进度", text: "等待最新进度…", time: "", turnId: activeId, turnStatus: "inProgress",
      ...(startedAt === null ? {} : { turnStartedAtMs: (startedAt > 10_000_000_000 ? startedAt : startedAt * 1_000) + clockOffset }),
    });
  }
  return timeline;
}

/**
 * Keep normal messages in chronology while collecting each turn's activity
 * behind its first activity row. Items without a turn id keep the conservative
 * legacy fallback of grouping only immediate neighbours.
 */
export function groupTimelineByTurn<T extends { id: string; type: string; turnId?: string }>(items: readonly T[]): TimelineTurnSegment<T>[] {
  const activityByTurn = new Map<string, T[]>();
  for (const item of items) {
    if (!isActivityType(item.type) || item.turnId === undefined || item.turnId === "") continue;
    const grouped = activityByTurn.get(item.turnId);
    if (grouped === undefined) activityByTurn.set(item.turnId, [item]);
    else grouped.push(item);
  }

  const segments: TimelineTurnSegment<T>[] = [];
  const renderedTurns = new Set<string>();
  for (const item of items) {
    if (!isActivityType(item.type)) {
      segments.push({ kind: "message", item });
      continue;
    }

    const turnId = item.turnId?.trim() || null;
    if (turnId === null) {
      const previous = segments.at(-1);
      if (previous?.kind === "activity" && previous.turnId === null) previous.items.push(item);
      else segments.push({ kind: "activity", turnId: null, items: [item] });
      continue;
    }
    if (renderedTurns.has(turnId)) continue;
    renderedTurns.add(turnId);
    segments.push({ kind: "activity", turnId, items: activityByTurn.get(turnId) ?? [item] });
  }
  return segments;
}

export function activeTurnId(full: ThreadFullData): string | null {
  if (typeof full.activeTurnId === "string" && full.activeTurnId.trim() !== "") return full.activeTurnId;
  for (const value of [...full.result.turns].reverse()) {
    const turn = record(value);
    const status = text(turn.status).toLowerCase().replaceAll(/[-_\s]/gu, "");
    if (["inprogress", "running", "active", "waiting"].includes(status)) {
      const id = text(turn.id);
      if (id !== "") return id;
    }
  }
  return null;
}

export function modelOptions(value: unknown): Array<{ id: string; label: string; reasoningEfforts: string[] }> {
  const root = record(value);
  const data = Array.isArray(root.data) ? root.data : Array.isArray(value) ? value : [];
  return data.flatMap((entry) => {
    const item = record(entry);
    const id = text(item.id) || text(item.model);
    if (id === "") return [];
    const reasoningEfforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts.map((effort) => text(record(effort).reasoningEffort)).filter(Boolean)
      : [];
    return [{ id, label: text(item.displayName) || text(item.name) || id, reasoningEfforts }];
  });
}

/** The model list is the authority for which thinking levels can be submitted. */
export function reasoningEffortsForModel(
  options: readonly { id: string; reasoningEfforts: readonly string[] }[],
  model: string,
): string[] {
  if (model === "") return [];
  return [...(options.find((option) => option.id === model)?.reasoningEfforts ?? [])];
}

export function validReasoningEffort(
  options: readonly { id: string; reasoningEfforts: readonly string[] }[],
  model: string,
  effort: string,
): string {
  return reasoningEffortsForModel(options, model).includes(effort) ? effort : "";
}

export function extractThreadId(value: unknown): string | null {
  const root = record(value);
  const direct = text(root.threadId);
  if (direct !== "") return direct;
  const nested = text(record(root.thread).id);
  return nested || null;
}

function normalizeItem(value: unknown, index: number, attachments: ThreadAttachment[], liveReasoning: ThreadFullData["liveReasoning"], clockOffset = 0, answeredQuestions: ReadonlyMap<string, number> = new Map()): TimelineItemModel[] {
  const outer = record(value);
  const item = Object.keys(record(outer.item)).length > 0 ? record(outer.item) : outer;
  const turnId = text(outer.turnId) || text(item.turnId);
  const turnReasoningDurationMs = finiteNonNegativeNumber(outer.turnReasoningDurationMs);
  const turnDurationMs = finiteNonNegativeNumber(outer.turnDurationMs);
  const rawStartedAt = finiteNonNegativeNumber(outer.turnStartedAt);
  const turnStartedAtMs = rawStartedAt === null ? null : (rawStartedAt > 10_000_000_000 ? rawStartedAt : rawStartedAt * 1_000) + clockOffset;
  const turnStatus = text(outer.turnStatus);
  const turnTiming = {
    ...(turnReasoningDurationMs === null ? {} : { turnReasoningDurationMs }),
    ...(turnDurationMs === null ? {} : { turnDurationMs }),
    ...(turnStartedAtMs === null ? {} : { turnStartedAtMs }),
    ...(turnStatus === "" ? {} : { turnStatus }),
  };
  const id = text(item.id) || `item-${index}`;
  const type = text(item.type);
  const time = "";
  if (type === "userMessage") {
    const content = Array.isArray(item.content) ? item.content : [];
    const message = visibleUserText(content.map((part) => text(record(part).text)).filter(Boolean).join("\n"));
    const related = attachments.filter((attachment) => attachment.turnId === turnId).map((attachment) => ({
      id: attachment.id,
      name: attachment.displayName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      kind: attachment.kind,
      ...(attachment.url === undefined ? {} : { url: attachment.url }),
    }));
    return message || related.length > 0 ? [{ id, type: "user", text: message, time, ...(turnId === "" ? {} : { turnId }), ...(related.length === 0 ? {} : { attachments: related }) }] : [];
  }
  if (type === "agentMessage") {
    const message = text(item.text);
    if (Array.isArray(item.questions) && item.questions.length > 0) {
      const questions = item.questions.map((raw) => {
        const question = record(raw);
        const title = text(question.question) || text(question.title) || text(question.header);
        const options = Array.isArray(question.options) ? question.options.map((rawOption, optionIndex) => {
          const option = record(rawOption);
          const label = typeof rawOption === "string" ? rawOption : text(option.label);
          const description = text(option.description);
          return `${optionIndex + 1}. ${label}${description ? `：${description}` : ""}`;
        }).join("\n") : "";
        return [title, options].filter(Boolean).join("\n\n");
      }).filter(Boolean).join("\n\n");
      const unansweredQuestionIds = item.delivery === "async" ? item.questions.flatMap((raw, questionIndex) => {
        const question = record(raw);
        if (!(text(question.question) || text(question.title) || text(question.header)).trim()) return [];
        const questionId = JSON.stringify(["request_user_input_async", id, questionIndex]);
        return (answeredQuestions.get(questionId) ?? -1) > index ? [] : [questionId];
      }) : [];
      // Desktop often already includes a readable question/options rendering in text.
      return [{ id, type: "assistant", text: message || questions, time, ...(turnId === "" ? {} : { turnId }),
        ...(unansweredQuestionIds.length === 0 ? {} : { unansweredQuestionIds }) }];
    }
    if (text(item.phase).toLowerCase() === "commentary") {
      return message === "" ? [] : [{ id, type: "reasoning", title: "进度更新", text: message, time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
    }
    return message === "" ? [] : [{ id, type: "assistant", text: message, time, ...(turnId === "" ? {} : { turnId }) }];
  }
  if (type === "reasoning") {
    const summary = stringArray(item.summary).join("\n");
    const content = stringArray(item.content).join("\n");
    const reasoning = content || summary;
    const durationMs = finiteNonNegativeNumber(item.durationMs);
    const terminal = ["completed", "failed", "interrupted"].includes(turnStatus.toLowerCase());
    const activeStartedAtMs = !terminal && durationMs === null && liveReasoning?.turnId === turnId && liveReasoning.itemId === id ? liveReasoning.startedAtMs : null;
    return reasoning === "" && activeStartedAtMs === null ? [] : [{ id, type: "reasoning", title: "思考过程", text: reasoning || "正在思考…", time, ...(turnId === "" ? {} : { turnId }), ...(durationMs === null ? {} : { durationMs }), ...(activeStartedAtMs === null ? {} : { activeStartedAtMs }), ...turnTiming }];
  }
  if (type === "plan") return [{ id, type: "tool", title: "更新计划", detail: text(item.text), state: "complete", time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
  if (type === "commandExecution") return [{ id, type: "tool", title: "运行命令", detail: text(item.aggregatedOutput) || text(item.cwd), state: text(item.status), time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes.length : 0;
    return [{ id, type: "tool", title: "修改文件", detail: `${changes} 项变更`, state: text(item.status), time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
  }
  if (["mcpToolCall", "dynamicToolCall"].includes(type)) return [{ id, type: "tool", title: text(item.tool) || "调用工具", detail: text(item.server) || type, state: text(item.status), time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
  if (type === "webSearch") return [{ id, type: "tool", title: "搜索网络", detail: text(item.query), state: "complete", time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
  if (type === "collabAgentToolCall") return [{ id, type: "tool", title: "协调子智能体", detail: text(item.tool), state: text(item.status), time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
  if (type === "imageView") return [{ id, type: "tool", title: "查看图片", detail: text(item.displayName) || basename(text(item.path)) || "图片", state: "complete", time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }];
  return type ? [{ id, type: "tool", title: readableType(type), detail: compactSummary(item), state: text(item.status), time, ...(turnId === "" ? {} : { turnId }), ...turnTiming }] : [];
}

function isActivityType(type: string): boolean {
  return type === "reasoning" || type === "tool";
}

export function formatElapsedDuration(durationMs: number): string {
  const seconds = Math.max(1, Math.round(durationMs / 1_000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return remainingSeconds === 0 ? `${minutes}分` : `${minutes}分 ${remainingSeconds}秒`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours}小时` : `${hours}小时 ${remainingMinutes}分`;
}

export type ActivityTurnState = "running" | "completed" | "interrupted" | "failed" | "unknown";

export function activityTurnState(items: readonly TimelineItemModel[]): ActivityTurnState {
  const timing = items.find((item): item is Extract<TimelineItemModel, { type: "reasoning" | "tool" }> => (item.type === "reasoning" || item.type === "tool") && typeof item.turnStatus === "string");
  const rawStatus = timing?.turnStatus;
  const status = rawStatus?.toLowerCase().replaceAll(/[-_\s]/gu, "") ?? "";
  if (["inprogress", "running", "active"].includes(status)) return "running";
  if (["complete", "completed", "done", "succeeded", "success"].includes(status)) return "completed";
  if (["interrupted", "cancelled", "canceled"].includes(status)) return "interrupted";
  if (["failed", "error"].includes(status)) return "failed";
  return "unknown";
}

export function activityElapsedDuration(items: readonly TimelineItemModel[], nowMs = Date.now()): { durationMs: number; running: boolean } {
  const turnRunning = activityTurnState(items) === "running";
  const aggregate = items.find((item) => "turnReasoningDurationMs" in item && typeof item.turnReasoningDurationMs === "number");
  const completedDurationMs = aggregate !== undefined && "turnReasoningDurationMs" in aggregate
    ? aggregate.turnReasoningDurationMs ?? 0
    : items.reduce((total, item) => total + (item.type === "reasoning" && typeof item.durationMs === "number" ? item.durationMs : 0), 0);
  const active = items.find((item) => item.type === "reasoning" && typeof item.activeStartedAtMs === "number");
  return turnRunning && active?.type === "reasoning" && typeof active.activeStartedAtMs === "number"
    ? { durationMs: completedDurationMs + Math.max(0, nowMs - active.activeStartedAtMs), running: true }
    : { durationMs: completedDurationMs, running: turnRunning };
}

/** Whole-turn wall time includes tools and waiting; it is not model reasoning time. */
export function turnElapsedDuration(items: readonly TimelineItemModel[], nowMs = Date.now()): { durationMs: number | null; running: boolean } {
  const timing = items.find((item) => "turnStartedAtMs" in item || "turnDurationMs" in item);
  if (timing === undefined) return { durationMs: null, running: false };
  const running = activityTurnState(items) === "running";
  if (running && "turnStartedAtMs" in timing && typeof timing.turnStartedAtMs === "number") {
    return { durationMs: Math.max(0, nowMs - timing.turnStartedAtMs), running: true };
  }
  return { durationMs: "turnDurationMs" in timing ? timing.turnDurationMs ?? null : null, running };
}

function finiteNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function nativeQuestionReplies(value: string): Record<string, unknown>[] {
  const reply = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/u.exec(value);
  if (reply !== null) {
    try {
      const answers: unknown = JSON.parse(reply[1]!);
      return (Array.isArray(answers) ? answers : [answers]).map(record);
    } catch { /* Preserve messages that are not valid native answers. */ }
  }
  return [];
}

function visibleUserText(value: string): string {
  if (value === "") return "";
  const readable = nativeQuestionReplies(value).map((answer) => [text(answer.question), text(answer.answer)].filter(Boolean).join("\n\n")).filter(Boolean).join("\n\n");
  if (readable) return readable;
  const requestMarkers = [...value.matchAll(/(?:^|\r?\n)## My request:\s*(?:\r?\n|$)/gu)];
  const marker = requestMarkers.at(-1);
  if (marker?.index !== undefined) return value.slice(marker.index + marker[0].length).trim();
  return value
    .replace(/<in-app-browser-context\b[\s\S]*?<\/in-app-browser-context>\s*/gu, "")
    .trim();
}

function threadState(value: unknown): DisplayThreadState {
  if (typeof value === "string") return stateFromTerms([value], false);

  const item = record(value);
  const lifecycle = record(item.lifecycle);
  const statusTerms = [
    item.type,
    item.state,
    item.lifecycle,
    item.phase,
    lifecycle.type,
    lifecycle.state,
    lifecycle.status,
  ];
  const activeTerms = [
    item.activeFlags,
    item.flags,
    lifecycle.activeFlags,
    lifecycle.flags,
    item.active === true || item.isActive === true ? "active" : "",
  ];
  return stateFromTerms([...statusTerms, ...activeTerms], Object.keys(item).length > 0);
}

function stateFromTerms(values: unknown[], hasStatusObject: boolean): DisplayThreadState {
  const terms = values.flatMap(statusTerms);
  if (terms.some((term) => term.includes("systemerror") || term === "error" || term.includes("failed"))) return "error";
  if (terms.some((term) => term.includes("wait") || term.includes("userinput") || term.includes("approvalrequired"))) return "waiting";
  if (terms.some((term) => (term.includes("active") && !term.includes("inactive")) || term.includes("running") || term.includes("inprogress") || term.includes("processing"))) return "running";
  if (terms.some((term) => term.includes("complete") || term.includes("finished") || term.includes("succeed") || term === "done")) return "done";
  if (terms.some((term) => term.includes("notloaded") || term === "unknown")) return "unknown";
  if (terms.some((term) => term === "idle" || term === "inactive")) return "idle";
  return hasStatusObject ? "unknown" : "idle";
}

function statusTerms(value: unknown): string[] {
  if (typeof value === "string") {
    const normalized = value.toLowerCase().replaceAll(/[-_\s]/gu, "");
    return normalized === "" ? [] : [normalized];
  }
  return Array.isArray(value) ? value.flatMap(statusTerms) : [];
}

function stateCopy(state: DisplayThread["state"]): string {
  if (state === "running") return "Codex 正在工作";
  if (state === "waiting") return "等待你的处理";
  if (state === "done") return "任务已完成";
  if (state === "error") return "任务状态异常";
  if (state === "unknown") return "状态尚未载入";
  return "空闲会话";
}

function relativeTime(timestamp: number | null): string {
  if (timestamp === null) return "";
  const epochSeconds = timestamp > 10_000_000_000 ? timestamp / 1_000 : timestamp;
  const seconds = Math.max(0, Math.floor(Date.now() / 1_000 - epochSeconds));
  if (seconds < 60) return "刚刚";
  if (seconds < 3_600) return `${Math.floor(seconds / 60)} 分钟`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)} 小时`;
  if (seconds < 172_800) return "昨天";
  return `${Math.floor(seconds / 86_400)} 天`;
}

function firstLine(value: string): string {
  return value.split(/\r?\n/u, 1)[0]?.slice(0, 80) ?? "";
}

function basename(value: string): string {
  return value.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
}

function readableType(value: string): string {
  return value.replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/^./u, (letter) => letter.toUpperCase());
}

function compactSummary(value: Record<string, unknown>): string {
  const keys = Object.keys(value).filter((key) => !["id", "type", "status"].includes(key)).slice(0, 3);
  return keys.map((key) => `${key}: ${text(value[key]).slice(0, 100)}`).filter((line) => !line.endsWith(": ")).join(" · ");
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function timestamp(value: unknown): number | null {
  const numeric = number(value);
  if (numeric !== null) return numeric;
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
