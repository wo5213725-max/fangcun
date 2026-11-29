export type ThemeName = "midnight" | "claude" | "gemini";
export type DensityMode = "comfortable" | "compact";

export const THEME_KEY = "fangcun.theme.v3";
export const AUTO_NIGHT_KEY = "fangcun.auto-night.v1";
export const LEGACY_THEME_KEY = "fangcun.theme.v2";
export const DENSITY_KEY = "fangcun.density.v1";

export const THEME_NAMES: readonly ThemeName[] = ["midnight", "claude", "gemini"];

export interface ThemeChoice {
  theme: ThemeName;
  autoNight: boolean;
}

export function loadThemeChoice(storage: Pick<Storage, "getItem">): ThemeChoice {
  const saved = storage.getItem(THEME_KEY);
  if (saved !== null && (THEME_NAMES as readonly string[]).includes(saved)) {
    return {
      theme: saved as ThemeName,
      autoNight: storage.getItem(AUTO_NIGHT_KEY) !== "0",
    };
  }
  switch (storage.getItem(LEGACY_THEME_KEY)) {
    case "reading":
      return { theme: "claude", autoNight: false };
    case "light":
      return { theme: "gemini", autoNight: false };
    case "dark":
      return { theme: "midnight", autoNight: false };
    case "system":
      return { theme: "gemini", autoNight: true };
    default:
      return { theme: "claude", autoNight: true };
  }
}

export function resolveTheme(theme: ThemeName, autoNight: boolean, isNight: boolean): ThemeName {
  return autoNight && isNight ? "midnight" : theme;
}

export function systemNight(): boolean {
  if (typeof window === "undefined") return false;
  const bridge = window.FangcunAndroidAppearance;
  if (bridge?.isSystemNight) {
    try {
      return Boolean(bridge.isSystemNight());
    } catch {
      // 回退到浏览器媒体查询
    }
  }
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function bootTheme(): void {
  if (typeof document === "undefined") return;
  try {
    const { theme, autoNight } = loadThemeChoice(localStorage);
    const resolved = resolveTheme(theme, autoNight, systemNight());
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themeChoice = theme;
  } catch {
    // localStorage 不可用时保留 index.html 默认主题
  }
}

export function syncSystemAppearance(resolvedTheme: ThemeName): void {
  if (typeof document === "undefined") return;
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  if (bg) {
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
    try {
      window.FangcunAndroidAppearance?.setSystemBars(resolvedTheme !== "midnight", bg);
    } catch {
      // 忽略旧版原生外壳差异
    }
  }
}
