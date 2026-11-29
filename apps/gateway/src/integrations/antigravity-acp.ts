import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { JsonRpcPeer, RpcTransportError, type RpcId, type RpcNotification, type RpcServerRequest } from "../app-server/json-rpc-peer.js";
import type { ThreadMediaStore } from "../files/thread-media-store.js";
import type { ResolvedAntigravityAttachment } from "./antigravity-attachments.js";
import { agId, AntigravityDesktopStore, desktopUsage, type AgDesktopRow, type AgStep, type AntigravityProfile } from "./antigravity-desktop-store.js";
import type { AntigravityBackend, CreationReceipt } from "./antigravity-local.js";
import { projectAntigravityMedia } from "./antigravity-media.js";
import { AntigravityCli, resolveAntigravityProject, workspaceKey } from "./antigravity-cli.js";

type Obj = Record<string, any>;
const object = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const fail = (code: string, message: string, statusCode = 503, preDispatch = false) =>
  Object.assign(new Error(message), { code, statusCode, ...(preDispatch ? { preDispatch: true } : {}) });
const cwdUnavailable = () => fail("ANTIGRAVITY_WORKSPACE_NOT_FOUND", "原会话工作区暂不可用，请在电脑端检查。", 409, true);
const promptUnknown = "发送结果未确认，请在反重力电脑端核对。";
const busyReason = "会话正在运行或等待回复，请等这一轮结束。";
const runningStatus = "CASCADE_RUN_STATUS_RUNNING";
type Context = { used: number; limit: number; step: null };
type Model = { id: string; label: string };
type Permission = { requestId: RpcId; index: number; title: string; options: Map<string, string> };
type SessionInfo = { context: Context | null; models: Model[]; currentModel: string | null };
type Run = {
  connection?: Connection; started: boolean; cancelling: boolean; baseline: number; text: string;
  steps: AgStep[]; permissions: Map<number, Permission>; context?: Context;
};
type Connection = { peer: JsonRpcPeer; close(force?: boolean): void };
type OpenConnection = (notification: (event: RpcNotification) => void, request: (request: RpcServerRequest) => void) => Connection;
type QuotaEntry = { expires: number; data: Promise<Awaited<ReturnType<AntigravityCli["quota"]>> | null>; checkedAt?: string };

function usageContext(update: Obj): Context | null {
  return update.sessionUpdate === "usage_update" && Number.isSafeInteger(update.used) && update.used >= 0 &&
    Number.isSafeInteger(update.size) && update.size > 0 ? { used: update.used, limit: update.size, step: null } : null;
}

function sessionModels(response: Obj): Omit<SessionInfo, "context"> {
  const option = Array.isArray(response.configOptions) ? response.configOptions.find((row: Obj) => row?.id === "model" && row.type === "select") : null;
  const models: Model[] = [];
  for (const row of Array.isArray(option?.options) ? option.options : []) {
    for (const model of Array.isArray(row?.options) ? row.options : [row]) {
      if (typeof model?.value === "string" && model.value && typeof model.name === "string") models.push({ id: model.value, label: model.name });
    }
  }
  return { models, currentModel: typeof option?.currentValue === "string" ? option.currentValue : null };
}

function appendChunk(steps: AgStep[], update: Obj): void {
  const role = update.sessionUpdate === "agent_message_chunk" ? "assistant"
    : update.sessionUpdate === "agent_thought_chunk" ? "reasoning" : update.sessionUpdate === "user_message_chunk" ? "user" : null;
  if (!role || update.content?.type !== "text" || typeof update.content.text !== "string" || !update.content.text) return;
  const previous = steps.at(-1)?.messages[0];
  if (previous?.role === role) previous.text += update.content.text;
  else steps.push({ index: steps.length, type: role === "user" ? "CORTEX_STEP_TYPE_USER_INPUT" : "ACP_MESSAGE",
    status: "DONE", messages: [{ role, text: update.content.text }] });
}

