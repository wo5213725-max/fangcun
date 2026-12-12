import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const agId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type AntigravityProfile = "antigravity" | "antigravity-cli";
export type AgStep = {
  index: number;
  type: string;
  status: string;
  label?: string;
  messages: { role: "user" | "assistant" | "reasoning" | "tool"; text: string }[];
  usage?: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null };
};
export type AgDesktopRow = {
  id: string;
  title: string;
  status: string;
  stepCount: number;
  updatedAt: string | null;
  workspaces: string[];
  isSubagent: boolean;
  parentId: string | null;
  busy: boolean;
  project?: { id: string; name: string };
};
type DbRow = {
  conversation_id: string; title: string; status: string; project_id: string; step_count: number;
  last_modified_time: string; workspace_uris: string; parent_conversation_id: string; not_fully_idle: number; killed: number;
  nesting_depth?: number; agent_name?: string;
};

function workspaces(value: string): string[] {
  try {
    const uris: unknown = JSON.parse(value);
    return Array.isArray(uris) ? [...new Set(uris.flatMap(uri => {
      try {
        const url = new URL(uri);
        if (url.protocol !== "file:" || url.hostname || url.hash || url.search) return [];
        const path = fileURLToPath(url);
        return isAbsolute(path) ? [path] : [];
      } catch { return []; }
    }))] : [];
  } catch { return []; }
}

/** The desktop's own index and documented transcript. No writes to Antigravity's store. */
export class AntigravityDesktopStore {
  #history = new Map<string, { stamp: string; steps: AgStep[] }>();
  constructor(readonly root: string) {}

  rows(): AgDesktopRow[] {
    const db = new DatabaseSync(join(this.root, "conversation_summaries.db"), { readOnly: true, timeout: 500 });
    try {
      let rows: DbRow[];
      try {
        rows = db.prepare(`SELECT conversation_id,title,status,project_id,step_count,last_modified_time,workspace_uris,parent_conversation_id,not_fully_idle,killed,nesting_depth,agent_name
          FROM conversation_summaries WHERE app_data_dir = 'antigravity' ORDER BY last_modified_time DESC LIMIT 5000`).all() as unknown as DbRow[];
      } catch {
        rows = db.prepare(`SELECT conversation_id,title,status,project_id,step_count,last_modified_time,workspace_uris,parent_conversation_id,not_fully_idle,killed
          FROM conversation_summaries WHERE app_data_dir = 'antigravity' ORDER BY last_modified_time DESC LIMIT 5000`).all() as unknown as DbRow[];
      }
      const names = new Map<string, string>();
      try {
        const named = db.prepare(`SELECT s.project_id, f.project FROM conversations_fts AS f
          JOIN conversation_summaries AS s ON f.conversation_id = s.conversation_id
          WHERE s.app_data_dir = 'antigravity' AND s.project_id != '' AND f.project != '' ORDER BY s.last_modified_time DESC LIMIT 5000`).all();
        for (const row of named) if (typeof row.project_id === "string" && typeof row.project === "string" && !names.has(row.project_id)) {
          names.set(row.project_id, row.project.slice(0, 500));
        }
      } catch { /* Older desktop builds may not have a full-text project index. */ }
      return rows.filter(row => agId.test(row.conversation_id)).map(row => {
        const paths = workspaces(row.workspace_uris);
        const updated = new Date(row.last_modified_time?.replace(" ", "T") ?? "");
        const parentId = agId.test(row.parent_conversation_id) ? row.parent_conversation_id : null;
        const isSubagent = parentId !== null
          || (typeof row.nesting_depth === "number" && row.nesting_depth > 0)
          || (typeof row.agent_name === "string" && row.agent_name.trim() !== "");
        const activeStatus = /RUNNING|BUSY|CANCELING|WAITING/u.test(row.status);
        // Antigravity 2.34.0 can leave not_fully_idle=1 on settled IDLE summaries; only an active status or missing status blocks sending.
        const busy = activeStatus || (!row.status && row.not_fully_idle === 1);
        const project = row.project_id && row.project_id !== "outside-of-project" ? {
          id: row.project_id, name: names.get(row.project_id) ?? (row.project_id === "default-cli-project" ? "CLI Project" : basename(paths[0] ?? "") || "未命名项目"),
        } : undefined;
        return {
          id: row.conversation_id, title: row.title?.slice(0, 500) || "未命名会话", busy,
          status: busy && !/RUNNING|BUSY|CANCELING/u.test(row.status) ? "CASCADE_RUN_STATUS_RUNNING" : row.status || "CASCADE_RUN_STATUS_IDLE",
          stepCount: Number.isSafeInteger(row.step_count) ? Math.max(0, row.step_count) : 0,
          updatedAt: Number.isNaN(updated.getTime()) ? null : updated.toISOString(),
          parentId, isSubagent, workspaces: paths, ...(project ? { project } : {}),
        };
      });
    } finally { db.close(); }
  }

