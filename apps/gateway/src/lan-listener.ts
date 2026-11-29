import { createServer, type Server, type RequestListener, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Socket } from "node:net";

/** A separate, exact-address listener for the same gateway; retries while the NIC is unavailable. */
export function createLanListener(host: string, port: number, handler: RequestListener, upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void, retryMs = 5000, template?: Server) {
  let server: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let started = false;
  const sockets = new Set<Socket>();
  let pending: Promise<void> | undefined;
  let lastError = "";
  const schedule = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = undefined; attempt(); }, retryMs);
    timer.unref();
  };
  const attempt = () => {
    if (stopped) return;
    const candidate = createServer(handler);
    server = candidate;
    if (template) {
      candidate.requestTimeout = template.requestTimeout;
      candidate.headersTimeout = template.headersTimeout;
      candidate.keepAliveTimeout = template.keepAliveTimeout;
      candidate.timeout = template.timeout;
      candidate.maxHeadersCount = template.maxHeadersCount;
      candidate.maxRequestsPerSocket = template.maxRequestsPerSocket;
    }
    candidate.on("connection", socket => {
      socket.on("error", () => { socket.destroy(); });
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    candidate.on("upgrade", upgrade);
    candidate.on("error", (error: NodeJS.ErrnoException) => {
      if (server === candidate) server = undefined;
      try { candidate.close(); } catch { /* ignore closing failed listener */ }
      const description = `${error.code ?? "ERROR"}: ${error.message}`;
      if (description !== lastError) console.error(`Gateway LAN listener ${host}:${port}: ${description}; retrying`);
      lastError = description;
      schedule();
    });
    candidate.once("close", () => {
      if (server === candidate) { server = undefined; schedule(); }
    });
    pending = new Promise<void>((resolve) => {
      candidate.once("listening", resolve);
      candidate.once("error", () => resolve());
    });
    candidate.listen(port, host, () => {
      if (stopped) return;
      if (lastError) console.error(`Gateway LAN listener restored: ${host}:${port}`);
      lastError = "";
    });
  };
  return {
    start() { if (!started && !stopped) { started = true; attempt(); } },
    async close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await pending;
      const active = server;
      server = undefined;
      const closing = active ? new Promise<void>((resolve) => {
        try {
          active.close(() => resolve());
        } catch {
          resolve();
        }
      }) : Promise.resolve();
      for (const socket of sockets) socket.destroy();
      await closing;
    },
  };
}