export class AntigravityAcpBackend implements AntigravityBackend {
  readonly store: AntigravityDesktopStore;
  #runs = new Map<string, Run>();
  #uncertain = new Map<string, string>();
  #failures = new Map<string, string>();
  #connections = new Set<Connection>();
  #cached = new Map<string, { version: string; created: number; data: Promise<SessionInfo & { replay: AgStep[] }>; info?: SessionInfo }>();
  #quotaCache: QuotaEntry | undefined;
  #creation: Promise<unknown> = Promise.resolve();
  #recentlyCreated = new Map<string, number>();
  #models: Model[] = [];
  #closed = false;
  #nextPermission = 1_000_000;

  constructor(private readonly media?: ThreadMediaStore, private readonly mediaDataDir?: string,
    root = join(homedir(), ".gemini", "antigravity"),
    private readonly executable = join(homedir(), ".local", "bin", process.platform === "win32" ? "agy.exe" : "agy"),
    private readonly openFixture?: OpenConnection,
    private readonly cli: Pick<AntigravityCli, "quota" | "createEmpty"> = new AntigravityCli(executable)) { this.store = new AntigravityDesktopStore(root); }

  get available(): boolean {
    return !this.#closed && (this.openFixture !== undefined || process.platform === "win32" && existsSync(this.executable))
      && existsSync(join(this.store.root, "conversation_summaries.db"));
  }

  claims(id: string): boolean {
    return this.#runs.has(id) || this.#uncertain.has(id);
  }

