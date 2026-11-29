const SEGMENTS = Array.from({ length: 20 }, (_, i) => i);

export function SegBar({
  percent,
  lowThreshold = 40,
}: {
  percent: number | null;
  lowThreshold?: number;
}) {
  const clamped = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const filled = percent === null ? 0 : Math.round(clamped / 5);
  const low = percent !== null && clamped < lowThreshold;
  return (
    <span className={`m2-segbar ${low ? "is-low" : ""}`} aria-hidden="true">
      {SEGMENTS.map((idx) => (
        <i key={idx} className={idx < filled ? "is-f" : ""} />
      ))}
    </span>
  );
}
