import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { WebSocketServer, type WebSocket } from "ws";
import { ZodError } from "zod";
import { mapCodexNotification } from "./adapter/event-mapper.js";
import { CodexAdapter } from "./adapter/codex-adapter.js";
import { ReasoningActivityTracker } from "./adapter/reasoning-activity.js";
import { RpcError, RpcTransportError, type RpcNotification } from "./app-server/json-rpc-peer.js";
import { AppServerProcessManager, GatewayUnavailableError, type ProcessStatus } from "./app-server/process-manager.js";
import { AuthService } from "./auth.js";
import { DEFAULT_WEB_ROOT, parseLanOrigin, type GatewayConfig } from "./config.js";
import { GatewayEventBus } from "./events/event-bus.js";
import { PendingController } from "./pending/pending-controller.js";
import { DesktopAsyncUserInputBridge } from "./desktop/desktop-async-user-input.js";
import { IdempotencyConflictError, IdempotencyUnknownError, GatewayDatabase } from "./state/database.js";
import { registerRoutes } from "./api/routes.js";
import { ArtifactStore } from "./files/artifact-store.js";
import { ThreadMediaStore } from "./files/thread-media-store.js";
import { QueuedSendDispatcher } from "./queued-send-dispatcher.js";
import { OfficialQueuedFollowupsStore } from "./official-queued-followups-store.js";
import { registerDshIntegration } from "./integrations/dsh.js";
import { registerHostAppsIntegration } from "./integrations/host-apps.js";
import { registerAntigravityIntegration } from "./integrations/antigravity.js";
import { registerAntigravityLocal } from "./integrations/antigravity-local.js";
import { NotificationHub, registerNotificationRoutes, startDshNotificationWatcher } from "./notifications/notification-hub.js";
import { createLanListener } from "./lan-listener.js";
import { registerJsonCompression } from "./json-compression.js";

const WEB_SOCKET_HEARTBEAT_MS = 10_000;

type LiveWebSocket = WebSocket & { heartbeatAlive?: boolean };

export interface GatewayRuntime {
  app: FastifyInstance;
  manager: AppServerProcessManager;
  database: GatewayDatabase;
  events: GatewayEventBus;
  threadMedia: ThreadMediaStore;
  start(): Promise<void>;
  close(): Promise<void>;
}

