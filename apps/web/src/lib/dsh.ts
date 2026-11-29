import { csrfToken } from "./api";

export interface DshWorkspace {
  workspaceId: string;
  path: string;
  title?: string;
  sessionIds: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface DshTodo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface DshTokenUsage {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface DshModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface DshProjections {
  kind?: string;
  asOfSeq?: number;
  values?: {
    title?: string;
    sessionTitle?: string;
    "session.title"?: string;
    todos?: unknown;
    tokenUsage?: Partial<DshTokenUsage>;
    modelSelection?: { next?: unknown };
    userQuestions?: { active?: unknown[]; settled?: unknown[] };
  };
}

export interface DshSessionSummary {
  sessionId: string;
  updatedAt: number | string;
  agentAvailable?: boolean;
  formatStatus?: string;
  running: boolean;
  blank: boolean;
  cwd?: string;
  agentPreset?: string;
  projections?: DshProjections;
}

export interface DshModelEffort {
  id: string;
  name: string;
}

export interface DshModelEntry {
  id: string;
  name: string;
  reasoning?: {
    efforts?: DshModelEffort[];
    defaultEffort?: string;
  };
}

export interface DshModelGroup {
  id: string;
  name: string;
  models: DshModelEntry[];
}

export interface DshModelCatalog {
  current?: DshModelSelection | null;
  default?: DshModelSelection | null;
  groups: DshModelGroup[];
}

export interface DshAgentPreset {
  id: string;
  name?: string;
  description?: string;
  trust?: string;
  order?: number;
  isDefault?: boolean;
  broken?: boolean;
}

export interface DshQuestionOption {
  label: string;
  description?: string;
}

export interface DshQuestionItem {
  id: string;
  header?: string;
  question: string;
  detail?: string;
  multiSelect?: boolean;
  options?: DshQuestionOption[];
}

export interface DshPendingQuestion {
  rpcId: string;
  sessionId: string;
  questions: DshQuestionItem[];
}

export interface DshEventRecord {
  seq?: number;
  event?: {
    type?: string;
    time?: number | string;
    data?: Record<string, unknown>;
  };
  type?: string;
  time?: number | string;
  data?: Record<string, unknown>;
}

export type DshBlock =
  | { kind: "text"; text: string; _streamKey?: string }
  | { kind: "reasoning"; text: string; _streamKey?: string }
  | { kind: "tool"; id: string; name: string; args?: unknown; status: "running" | "done" | "error"; result?: string };

export interface DshVisibleMessage {
  id: string;
  role: "user" | "assistant";
  blocks: DshBlock[];
  streaming?: boolean;
  optimistic?: boolean;
}

export type DshTimelineSegment =
  | { kind: "user"; id: string; text: string; optimistic?: boolean }
  | { kind: "text"; id: string; text: string; streaming?: boolean }
  | { kind: "process"; id: string; blocks: Array<Extract<DshBlock, { kind: "reasoning" | "tool" }>>; streaming?: boolean };

export class DshRpcError extends Error {
  readonly disconnected: boolean;
  readonly status: number;

  constructor(message: string, options?: { disconnected?: boolean; status?: number }) {
    super(message);
    this.name = "DshRpcError";
    this.disconnected = Boolean(options?.disconnected);
    this.status = options?.status ?? 0;
  }
}

export async function dshStatus(): Promise<{ available: boolean; state: string; path: string }> {
  const response = await fetch("/api/v1/integrations/dsh/status", {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status === 401) {
    window.dispatchEvent(new Event("fangcun-auth-lost"));
    throw new DshRpcError("登录会话已失效，请重新配对", { disconnected: true, status: 401 });
  }
  if (!response.ok) return { available: false, state: "unavailable", path: "/dsh/" };
  const body = (await response.json()) as { data?: { available: boolean; state: string; path: string } };
  return body.data ?? { available: false, state: "unavailable", path: "/dsh/" };
}

export async function dshRpc<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const csrf = csrfToken();
  if (csrf) headers["X-CSRF-Token"] = csrf;
  let response: Response;
  try {
    response = await fetch("/dsh/api/rpc", {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({ method, payload }),
      signal: AbortSignal.timeout(35_000),
    });
  } catch {
    throw new DshRpcError("无法连接 DSH Desktop，请确认电脑端已开启。", { disconnected: true });
  }
  if (response.status === 401) {
    window.dispatchEvent(new Event("fangcun-auth-lost"));
    throw new DshRpcError("请先完成 Relay 设备配对。", { disconnected: true, status: 401 });
  }
  let json: { ok?: boolean; value?: T; error?: string } | null = null;
  try {
    json = (await response.json()) as { ok?: boolean; value?: T; error?: string };
  } catch {
    throw new DshRpcError(`DSH 响应异常 (${response.status})`, { disconnected: response.status >= 500, status: response.status });
  }
  if (!response.ok || !json?.ok) {
    throw new DshRpcError(json?.error || `DSH 请求失败 (${response.status})`, {
      disconnected: response.status >= 500,
      status: response.status,
    });
  }
  return json.value as T;
}

export function dshSessionTitle(session: DshSessionSummary): string {
  const v = session.projections?.values;
  return v?.title || v?.sessionTitle || v?.["session.title"] || "未命名会话";
}

export function dshPendingCount(session: DshSessionSummary): number {
  const active = session.projections?.values?.userQuestions?.active;
  return Array.isArray(active) ? active.length : 0;
}

export function dshTodosOf(projections: DshProjections | undefined): DshTodo[] {
  const raw = projections?.values?.todos;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is DshTodo =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as DshTodo).content === "string" &&
      ["pending", "in_progress", "completed"].includes((item as DshTodo).status),
  );
}

