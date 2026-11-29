import type { CSSProperties } from "react";

const AVATAR_PALETTE = [
  "#6E7BF2",
  "#3E8E7E",
  "#C77D4E",
  "#8C6BC4",
  "#B5587A",
  "#4F8FC0",
  "#7A8B3A",
  "#58595F",
] as const;

function hashIndex(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % AVATAR_PALETTE.length;
}

export function Avatar({
  name,
  state = "idle",
}: {
  name: string;
  state?: "running" | "waiting" | "idle" | "done" | "error" | "unknown";
}) {
  const trimmed = name.trim() || "会";
  const glyph = Array.from(trimmed)[0] ?? "会";
  const color = AVATAR_PALETTE[hashIndex(trimmed)];
  const showBadge = state === "running" || state === "waiting" || state === "error";
  return (
    <span className="m2-av" style={{ "--av": color } as CSSProperties} aria-hidden="true">
      {glyph}
      {showBadge && (
        <span className="m2-av-st">
          <i className={`is-${state}`} />
        </span>
      )}
    </span>
  );
}
