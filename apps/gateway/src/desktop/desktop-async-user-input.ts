import { createHash } from "node:crypto";
import type { PendingResolution } from "../pending/pending-controller.js";
import type { PendingRequestRecord } from "../state/database.js";
import { CodexDesktopBridge, type DesktopAsyncUserInputReplyBridge } from "./codex-desktop-bridge.js";

const REQUEST_PREFIX = "desktop-async";
const REPLY_OPEN = "<send_user_message_question_reply>";
const REPLY_CLOSE = "</send_user_message_question_reply>";

/** The narrow official app-server read surface needed for Desktop async questions. */
export interface DesktopAsyncUserInputSource {
  listTurns(threadId: string, cursor?: string, limit?: number, sortDirection?: "asc" | "desc"): Promise<{ data: unknown[]; nextCursor?: string | null }>;
  readActiveTurnId(threadId: string): Promise<string | null>;
}

/**
 * Projects Desktop's persisted `request_user_input_async` messages into the
 * Gateway pending contract. Desktop records answers as a marked user message;
 * it does not expose an RPC request to reply to.
 */
export class DesktopAsyncUserInputBridge {
  readonly #source: DesktopAsyncUserInputSource;
  readonly #replyBridge: DesktopAsyncUserInputReplyBridge;
  readonly #resolving = new Set<string>();

  constructor(source: DesktopAsyncUserInputSource, replyBridge: DesktopAsyncUserInputReplyBridge = new CodexDesktopBridge()) {
    this.#source = source;
    this.#replyBridge = replyBridge;
  }

  async list(threadId: string): Promise<PendingRequestRecord[]> {
    return this.#unresolved(threadId);
  }

  /** Explicitly reopen one missed question without reviving historical alerts. */
  async listHistorical(threadId: string, itemId: string): Promise<PendingRequestRecord[]> {
    return this.#unresolved(threadId, { activeOnly: false, itemId });
  }

  async resolve(requestId: string, resolution: PendingResolution): Promise<PendingRequestRecord | null> {
    if (resolution.kind !== "userInput") return null;
    const target = parseRequestId(requestId);
    if (target === null) return null;
    if (this.#resolving.has(requestId)) {
      const error = new Error("This question already has a reply being submitted");
      Object.assign(error, { statusCode: 409, code: "DESKTOP_ASYNC_INPUT_IN_FLIGHT", preDispatch: true });
      throw error;
    }
    this.#resolving.add(requestId);
    try {
      return await this.#resolveQuestion(target.threadId, requestId, resolution);
    } finally {
      this.#resolving.delete(requestId);
    }
  }