export function dshTokenUsageOf(projections: DshProjections | undefined): DshTokenUsage | null {
  const raw = projections?.values?.tokenUsage;
  if (!raw || typeof raw !== "object") return null;
  const uncachedInputTokens = Number(raw.uncachedInputTokens ?? 0);
  const outputTokens = Number(raw.outputTokens ?? 0);
  const cacheReadTokens = Number(raw.cacheReadTokens ?? 0);
  const cacheWriteTokens = Number(raw.cacheWriteTokens ?? 0);
  if ([uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every((n) => Number.isNaN(n))) return null;
  return {
    uncachedInputTokens: Number.isFinite(uncachedInputTokens) ? uncachedInputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    cacheReadTokens: Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0,
    cacheWriteTokens: Number.isFinite(cacheWriteTokens) ? cacheWriteTokens : 0,
  };
}

export function normalizeDshModelSelection(value: unknown): DshModelSelection | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.provider !== "string" || !rec.provider || typeof rec.model !== "string" || !rec.model) return null;
  const reasoningEffort = typeof rec.reasoningEffort === "string" && rec.reasoningEffort ? rec.reasoningEffort : undefined;
  return reasoningEffort ? { provider: rec.provider, model: rec.model, reasoningEffort } : { provider: rec.provider, model: rec.model };
}

export function dshModelSelectionOf(projections: DshProjections | undefined): DshModelSelection | null {
  return normalizeDshModelSelection(projections?.values?.modelSelection?.next);
}

export function dshPresetLabel(preset: DshAgentPreset): string {
  const builtIn: Record<string, string> = {
    standard: "标准模式",
    ptc: "代码模式 (PTC)",
    code: "代码模式",
    minimal: "极简模式",
    cordis: "Cordis",
  };
  const baseName = preset.name || builtIn[preset.id] || preset.id;
  return preset.trust === "user" ? `${baseName} · 自定义` : baseName;
}

