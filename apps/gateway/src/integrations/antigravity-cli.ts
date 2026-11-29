import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { normalize } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { agId, type AgDesktopRow } from "./antigravity-desktop-store.js";
import { projectQuotaGroups } from "./antigravity-usage.js";

const exec = promisify(execFile);
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
export const workspaceKey = (path: string): string => {
  let resolved = path;
  try { resolved = realpathSync.native(path); } catch { /* path may not exist on this host */ }
  const canonical = normalize(resolved).replace(/[\\/]+$/u, "");
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
};
export type CreationTarget = { cwd: string; paths: string[]; projectId: string | null };

/** Native membership wins over naming conventions; a source can disambiguate aliases. */
export function resolveAntigravityProject(rows: AgDesktopRow[], source: AgDesktopRow, paths: string[]): CreationTarget {
  const requested = paths.map(workspaceKey);
  const projects = new Map<string, Set<string>>();
  for (const row of rows) {
    const id = row.project?.id;
    if (row.isSubagent || !id || !agId.test(id)) continue;
    const dirs = projects.get(id) ?? new Set<string>();
    row.workspaces.forEach(path => dirs.add(workspaceKey(path)));
    projects.set(id, dirs);
  }
  const matching = [...projects].filter(([, dirs]) => requested.every(dir => dirs.has(dir))).map(([id]) => id);
  const preferred = source.project?.id;
  if (preferred && matching.includes(preferred)) return { cwd: paths[0]!, paths, projectId: preferred };
  if (matching.length === 1) return { cwd: paths[0]!, paths, projectId: matching[0]! };
  if (matching.length > 1 || (matching.length === 0 && [...projects.values()].some(dirs => requested.some(dir => dirs.has(dir))))) {
    throw Object.assign(new Error("所选工作区无法唯一对应一个项目，请从目标项目的会话中新建。"), { code: "ANTIGRAVITY_CREATE_UNAVAILABLE", statusCode: 409 });
  }
  return { cwd: paths[0]!, paths, projectId: null };
}

export function readCliQuota(value: unknown): ReturnType<typeof projectQuotaGroups> {
  if (!object(value) || value.status !== "SUCCESS" || value.num_turns !== 0 || value.conversation_id !== ""
      || value.command?.name !== "usage" || !Array.isArray(value.command.data?.groups)) throw new Error("No Antigravity account quota");
  const groups = value.command.data.groups.filter(object).flatMap((group: Record<string, any>) => {
    if (typeof group.name !== "string" || !group.name || !Array.isArray(group.buckets)) return [];
    const buckets = group.buckets.filter(object).filter((b: Record<string, any>) => typeof b.id === "string" && !!b.id &&
      (b.window === "5h" || b.window === "weekly")).map((b: Record<string, any>) => ({
        bucketId: b.id, displayName: b.name, window: b.window, remainingFraction: b.remaining_fraction,
        resetTime: b.reset_time, disabled: b.disabled,
      }));
    return buckets.length ? [{ displayName: group.name, buckets }] : [];
  });
  if (!groups.length) throw new Error("No Antigravity quota windows");
  return projectQuotaGroups({ response: { groups } });
}

export class AntigravityCli {
  constructor(private readonly executable: string) {}

  async quota(): Promise<ReturnType<typeof readCliQuota>> {
    const { stdout } = await exec(this.executable, ["--mode", "plan", "--output-format", "json", "--print", "/usage", "--print-timeout", "12s"],
      { cwd: homedir(), windowsHide: true, timeout: 13_000, maxBuffer: 256 * 1024, encoding: "utf8" });
    return readCliQuota(JSON.parse(stdout.trim()));
  }

  /** Close stdin as soon as the documented init event arrives, so no generation starts. */
  async createEmpty(target: CreationTarget): Promise<string> {
    const args = [target.projectId ? `--project=${target.projectId}` : "--new-project", "--input-format", "stream-json", "--output-format", "stream-json"];
    for (const extra of target.paths.slice(1)) args.push("--add-dir", extra);
    return new Promise<string>((resolve, reject) => {
      const child = spawn(this.executable, args, { cwd: target.cwd, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      let id: string | null = null;
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        lines.close();
        if (error) reject(error);
        else resolve(id!);
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(new Error("Antigravity empty-session creation timed out"));
      }, 18_000);
      timer.unref();
      child.on("error", finish);
      child.stdin.on("error", finish);
      child.on("close", code => finish(code === 0 && id ? undefined : new Error("Antigravity did not close an initialized session")));
      lines.on("line", (line: string) => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.event !== "init" || id) return;
        if (typeof event.conversation_id !== "string" || !agId.test(event.conversation_id) || typeof event.init?.cwd !== "string"
            || workspaceKey(event.init.cwd) !== workspaceKey(target.cwd)) {
          child.stdin.end();
          finish(new Error("Antigravity did not initialize the selected workspace"));
          return;
        }
        id = event.conversation_id;
        child.stdin.end();
      });
    });
  }
}
