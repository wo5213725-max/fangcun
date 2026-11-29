import assert from "node:assert/strict";
import test from "node:test";
import {
  clearDesktopBootstrapFragment,
  completeDesktopBootstrap,
  parseDesktopBootstrapFragment,
  type DesktopBootstrapRuntime,
  isDesktopEnvironment,
  isExternalWebUrl,
} from "./desktop";

const code = "A".repeat(43);

function runtime(overrides: Partial<DesktopBootstrapRuntime> = {}): DesktopBootstrapRuntime & { calls: string[]; csrfTokens: string[] } {
  const calls: string[] = [];
  const csrfTokens: string[] = [];
  return {
    desktop: true,
    location: { hash: `#desktop-bootstrap=${encodeURIComponent(code)}`, pathname: "/threads", search: "?view=all" },
    history: {
      state: { source: "test" },
      replaceState: (_state, _title, url) => { calls.push(`replace:${url}`); },
    },
    fetch: async () => {
      calls.push("fetch");
      return { ok: true, json: async () => ({ data: { csrfToken: "csrf-test-token" } }) };
    },
    persistCsrfToken: (token) => { csrfTokens.push(token); },
    calls,
    csrfTokens,
    ...overrides,
  };
}

test("parses the encoded desktop bootstrap fragment and removes the full fragment", () => {
  assert.deepEqual(parseDesktopBootstrapFragment(`#desktop-bootstrap=${encodeURIComponent(code)}`), { kind: "valid", code });
  assert.deepEqual(parseDesktopBootstrapFragment("#desktop-bootstrap=invalid+code"), { kind: "invalid" });
  assert.deepEqual(parseDesktopBootstrapFragment("#pair=mobile-code"), { kind: "missing" });

  const calls: string[] = [];
  clearDesktopBootstrapFragment(
    { hash: `#desktop-bootstrap=${code}`, pathname: "/threads", search: "?view=all" },
    { state: { prior: true }, replaceState: (_state, _title, url) => { calls.push(String(url)); } },
  );
  assert.deepEqual(calls, ["/threads?view=all"]);
});

test("desktop bootstrap clears the fragment before exchanging it, then stores the CSRF token", async () => {
  const value = runtime();
  const result = await completeDesktopBootstrap(value);

  assert.deepEqual(result, { state: "ready" });
  assert.deepEqual(value.calls, ["replace:/threads?view=all", "fetch"]);
  assert.deepEqual(value.csrfTokens, ["csrf-test-token"]);
});

test("a failed desktop exchange enters recovery after clearing the code", async () => {
  const value = runtime({
    fetch: async () => ({ ok: false, json: async () => ({ error: { code: "DESKTOP_BOOTSTRAP_INVALID" } }) }),
  });
  const result = await completeDesktopBootstrap(value);

  assert.deepEqual(result, { state: "failed", reason: "exchange-failed" });
  assert.deepEqual(value.calls, ["replace:/threads?view=all"]);
  assert.deepEqual(value.csrfTokens, []);
});

test("ordinary browsers do not clear fragments, exchange codes, or write desktop CSRF state", async () => {
  const value = runtime({ desktop: false });
  const result = await completeDesktopBootstrap(value);

  assert.deepEqual(result, { state: "not-desktop" });
  assert.deepEqual(value.calls, []);
  assert.deepEqual(value.csrfTokens, []);
});

test("desktop reload without a fragment reuses the existing HttpOnly session", async () => {
  const value = runtime({ location: { hash: "", pathname: "/threads", search: "" } });
  const result = await completeDesktopBootstrap(value);

  assert.deepEqual(result, { state: "ready" });
  assert.deepEqual(value.calls, []);
  assert.deepEqual(value.csrfTokens, []);
});

test("ordinary browser and Android-like windows do not expose the desktop Host bridge", () => {
  assert.equal(isDesktopEnvironment(undefined), false);
  assert.equal(isDesktopEnvironment({} as Window), false);
});

test("external Markdown links allow only credential-free HTTP and HTTPS URLs", () => {
  assert.equal(isExternalWebUrl("https://support.apple.com/zh-cn/111830"), true);
  assert.equal(isExternalWebUrl("http://example.com/path?q=1"), true);
  assert.equal(isExternalWebUrl("file:///C:/private.txt"), false);
  assert.equal(isExternalWebUrl("javascript:alert(1)"), false);
  assert.equal(isExternalWebUrl("https://user:secret@example.com/"), false);
});
