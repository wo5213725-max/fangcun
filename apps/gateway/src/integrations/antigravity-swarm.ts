import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SwarmMemberView {
  name: string;
  conversationId: string | null;
  role: "coordinator" | "worker";
  model: string | null;
  modelLabel: string | null;
  phase: string;
  desiredState: string;
  workspaceMode: string;
  killed: boolean;
  lastReadSeq: number;
  task: string | null;
}

export interface SwarmPlanThreadView {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmPlanView {
  goal: { title: string; line: string } | null;
  tasks: Record<string, string>;
  threads: SwarmPlanThreadView[];
}

export interface SwarmBoardPostView {
  seq: number;
  agent: string;
  text: string;
  time: string | null;
  kind: string | null;
  mentions: string[];
}

export interface SwarmSnapshot {
  available: boolean;
  swarmId: string;
  title: string | null;
  createdAt: string | null;
  active: boolean;
  members: SwarmMemberView[];
  plan: SwarmPlanView | null;
  posts: SwarmBoardPostView[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

export function formatSwarmModelLabel(raw: string | null): string | null {
  if (!raw) return null;
  const known: Record<string, string> = {
    "gemini-4-carbon-high": "Gemini 4 Carbon (High)",
    "gemini-4-carbon-medium": "Gemini 4 Carbon (Medium)",
    "gemini-4-carbon-low": "Gemini 4 Carbon (Low)",
    "gemini-4-neon-xhigh": "Gemini 4 Neon (XHigh)",
    "gemini-4-neon-high": "Gemini 4 Neon (High)",
    "gemini-4-neon-medium": "Gemini 4 Neon (Medium)",
    "gemini-4-neon-low": "Gemini 4 Neon (Low)",
    "gemini-4-hydrogen-xhigh": "Gemini 4 Hydrogen (XHigh)",
    "gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)",
    "gemini-4-hydrogen-medium": "Gemini 4 Hydrogen (Medium)",
    "gemini-4-hydrogen-low": "Gemini 4 Hydrogen (Low)",
    "gemini-pro-orchestrator-neon": "Orchestrator (Neon)",
    "gemini-pro-orchestrator": "Orchestrator (Carbon)",
    "gemini-pro-orchestrator-argon": "Orchestrator (Argon)",
    "claude-opus-5-5-high": "Claude Opus 5.5 (High)",
    "claude-opus-5-5-medium": "Claude Opus 5.5 (Medium)",
    "claude-opus-5-5-low": "Claude Opus 5.5 (Low)",
    "claude-sonnet-5-5-high": "Claude Sonnet 5.5 (High)",
    "claude-sonnet-5-5-medium": "Claude Sonnet 5.5 (Medium)",
    "claude-sonnet-5-5-low": "Claude Sonnet 5.5 (Low)",
    "claude-opus-4-6-high": "Claude Opus 4.6 (High)",
    "claude-sonnet-4-6-high": "Claude Sonnet 4.6 (High)",
  };
  const key = raw.trim().toLowerCase();
  if (known[key]) return known[key];
  return raw
    .split(/[-_]+/u)
    .filter(Boolean)
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1)))
    .join(" ");
}

