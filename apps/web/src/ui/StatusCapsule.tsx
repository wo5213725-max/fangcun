import { ChevronLeft } from "lucide-react";
import { RunGlyph } from "./BrandMark";

export function ContextRing({
  percent,
  onClick,
  ariaLabel = "查看上下文与额度",
  hasAlert = false,
}: {
  percent: number | null;
  onClick: () => void;
  ariaLabel?: string;
  hasAlert?: boolean;
}) {
  const clamped = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const circumference = 2 * Math.PI * 11;
  const dash = (clamped / 100) * circumference;
  return (
    <button type="button" className="m2-ring" onClick={onClick} aria-label={ariaLabel}>
      <svg viewBox="0 0 30 30" aria-hidden="true">
        <circle cx="15" cy="15" r="11" fill="none" stroke="var(--fill-2)" strokeWidth="3" />
        {percent !== null && (
          <circle
            className="m2-ring-val"
            cx="15"
            cy="15"
            r="11"
            fill="none"
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={`${dash.toFixed(1)} ${circumference.toFixed(1)}`}
          />
        )}
      </svg>
      <em className="tnum">{percent === null ? "--" : Math.round(clamped)}</em>
      {hasAlert && <i className="m2-ring-alert" aria-hidden="true" />}
    </button>
  );
}

export function StatusCapsule({
  title,
  subtitle,
  state,
  error = false,
  backLabel = "返回",
  onBack,
  onOpenMenu,
  ringPercent,
  onOpenUsage,
  usageLabel,
  hasAlert = false,
}: {
  title: string;
  subtitle: string;
  state: "running" | "waiting" | "idle" | "done" | "error" | "unknown";
  error?: boolean;
  backLabel?: string;
  onBack: () => void;
  onOpenMenu: () => void;
  ringPercent: number | null;
  onOpenUsage: () => void;
  usageLabel?: string;
  hasAlert?: boolean;
}) {
  return (
    <header className="m2-top2">
      <button type="button" className="m2-ib" aria-label={backLabel} onClick={onBack}>
        <ChevronLeft size={22} />
      </button>
      <button
        type="button"
        className={`m2-capsule is-${state} ${error ? "is-error" : ""}`}
        onClick={onOpenMenu}
        aria-label="会话操作与状态"
      >
        {state === "running" ? (
          <RunGlyph />
        ) : state === "waiting" ? (
          <span className="m2-wdot" aria-hidden="true" />
        ) : (
          <span className="m2-idot" aria-hidden="true" />
        )}
        <span className="m2-capsule-copy">
          <strong>{title}</strong>
          <small className={error ? "is-error" : ""}>{subtitle}</small>
        </span>
      </button>
      <ContextRing percent={ringPercent} onClick={onOpenUsage} ariaLabel={usageLabel} hasAlert={hasAlert} />
    </header>
  );
}
