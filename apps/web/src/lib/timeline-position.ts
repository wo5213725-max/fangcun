const STORAGE_KEY = "fangcun.timeline-positions.v1";
const BOTTOM_THRESHOLD = 120;

export type TimelinePosition = {
  anchor: string | null;
  offset: number;
  top: number;
  atBottom: boolean;
};

type TimelinePositions = Record<string, TimelinePosition>;

export function readTimelinePosition(threadId: string): TimelinePosition | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return validPosition((value as Record<string, unknown>)[threadId]);
  } catch {
    return null;
  }
}

export function writeTimelinePosition(threadId: string, position: TimelinePosition): void {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    const positions = raw === null ? {} : validPositions(JSON.parse(raw));
    positions[threadId] = position;
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(positions));
  } catch {
    // Reading position is optional; storage can be unavailable in private contexts.
  }
}

export function captureTimelinePosition(threadId: string, element: HTMLElement): TimelinePosition {
  const containerTop = element.getBoundingClientRect().top;
  const anchors = Array.from(element.querySelectorAll<HTMLElement>("[data-timeline-anchor]"));
  let anchor = element.scrollTop <= 1 ? null : anchors[0] ?? null;
  for (const candidate of element.scrollTop <= 1 ? [] : anchors) {
    if (candidate.getBoundingClientRect().top - containerTop <= 1) anchor = candidate;
    else break;
  }
  const position: TimelinePosition = {
    anchor: anchor?.dataset.timelineAnchor ?? null,
    offset: anchor === null ? 0 : anchor.getBoundingClientRect().top - containerTop,
    top: element.scrollTop,
    atBottom: element.scrollHeight - element.scrollTop - element.clientHeight < BOTTOM_THRESHOLD,
  };
  writeTimelinePosition(threadId, position);
  return position;
}

export function restoreTimelinePosition(element: HTMLElement, position: TimelinePosition): number {
  const anchor = position.anchor === null
    ? null
    : Array.from(element.querySelectorAll<HTMLElement>("[data-timeline-anchor]")).find((candidate) => candidate.dataset.timelineAnchor === position.anchor) ?? null;
  const target = anchor === null
    ? position.top
    : element.scrollTop + anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - position.offset;
  const top = Math.max(0, Math.min(target, Math.max(0, element.scrollHeight - element.clientHeight)));
  if (typeof element.scrollTo === "function") element.scrollTo({ top, behavior: "instant" });
  else element.scrollTop = top;
  return top;
}

function validPositions(value: unknown): TimelinePositions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([threadId, position]) => {
    const valid = validPosition(position);
    return valid === null ? [] : [[threadId, valid]];
  }));
}

function validPosition(value: unknown): TimelinePosition | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const position = value as Record<string, unknown>;
  return (typeof position.anchor === "string" || position.anchor === null)
    && typeof position.offset === "number" && Number.isFinite(position.offset)
    && typeof position.top === "number" && Number.isFinite(position.top)
    && typeof position.atBottom === "boolean"
    ? { anchor: position.anchor, offset: position.offset, top: position.top, atBottom: position.atBottom }
    : null;
}

/** Keep an anchor stable while delayed content changes layout, until the reader takes control. */
export function maintainTimelinePosition(element: HTMLElement, position: TimelinePosition, onIntent: () => void): () => void {
  let active = true;
  let frame = 0;
  const apply = () => { if (active) restoreTimelinePosition(element, position); };
  const schedule = () => {
    if (!active || frame) return;
    frame = requestAnimationFrame(() => { frame = 0; apply(); });
  };
  const stop = () => {
    if (!active) return;
    active = false;
    if (frame) cancelAnimationFrame(frame);
    resize?.disconnect();
    mutations?.disconnect();
    element.removeEventListener("load", schedule, true);
    element.removeEventListener("wheel", stop);
    element.removeEventListener("touchstart", stop);
    element.removeEventListener("pointerdown", stop);
    element.removeEventListener("keydown", keydown);
    onIntent();
  };
  const keydown = (event: KeyboardEvent) => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) stop();
  };
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  const observeChildren = () => { for (const child of Array.from(element.children)) resize?.observe(child); };
  const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => { observeChildren(); schedule(); });
  resize?.observe(element);
  observeChildren();
  mutations?.observe(element, { childList: true, subtree: true, characterData: true });
  element.addEventListener("load", schedule, true);
  element.addEventListener("wheel", stop, { passive: true });
  element.addEventListener("touchstart", stop, { passive: true });
  element.addEventListener("pointerdown", stop, { passive: true });
  element.addEventListener("keydown", keydown);
  apply();
  return stop;
}
