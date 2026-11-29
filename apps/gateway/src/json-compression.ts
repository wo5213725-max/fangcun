import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import type { FastifyInstance } from "fastify";

const gzip = promisify(gzipCallback);
const MIN_JSON_BYTES = 1024;

/** Explicit gzip takes precedence over a wildcard; malformed q values are refused. */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let explicit: number | undefined;
  let wildcard: number | undefined;
  for (const entry of header.split(",")) {
    const [name, ...parameters] = entry.trim().split(";");
    const encoding = name?.trim().toLowerCase();
    if (encoding !== "gzip" && encoding !== "*") continue;
    let quality = 1;
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/iu.exec(parameter);
      if (match === null) { quality = 0; break; }
      quality = Number(match[1]);
    }
    if (encoding === "gzip") explicit = Math.max(explicit ?? 0, quality);
    else wildcard = Math.max(wildcard ?? 0, quality);
  }
  return (explicit ?? wildcard ?? 0) > 0;
}

/** Compress only serialized JSON payloads, leaving streaming and binary routes untouched. */
export function registerJsonCompression(app: FastifyInstance): void {
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.method === "HEAD" || payload === null || reply.getHeader("content-encoding") !== undefined) return payload;
    const contentType = String(reply.getHeader("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
    if (contentType !== "application/json" && !contentType.endsWith("+json")) return payload;
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
    const input = typeof payload === "string" ? Buffer.from(payload) : payload;
    if (input.length < MIN_JSON_BYTES) return payload;
    const existingVary = reply.getHeader("vary");
    const vary = (Array.isArray(existingVary) ? existingVary.join(",") : String(existingVary ?? ""))
      .split(",").map((value) => value.trim()).filter(Boolean);
    if (!vary.some((value) => value === "*" || value.toLowerCase() === "accept-encoding")) vary.push("Accept-Encoding");
    reply.header("Vary", vary.join(", "));
    if (!acceptsGzip(request.headers["accept-encoding"])) return payload;
    const compressed = await gzip(input);
    reply.header("Content-Encoding", "gzip");
    reply.header("Content-Length", compressed.length);
    return compressed;
  });
}