export async function createGateway(
  config: GatewayConfig,
  options: { onShutdown?: () => void } = {},
): Promise<GatewayRuntime> {
  if (config.lanOrigins.size > 1) throw new Error("Only one LAN origin may be configured");
  const lanOrigin = [...config.lanOrigins][0];
  if (lanOrigin !== undefined) parseLanOrigin(lanOrigin, config.port);

  const webRoot = config.webRoot ?? DEFAULT_WEB_ROOT;
  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
    requestIdHeader: false,
    genReqId: () => crypto.randomUUID(),
  });
  registerJsonCompression(app);
  const database = new GatewayDatabase(config.dataDir);
  const auth = new AuthService(config, database);
  const events = new GatewayEventBus(2_000, auth.instanceId);
  const manager = new AppServerProcessManager(config);
  const adapter = new CodexAdapter(manager, database, config.workspaceRoot, undefined, undefined, undefined, config.mediaRootMappings, config.threadMediaRoots);
  const reasoningActivity = new ReasoningActivityTracker(manager);
  const pending = new PendingController(manager, database, events, config.workspaceRoot, new DesktopAsyncUserInputBridge(adapter));
  const artifacts = new ArtifactStore(config.dataDir, database);
  const threadMedia = new ThreadMediaStore(config.mediaRootMappings, database, [config.workspaceRoot], config.dataDir);
  const queuedSends = new QueuedSendDispatcher(adapter, database);
  const officialQueuedFollowups = new OfficialQueuedFollowupsStore(process.env.CODEX_HOME ?? join(homedir(), ".codex"));
  await artifacts.initialize();
  await app.register(multipart, {
    limits: {
      files: 1,
      fileSize: 25 * 1024 * 1024,
      fields: 0,
      parts: 1,
    },
  });
  await app.register(fastifyStatic, {
    root: webRoot,
    serve: false,
  });
  const webSockets = new WebSocketServer({
    noServer: true,
    handleProtocols(protocols) {
      return protocols.has("codex-gateway-v1") ? "codex-gateway-v1" : false;
    },
  });
  const webSocketHeartbeat = setInterval(() => {
    const heartbeatPayload = JSON.stringify({
      protocol: "gateway.v1",
      kind: "heartbeat",
      instanceId: events.instanceId,
      head: events.head,
    });
    for (const rawSocket of webSockets.clients) {
      const socket = rawSocket as LiveWebSocket;
      if (socket.heartbeatAlive === false) {
        socket.terminate();
        continue;
      }
      socket.heartbeatAlive = false;
      try {
        socket.ping();
        if (socket.readyState === socket.OPEN) socket.send(heartbeatPayload);
      } catch {
        try { socket.terminate(); } catch { /* ignore termination failures */ }
      }
    }
  }, WEB_SOCKET_HEARTBEAT_MS);
  webSocketHeartbeat.unref();

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url?.split("?", 1)[0] ?? "";
    if (path === "/dsh" || path.startsWith("/dsh/")) {
      reply.header("Cache-Control", "no-store");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Referrer-Policy", "no-referrer");
      await auth.authenticate(request, reply);
      if (!reply.sent && request.method === "POST" && !request.headers["content-type"]?.startsWith("application/json")) {
        return reply.code(415).send({ error: { code: "JSON_REQUIRED", message: "JSON required" } });
      }
      return;
    }
    if (!path.startsWith("/api/")) {
      if (path === "/downloads/android-update.json") {
        reply.header("Cache-Control", "no-store");
      } else if (path === "/" || path === "/index.html" || path === "/sw.js") {
        reply.header("Cache-Control", "no-cache, must-revalidate");
      } else if (path.startsWith("/assets/")) {
        reply.header("Cache-Control", "public, max-age=31536000, immutable");
      }
      reply.header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
      );
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Referrer-Policy", "no-referrer");
      return;
    }
    reply.header("Cache-Control", "no-store");
    reply.header("Content-Security-Policy", "default-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    if (request.method === "GET" && /^\/api\/v1\/(?:preview-resources|view-resources)\/[^/]+\/[0-9a-f]{40}$/u.test(path)) {
      // This one read-only route validates its scoped media grant in the handler.
    } else if (path === "/api/v1/pairing/complete") {
      auth.assertPairingOrigin(request);
    } else if (path === "/api/v1/desktop/bootstrap/complete") {
      auth.assertAllowedBrowserOrigin(request);
    } else {
      await auth.authenticate(request, reply);
    }
    if (reply.sent) return;
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      const contentType = request.headers["content-type"];
      const expected = path === "/api/v1/uploads" ? "multipart/form-data" : "application/json";
      if (typeof contentType !== "string" || !contentType.toLowerCase().startsWith(expected)) {
        const error = new Error("State-changing requests require application/json");
        Object.assign(error, {
          statusCode: 415,
          code: expected === "application/json" ? "JSON_REQUIRED" : "MULTIPART_REQUIRED",
        });
        throw error;
      }
    }
  });

  app.setErrorHandler(async (error, request, reply) => {
    const mapped = mapError(error);
    await reply.code(mapped.statusCode).send({
      error: {
        code: mapped.code,
        message: mapped.message,
        requestId: request.id,
        retryable: mapped.retryable,
      },
    });
  });

  await registerRoutes(app, { config, manager, adapter, database, pending, auth, artifacts, threadMedia, queuedSends, officialQueuedFollowups, reasoningActivity });
  registerAntigravityIntegration(app, config.dataDir);
  const antigravity = registerAntigravityLocal(
    app,
    undefined,
    threadMedia,
    config.dataDir,
    config.controlToken,
    database,
    (request) => auth.context(request).deviceKey,
    artifacts,
  );
  threadMedia.setReferenceLoader(async (threadId,mediaId) => {
    if (!/^(?:ag-)?[0-9a-f-]{36}$/i.test(threadId)) return;
    if (threadId.startsWith("ag-")) {
      let before: number | undefined;
      do {
        const page = await antigravity.steps(threadId.slice(3),before,100);
        if (threadMedia.hasReference(threadId,mediaId) || page.nextBefore == null) return;
        if (before !== undefined && page.nextBefore >= before) return;
        before = page.nextBefore;
      } while (true);
    }
    let cursor: string | undefined;
    do {
      const page = await adapter.readThreadFull(threadId,cursor);
      await threadMedia.register(threadId,page.localMedia);
      if (threadMedia.hasReference(threadId,mediaId) || !page.nextCursor || page.nextCursor === cursor) return;
      cursor = page.nextCursor;
    } while (true);
  });
  const sessionStillActive = (request: Parameters<typeof auth.context>[0]) => {
    const context = auth.context(request);
    return () => context.kind === "host" || database.listDevices().some((device) => device.id === context.device.id && device.revokedAt === null);
  };
  registerDshIntegration(app, config.dsh, sessionStillActive, artifacts, config.dataDir);
  registerHostAppsIntegration(app, config.dataDir, config.dsh);

  const notifications = new NotificationHub(events.instanceId, {
    isAntigravityQueued: (id) => Boolean(antigravity.hasQueuedWork?.(id)),
  });
  const onGatewayEventForNotifications = (event: import("./types.js").GatewayEvent) => {
    notifications.observeCodexEvent(event);
  };
  events.on("event", onGatewayEventForNotifications);
  let stopAntigravityNotifications: (() => void) | undefined;
  const ensureAntigravityNotifications = () => {
    if (stopAntigravityNotifications) return;
    stopAntigravityNotifications = antigravity.subscribeSummaryUpdates?.((items, isBaseline) => {
      notifications.observeAntigravitySnapshot(items, isBaseline);
    });
  };
  const stopDshNotifications = startDshNotificationWatcher(notifications, config.dsh);
  registerNotificationRoutes(app, notifications, sessionStillActive, {
    onStreamConnected: () => {
      ensureAntigravityNotifications();
    },
  });
  app.post("/api/v1/admin/shutdown", async (request) => {
    auth.requireHost(request);
    setImmediate(() => {
      if (options.onShutdown) options.onShutdown();
      else void runtime.close().catch(() => undefined);
    });
    return {
      data: { shuttingDown: true },
      meta: {
        gatewayVersion: "0.1.0",
        codexVersion: manager.status.codexVersion,
        requestId: request.id,
      },
    };
  });

  app.get("/*", async (request, reply) => {
    const pathname = new URL(request.raw.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return reply.code(404).send();
    }
    const assetPath = staticAssetPath(pathname);
    if (assetPath === null) {
      return reply.code(404).send();
    }
    if (await isStaticFile(webRoot, assetPath)) {
      const noStoreAsset = pathname === "/downloads/android-update.json" || pathname === "/" || pathname === "/index.html" || pathname === "/sw.js";
      return noStoreAsset || pathname.startsWith("/assets/")
        ? reply.sendFile(assetPath, { cacheControl: false })
        : reply.sendFile(assetPath);
    }
    if (extname(assetPath) !== "") {
      return reply.code(404).send();
    }
    reply.header("Cache-Control", "no-cache, must-revalidate");
    return reply.sendFile("index.html", { cacheControl: false });
  });

  manager.on("state", (status: ProcessStatus) => {
    events.publish({
      kind: "host.state.changed",
      payload: {
        state: status.state,
        compatible: status.compatible,
        writeEnabled: manager.canWrite,
      },
    });
  });
  manager.on("notification", (notification: RpcNotification) => {
    const mapped = mapCodexNotification(notification);
    if (mapped !== null) {
      events.publish(mapped);
    }
  });

  const handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => { socket.destroy(); });
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/api/v1/events") {
        socket.destroy();
        return;
      }
      if (!auth.authenticateWebSocket(
        request.headers.authorization,
        request.headers.cookie,
        request.headers["sec-websocket-protocol"],
        request.headers.origin,
      )) {
        socket.destroy();
        return;
      }
      webSockets.handleUpgrade(request, socket, head, (webSocket) => {
        webSockets.emit("connection", webSocket, request, url);
      });
    } catch {
      socket.destroy();
    }
  };
  app.server.on("upgrade", handleUpgrade);
  const lanListener = lanOrigin ? createLanListener(new URL(lanOrigin).hostname, config.port, app.routing, handleUpgrade, 5000, app.server) : undefined;

  webSockets.on("error", () => {});
  webSockets.on("connection", (socket: WebSocket, _request: IncomingMessage, url: URL) => {
    socket.on("error", () => {
      try { socket.terminate(); } catch { /* ignore termination failures */ }
    });
    const sendFrame = (payload: string) => {
      if (socket.readyState !== socket.OPEN) return;
      try {
        socket.send(payload);
      } catch {
        try { socket.terminate(); } catch { /* ignore termination failures */ }
      }
    };
    const liveSocket = socket as LiveWebSocket;
    liveSocket.heartbeatAlive = true;
    socket.on("pong", () => {
      liveSocket.heartbeatAlive = true;
    });
    const rawCursor = url.searchParams.get("cursor") ?? "0";
    const cursor = Number(rawCursor);
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      socket.close(1008, "Invalid cursor");
      return;
    }
    const clientInstance = url.searchParams.get("instance");
    const epochChanged = clientInstance !== null && clientInstance !== "" && clientInstance !== events.instanceId;
    sendFrame(JSON.stringify({
      protocol: "gateway.v1",
      kind: "hello",
      instanceId: events.instanceId,
      head: events.head,
    }));
    const replay = epochChanged ? { events: [], resyncRequired: true } : events.after(cursor);
    if (replay.resyncRequired) {
      sendFrame(JSON.stringify({
        protocol: "gateway.v1",
        kind: "resync.required",
        instanceId: events.instanceId,
        head: events.head,
        resyncRequired: true,
      }));
    } else if (cursor === 0) {
      for (const event of events.recentTerminalNotifications()) {
        sendFrame(JSON.stringify({ ...event, replayed: true }));
      }
    } else {
      for (const event of replay.events) {
        sendFrame(JSON.stringify({ ...event, replayed: true }));
      }
    }
    const listener = (event: unknown) => {
      sendFrame(JSON.stringify(event));
    };
    events.on("event", listener);
    socket.on("close", () => events.off("event", listener));
  });

  const runtime: GatewayRuntime = {
    app,
    manager,
    database,
    events,
    threadMedia,
    async start() {
      await app.listen({ host: config.host, port: config.port });
      lanListener?.start();
      try {
        await manager.start();
      } catch {
        // The process manager exposes a diagnostic state and performs bounded retries.
      }
      queuedSends.start();
      ensureAntigravityNotifications();
    },
    async close() {
      events.off("event", onGatewayEventForNotifications);
      stopAntigravityNotifications?.();
      stopAntigravityNotifications = undefined;
      stopDshNotifications();
      notifications.close();
      clearInterval(webSocketHeartbeat);
      for (const client of webSockets.clients) {
        try { client.close(1001, "Gateway shutting down"); } catch { /* ignore closing client */ }
      }
      webSockets.close();
      await queuedSends.stop();
      await manager.stop();
      await lanListener?.close();
      await app.close();
      database.close();
    },
  };
  return runtime;
}

