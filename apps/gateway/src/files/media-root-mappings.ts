import { readFileSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export interface MediaRootMapping { from: string; to: string; mode?: "relocate" | "alias" }

/** Explicit project moves keep historical links usable without scanning drives. */
export function loadMediaRootMappings(dataDir: string): MediaRootMapping[] {
  let source: string;
  try { source = readFileSync(join(dataDir, "media-root-mappings.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const values: unknown = JSON.parse(source.replace(/^\uFEFF/u, ""));
  if (!Array.isArray(values)) throw new Error("Media root mappings must be an array");
  return values.map((value: unknown) => {
    if (typeof value !== "object" || value === null || !("from" in value) || !("to" in value)
      || typeof value.from !== "string" || typeof value.to !== "string"
      || !isAbsolute(value.from) || !isAbsolute(value.to)) throw new Error("Media root mapping requires absolute from/to paths");
    if ("mode" in value && value.mode !== "alias" && value.mode !== "relocate") {
      throw new Error("Media root mapping mode must be relocate or alias");
    }
    const from = resolve(value.from), to = resolve(value.to);
    if ([from, to].some((root) => relative(parse(root).root, root).split(sep).length < 2)) {
      throw new Error("Media root mapping must name a project directory, not a drive or top-level folder");
    }
    return { from, to, ...("mode" in value ? { mode: value.mode as "alias" | "relocate" } : {}) };
  });
}

export function relocateMediaPath(path: string, mappings: readonly MediaRootMapping[]): string {
  for (const mapping of mappings.filter((entry) => entry.mode !== "alias").sort((left, right) => right.from.length - left.from.length)) {
    const child = relative(mapping.from, path);
    if (child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))) return resolve(mapping.to, child);
  }
  return path;
}

/** Add only the matching portion of an explicitly aliased project to existing grants. */
export function expandMediaRootAliases(roots: readonly string[], mappings: readonly MediaRootMapping[]): string[] {
  const expanded = [...roots];
  for (const root of roots) {
    for (const mapping of mappings) {
      if (mapping.mode !== "alias") continue;
      const withinMapping = relative(mapping.from, root);
      if (withinMapping === "" || (withinMapping !== ".." && !withinMapping.startsWith(`..${sep}`) && !isAbsolute(withinMapping))) {
        expanded.push(resolve(mapping.to, withinMapping));
        continue;
      }
      const withinGrant = relative(root, mapping.from);
      if (withinGrant !== ".." && !withinGrant.startsWith(`..${sep}`) && !isAbsolute(withinGrant)) expanded.push(mapping.to);
    }
  }
  return [...new Set(expanded)];
}
