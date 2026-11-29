import { readFileSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export type ThreadMediaRoots = Readonly<Record<string, readonly string[]>>;

/** User-approved exceptions apply only to the named thread and explicit directory. */
export function loadThreadMediaRoots(dataDir: string): ThreadMediaRoots {
  let source: string;
  try {
    source = readFileSync(join(dataDir, "thread-media-roots.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const input: unknown = JSON.parse(source.replace(/^\uFEFF/u, ""));
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Thread media roots must be an object keyed by thread UUID");
  }
  const result: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const [id, roots] of Object.entries(input)) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id)) {
      throw new Error("Thread media root key must be a lowercase UUID");
    }
    if (!Array.isArray(roots) || roots.length === 0 || roots.length > 100) {
      throw new Error("Thread media roots must be a nonempty array of at most 100 directories");
    }
    result[id] = roots.map((value: unknown) => {
      if (typeof value !== "string" || !isAbsolute(value) || /[\0*?]/u.test(value)) {
        throw new Error("Thread media root must be an absolute directory without wildcards");
      }
      const root = resolve(value);
      const parts = relative(parse(root).root, root).split(sep).filter(Boolean);
      if (parts.length < 2) throw new Error("Thread media root must not be a drive or top-level folder");
      return root;
    });
  }
  return result;
}