function staticAssetPath(pathname: string): string | null {
  try {
    const assetPath = decodeURIComponent(pathname).replace(/^\/+/, "");
    if (assetPath === "") return "index.html";
    if (assetPath.includes("\\") || assetPath.split("/").some((segment) => segment === "." || segment === ".." || segment === "")) {
      return null;
    }
    return assetPath;
  } catch {
    return null;
  }
}

async function isStaticFile(root: string, assetPath: string): Promise<boolean> {
  try {
    return (await stat(join(root, assetPath))).isFile();
  } catch {
    return false;
  }
}

function mapError(input: unknown): {
  statusCode: number;
  code: string;
  message: string;
  retryable: boolean;
} {
  const error: Error & { statusCode?: number; code?: string } = input instanceof Error
    ? input as Error & { statusCode?: number; code?: string }
    : Object.assign(new Error("Unknown gateway error"), { code: "INTERNAL_ERROR" });
  if (error instanceof ZodError) {
    return { statusCode: 400, code: "INVALID_REQUEST", message: "Request validation failed", retryable: false };
  }
  if (error instanceof IdempotencyConflictError) {
    return { statusCode: 409, code: "COMMAND_ID_CONFLICT", message: error.message, retryable: false };
  }
  if (error instanceof IdempotencyUnknownError) {
    return { statusCode: 409, code: "COMMAND_OUTCOME_UNKNOWN", message: error.message, retryable: false };
  }
  if (error instanceof GatewayUnavailableError) {
    return { statusCode: 503, code: "CODEX_UNAVAILABLE", message: error.message, retryable: true };
  }
  if (error instanceof RpcTransportError) {
    const timeout = error.message.includes("timed out");
    return {
      statusCode: timeout ? 504 : 503,
      code: timeout ? "CODEX_TIMEOUT" : "CODEX_TRANSPORT_ERROR",
      message: timeout ? "Codex app-server did not respond in time" : "Codex app-server connection failed",
      retryable: true,
    };
  }
  if (error instanceof RpcError) {
    return {
      statusCode: error.rpcCode === -32_602 ? 400 : 502,
      code: "CODEX_RPC_ERROR",
      message: error.message.slice(0, 300),
      retryable: false,
    };
  }
  const statusCode = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode <= 599
    ? error.statusCode
    : 500;
  return {
    statusCode,
    code: error.code ?? "INTERNAL_ERROR",
    message: statusCode === 500 ? "Unexpected gateway error" : error.message.slice(0, 300),
    retryable: statusCode >= 500 && error.code !== "DESKTOP_PROTOCOL_INCOMPATIBLE" && error.code !== "ANTIGRAVITY_OUTCOME_UNKNOWN",
  };
}
