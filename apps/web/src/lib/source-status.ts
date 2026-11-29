export type SourceStatusKind = "ready" | "missing" | "unreadable" | "unavailable" | "unsupported";
export interface SourceStatus { status: SourceStatusKind; message?: string; version: string | null }
export function parseSourceStatus(value: unknown): SourceStatus | null {
  if (!value || typeof value !== "object" || !("data" in value)) return null;
  const data = (value as { data: unknown }).data;
  if (!data || typeof data !== "object") return null;
  const item = data as Record<string, unknown>;
  if (!["ready", "missing", "unreadable", "unavailable", "unsupported"].includes(String(item.status))) return null;
  if (item.version !== null && typeof item.version !== "string") return null;
  return { status: item.status as SourceStatusKind, version: item.version as string | null, ...(typeof item.message === "string" ? { message: item.message } : {}) };
}
export function sourceStatusMessage(status: SourceStatus): string {
  if (status.message) return status.message;
  switch (status.status) {
    case "missing": return "源文件已不存在，无法预览。";
    case "unreadable": return "源文件无法读取，请检查文件权限。";
    case "unavailable": return "源文件所在位置暂时不可用。";
    case "unsupported": return "此源文件暂不支持预览。";
    default: return "源文件可用。";
  }
}
export function versionChanged(baseline: string | null, current: string | null): boolean {
  return baseline !== null && current !== null && baseline !== current;
}
