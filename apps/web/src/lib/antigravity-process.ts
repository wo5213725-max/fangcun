type ProcessStep = { index: number; label?: string; messages?: { role: string; text: string }[]; pending?: unknown; attachments?: unknown[] };
export type TimelineGroup<T> = { kind: "process" | "message"; steps: T[] };

function cleanPreviewLine(text: string): string {
  const line = text
    .split(/\r?\n/u)
    .map((part) => part.replace(/^[#>*\-\s`]+/u, "").replace(/[*_`~]/gu, "").trim())
    .find((part) => part.length > 0);
  if (!line) return "";
  const chars = Array.from(line);
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : line;
}

/** Extract up to `max` recent human-readable preview lines for a folded process rail. */
export function processPreview(steps: readonly ProcessStep[], max = 3): Array<{ id: string; label: string }> {
  const recent = steps.slice(-max);
  return recent.map((step) => {
    const direct = step.label?.trim();
    if (direct) {
      const chars = Array.from(direct);
      return { id: String(step.index), label: chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : direct };
    }
    const candidate = (step.messages ?? []).find((msg) => msg.role === "tool" || msg.role === "reasoning");
    const cleaned = candidate ? cleanPreviewLine(candidate.text) : "";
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
    if (visible.length || step.pending) {
      if (internal.length) process.push({ ...step, messages: internal, attachments: [], pending: undefined });
      flush();
      groups.push({ kind: "message", steps: [{ ...step, messages: visible }] });
    } else process.push(step);
  }
  flush();
  return groups;
}