  async #resolveQuestion(threadId: string, requestId: string, resolution: Extract<PendingResolution, { kind: "userInput" }>): Promise<PendingRequestRecord | null> {
    const pending = (await this.#unresolved(threadId, { activeOnly: false, requestId })).find((item) => item.requestId === requestId);
    if (pending === undefined) return null;

    const summary = asObject(pending.safeSummary);
    const question = asyncQuestionFromSummary(summary);
    if (question === null) return null;
    const submitted = resolution.answers[question.id]?.answers;
    const answer = submitted?.length === 1 && typeof submitted[0] === "string" ? submitted[0].trim() : "";
    if (answer === "") throw invalidResolution("A single non-empty answer is required for this Desktop question");
    const delivered = await this.#replyBridge.sendAsyncUserInputReply({
      threadId,
      prompt: formatReply(question.id, question.text, answer),
    });
    if (!delivered) {
      const error = new Error("Desktop has no available transport for this async question");
      Object.assign(error, { statusCode: 503, code: "DESKTOP_ASYNC_INPUT_UNAVAILABLE", preDispatch: true });
      throw error;
    }

    // A completed turn is not proof that the reply bound to the right async
    // question. Read the official history again and require that exact item ID
    // to disappear from the unresolved projection.
    if (!await this.#awaitResolved(threadId, requestId)) {
      const error = new Error("Desktop did not confirm this async question as answered");
      Object.assign(error, { statusCode: 502, code: "DESKTOP_ASYNC_INPUT_UNCONFIRMED" });
      throw error;
    }
    return pending;
  }

  async #unresolved(threadId: string, { activeOnly, itemId, requestId: targetRequestId }: {
    activeOnly: boolean; itemId?: string; requestId?: string;
  } = { activeOnly: true }): Promise<PendingRequestRecord[]> {
    const activeTurnId = activeOnly ? await this.#source.readActiveTurnId(threadId) : null;
    if (activeOnly && activeTurnId === null) return [];
    let cursor: string | undefined;
    const visitedCursors = new Set<string>();
    const newerAnswers = new Set<string>();
    const records: PendingRequestRecord[] = [];
    do {
      let page: { data: unknown[]; nextCursor?: string | null };
      try {
        page = await this.#source.listTurns(threadId, cursor, 100, "desc");
      } catch (error) {
        if (isEmptyThreadTimelineError(error)) return [];
        throw error;
      }
      // Newest-first pages, chronological items within each page. Answers in
      // a newer page must also close an older question reached by pagination.
      const items = flattenItems([...page.data].reverse());
      const answered = answeredQuestionItemPositions(items);
      let foundTarget = false;
      for (const [itemIndex, item] of items.entries()) {
        if (item.type !== "agentMessage" || item.delivery !== "async" || typeof item.id !== "string") continue;
        // The live Desktop owner supplies the authoritative active turn. An
        // app-server history snapshot can still mark that exact turn terminal.
        if (activeOnly && item.turnId !== activeTurnId) continue;
        if (itemId !== undefined && item.id !== itemId) continue;
        if (itemId !== undefined) foundTarget = true;
        const questions = Array.isArray(item.questions) ? item.questions : [];
        for (let index = 0; index < questions.length; index += 1) {
          const question = normalizeQuestion(questions[index]);
          if (question === null) continue;
          const questionItemId = JSON.stringify(["request_user_input_async", item.id, index]);
          const requestId = makeRequestId(threadId, questionItemId);
          if (targetRequestId !== undefined && requestId !== targetRequestId) continue;
          if (targetRequestId !== undefined) foundTarget = true;
          if (newerAnswers.has(questionItemId) || (answered.get(questionItemId) ?? -1) > itemIndex) continue;
          const now = new Date().toISOString();
          records.push({
            requestId,
            rpcId: questionItemId,
            method: "desktop/asyncUserInput",
            threadId,
            turnId: item.turnId,
            kind: "userInput",
            safeSummary: {
              message: question.text,
              questions: [{
                id: questionItemId,
                header: question.text,
                question: question.text,
                options: question.options.map((label) => ({ label })),
              }],
            },
            status: "pending",
            // Normal alerts are active-turn only. Explicit historical reopening
            // remains available until the exact question has been answered.
            expiresAt: "2099-01-01T00:00:00.000Z",
            updatedAt: now,
          });
        }
      }
      if (activeOnly || foundTarget || (!itemId && !targetRequestId)) return records;
      for (const questionId of answered.keys()) newerAnswers.add(questionId);
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (visitedCursors.has(cursor)) break;
        visitedCursors.add(cursor);
      }
    } while (cursor !== undefined);
    return records;
  }

  async #awaitResolved(threadId: string, requestId: string): Promise<boolean> {
    const deadline = Date.now() + 3_000;
    do {
      // Expiration is not confirmation of an answer. Inspect the exact native
      // reply even if its turn finished while submission was in flight.
      const stillPending = (await this.#unresolved(threadId, { activeOnly: false, requestId })).some((item) => item.requestId === requestId);
      if (!stillPending) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    return false;
  }
}

function flattenItems(turns: unknown[]): Array<Record<string, unknown> & { turnId: string | null; turnStatus: string }> {
  const flattened: Array<Record<string, unknown> & { turnId: string | null; turnStatus: string }> = [];
  for (const turn of turns) {
    const turnRecord = asObject(turn);
    if (turnRecord === null || !Array.isArray(turnRecord.items)) continue;
    const turnId = typeof turnRecord.id === "string" ? turnRecord.id : null;
    const turnStatus = typeof turnRecord.status === "string" ? turnRecord.status : "";
    for (const item of turnRecord.items) {
      const record = asObject(item);
      if (record !== null) flattened.push({ ...record, turnId, turnStatus });
    }
  }
  return flattened;
}

function answeredQuestionItemPositions(items: Array<Record<string, unknown>>): Map<string, number> {
  const answered = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    const delegatedReply = desktopAsyncReplyText(item);
    if (delegatedReply !== null) {
      for (const reply of parseReply(delegatedReply)) answered.set(reply.questionItemId, index);
      continue;
    }
    if (item.type !== "userMessage" && item.type !== "steeringUserMessage") continue;
    const content = item.type === "userMessage" ? item.content : item.input;
    if (!Array.isArray(content) || content.length !== 1) continue;
    const text = asObject(content[0])?.text;
    if (typeof text !== "string") continue;
    for (const reply of parseReply(text)) answered.set(reply.questionItemId, index);
  }
  return answered;
}

