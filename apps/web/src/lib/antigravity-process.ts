export type ChecklistItem = {
  title: string;
  status: "done" | "in_progress" | "pending" | "skipped" | "failed";
};

type ProcessStep = {
  index: number;
  kind?: "focus" | "steps" | "tool";
  focus?: string;
  checklist?: readonly ChecklistItem[];
  subagentId?: string;
  thinkingDurationSec?: number;
  label?: string;
  messages?: { role: string; text: string }[];
  pending?: unknown;
  attachments?: unknown[];
  inlineMedia?: { title?: string; items?: unknown[] };
};
export type TimelineGroup<T> = { kind: "process" | "message"; steps: T[] };

export function formatThinkingDuration(seconds?: number | null): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "";
  const rounded = Math.max(1, Math.round(seconds));
  if (rounded < 60) return `${rounded}秒`;
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem > 0 ? `${mins}分${rem}秒` : `${mins}分`;
}

export function cleanPreviewLine(text: string, maxChars = 40): string {
  const line = text
    .split(/\r?\n/u)
    .map((part) => part.replace(/^[#>*\-\s`]+/u, "").replace(/[*_`~]/gu, "").trim())
    .find((part) => part.length > 0);
  if (!line) return "";
  const chars = Array.from(line);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : line;
}

export function summarizeProcessGroup<T extends ProcessStep>(steps: readonly T[]): {
  focus: string | null;
  checklist: readonly ChecklistItem[];
  checklistDone: number;
  detailSteps: T[];
  visibleStepCount: number;
} {
  let focus: string | null = null;
  let checklist: readonly ChecklistItem[] = [];
  for (const step of steps) {
    if (typeof step.focus === "string" && step.focus.trim()) focus = step.focus.trim();
    if (Array.isArray(step.checklist) && step.checklist.length > 0) checklist = step.checklist;
  }
  const nonMeta = steps.filter((step) => step.kind !== "focus" && step.kind !== "steps");
  const detailSteps = (focus || checklist.length > 0) && nonMeta.length > 0 ? nonMeta : [...steps];
  const checklistDone = checklist.filter((item) => item.status === "done").length;
  return {
    focus,
    checklist,
    checklistDone,
    detailSteps,
    visibleStepCount: nonMeta.length > 0 ? nonMeta.length : steps.length,
  };
}

/** Extract up to `max` recent human-readable preview lines for a folded process rail. */
export function processPreview(steps: readonly ProcessStep[], max = 3): Array<{ id: string; label: string }> {
  const nonMeta = steps.filter((step) => step.kind !== "focus" && step.kind !== "steps");
  const source = nonMeta.length > 0 ? nonMeta : steps;
  const recent = source.slice(-max);
  return recent.map((step) => {
    const direct = step.label?.trim();
    if (direct) {
      const chars = Array.from(direct);
      return { id: String(step.index), label: chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : direct };
    }
    const candidate = (step.messages ?? []).find((msg) => msg.role === "tool" || msg.role === "reasoning");
    const cleaned = candidate ? cleanPreviewLine(candidate.text) : "";
    if (candidate?.role === "reasoning" && typeof step.thinkingDurationSec === "number" && step.thinkingDurationSec > 0) {
      const prefix = `思考 ${formatThinkingDuration(step.thinkingDurationSec)}`;
      const full = cleaned ? `${prefix} · ${cleaned}` : prefix;
      const chars = Array.from(full);
      return { id: String(step.index), label: chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : full };
    }
    return { id: String(step.index), label: cleaned || "操作已记录" };
  });
}

/** Keep replies and user input visible; fold adjacent reasoning and tool activity together. */
export function groupAntigravityProcess<T extends ProcessStep>(steps: readonly T[]): TimelineGroup<T>[] {
  const groups: TimelineGroup<T>[] = [];
  let process: T[] = [];
  const flush = () => { if (process.length) groups.push({ kind: "process", steps: process }); process = []; };
  let previous: number | undefined;
  for (const step of steps) {
    if (previous !== undefined && step.index > previous + 1) flush();
    previous = step.index;
    const messages = step.messages ?? [];
    const visible = messages.filter(message => message.role === "user" || message.role === "assistant");
    const internal = messages.filter(message => message.role !== "user" && message.role !== "assistant");
    const hasInlineMedia = Boolean(step.inlineMedia && Array.isArray(step.inlineMedia.items) && step.inlineMedia.items.length > 0);
    if (visible.length || step.pending || hasInlineMedia) {
      if (internal.length) process.push({ ...step, messages: internal, attachments: [], pending: undefined, inlineMedia: undefined });
      flush();
      groups.push({ kind: "message", steps: [{ ...step, messages: visible }] });
    } else process.push(step);
  }
  flush();
  return groups;
}
