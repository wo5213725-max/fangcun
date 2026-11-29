import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

const REMOTE_PATH = /^\/r\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-v2$/u;

/** Keep the account chooser and remote session on their exact official HTTPS origins. */
export function validateAntigravityUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096 || /[\u0000-\u0020\u007f]/u.test(value)
    || !/^https:\/\/(?:antigravity\.google\.com|accounts\.google\.com)(?::443)?\//iu.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;
    if (url.hostname === "antigravity.google.com") {
      return REMOTE_PATH.test(url.pathname) && !url.search ? url.href : null;
    }
    if (url.hostname !== "accounts.google.com" || url.pathname !== "/AccountChooser") return null;
    if ([...url.searchParams.keys()].some((key) => key !== "Email" && key !== "continue")) return null;
    if (url.searchParams.getAll("continue").length !== 1 || url.searchParams.getAll("Email").length > 1) return null;
    if (url.searchParams.get("Email") === "") return null;
    const destination = url.searchParams.get("continue")!;
    if (/[\u0000-\u0020\u007f]/u.test(destination)
      || !/^https:\/\/antigravity\.google\.com(?::443)?\//iu.test(destination)) return null;
    const target = new URL(destination);
    if (target.origin !== "https://antigravity.google.com" || target.username || target.password
      || target.hash || target.search || !REMOTE_PATH.test(target.pathname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function registerAntigravityIntegration(app: FastifyInstance, dataDir: string): void {
  app.get("/api/v1/integrations/antigravity", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const value: unknown = JSON.parse(await readFile(join(dataDir, "antigravity.json"), "utf8"));
      const url = validateAntigravityUrl(typeof value === "object" && value !== null && "url" in value ? value.url : null);
      if (url === null) throw new Error("Invalid Antigravity link");
      return { data: { url } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { data: { url: null } };
      return reply.code(503).send({ error: { code: "ANTIGRAVITY_CONFIG_INVALID", message: "反重力连接地址需要重新配置。" } });
    }
  });
}
