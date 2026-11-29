export function Gauge({
  percent,
  subtitle,
  ariaLabel = "上下文占用",
}: {
  percent: number | null;
  subtitle: string;
  ariaLabel?: string;
}) {
  const clamped = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const arcLength = Math.PI * 120; // 半圆半径 120，弧长约 377
  const filled = (clamped / 100) * arcLength;
  return (
    <div className="m2-gauge" role="img" aria-label={`${ariaLabel} ${percent === null ? "未获取" : `${clamped.toFixed(1)}%`}`}>
      <svg viewBox="0 0 300 168" aria-hidden="true">
        <path
          d="M30 158A120 120 0 0 1 270 158"
          fill="none"
          stroke="var(--fill-2)"
          strokeWidth="18"
          strokeLinecap="round"
        />
        {percent !== null && (
          <path
            className="m2-gauge-val"
            d="M30 158A120 120 0 0 1 270 158"
            fill="none"
            strokeWidth="18"
            strokeLinecap="round"
            strokeDasharray={`${filled.toFixed(1)} ${arcLength.toFixed(1)}`}
          />
        )}
      </svg>
      <div className="m2-gauge-copy">
        <b className="tnum">{percent === null ? "--" : `${clamped.toFixed(1)}%`}</b>
        <small className="tnum">{subtitle}</small>
      </div>
    </div>
  );
}