function extractMentions(text: string): string[] {
  const found = new Set<string>();
  const pattern = /(?:^|[\s([{"'，。！？：；、])@([a-z0-9][a-z0-9_-]{0,23})\b/giu;
  for (const match of text.matchAll(pattern)) {
    const name = match[1]?.toLowerCase();
    if (name) found.add(name);
  }
  return [...found];
}

async function readJsonFile(path: string): Promise<Obj | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function readAntigravitySwarm(
  conversationId: string,
  appDataDir: string = join(homedir(), ".gemini", "antigravity"),
): Promise<SwarmSnapshot> {
  if (!UUID.test(conversationId)) {
    throw Object.assign(new Error("Invalid Antigravity conversation ID"), { statusCode: 400, code: "INVALID_ID" });
  }
  const swarmDir = join(appDataDir, "brain", conversationId, ".system_generated", "swarm");
  const [swarmMeta, membersDoc, planDoc, boardRaw] = await Promise.all([
    readJsonFile(join(swarmDir, "swarm.json")),
    readJsonFile(join(swarmDir, "members.json")),
    readJsonFile(join(swarmDir, "plan.json")),
    readFile(join(swarmDir, "board.jsonl"), "utf8").catch(() => null),
  ]);

  if (!swarmMeta && !membersDoc && boardRaw === null) {
    return {
      available: false,
      swarmId: conversationId,
      title: null,
      createdAt: null,
      active: false,
      members: [],
      plan: null,
      posts: [],
    };
  }

  // Parse plan
  let plan: SwarmPlanView | null = null;
  const tasksMap: Record<string, string> = {};
  if (planDoc) {
    if (isObj(planDoc.tasks)) {
      for (const [k, v] of Object.entries(planDoc.tasks)) {
        const text = str(v);
        if (text) tasksMap[k] = text;
      }
    }
    const goalObj = isObj(planDoc.goal) ? planDoc.goal : null;
    const goalTitle = goalObj ? str(goalObj.title) : null;
    const goalLine = goalObj ? str(goalObj.line) ?? "" : "";
    const threads: SwarmPlanThreadView[] = Array.isArray(planDoc.threads)
      ? planDoc.threads
          .filter(isObj)
          .map((t, idx) => ({
            id: str(t.id) ?? `thread-${idx + 1}`,
            title: str(t.title) ?? `议题 ${idx + 1}`,
            goal: str(t.goal) ?? "",
            tasks: Array.isArray(t.tasks) ? t.tasks.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [],
          }))
      : [];
    plan = {
      goal: goalTitle ? { title: goalTitle, line: goalLine } : null,
      tasks: tasksMap,
      threads,
    };
  }

  // Parse members
  const members: SwarmMemberView[] = [];
  if (membersDoc && isObj(membersDoc.members)) {
    for (const [name, raw] of Object.entries(membersDoc.members)) {
      if (!isObj(raw)) continue;
      const model = str(raw.applied_model) ?? str(raw.model) ?? str(raw.desired_model);
      const role = raw.role === "coordinator" ? "coordinator" : "worker";
      const rawCid = str(raw.conversation_id);
      members.push({
        name,
        conversationId: rawCid && UUID.test(rawCid) ? rawCid : null,
        role,
        model,
        modelLabel: formatSwarmModelLabel(model),
        phase: str(raw.phase) ?? "UNKNOWN",
        desiredState: str(raw.desired_state) ?? "UNKNOWN",
        workspaceMode: str(raw.workspace_mode) ?? "inherit",
        killed: raw.killed === true,
        lastReadSeq: typeof raw.last_read_seq === "number" && Number.isFinite(raw.last_read_seq) ? raw.last_read_seq : 0,
        task: tasksMap[name] ?? null,
      });
    }
  }
  members.sort((a, b) => {
    if (a.role !== b.role) return a.role === "coordinator" ? -1 : 1;
    if (a.killed !== b.killed) return a.killed ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  // Parse board posts
  const posts: SwarmBoardPostView[] = [];
  if (typeof boardRaw === "string" && boardRaw.trim() !== "") {
    for (const line of boardRaw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (!isObj(entry)) continue;
        const text = typeof entry.text === "string" ? entry.text : "";
        const agent = str(entry.agent) ?? "unknown";
        const seq = typeof entry.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : posts.length + 1;
        posts.push({
          seq,
          agent,
          text,
          time: str(entry.time) ?? str(entry.created_at) ?? null,
          kind: str(entry.kind),
          mentions: extractMentions(text),
        });
      } catch {
        // Ignore partial trailing JSONL line while an agent is writing.
      }
    }
    posts.sort((a, b) => a.seq - b.seq);
  }

  const active = members.some((m) => !m.killed && m.phase.toUpperCase() === "RUNNING");

  return {
    available: true,
    swarmId: str(swarmMeta?.swarm_id) ?? conversationId,
    title: (membersDoc ? str(membersDoc.title) : null) ?? plan?.goal?.title ?? null,
    createdAt: swarmMeta ? str(swarmMeta.created_at) : null,
    active,
    members,
    plan,
    posts,
  };
}