function contentBlocks(content: unknown): DshBlock[] {
  if (!Array.isArray(content)) return [];
  const out: DshBlock[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      out.push({ kind: "text", text: block.text });
    } else if (block.type === "reasoning" && typeof block.text === "string" && block.text) {
      out.push({ kind: "reasoning", text: block.text });
    } else if (block.type === "tool-call") {
      out.push({
        kind: "tool",
        id: String(block.id ?? ""),
        name: String(block.name ?? "tool"),
        args: block.arguments,
        status: "running",
      });
    }
  }
  return out;
}

function stepKey(d: Record<string, unknown>): string {
  return `${String(d.turn ?? 0)}:${String(d.step ?? 0)}`;
}

/** 将 DSH 事件流还原为有序的用户/助手消息块 */
export function parseDshMessages(events: readonly DshEventRecord[]): DshVisibleMessage[] {
  const out: DshVisibleMessage[] = [];
  const steps = new Map<string, DshVisibleMessage>();
  let userSeq = 0;

  const ensureStep = (d: Record<string, unknown>): DshVisibleMessage => {
    const key = stepKey(d);
    let node = steps.get(key);
    if (!node) {
      node = { id: `step-${key}`, role: "assistant", blocks: [], streaming: true };
      steps.set(key, node);
      out.push(node);
    }
    return node;
  };

  for (const entry of events) {
    const ev = entry.event ?? entry;
    const d = (ev.data ?? {}) as Record<string, unknown>;
    const type = String(ev.type ?? "").toLowerCase();

    if (type === "user/message") {
      const msg = (d.message ?? d) as Record<string, unknown>;
      const source = msg.source as { kind?: string } | undefined;
      if (source?.kind === "user") {
        const blocks = contentBlocks(msg.content).filter((b) => b.kind === "text");
        if (blocks.length > 0) {
          userSeq += 1;
          out.push({ id: `user-${entry.seq ?? userSeq}`, role: "user", blocks });
        }
      }
      continue;
    }

    if (type === "assistant/chunk") {
      const chunk = (d.chunk ?? {}) as Record<string, unknown>;
      if (chunk.type !== "text-delta" && chunk.type !== "reasoning-delta") continue;
      const node = ensureStep(d);
      const kind = chunk.type === "text-delta" ? "text" : "reasoning";
      const streamKey = `${kind}:${String(chunk.index ?? 0)}`;
      let block = node.blocks.find((item) => (item.kind === "text" || item.kind === "reasoning") && item._streamKey === streamKey) as
        | Extract<DshBlock, { kind: "text" | "reasoning" }>
        | undefined;
      if (!block) {
        const created: Extract<DshBlock, { kind: "text" | "reasoning" }> = { kind, text: "", _streamKey: streamKey };
        node.blocks.push(created);
        block = created;
      }
      block.text += String(chunk.text ?? chunk.delta ?? "");
      continue;
    }

    if (type === "assistant/message") {
      const node = ensureStep(d);
      const msg = d.message as { content?: unknown } | undefined;
      node.blocks = contentBlocks(msg?.content);
      node.streaming = false;
      continue;
    }

    if (type === "tool/call") {
      const node = ensureStep(d);
      const callId = String(d.callId ?? "");
      if (!node.blocks.some((b) => b.kind === "tool" && b.id === callId)) {
        node.blocks.push({ kind: "tool", id: callId, name: String(d.name ?? "tool"), args: d.arguments, status: "running" });
      }
      continue;
    }

    if (type === "tool/result") {
      const node = ensureStep(d);
      const msg = d.message as { content?: unknown[] } | undefined;
      const resultBlock = (Array.isArray(msg?.content) ? msg.content : []).find(
        (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "tool-result",
      ) as Record<string, unknown> | undefined;
      const callId = String(resultBlock?.toolCallId ?? "");
      let tool = node.blocks.find((b) => b.kind === "tool" && b.id === callId) as Extract<DshBlock, { kind: "tool" }> | undefined;
      if (!tool) {
        tool = { kind: "tool", id: callId, name: callId || "tool", status: "running" };
        node.blocks.push(tool);
      }
      tool.status = d.error || resultBlock?.isError ? "error" : "done";
      const parts = Array.isArray(resultBlock?.content) ? resultBlock.content : [];
      tool.result = parts
        .filter((p): p is { type: "text"; text: string } => Boolean(p) && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string")
        .map((p) => p.text)
        .join("\n");
      node.streaming = false;
    }
  }

  return out.filter((msg) => msg.blocks.length > 0);
}

/** 结合事件流判定当前会话是否正在执行 */
export function isDshRunning(events: readonly DshEventRecord[], awaitingTurnStartedAt = 0): { running: boolean; latestStart: number } {
  let running = false;
  let latestStart = 0;
  for (const entry of events) {
    const ev = entry.event ?? entry;
    const t = String(ev.type ?? "").toLowerCase();
    if (t === "turn/start") {
      running = true;
      latestStart = Math.max(latestStart, Number(ev.time) || 0);
    } else if (t === "turn/end") {
      running = false;
    }
  }
  const waiting = awaitingTurnStartedAt > 0 && latestStart < awaitingTurnStartedAt;
  return { running: running || waiting, latestStart };
}

/** 将消息列表折叠为“用户气泡 / 助手正文 / 过程轨道”段 */
export function groupDshTimeline(messages: readonly DshVisibleMessage[]): DshTimelineSegment[] {
  const segments: DshTimelineSegment[] = [];
  let processBlocks: Array<Extract<DshBlock, { kind: "reasoning" | "tool" }>> = [];
  let processId = "";
  let processStreaming = false;

  const flushProcess = () => {
    if (processBlocks.length > 0) {
      segments.push({ kind: "process", id: processId, blocks: processBlocks, streaming: processStreaming });
      processBlocks = [];
      processId = "";
      processStreaming = false;
    }
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      flushProcess();
      const text = msg.blocks.filter((b): b is Extract<DshBlock, { kind: "text" }> => b.kind === "text").map((b) => b.text).join("\n\n");
      if (text) segments.push({ kind: "user", id: msg.id, text, optimistic: msg.optimistic });
      continue;
    }

    msg.blocks.forEach((block, idx) => {
      if (block.kind === "text") {
        if (!block.text.trim()) return;
        flushProcess();
        segments.push({ kind: "text", id: `${msg.id}-t${idx}`, text: block.text, streaming: msg.streaming });
      } else {
        if (!processId) processId = `${msg.id}-p${idx}`;
        processBlocks.push(block);
        if (msg.streaming || (block.kind === "tool" && block.status === "running")) processStreaming = true;
      }
    });
  }
  flushProcess();
  return segments;
}

function summarizeBlock(block: Extract<DshBlock, { kind: "reasoning" | "tool" }>): string {
  if (block.kind === "tool") {
    const suffix = block.status === "error" ? " · 失败" : block.status === "running" ? "…" : "";
    return `${block.name}${suffix}`;
  }
  const line = block.text
    .split(/\r?\n/u)
    .map((s) => s.replace(/^[#>*\-\s`]+/u, "").replace(/[*_`~]/gu, "").trim())
    .find((s) => s.length > 0);
  if (!line) return "思考中…";
  const chars = Array.from(line);
  return chars.length > 38 ? `${chars.slice(0, 38).join("")}…` : line;
}

export function dshProcessPreview(
  blocks: readonly Extract<DshBlock, { kind: "reasoning" | "tool" }>[],
  active: boolean,
  max = 3,
): Array<{ id: string; label: string; active: boolean }> {
  const recent = blocks.slice(-max);
  return recent.map((block, idx, arr) => ({
    id: `${block.kind}-${idx}-${block.kind === "tool" ? block.id : ""}`,
    label: summarizeBlock(block),
    active: (active && idx === arr.length - 1) || (block.kind === "tool" && block.status === "running"),
  }));
}
