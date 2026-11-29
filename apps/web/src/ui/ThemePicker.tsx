import { Moon } from "lucide-react";
import type { DensityMode, ThemeName } from "../lib/appearance";

const THEME_CARDS: ReadonlyArray<{ value: ThemeName; label: string; cls: string }> = [
  { value: "midnight", label: "黑夜", cls: "m" },
  { value: "claude", label: "暖纸", cls: "c" },
  { value: "gemini", label: "晨光", cls: "g" },
];

export function ThemePicker({
  theme,
  autoNight,
  density,
  onTheme,
  onAutoNight,
  onDensity,
}: {
  theme: ThemeName;
  autoNight: boolean;
  density: DensityMode;
  onTheme: (value: ThemeName) => void;
  onAutoNight: (value: boolean) => void;
  onDensity: (value: DensityMode) => void;
}) {
  return (
    <div className="m2-theme-block">
      <div className="m2-tp" role="radiogroup" aria-label="主题">
        {THEME_CARDS.map((card) => {
          const active = theme === card.value;
          return (
            <button
              key={card.value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`m2-tpc ${card.cls} ${active ? "is-active" : ""}`}
              onClick={() => onTheme(card.value)}
            >
              <span className="m2-tpc-pv" aria-hidden="true">
                <i />
                <i style={{ width: "80%" }} />
                <i style={{ width: "50%" }} />
                <u />
                <s />
              </span>
              <span>{card.label}</span>
            </button>
          );
        })}
      </div>

      <div className="m2-grp">
        <div className="m2-sr">
          <span className="m2-si" aria-hidden="true">
            <Moon size={18} />
          </span>
          <span className="m2-sr-copy">
            <strong>入夜自动切到黑夜</strong>
            <small>{theme === "midnight" ? "当前已是黑夜主题" : "跟随系统深色模式"}</small>
          </span>
          <button
            type="button"
            role="switch"
            aria-label="入夜自动切到黑夜"
            aria-checked={autoNight}
            disabled={theme === "midnight"}
            className={`m2-sw ${autoNight && theme !== "midnight" ? "is-on" : ""}`}
            onClick={() => onAutoNight(!autoNight)}
          />
        </div>
        <div className="m2-sr m2-density-row">
          <span className="m2-sr-copy">
            <strong>信息密度</strong>
          </span>
          <div className="m2-seg2" role="group" aria-label="信息密度">
            <button
              type="button"
              className={density === "comfortable" ? "is-active" : ""}
              aria-pressed={density === "comfortable"}
              onClick={() => onDensity("comfortable")}
            >
              舒适
            </button>
            <button
              type="button"
              className={density === "compact" ? "is-active" : ""}
              aria-pressed={density === "compact"}
              onClick={() => onDensity("compact")}
            >
              紧凑
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
