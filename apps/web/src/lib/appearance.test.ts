import assert from "node:assert/strict";
import test from "node:test";
import { AUTO_NIGHT_KEY, LEGACY_THEME_KEY, THEME_KEY, loadThemeChoice, resolveTheme } from "./appearance";

function memoryStorage(entries: Record<string, string> = {}): Pick<Storage, "getItem"> {
  const map = new Map(Object.entries(entries));
  return { getItem: (key: string) => map.get(key) ?? null };
}

test("defaults to claude with autoNight enabled when nothing is stored", () => {
  assert.deepEqual(loadThemeChoice(memoryStorage()), { theme: "claude", autoNight: true });
});

test("migrates all four legacy v2 theme values accurately", () => {
  assert.deepEqual(loadThemeChoice(memoryStorage({ [LEGACY_THEME_KEY]: "reading" })), { theme: "claude", autoNight: false });
  assert.deepEqual(loadThemeChoice(memoryStorage({ [LEGACY_THEME_KEY]: "light" })), { theme: "gemini", autoNight: false });
  assert.deepEqual(loadThemeChoice(memoryStorage({ [LEGACY_THEME_KEY]: "dark" })), { theme: "midnight", autoNight: false });
  assert.deepEqual(loadThemeChoice(memoryStorage({ [LEGACY_THEME_KEY]: "system" })), { theme: "gemini", autoNight: true });
});

test("reads persisted v3 theme and autoNight flag when valid", () => {
  assert.deepEqual(
    loadThemeChoice(memoryStorage({ [THEME_KEY]: "gemini", [AUTO_NIGHT_KEY]: "0", [LEGACY_THEME_KEY]: "dark" })),
    { theme: "gemini", autoNight: false },
  );
  assert.deepEqual(
    loadThemeChoice(memoryStorage({ [THEME_KEY]: "claude", [AUTO_NIGHT_KEY]: "1" })),
    { theme: "claude", autoNight: true },
  );
  assert.deepEqual(
    loadThemeChoice(memoryStorage({ [THEME_KEY]: "midnight" })),
    { theme: "midnight", autoNight: true },
  );
});

test("falls back to legacy or default when v3 value is invalid", () => {
  assert.deepEqual(
    loadThemeChoice(memoryStorage({ [THEME_KEY]: "neon-invalid", [LEGACY_THEME_KEY]: "light" })),
    { theme: "gemini", autoNight: false },
  );
  assert.deepEqual(
    loadThemeChoice(memoryStorage({ [THEME_KEY]: "neon-invalid" })),
    { theme: "claude", autoNight: true },
  );
});

test("resolveTheme switches to midnight only when autoNight and systemNight are both true", () => {
  assert.equal(resolveTheme("claude", true, true), "midnight");
  assert.equal(resolveTheme("gemini", true, true), "midnight");
  assert.equal(resolveTheme("claude", true, false), "claude");
  assert.equal(resolveTheme("gemini", false, true), "gemini");
  assert.equal(resolveTheme("midnight", false, false), "midnight");
});