  async profileFor(id: string): Promise<AntigravityProfile> {
    if (!agId.test(id) || basename(this.root) !== "antigravity") return "antigravity";
    const desktop = await stat(join(this.root, "conversations", `${id}.db`)).then(s => s.isFile(), () => false);
    if (desktop) return "antigravity";
    const cli = await stat(join(dirname(this.root), "antigravity-cli", "conversations", `${id}.db`)).then(s => s.isFile(), () => false);
    return cli ? "antigravity-cli" : "antigravity";
  }

  async transcript(id: string): Promise<AgStep[] | null> {
    if (!agId.test(id)) return null;
    const profile = await this.profileFor(id);
    const root = await realpath(profile === "antigravity" ? this.root : join(dirname(this.root), profile));
    const diskPath = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    try {
      const path = await realpath(diskPath);
      const within = relative(root, path);
      if (!within || within.startsWith("..") || isAbsolute(within)) return null;
      const current = await stat(path);
      if (!current.isFile() || current.size > 48 * 1024 * 1024) throw new Error("Unsupported transcript size");
      const stamp = `${profile}:${current.size}:${current.mtimeMs}`;
      const known = this.#history.get(id);
      if (known?.stamp === stamp) return known.steps;
      const file = await open(path, "r");
      try {
        // Read a bounded snapshot even while the desktop app continues to append.
        const bytes = Buffer.alloc(current.size);
        let bytesRead = 0;
        while (bytesRead < bytes.length) {
          const part = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
          if (!part.bytesRead) break;
          bytesRead += part.bytesRead;
        }
        const steps = parseAntigravityTranscript(bytes.subarray(0, bytesRead).toString("utf8"));
        this.#history.delete(id);
        if (this.#history.size >= 8) this.#history.delete(this.#history.keys().next().value!);
        this.#history.set(id, { stamp, steps });
        return steps;
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
}

function cleanUserTranscriptText(content: string): string {
  const userRequestMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(content);
  if (userRequestMatch?.[1] !== undefined) return userRequestMatch[1].trim();
  return content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu, "")
    .trim();
}

function isInternalSystemTranscriptContent(content: string): boolean {
  return /<SYSTEM_MESSAGE>|\[plan review|BROWSER_HOST_FACTS|Plan mode is (?:on|off):/u.test(content);
}

export function parseAntigravityTranscript(value: string): AgStep[] {
  const steps = new Map<number, AgStep>();
  for (const line of value.split(/\r?\n/u)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || !Number.isSafeInteger(row.step_index) || row.step_index < 0 || typeof row.type !== "string") continue;
    const { step_index: index, type, status, content, thinking } = row;
    const step: AgStep = { index, type: `CORTEX_STEP_TYPE_${type}`, status: typeof status === "string" ? status : "", messages: [] };
    if (type === "USER_INPUT" && typeof content === "string") {
      const cleaned = cleanUserTranscriptText(content);
      if (cleaned) step.messages.push({ role: "user", text: cleaned });
    }
    if (type === "PLANNER_RESPONSE") {
      if (typeof thinking === "string" && thinking.trim()) step.messages.push({ role: "reasoning", text: thinking });
      if (typeof content === "string" && content.trim()) step.messages.push({ role: "assistant", text: content });
      const tokens = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
      const usage = { inputTokens: tokens(row.input_tokens), outputTokens: tokens(row.output_tokens),
        cacheReadTokens: tokens(row.cache_read_tokens), cacheWriteTokens: tokens(row.cache_write_tokens) };
      if (status === "DONE" && Object.values(usage).some(n => n !== null)) step.usage = usage;
    }
    if (type === "SYSTEM_MESSAGE" && typeof content === "string" && content.trim()) {
      if (isInternalSystemTranscriptContent(content)) continue;
      step.messages.push({ role: "tool", text: content });
    }
    if (type === "GENERIC") step.label = "操作记录";
    steps.set(index, step);
  }
  return [...steps.values()].sort((a, b) => a.index - b.index);
}

/** Transcript usage is only a subtotal of the counters that the desktop retained. */
export function desktopUsage(steps: AgStep[] | null) {
  const recorded = steps?.flatMap(step => step.usage ? [step.usage] : []) ?? [];
  if (!recorded.length) return null;
  const sum = (key: keyof (typeof recorded)[number]) =>
    recorded.some(usage => usage[key] !== null) ? recorded.reduce((total, usage) => total + (usage[key] ?? 0), 0) : null;
  return { calls: recorded.length, inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"),
    cacheReadTokens: sum("cacheReadTokens"), cacheWriteTokens: sum("cacheWriteTokens") };
}
