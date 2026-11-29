import assert from "node:assert/strict";
import test from "node:test";
import { maintainTimelinePosition, readTimelinePosition, writeTimelinePosition } from "./timeline-position";

test("keeps each thread's reading position separate for this browser session", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  try {
    writeTimelinePosition("thread-a", { anchor: "message-a", offset: -18, top: 240, atBottom: false });
    writeTimelinePosition("thread-b", { anchor: "message-b", offset: 6, top: 880, atBottom: true });
    assert.deepEqual(readTimelinePosition("thread-a"), { anchor: "message-a", offset: -18, top: 240, atBottom: false });
    assert.deepEqual(readTimelinePosition("thread-b"), { anchor: "message-b", offset: 6, top: 880, atBottom: true });
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, "sessionStorage");
    else Object.defineProperty(globalThis, "sessionStorage", original);
  }
});


test("keeps the reading anchor during delayed layout changes until reader input", () => {
  const original = new Map(["ResizeObserver", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let resized = () => {};
  let frame = () => {};
  let contentTop = 300;
  let intents = 0;
  class Resize { constructor(callback: () => void) { resized = callback; } observe() {} disconnect() {} }
  class Mutation { observe() {} disconnect() {} }
  Object.assign(globalThis, { ResizeObserver: Resize, MutationObserver: Mutation, requestAnimationFrame: (callback: () => void) => { frame = callback; return 1; }, cancelAnimationFrame: () => {} });
  const listeners = new Map<string, EventListener>();
  const element = {
    scrollTop: 0, scrollHeight: 2000, clientHeight: 400, children: [],
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [{ dataset: { timelineAnchor: "message" }, getBoundingClientRect: () => ({ top: contentTop - element.scrollTop }) }],
    addEventListener: (name: string, callback: EventListener) => listeners.set(name, callback),
    removeEventListener: (name: string) => listeners.delete(name),
  };
  try {
    const stop = maintainTimelinePosition(element as unknown as HTMLElement, { anchor: "message", offset: 20, top: 0, atBottom: false }, () => intents++);
    assert.equal(element.scrollTop, 280);
    contentTop += 150;
    resized(); frame();
    assert.equal(element.scrollTop, 430);
    listeners.get("pointerdown")?.({} as Event);
    assert.equal(intents, 1);
    contentTop += 100;
    resized(); frame();
    assert.equal(element.scrollTop, 430);
    stop();
    assert.equal(intents, 1);
  } finally {
    for (const [key, descriptor] of original) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
  }
});

test("top-of-timeline restore stays at zero and never smooth-scrolls", async () => {
  const { captureTimelinePosition, restoreTimelinePosition } = await import("./timeline-position");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem: () => {} } });
  let requested: ScrollToOptions | undefined;
  const anchor = { dataset: { timelineAnchor: "first" }, getBoundingClientRect: () => ({ top: 200 }) };
  const element = { scrollTop: 0, scrollHeight: 2500, clientHeight: 400, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [anchor], scrollTo: (options: ScrollToOptions) => { requested = options; } } as unknown as HTMLElement;
  try {
    const saved = captureTimelinePosition("t", element);
    assert.equal(saved.anchor, null);
    restoreTimelinePosition(element, saved);
    assert.deepEqual(requested, { top: 0, behavior: "instant" });
  } finally { if (previous) Object.defineProperty(globalThis, "sessionStorage", previous); else Reflect.deleteProperty(globalThis, "sessionStorage"); }
});