  #open(profile: AntigravityProfile, onUpdate: (id: string, update: Obj) => void, onPermission?: (request: RpcServerRequest) => void): Connection {
    if (this.#closed) throw fail("ANTIGRAVITY_UNAVAILABLE", "反重力连接已关闭。");
    const notification = (event: RpcNotification) => {
      if (event.method !== "session/update" || !object(event.params) || !object(event.params.update) || typeof event.params.sessionId !== "string") return;
      onUpdate(event.params.sessionId, event.params.update);
    };
    const request = (message: RpcServerRequest) => {
      if (message.method === "session/request_permission") {
        if (onPermission) onPermission(message);
        else connection.peer.respond(message.id, { outcome: { outcome: "cancelled" } });
      } else connection.peer.respondError(message.id, -32601, "Client method not supported");
    };
    const native = (): Connection => {
      const args = ["acp", "--disable-telemetry"];
      if (process.env.FANGCUN_ANTIGRAVITY_APPROVE_TOOLS !== "0") args.push("--dangerously-skip-permissions");
      args.push("--app-data-dir", profile);
      const child = spawn(this.executable, args, {
        windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      });
      const peer = new JsonRpcPeer(child.stdout, child.stdin, 10_000, "2.0");
      let killTimer: NodeJS.Timeout | undefined;
      let closing = false;
      child.on("error", () => { if (killTimer) clearTimeout(killTimer); peer.close(); });
      child.on("exit", () => { if (killTimer) clearTimeout(killTimer); peer.close(); });
      peer.on("notification", notification);
      peer.on("request", request);
      return { peer, close: (force = false) => {
        peer.close();
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (force) {
          if (killTimer) clearTimeout(killTimer);
          child.kill();
          return;
        }
        if (closing) return;
        closing = true;
        // Let agy finish flushing conversation_summaries.db back to IDLE before terminating.
        child.stdin.end();
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }, 3_000);
        killTimer.unref();
      } };
    };
    const inner = this.openFixture?.(notification, request) ?? native();
    const connection = { peer: inner.peer, close: (force = false) => {
      if (this.#connections.delete(connection)) inner.close(force);
    } };
    this.#connections.add(connection);
    return connection;
  }

  async #initialize(connection: Connection): Promise<void> {
    const result = await connection.peer.request<Obj>("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "Fangcun", version: "1" },
    });
    if (result?.protocolVersion !== 1 || result.agentCapabilities?.loadSession !== true) {
      throw fail("ANTIGRAVITY_UNAVAILABLE", "当前反重力 CLI 无法打开桌面会话。");
    }
  }

  #rows(): AgDesktopRow[] {
    try { return this.store.rows(); }
    catch { throw fail("ANTIGRAVITY_UNAVAILABLE", "暂时读不到反重力桌面会话，请稍后重试。"); }
  }
  #row(id: string): AgDesktopRow {
    const row = this.#rows().find(entry => entry.id === id);
    if (!row) throw fail("ANTIGRAVITY_NOT_FOUND", "未找到本机会话。", 404, true);
    return row;
  }
  async #cwd(row: AgDesktopRow): Promise<string> {
    for (const path of row.workspaces) if (await stat(path).then(s => s.isDirectory(), () => false)) return path;
    if (row.workspaces.length === 0) return homedir();
    throw cwdUnavailable();
  }

  async summaries() {
    const rows = this.#rows();
    const projects = new Map(rows.flatMap(row => row.project ? [[row.project.id, row.project] as const] : []));
    return { streamState: "ready", transport: "acp", projectState: "ready", projects: [...projects.values()],
      conversations: rows.filter(row => !!row.stepCount || row.title !== "未命名会话" || this.#runs.has(row.id) ||
        (this.#recentlyCreated.get(row.id) ?? 0) > Date.now()).map(row => {
        const run = this.#runs.get(row.id);
        return { ...row, status: run ? runningStatus : row.status, waitingCount: run?.permissions.size ?? 0 };
      }) };
  }

  async workspaces() {
    const paths = new Map<string, string>();
    for (const row of this.#rows()) for (const path of row.workspaces) paths.set(path.toLowerCase(), path);
    return { workspaces: [...paths.values()].map(path => ({ path, name: basename(path) || path })) };
  }

  #isUncertain(row: AgDesktopRow): boolean {
    const version = this.#uncertain.get(row.id);
    if (version === undefined) return false;
    if (`${row.updatedAt ?? ""}:${row.stepCount}` !== version && !row.busy) {
      this.#uncertain.delete(row.id);
      return false;
    }
    return true;
  }

  async #sessionInfo(row: AgDesktopRow): Promise<SessionInfo & { replay: AgStep[] }> {
    const version = `${row.updatedAt}:${row.stepCount}`;
    const entry = this.#cached.get(row.id);
    if (entry?.version === version && Date.now() - entry.created < 10 * 60_000) return entry.data;
    // ACP startup can take several seconds. Deduplicate concurrent reads of one session.
    const data = (async () => {
      const cwd = await this.#cwd(row);
      const replay: AgStep[] = [];
      let context: Context | null = null;
      const connection = this.#open(await this.store.profileFor(row.id), (id, update) => {
        if (id !== row.id) return;
        context = usageContext(update) ?? context;
        appendChunk(replay, update);
      });
      try {
        await this.#initialize(connection);
        const settings = await connection.peer.request<Obj>("session/load", { sessionId: row.id, cwd, mcpServers: [] }, 20_000);
        const models = sessionModels(settings);
        if (models.models.length) this.#models = models.models;
        return { context, ...models, replay };
      } finally { connection.close(); }
    })();
    if (this.#cached.size >= 12) this.#cached.delete(this.#cached.keys().next().value!);
    const current: { version: string; created: number; data: typeof data; info?: SessionInfo } = { version, created: Date.now(), data };
    this.#cached.set(row.id, current);
    try { return current.info = await data; }
    catch (error) { if (this.#cached.get(row.id) === current) this.#cached.delete(row.id); throw error; }
  }

  async models() {
    if (!this.#models.length) {
      const candidates = this.#rows().filter(row => !!row.stepCount && !row.isSubagent && !row.busy)
        .sort((left, right) => left.stepCount - right.stepCount);
      const sample = candidates[0];
      if (sample) await this.#sessionInfo(sample).catch(() => {});
    }
    return { models: this.#models };
  }

  #quota() {
    if (this.#quotaCache && this.#quotaCache.expires > Date.now()) return this.#quotaCache;
    const entry: QuotaEntry = { expires: Date.now() + 60_000,
      data: this.cli.quota().then(groups => { entry.checkedAt = new Date().toISOString(); return groups; }, () => {
        entry.expires = Date.now() + 10_000;
        return null;
      }),
    };
    return this.#quotaCache = entry;
  }

  async usage(id: string, includeQuota = true) {
    const row = this.#row(id);
    const active = this.#runs.get(id);
    const quota = includeQuota ? this.#quota() : undefined;
    const [info, usage, groups] = await Promise.all([
      active || row.busy ? this.#cached.get(id)?.info : this.#sessionInfo(row).catch(() => null),
      this.store.transcript(id).then(desktopUsage, () => null),
      quota?.data,
    ]);
    return { context: active?.context ?? info?.context ?? null, usage, quotas: [], quotaGroups: groups ?? [],
      complete: false, usageAvailable: usage !== null, quotaAvailable: !!groups,
      ...(quota?.checkedAt ? { quotaUpdatedAt: quota.checkedAt } : {}), updatedAt: new Date().toISOString() };
  }

  async steps(id: string, before: number | undefined, limit: number) {
    const row = this.#row(id);
    const run = this.#runs.get(id);
    const transcript = await this.store.transcript(id).catch(() => null);
    const fallback = transcript || run ? null : await this.#sessionInfo(row).catch(() => null);
    if (!transcript && !fallback && row.stepCount > 0 && !run) throw fail("ANTIGRAVITY_HISTORY_UNAVAILABLE", "这条会话的本地历史暂时无法读取。");
    const saved = transcript ?? fallback?.replay ?? [];
    // Stream partial replies separately until the desktop transcript has written that turn.
    const visible = new Map(saved.map(step => [step.index, step]));
    if (run?.started && before === undefined) {
      const live = run.steps.filter(step => step.messages[0]?.role !== "user");
      const after = saved.filter(step => step.index >= run.baseline);
      const latestUser = after.findLast(step => step.messages.some(message => message.role === "user"));
      if (!latestUser) visible.set(run.baseline, { index: run.baseline, type: "CORTEX_STEP_TYPE_USER_INPUT", status: "RUNNING", messages: [{ role: "user", text: run.text }] });
      const target = Math.max(run.baseline, after.at(-1)?.index ?? 0) + 1;
      if (!after.some(step => step.messages.some(message => message.role === "assistant"))) {
        live.forEach((step, index) => visible.set(target + index, { ...step, index: target + index }));
      }
    }
    const ordered = [...visible.values()].sort((a, b) => a.index - b.index);
    const eligible = before === undefined ? ordered : ordered.filter(step => step.index < before);
    const page = eligible.slice(-limit).map(({ usage: _usage, ...step }) => ({ ...step, messages: step.messages.map(message => ({ ...message })) }));
    if (this.media) await projectAntigravityMedia(this.media, id, {}, page.map(() => ({})), page, undefined, this.mediaDataDir);
    const pending = [...(run?.permissions.values() ?? [])].map(p => ({ kind: "askQuestion", index: p.index, trajectoryId: id,
      questions: [{ question: p.title, options: [...p.options].map(([id, text]) => ({ id, text })), isMultiSelect: false, selectionOnly: true }],
    }));
    const info = this.#cached.get(row.id)?.info;
    const sendError = this.#isUncertain(row) ? promptUnknown : row.busy || run ? busyReason : row.isSubagent ? "请从主会话继续这个子代理任务。" : null;
    const queueAvailable = !this.#isUncertain(row) && !row.isSubagent;
    return { id, status: run ? run.cancelling ? "CASCADE_RUN_STATUS_CANCELING" : runningStatus : row.status,
      totalSteps: (ordered.at(-1)?.index ?? -1) + 1, nextBefore: eligible.length > limit ? page[0]!.index : null,
      steps: page, messages: page.flatMap(step => step.messages), pending,
      sendAvailable: sendError === null, queueAvailable, sendUnavailableReason: sendError,
      createAvailable: !row.isSubagent, createUnavailableReason: row.isSubagent ? "请从主会话中新建。" : null,
      operationError: this.#failures.get(id) ?? null,
      uncommittedFrom: run?.started ? run.baseline : null, stopAvailable: !!run,
      configuration: { workspaces: row.workspaces, modelSelectionAvailable: true, modelId: info?.currentModel ?? null,
        modelLabel: info?.models.find(model => model.id === info.currentModel)?.label ?? null } };
  }

  async create(sourceId: string, text: string, commandId: string, modelId?: string, workspacePaths?: string[], attachments?: ResolvedAntigravityAttachment[]): Promise<CreationReceipt> {
    const create = this.#creation.catch(() => {}).then(async () => {
      const rows = this.#rows();
      const source = rows.find(row => row.id === sourceId && !row.isSubagent);
      if (!source) throw fail("ANTIGRAVITY_CREATE_UNAVAILABLE", "请选择可用于新建的主会话。", 409, true);
      const requested = workspacePaths ?? source.workspaces;
      if (!requested.length) throw cwdUnavailable();
      const paths: string[] = [];
      for (const path of requested) {
        if (!isAbsolute(path) || /^\\\\/u.test(path) || path.includes("\0")) throw cwdUnavailable();
        const canonical = await realpath(path).catch(() => null);
        if (!canonical || !await stat(canonical).then(s => s.isDirectory(), () => false)) throw cwdUnavailable();
        if (!paths.some(value => workspaceKey(value) === workspaceKey(canonical))) paths.push(canonical);
      }
      if (modelId && !(await this.models()).models.some(model => model.id === modelId)) {
        throw fail("ANTIGRAVITY_MODEL_UNAVAILABLE", "所选模型不在当前可用列表中。", 400, true);
      }
      const target = resolveAntigravityProject(rows, source, paths);
      const projectsBefore = new Set(rows.flatMap(row => row.project ? [row.project.id] : []));
      let id: string;
      try { id = await this.cli.createEmpty(target); }
      catch { throw fail("ANTIGRAVITY_OUTCOME_UNKNOWN", "新建结果未确认，请先检查反重力会话列表。"); }
      for (let attempt = 0; attempt < 20 && !this.#closed; attempt++) {
        const row = this.#rows().find(item => item.id === id);
        if (row) {
          const project = row.project?.id;
          const projectMatches = target.projectId ? project === target.projectId
            : !!project && agId.test(project) && !projectsBefore.has(project);
          const workspacesMatch = paths.every(path => row.workspaces.some(actual => workspaceKey(actual) === workspaceKey(path)));
          if (projectMatches && workspacesMatch && !row.isSubagent && row.stepCount === 0) {
            if (this.#recentlyCreated.size >= 50) this.#recentlyCreated.delete(this.#recentlyCreated.keys().next().value!);
            this.#recentlyCreated.set(id, Date.now() + 60 * 60_000);
            return { id, inheritedModel: this.#cached.get(sourceId)?.info?.currentModel ?? undefined };
          }
        }
        await delay(150);
      }
      throw fail("ANTIGRAVITY_OUTCOME_UNKNOWN", "会话已创建，但桌面端项目归属或工作区未确认，首条消息尚未发送。");
    });
    this.#creation = create;
    const { id, inheritedModel } = await create;
    try {
      await this.send(id, text, commandId, modelId ?? inheritedModel, attachments);
      return { id, initialAccepted: true };
    } catch {
      this.#failures.set(id, "会话已建好。首条消息未发送，请在这个会话中重试。");
      return { id, initialAccepted: false };
    }
  }

  async #buildAcpPrompt(rawText: string, attachments?: ResolvedAntigravityAttachment[]): Promise<{ displayText: string; prompt: Obj[] }> {
    const trimmed = rawText.trim();
    const list = attachments ?? [];
    if (list.length === 0) {
      return { displayText: trimmed, prompt: [{ type: "text", text: trimmed }] };
    }
    const imageBlocks: Obj[] = [];
    const fileRefs: string[] = [];
    for (const item of list) {
      if (item.mimeType.startsWith("image/") && item.sizeBytes <= 10 * 1024 * 1024) {
        const bytes = await readFile(item.hostPath);
        imageBlocks.push({ type: "image", mimeType: item.mimeType, data: bytes.toString("base64") });
      } else {
        const safeLabel = item.name.replace(/[\[\]\r\n]/gu, "_");
        fileRefs.push(`- [${safeLabel}](<${pathToFileURL(item.hostPath).href}>)`);
      }
    }
    const parts: string[] = [];
    if (trimmed) parts.push(trimmed);
    else if (fileRefs.length === 0) parts.push("请查看我上传的图片。");
    if (fileRefs.length > 0) parts.push(`用户上传了以下文件，请直接读取并处理：\n${fileRefs.join("\n")}`);
    const promptText = parts.join("\n\n");
    const displayText = trimmed || `已发送 ${list.length} 个附件：${list.map((a) => a.name).join("、")}`;
    return { displayText, prompt: [{ type: "text", text: promptText }, ...imageBlocks] };
  }

  async send(id: string, text: string, _commandId: string, modelId?: string, attachments?: ResolvedAntigravityAttachment[]): Promise<void> {
    const row = this.#row(id);
    if (this.#runs.has(id) || row.busy || row.isSubagent) throw fail("ANTIGRAVITY_BUSY", busyReason, 409, true);
    if (this.#isUncertain(row)) throw fail("ANTIGRAVITY_OUTCOME_UNKNOWN", promptUnknown, 409);
    if (this.#runs.size >= 4) throw fail("ANTIGRAVITY_BUSY", "手机端已有多条消息正在处理，请稍后再发。", 409, true);
    const prepared = await this.#buildAcpPrompt(text, attachments);
    const run: Run = { started: false, cancelling: false, baseline: row.stepCount, text: prepared.displayText, steps: [], permissions: new Map() };
    this.#runs.set(id, run);
    this.#failures.delete(id);
    let handedOff = false;
    let lastLoadUpdateAt = 0;
    try {
      const cwd = await this.#cwd(row);
      const saved = await this.store.transcript(id).catch(() => null);
      run.baseline = Math.max(row.stepCount, (saved?.at(-1)?.index ?? -1) + 1);
      const connection = this.#open(await this.store.profileFor(id), (incoming, update) => {
        if (incoming !== id) return;
        const context = usageContext(update);
        if (context) run.context = context;
        if (run.started) appendChunk(run.steps, update);
        else lastLoadUpdateAt = Date.now();
      }, message => this.#permission(id, run, message));
      run.connection = connection;
      await this.#initialize(connection);
      const settings = await connection.peer.request<Obj>("session/load", { sessionId: id, cwd, mcpServers: [] }, 20_000);
      if (!this.openFixture) {
        const settleDeadline = Date.now() + 800;
        while (!run.cancelling && !this.#closed && lastLoadUpdateAt > 0) {
          const idleFor = Date.now() - lastLoadUpdateAt;
          if (idleFor >= 200 || Date.now() >= settleDeadline) break;
          await delay(Math.min(50, Math.max(10, 200 - idleFor)));
        }
      }
      const models = sessionModels(settings);
      if (modelId !== undefined && modelId !== models.currentModel) {
        if (!models.models.some(model => model.id === modelId)) throw fail("ANTIGRAVITY_MODEL_UNAVAILABLE", "所选模型不在当前可用列表中。", 400, true);
        await connection.peer.request("session/set_config_option", { sessionId: id, configId: "model", value: modelId }, 20_000);
      }
      if (run.cancelling || this.#row(id).busy) throw fail("ANTIGRAVITY_BUSY", busyReason, 409, true);
      run.started = true;
      const prompt = connection.peer.request<Obj>("session/prompt", { sessionId: id, prompt: prepared.prompt }, 6 * 60 * 60_000);
      handedOff = true;
      void prompt.then(async result => {
        if (!["end_turn", "cancelled"].includes(result?.stopReason)) {
          this.#failures.set(id, "反重力提前结束了这一轮，请查看会话内容。");
          return;
        }
        if (!this.openFixture && result?.stopReason === "end_turn") {
          const hasOutput = run.steps.some(step => step.messages.some(message => message.role !== "user"));
          if (!hasOutput) {
            const latest = await this.store.transcript(id).catch(() => null);
            if ((latest?.at(-1)?.index ?? -1) < run.baseline) {
              this.#failures.set(id, "反重力提前结束了这一轮且未生成回复，请重试或检查桌面端是否占用该会话。");
            }
          }
        }
      }, error => {
        if (error instanceof RpcTransportError) {
          const current = this.#rows().find(entry => entry.id === id) ?? row;
          this.#uncertain.set(id, `${current.updatedAt ?? ""}:${current.stepCount}`);
          this.#failures.set(id, promptUnknown);
        } else this.#failures.set(id, "反重力未完成这条消息，请检查回复后重试。");
      }).finally(() => {
        this.#cached.delete(id);
        this.#runs.delete(id);
        connection.close();
      });
    } catch (error) {
      if (object(error) && typeof error.code === "string" && error.code.startsWith("ANTIGRAVITY_")) throw error;
      throw fail("ANTIGRAVITY_UNAVAILABLE", "反重力暂时无法打开这条会话，消息尚未发送。", 503, true);
    } finally {
      if (!handedOff) { this.#runs.delete(id); run.connection?.close(); }
    }
  }

  #permission(id: string, run: Run, message: RpcServerRequest): void {
    const params = message.params;
    const options = new Map<string, string>();
    if (object(params) && params.sessionId === id && Array.isArray(params.options)) {
      for (const option of params.options) if (typeof option?.optionId === "string" && typeof option.name === "string" &&
        ["allow_once", "reject_once"].includes(option.kind)) {
        const label = option.name === "Allow" ? "允许执行" : option.name === "Deny" ? "拒绝" : option.name;
        options.set(option.optionId, label.slice(0, 200));
      }
    }
    if (!run.started || !options.size) {
      run.connection?.peer.respond(message.id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const rawTitle = object(params) && typeof params.toolCall?.title === "string" ? params.toolCall.title.trim() : "";
    const title = rawTitle ? (rawTitle.length > 300 ? `${rawTitle.slice(0, 300)}…` : rawTitle) : "是否允许反重力执行这次操作？";
    const index = this.#nextPermission++;
    run.permissions.set(index, { index, requestId: message.id, title, options });
  }

  async interaction(id: string, body: Obj): Promise<void> {
    const run = this.#runs.get(id);
    const pending = run?.permissions.get(body.stepIndex);
    if (!run?.connection || !pending || body.kind !== "askQuestion" || body.trajectoryId !== id) {
      throw fail("ANTIGRAVITY_PENDING_CHANGED", "待确认操作已变化，请刷新会话。", 409, true);
    }
    const answer = body.responses?.[0];
    const selected = answer?.selectedOptionIds;
    if (!Array.isArray(selected) || selected.length !== 1 || !pending.options.has(selected[0]) || answer.skipped || answer.writeInResponse) {
      throw fail("ANTIGRAVITY_INVALID_ANSWER", "请选一次允许或拒绝。", 400, true);
    }
    run.connection.peer.respond(pending.requestId, { outcome: { outcome: "selected", optionId: selected[0] } });
    run.permissions.delete(pending.index);
  }

  async stop(id: string): Promise<void> {
    const run = this.#runs.get(id);
    if (!run) throw fail("ANTIGRAVITY_STOP_UNAVAILABLE", "请在启动这一轮的反重力电脑端停止。", 409, true);
    run.cancelling = true;
    if (run.started) run.connection?.peer.notify("session/cancel", { sessionId: id });
  }

  async acknowledge(id: string): Promise<void> {
    this.#row(id);
    this.#uncertain.delete(id);
    this.#failures.delete(id);
  }

  close(): void {
    this.#closed = true;
    for (const connection of this.#connections) connection.close(true);
  }
}