/** Desktop's named-pipe tool delivers an active-task reply as a delegation. */
export function desktopAsyncReplyText(item: Record<string, unknown>): string | null {
  if (item.type !== "functionCallOutput" || item.namespace !== "codex_app"
    || item.name !== "send_message_to_thread") return null;
  const text = desktopDelegatedInputText(item);
  if (text === null) return null;
  return parseReply(text).length > 0 ? text : null;
}

/**
 * Desktop persists Relay-originated input as a codex_app delegation rather
 * than a native UserMessage. Only these two official write tools have that
 * representation; callers must not project arbitrary tool output as user text.
 */
export function desktopDelegatedInputText(item: Record<string, unknown>): string | null {
  if (typeof item.type !== "string" || item.type.toLowerCase().replaceAll(/[-_\s]/gu, "") !== "functioncalloutput"
    || item.namespace !== "codex_app"
    || (item.name !== "create_thread" && item.name !== "send_message_to_thread")
    || typeof item.output !== "string") return null;
  const input = /^<codex_delegation>\s*<source_thread_id>[^<\s]+<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>$/u.exec(item.output.trim())?.[1];
  if (input === undefined) return null;
  const text = input.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'").replace(/&amp;/gu, "&");
  return text.trim() === "" ? null : text;
}

function normalizeQuestion(value: unknown): { text: string; options: string[] } | null {
  const question = asObject(value);
  if (question === null) return null;
  const text = typeof question.title === "string" ? question.title.trim() : "";
  if (text === "") return null;
  const options = Array.isArray(question.options)
    ? question.options.filter((option): option is string => typeof option === "string" && option.trim() !== "").map((option) => option.trim()).slice(0, 20)
    : [];
  return { text: text.slice(0, 10_000), options };
}

function asyncQuestionFromSummary(summary: Record<string, unknown> | null): { id: string; text: string; options: string[] } | null {
  const questions = Array.isArray(summary?.questions) ? summary.questions : [];
  if (questions.length !== 1) return null;
  const question = asObject(questions[0]);
  const id = typeof question?.id === "string" ? question.id : "";
  const text = typeof question?.question === "string" ? question.question : "";
  const options = Array.isArray(question?.options)
    ? question.options.flatMap((option) => {
      const label = asObject(option)?.label;
      return typeof label === "string" ? [label] : [];
    })
    : [];
  return id === "" || text === "" ? null : { id, text, options };
}

function formatReply(questionItemId: string, question: string, answer: string): string {
  return `${REPLY_OPEN}\n${JSON.stringify([{ questionItemId, question, answer }])}\n${REPLY_CLOSE}`;
}

function parseReply(text: string): Array<{ questionItemId: string }> {
  const trimmed = text.trim();
  if (!trimmed.startsWith(REPLY_OPEN) || !trimmed.endsWith(REPLY_CLOSE)) return [];
  const json = trimmed.slice(REPLY_OPEN.length, -REPLY_CLOSE.length).trim();
  try {
    const parsed = JSON.parse(json);
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return values.flatMap((value) => {
      const questionItemId = asObject(value)?.questionItemId;
      return typeof questionItemId === "string" ? [{ questionItemId }] : [];
    });
  } catch {
    return [];
  }
}

function makeRequestId(threadId: string, questionItemId: string): string {
  const digest = createHash("sha256").update(`${threadId}\0${questionItemId}`, "utf8").digest("base64url");
  return `${REQUEST_PREFIX}:${threadId}:${digest}`;
}

function parseRequestId(value: string): { threadId: string } | null {
  const match = /^desktop-async:([^:]{1,200}):[A-Za-z0-9_-]{43}$/u.exec(value);
  return match?.[1] === undefined ? null : { threadId: match[1] };
}

function invalidResolution(message: string): Error {
  const error = new Error(message);
  Object.assign(error, { statusCode: 400, code: "INVALID_DESKTOP_ASYNC_INPUT", preDispatch: true });
  return error;
}

function isEmptyThreadTimelineError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no rollout|not materialized|unavailable before first user message/iu.test(message);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
