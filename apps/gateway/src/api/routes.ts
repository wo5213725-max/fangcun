import { stat } from "node:fs/promises";
import { readableSourceError } from "../files/thread-media-store.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ALL_THREAD_SOURCE_KINDS, type CodexAdapter, type NativeQueuedSubmission, type ThreadSourceKind } from "../adapter/codex-adapter.js";
import type { AppServerProcessManager } from "../app-server/process-manager.js";
import type { GatewayConfig } from "../config.js";
import type { AuthService } from "../auth.js";
import type { PendingController, PendingResolution } from "../pending/pending-controller.js";
import type { GatewayDatabase, QueuedSendRecord } from "../state/database.js";
import type { GatewayEnvelope } from "../types.js";
import type { ArtifactStore } from "../files/artifact-store.js";
import { rewriteAssistantMarkdownMedia } from "../files/assistant-markdown-media.js";
import { renderAntigravityMarkdown } from "../integrations/antigravity-media.js";
import type { QueuedSendDispatcher } from "../queued-send-dispatcher.js";
import type { ThreadMediaStore } from "../files/thread-media-store.js";
import type { OfficialQueuedFollowup, OfficialQueuedFollowupsStore } from "../official-queued-followups-store.js";
import type { ReasoningActivityTracker } from "../adapter/reasoning-activity.js";
import {
  artifactIdSchema,
  commandIdSchema,
  cursorSchema,
  desktopBootstrapCompleteSchema,
  interruptTurnSchema,
  emptyJsonSchema,
  forkThreadSchema,
  pairingCompleteSchema,
  parseLimit,
  pendingResolutionSchema,
  renameThreadSchema,
  startThreadSchema,
  startTurnSchema,
  steerTurnSchema,
  threadCommandSchema,
  threadIdSchema,
  threadMediaIdSchema,
} from "./schemas.js";

interface RouteDependencies {
  config: GatewayConfig;
  manager: AppServerProcessManager;
  adapter: CodexAdapter;
  database: GatewayDatabase;
  pending: PendingController;
  auth: AuthService;
  artifacts: ArtifactStore;
  threadMedia: ThreadMediaStore;
  queuedSends: QueuedSendDispatcher;
  officialQueuedFollowups: OfficialQueuedFollowupsStore;
  reasoningActivity: ReasoningActivityTracker;
}

export async function registerRoutes(app: FastifyInstance, dependencies: RouteDependencies): Promise<void> {
  const { config, manager, adapter, database, pending, auth, artifacts, threadMedia, queuedSends, officialQueuedFollowups, reasoningActivity } = dependencies;

  app.post("/api/v1/pairing/complete", async (request, reply) => {
    const body = pairingCompleteSchema.parse(request.body);
    const paired = auth.completePairing(body.code, body.deviceName);
    reply.header("Set-Cookie", auth.sessionCookie(paired.sessionToken, request.headers.origin!));
    return envelope(request, manager, { device: paired.device, csrfToken: paired.csrfToken });
  });

  app.get("/api/v1/host-info", async (request) => envelope(request, manager, auth.hostInfo(request)));

  app.post("/api/v1/admin/desktop/bootstrap", async (request) => {
    emptyJsonSchema.parse(request.body);
    return envelope(request, manager, auth.createDesktopBootstrapCode(request));
  });

  app.post("/api/v1/desktop/bootstrap/complete", async (request, reply) => {
    auth.assertDesktopBootstrapOrigin(request);
    const body = desktopBootstrapCompleteSchema.parse(request.body);
    const completed = auth.completeDesktopBootstrap(body.code, request.ip);
    reply.header("Set-Cookie", auth.desktopSessionCookie(completed.sessionToken));
    return envelope(request, manager, { csrfToken: completed.csrfToken });
  });

  app.post("/api/v1/admin/pairing", async (request) => {
    auth.requireHost(request);
    emptyJsonSchema.parse(request.body);
    return envelope(request, manager, auth.createPairingCode());
  });

  app.get("/api/v1/auth/csrf", async (request) => {
    return envelope(request, manager, auth.refreshDeviceCsrf(request));
  });

  app.post("/api/v1/auth/logout", async (request, reply) => {
    emptyJsonSchema.parse(request.body);
    auth.logout(request);
    reply.header("Set-Cookie", auth.clearSessionCookies());
    return envelope(request, manager, { loggedOut: true });
  });

  app.get("/api/v1/devices", async (request) => envelope(request, manager, auth.listDevices(request)));

  app.delete("/api/v1/devices/:deviceId", async (request) => {
    auth.requireHost(request);
    const deviceId = threadIdSchema.parse((request.params as Record<string, unknown>).deviceId);
    const body = threadCommandSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "devices.revoke", { deviceId }, async () => ({
      revoked: auth.revokeDevice(request, deviceId),
    }));
    return envelope(request, manager, result);
  });

  app.get("/api/v1/health", async (request) => envelope(request, manager, {
    state: manager.status.state,
    compatible: manager.status.compatible,
    writeEnabled: manager.canWrite,
    clientOrigins: config.clientOrigins,
  }));

  app.get("/api/v1/capabilities", async (request) => envelope(request, manager, {
    protocol: "gateway.v1",
    writeEnabled: manager.canWrite,
    allThreadSourceKinds: ALL_THREAD_SOURCE_KINDS,
    methods: [
      "threads.list",
      "projects.list",
      "threads.read",
      "threads.audit",
      "threads.start",
      "threads.rename",
      "threads.archive",
      "threads.unarchive",
      "turns.start",
      "turns.interrupt",
      "turns.queue.cancel",
      "pending.list",
      "pending.resolve",
      "models.list",
      "collaborationModes.list",
      "permissionProfiles.list",
      "artifacts.upload",
      "artifacts.download",
      "hostApps.list",
      "hostApps.start",
      "hostApps.stop",
    ],
  }));

  app.get("/api/v1/threads", async (request) => {
    const query = request.query as Record<string, unknown>;
    const archived = query.archived ?? "false";
    if (!new Set(["true", "false", "all"]).has(String(archived))) {
      throw httpError(400, "INVALID_ARCHIVED_FILTER", "archived must be true, false, or all");
    }
    if (String(archived) === "all") {
      const unsupported = Object.keys(query).filter((key) => key !== "archived");
      if (unsupported.length > 0) {
        throw httpError(400, "FILTER_NOT_SUPPORTED", "archived=all cannot be combined with pagination or filters");
      }
      const result = await adapter.listEveryThread();
      return envelope(request, manager, result);
    }
    const cursor = query.cursor === undefined ? undefined : cursorSchema.parse(query.cursor);
    const limit = parseLimit(query.limit, 100, 500);
    const searchTerm = query.searchTerm === undefined ? undefined : String(query.searchTerm).slice(0, 500);
    const sourceKinds = parseSourceKinds(query.sourceKinds);
    const result = await adapter.listThreads({
      archived: String(archived) === "true",
      limit,
      ...(cursor === undefined ? {} : { cursor }),
      ...(searchTerm === undefined ? {} : { searchTerm }),
      ...(sourceKinds === undefined ? {} : { sourceKinds }),
    });
    return envelope(request, manager, result);
  });

  app.get("/api/v1/projects", async (request) => {
    const query = request.query as Record<string, unknown>;
    const cursor = query.cursor === undefined ? undefined : cursorSchema.parse(query.cursor);
    const limit = parseLimit(query.limit, 100, 500);
    return envelope(request, manager, await adapter.listProjects({
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    }));
  });

  app.get("/api/v1/threads/inventory", async (request) => envelope(request, manager, await adapter.inventoryThreads()));

  app.get("/api/v1/threads/audit", async (request) => {
    const query = request.query as Record<string, unknown>;
    const deep = String(query.deep ?? "false");
    if (!new Set(["true", "false"]).has(deep)) {
      throw httpError(400, "INVALID_DEEP_FILTER", "deep must be true or false");
    }
    return envelope(request, manager, await adapter.auditThreads(deep === "true"));
  });

  app.get("/api/v1/threads/:threadId", async (request) => {
    const threadId = getThreadId(request);
    const query = request.query as Record<string, unknown>;
    const view = String(query.view ?? "full");
    if (!new Set(["metadata", "full"]).has(view)) {
      throw httpError(400, "INVALID_VIEW", "view must be metadata or full");
    }
    const cursor = query.cursor === undefined ? undefined : cursorSchema.parse(query.cursor);
    if (view === "full") {
      const [page, nativeQueued, officialQueued] = await Promise.all([
        adapter.readThreadFull(threadId, cursor),
        adapter.listQueuedTurns(threadId),
        officialQueuedFollowups.list(threadId),
      ]);
      bindRecoveredTurnAttachments(database, threadId, page.relayAttachmentBindings);
      const persistedAttachments = database.listArtifactUsages(threadId);
      const persistedPaths = new Set(persistedAttachments.map((attachment) => attachment.hostPath));
      const historicalRegistrations = await threadMedia.register(
        threadId,
        page.localMedia.filter((candidate) => !persistedPaths.has(candidate.path)),
      );
      const rewritten = rewriteAssistantMarkdownMedia(page.turns, page.items, historicalRegistrations);
      const historicalAttachments = historicalRegistrations
        .filter((registration) => registration.candidate.itemId === undefined)
        .map((registration) => registration.media);
      return envelope(request, manager, {
        ownership: database.ownershipFor(threadId),
        result: { thread: page.thread, turns: rewritten.turns, items: rewritten.items },
        attachments: [...persistedAttachments.map(publicThreadAttachment), ...historicalAttachments],
        queuedSends: mergeQueuedSends(
          [
            ...database.listQueuedSends(threadId),
            ...database.listUncertainQueuedSends(threadId),
          ].map(publicQueuedSend),
          nativeQueued.map((queued) => publicNativeQueuedSend(queued, database)),
          officialQueued.map(publicOfficialQueuedSend),
        ),
        activeTurnId: page.activeTurnId,
        executionSettings: page.executionSettings,
        contextUsage: page.contextUsage,
        liveReasoning: reasoningActivity.get(threadId),
        serverTimeMs: Date.now(),
        nextCursor: page.nextCursor,
      });
    }
    return envelope(request, manager, {
      ownership: database.ownershipFor(threadId),
      result: await adapter.readThread(threadId),
      attachments: [],
    });
  });

  app.get("/api/v1/threads/:threadId/turns", async (request) => {
    const threadId = getThreadId(request);
    const query = request.query as Record<string, unknown>;
    const cursor = query.cursor === undefined ? undefined : cursorSchema.parse(query.cursor);
    const result = await adapter.listTurns(threadId, cursor, parseLimit(query.limit, 100, 500));
    return envelope(request, manager, result);
  });

  app.get("/api/v1/threads/:threadId/questions/:itemId", async (request) => {
    const threadId = getThreadId(request);
    const itemId = threadIdSchema.parse((request.params as Record<string, unknown>).itemId);
    return envelope(request, manager, await pending.listHistoricalQuestions(threadId, itemId));
  });

  app.get("/api/v1/threads/:threadId/items", async (request) => {
    const threadId = getThreadId(request);
    const query = request.query as Record<string, unknown>;
    const cursor = query.cursor === undefined ? undefined : cursorSchema.parse(query.cursor);
    const turnId = query.turnId === undefined ? undefined : threadIdSchema.parse(query.turnId);
    const result = await adapter.listItems(threadId, cursor, parseLimit(query.limit, 200, 1_000), turnId);
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads", async (request) => {
    ensureWritable(manager);
    const body = startThreadSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "threads.start", body, () => adapter.startThread(body));
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/resume", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = threadCommandSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "threads.resume", { threadId }, () => adapter.resumeThread(threadId));
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/fork", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = forkThreadSchema.parse(request.body);
    const input = { threadId, ...(body.lastTurnId === undefined ? {} : { lastTurnId: body.lastTurnId }) };
    const result = await dedupe(database, auth, request, body.commandId, "threads.fork", input, () => adapter.forkThread(threadId, body.lastTurnId));
    return envelope(request, manager, result);
  });

  app.patch("/api/v1/threads/:threadId", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = renameThreadSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "threads.rename", { threadId, name: body.name }, () => adapter.setThreadName(threadId, body.name));
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/archive", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = threadCommandSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "threads.archive", { threadId }, () => adapter.archiveThread(threadId));
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/unarchive", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = threadCommandSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "threads.unarchive", { threadId }, () => adapter.unarchiveThread(threadId));
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/turns", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = startTurnSchema.parse(request.body);
    const resolvedAttachments = await resolveTurnAttachments(artifacts, body.attachments ?? []);
    const result = await dedupe(
      database,
      auth,
      request,
      body.commandId,
      "turns.start",
      { threadId, ...body },
      () => adapter.startTurn(threadId, { ...body, attachments: resolvedAttachments }),
    );
    return envelope(request, manager, result);
  });

  app.post("/api/v1/uploads", async (request) => {
    const commandId = commandIdSchema.parse(request.headers["x-command-id"]);
    database.assertCommandAcceptingNewUpload?.(auth.context(request).deviceKey, commandId);
    const part = await request.file();
    if (part === undefined) {
      throw httpError(400, "FILE_REQUIRED", "A single file field is required");
    }
    const staged = await artifacts.stage(part);
    try {
      const result = await dedupe(
        database,
        auth,
        request,
        commandId,
        "artifacts.upload",
        {
          displayName: staged.displayName,
          mimeType: staged.mimeType,
          sizeBytes: staged.sizeBytes,
          sha256: staged.sha256,
        },
        async () => publicArtifact(await artifacts.commit(staged)),
      );
      return envelope(request, manager, result);
    } finally {
      await artifacts.discard(staged);
    }
  });

  app.get("/api/v1/artifacts/:artifactId", async (request, reply) => {
    const artifactId = artifactIdSchema.parse((request.params as Record<string, unknown>).artifactId);
    const record = await artifacts.get(artifactId);
    reply.header("Content-Type", record.mimeType);
    const query = request.query as Record<string, unknown>;
    const disposition = query.disposition === undefined ? "attachment" : String(query.disposition);
    if (!new Set(["attachment", "inline"]).has(disposition)) {
      throw httpError(400, "INVALID_DISPOSITION", "disposition must be attachment or inline");
    }
    reply.header("Content-Disposition", `${disposition}; filename*=UTF-8''${encodeURIComponent(record.displayName)}`);
    return sendFileRange(request, reply, record.sizeBytes, (range) => artifacts.openStream(record, range));
  });

  app.get("/api/v1/threads/:threadId/media/:mediaId", async (request, reply) => {
    const threadId = getThreadId(request);
    const mediaId = threadMediaIdSchema.parse((request.params as Record<string, unknown>).mediaId);
    const record = await threadMedia.get(threadId, mediaId);
    const query = request.query as Record<string, unknown>;
    const disposition = query.disposition === undefined ? (record.kind === "image" ? "inline" : "attachment") : String(query.disposition);
    if (disposition !== "inline" && disposition !== "attachment") throw httpError(400, "INVALID_DISPOSITION", "disposition must be attachment or inline");
    if (query.render === "markdown") {
      if (!/\.(?:md|markdown|mdown)$/iu.test(record.displayName) || disposition !== "inline") throw httpError(400, "INVALID_PREVIEW", "This file does not support a Markdown preview");
      if (record.sizeBytes > 5 * 1024 * 1024) throw httpError(413, "DOCUMENT_TOO_LARGE", "文档过大，请下载原文件查看。");
      const preview = await renderAntigravityMarkdown(record, threadMedia);
      reply.header("Content-Type", "text/markdown; charset=utf-8");
      reply.header("Content-Length", String(preview.byteLength));
      return reply.send(preview);
    }
    if (record.mimeType === "text/html" && query.export === "portable" && record.sizeBytes <= 64 * 1024 * 1024) {
      // Match configured client origins, never an arbitrary Host/forwarded header.
      const resourceOrigin = [...config.allowedOrigins].find((origin) => new URL(origin).host === request.headers.host);
      const portable = await threadMedia.renderPortableHtml(record, resourceOrigin, auth.context(request).deviceKey);
      reply.header("Content-Type", "text/html; charset=utf-8");
      reply.header("Content-Length", String(portable.byteLength));
      reply.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(record.displayName)}`);
      return reply.send(portable);
    }
    reply.header("Content-Type", record.mimeType);
    reply.header("Content-Disposition", `${disposition}; filename*=UTF-8''${encodeURIComponent(record.displayName)}`);
    return sendFileRange(request, reply, record.sizeBytes, range => threadMedia.openStream(record, range));
  });

  app.get("/api/v1/preview-resources/:threadId/:mediaId", async (request, reply) => {
    const threadId = getThreadId(request);
    const mediaId = threadMediaIdSchema.parse((request.params as Record<string, unknown>).mediaId);
    const access = String((request.query as Record<string, unknown>).access ?? "");
    const viewer = String((request.query as Record<string, unknown>).viewer ?? "");
    const record = await threadMedia.getPreviewResource(threadId, mediaId, access, viewer);
    if (viewer !== "host-control-token" && !database.listDevices().some((device) => device.id === viewer && device.revokedAt === null)) {
      throw httpError(404, "THREAD_MEDIA_NOT_FOUND", "Thread media was not found");
    }
    reply.header("Content-Type", record.mimeType);
    reply.header("Content-Length", String(record.sizeBytes));
    reply.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(record.displayName)}`);
    reply.header("Cache-Control", "private, no-store");
    return sendFileRange(request, reply, record.sizeBytes, range => threadMedia.openStream(record, range));
  });

  app.get("/api/v1/threads/:threadId/media/:mediaId/status", async request => {
    const id = threadMediaIdSchema.parse((request.params as Record<string,unknown>).mediaId);
    return {data:await threadMedia.status(getThreadId(request),id)};
  });
  app.get("/api/v1/artifacts/:artifactId/status", async request => {
    try {
      const record = await artifacts.get(artifactIdSchema.parse((request.params as Record<string,unknown>).artifactId));
      const info = await stat(record.hostPath);
      return {data:{status:"ready",mimeType:record.mimeType,sizeBytes:info.size,version:`${info.mtime.toISOString()}-${info.size}`}};
    } catch(error) {
      const source = readableSourceError(error) as Error & {code?:string};
      return {data:{status:source.code === "SOURCE_FILE_MISSING" ? "missing" : source.code === "SOURCE_ACCESS_DENIED" ? "unreadable" : "unavailable",message:source.message,version:null}};
    }
  });

  app.get("/api/v1/view-resources/:threadId/:mediaId", async (request,reply) => {
    const id = threadMediaIdSchema.parse((request.params as Record<string,unknown>).mediaId);
    const query = request.query as Record<string,unknown>;
    const viewer = String(query.viewer ?? ""), kind = String(query.kind ?? "");
    if (viewer !== "host-control-token" && !database.listDevices().some(device => device.id === viewer && device.revokedAt === null)) throw httpError(404,"VIEW_ACCESS_EXPIRED","查看已失效，请重新打开文档。");
    const record = await threadMedia.getViewResource(getThreadId(request),id,String(query.access ?? ""),viewer,kind);
    reply.header("Access-Control-Allow-Origin","*"); // Opaque sandbox; signed, exact-resource grants only, no cookies.
    reply.header("Content-Type",record.mimeType);
    reply.header("Cache-Control","private, no-store");
    if(kind === "style" || kind === "script") {
      const bytes = await threadMedia.renderViewText(record,kind,viewOrigin(config,request),viewer);
      return reply.send(bytes);
    }
    return sendFileRange(request,reply,record.sizeBytes,range=>threadMedia.openStream(record,range));
  });

  app.get("/api/v1/artifacts/:artifactId/preview", async (request,reply) => {
    const id = artifactIdSchema.parse((request.params as Record<string,unknown>).artifactId);
    const record = await artifacts.get(id);
    if(!/\.html?$/i.test(record.displayName)) throw httpError(415,"FILE_PREVIEW_UNSUPPORTED","Only HTML files use this preview endpoint");
    const origin = viewOrigin(config,request);
    const html = await threadMedia.renderOnlineHtml({...record,threadId:record.threadId ?? `artifact-${id}`,turnId:"upload",kind:"file",url:`/api/v1/artifacts/${id}`,mimeType:"text/html"},origin,auth.context(request).deviceKey,false);
    reply.header("Content-Type","text/html; charset=utf-8");reply.header("Content-Security-Policy",htmlViewPolicy(origin));
    return reply.send(html);
  });

  app.get("/api/v1/threads/:threadId/media/:mediaId/preview", async (request,reply) => {
    const id = threadMediaIdSchema.parse((request.params as Record<string,unknown>).mediaId);
    const record = await threadMedia.get(getThreadId(request),id);
    if(record.mimeType !== "text/html") throw httpError(415,"FILE_PREVIEW_UNSUPPORTED","此文件不是 HTML。");
    const origin = viewOrigin(config,request);
    const { html, hasLocalDependencies } = await threadMedia.renderOnlineHtmlWithMeta(record,origin,auth.context(request).deviceKey);
    reply.header("Content-Type","text/html; charset=utf-8");reply.header("Content-Security-Policy",htmlViewPolicy(origin, hasLocalDependencies));
    reply.header("Content-Disposition",`inline; filename*=UTF-8''${encodeURIComponent(record.displayName)}`);
    return reply.send(html);
  });

  app.post("/api/v1/threads/:threadId/steer", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = steerTurnSchema.parse(request.body);
    const resolvedAttachments = await resolveTurnAttachments(artifacts, body.attachments ?? []);
    const result = await dedupe(
      database,
      auth,
      request,
      body.commandId,
      "turns.steer",
      { threadId, ...body },
      () => adapter.startTurn(threadId, { text: body.text, attachments: resolvedAttachments }),
    );
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/interrupt", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const body = interruptTurnSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "turns.interrupt", { threadId, ...body }, async () => {
      await adapter.interruptTurn(threadId, body.turnId);
      await waitForTurnToStop(adapter, threadId, body.turnId);
      queuedSends.wake();
      return { stopped: true };
    });
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/queue/:queueId/cancel", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const queueId = threadIdSchema.parse((request.params as Record<string, unknown>).queueId);
    const body = threadCommandSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "turns.queue.cancel", { threadId, queueId }, async () => ({
      cancelled: await queuedSends.cancel(threadId, queueId),
      queueId,
    }));
    return envelope(request, manager, result);
  });

  app.post("/api/v1/threads/:threadId/queue/:queueId/prioritize", async (request) => {
    ensureWritable(manager);
    const threadId = getThreadId(request);
    const queueId = threadIdSchema.parse((request.params as Record<string, unknown>).queueId);
    const body = threadCommandSchema.parse(request.body);
    const result = await dedupe(database, auth, request, body.commandId, "turns.queue.prioritize", { threadId, queueId }, async () => ({
      prioritized: queuedSends.prioritize(threadId, queueId),
      queueId,
    }));
    return envelope(request, manager, result);
  });

  app.get("/api/v1/pending", async (request) => {
    const query = request.query as Record<string, unknown>;
    const threadId = query.threadId === undefined ? undefined : threadIdSchema.parse(query.threadId);
    const unsupported = Object.keys(query).filter((key) => key !== "threadId");
    if (unsupported.length > 0) {
      throw httpError(400, "INVALID_PENDING_FILTER", "pending only accepts the optional threadId filter");
    }
    return envelope(request, manager, await pending.list(threadId));
  });

  app.post("/api/v1/pending/:requestId/resolve", async (request) => {
    ensureWritable(manager);
    const requestId = threadIdSchema.parse((request.params as Record<string, unknown>).requestId);
    const body = pendingResolutionSchema.parse(request.body);
    const resolution = withoutCommandId(body) as PendingResolution;
    const result = await dedupe(database, auth, request, body.commandId, "pending.resolve", { requestId, resolution }, async () => {
      await pending.resolve(requestId, resolution);
      return { resolved: true };
    });
    return envelope(request, manager, result);
  });

  app.get("/api/v1/models", async (request) => {
    const query = request.query as Record<string, unknown>;
    const cursor = query.cursor === undefined ? undefined : cursorSchema.parse(query.cursor);
    return envelope(request, manager, await adapter.listModels(cursor));
  });

  app.get("/api/v1/usage", async (request) => envelope(request, manager, await adapter.readAccountUsage()));

  app.get("/api/v1/collaboration-modes", async (request) => envelope(request, manager, await adapter.listCollaborationModes()));

  app.get("/api/v1/permission-profiles", async (request) => {
    const query = request.query as Record<string, unknown>;
    const cursor = query.cursor === undefined ? undefined : cursorSchema.parse(query.cursor);
    return envelope(request, manager, await adapter.listPermissionProfiles(cursor));
  });
}

type SubmittedTurnAttachment = { artifactId: string; kind: "image" | "file" };

async function resolveTurnAttachments(
  artifacts: ArtifactStore,
  attachments: SubmittedTurnAttachment[],
): Promise<Array<{ artifactId: string; kind: "image" | "file"; name: string; path: string }>> {
  return Promise.all(attachments.map(async (attachment) => {
    const record = await artifacts.get(attachment.artifactId);
    if (attachment.kind === "image" && !record.mimeType.startsWith("image/")) {
      throw httpError(400, "ARTIFACT_KIND_MISMATCH", `${record.displayName} is not an image`);
    }
    return {
      artifactId: attachment.artifactId,
      kind: attachment.kind,
      name: record.displayName,
      path: record.hostPath,
    };
  }));
}

function bindTurnAttachments(
  database: GatewayDatabase,
  attachments: SubmittedTurnAttachment[],
  threadId: string,
  turnId: string,
): void {
  database.bindArtifactUsages(attachments.map((attachment) => ({
    artifactId: attachment.artifactId,
    threadId,
    turnId,
    kind: attachment.kind,
  }))); 
}

function bindRecoveredTurnAttachments(
  database: GatewayDatabase,
  threadId: string,
  bindings: Array<{ turnId: string; attachments: SubmittedTurnAttachment[] }>,
): void {
  for (const binding of bindings) {
    const attachments = binding.attachments.filter((attachment) => {
      const artifact = database.getArtifact(attachment.artifactId);
      return artifact !== null && (attachment.kind !== "image" || artifact.mimeType.startsWith("image/"));
    });
    if (attachments.length > 0) bindTurnAttachments(database, attachments, threadId, binding.turnId);
  }
}

function isActiveWriterError(error: unknown): boolean {
  return error instanceof Error && /already has an active writer/iu.test(error.message);
}

function isThreadNotFoundError(error: unknown): boolean {
  return error instanceof Error && /thread not found/iu.test(error.message);
}

interface PublicQueuedSend {
  id: string;
  text: string;
  attachments: Array<{ artifactId: string; kind: "image" | "file" }>;
  createdAt: string;
  source: "relay" | "native" | "official-desktop";
  readOnly: boolean;
  status?: "unknown";
}

function publicQueuedSend(record: {
  id: string;
  text: string;
  attachments: Array<{ artifactId: string; kind: "image" | "file" }>;
  createdAt: string;
  status?: "queued" | "delivering" | "delivered" | "unknown";
}): PublicQueuedSend {
  return {
    id: record.id,
    text: record.text,
    attachments: record.attachments.map(({ artifactId, kind }) => ({ artifactId, kind })),
    createdAt: record.createdAt,
    source: "relay",
    readOnly: record.status === "unknown",
    ...(record.status === "unknown" ? { status: "unknown" as const } : {}),
  };
}

function publicNativeQueuedSend(
  record: NativeQueuedSubmission,
  database: GatewayDatabase,
): PublicQueuedSend {
  const artifactsByPath = new Map(database.listArtifacts().map((artifact) => [artifact.hostPath, artifact]));
  const text = record.input
    .filter((input) => input.type === "text" && typeof input.text === "string")
    .map((input) => String(input.text))
    .join("\n");
  const attachments = record.input.flatMap((input) => {
    const path = typeof input.path === "string" ? input.path : null;
    const artifact = path === null ? undefined : artifactsByPath.get(path);
    if (artifact === undefined) return [];
    return [{ artifactId: artifact.id, kind: input.type === "localImage" ? "image" as const : "file" as const }];
  });
  return {
    id: record.clientUserMessageId,
    text,
    attachments,
    createdAt: new Date().toISOString(),
    source: "native",
    readOnly: false,
  };
}

function publicOfficialQueuedSend(record: OfficialQueuedFollowup): PublicQueuedSend {
  return {
    ...record,
    attachments: [],
  };
}

function mergeQueuedSends(
  local: PublicQueuedSend[],
  native: PublicQueuedSend[],
  official: PublicQueuedSend[],
): PublicQueuedSend[] {
  const merged = new Map<string, PublicQueuedSend>();
  for (const queued of [...native, ...local, ...official]) merged.set(queued.id, queued);
  return [...merged.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

function enqueueRelaySend(
  database: GatewayDatabase,
  dispatcher: QueuedSendDispatcher,
  input: {
    id: string;
    threadId: string;
    text: string;
    submittedAttachments: SubmittedTurnAttachment[];
    resolvedAttachments: Array<{ kind: "image" | "file"; name: string; path: string }>;
    options: QueuedSendRecord["options"];
    priority?: "normal" | "front";
  },
): { queued: true; queueId: string; threadId: string; createdAt: string } {
  const record = database.enqueueQueuedSend({
    id: input.id,
    threadId: input.threadId,
    text: input.text,
    attachments: input.resolvedAttachments.map((resolved, index) => ({
      artifactId: input.submittedAttachments[index]!.artifactId,
      kind: resolved.kind,
      name: resolved.name,
      path: resolved.path,
    })),
    options: input.options,
    ...(input.priority ? { priority: input.priority } : {}),
  });
  dispatcher.wake();
  return {
    queued: true,
    queueId: record.id,
    threadId: record.threadId,
    createdAt: record.createdAt,
  };
}

function turnOptions(value: {
  model?: string | undefined;
  effort?: string | undefined;
  personality?: "none" | "friendly" | "pragmatic" | undefined;
  serviceTierForTurn?: string | undefined;
}): QueuedSendRecord["options"] {
  return {
    ...(value.model === undefined ? {} : { model: value.model }),
    ...(value.effort === undefined ? {} : { effort: value.effort }),
    ...(value.personality === undefined ? {} : { personality: value.personality }),
    ...(value.serviceTierForTurn === undefined ? {} : { serviceTierForTurn: value.serviceTierForTurn }),
  };
}

async function waitForTurnToStop(adapter: CodexAdapter, threadId: string, turnId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  do {
    if (await adapter.isTurnStopped(threadId, turnId)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  const error = httpError(409, "STOP_NOT_CONFIRMED", "Codex did not confirm that the active turn stopped");
  Object.assign(error, { preDispatch: true });
  throw error;
}

function publicArtifact(record: {
  id: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
}): {
  id: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
} {
  return {
    id: record.id,
    displayName: record.displayName,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}

function publicThreadAttachment(record: {
  id: string;
  turnId: string;
  kind: "image" | "file";
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
}): {
  id: string;
  turnId: string;
  kind: "image" | "file";
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
} {
  return {
    id: record.id,
    turnId: record.turnId,
    kind: record.kind,
    displayName: record.displayName,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}

function envelope<T>(request: FastifyRequest, manager: AppServerProcessManager, data: T): GatewayEnvelope<T> {
  return {
    data,
    meta: {
      gatewayVersion: "0.1.0",
      codexVersion: manager.status.codexVersion,
      requestId: request.id,
    },
  };
}

function ensureWritable(manager: AppServerProcessManager): void {
  if (!manager.canWrite) {
    const error = httpError(503, "WRITE_DISABLED", "Write operations are disabled until a tested Codex app-server is ready");
    Object.assign(error, { preDispatch: true });
    throw error;
  }
}

function getThreadId(request: FastifyRequest): string {
  return threadIdSchema.parse((request.params as Record<string, unknown>).threadId);
}

function parseSourceKinds(raw: unknown): ThreadSourceKind[] | undefined {
  if (raw === undefined) return undefined;
  const parts = (Array.isArray(raw) ? raw.flatMap((value) => String(value).split(",")) : String(raw).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.some((item) => !ALL_THREAD_SOURCE_KINDS.includes(item as ThreadSourceKind))) {
    throw httpError(400, "INVALID_SOURCE_KINDS", "sourceKinds contains an unsupported or empty value");
  }
  return [...new Set(parts)] as ThreadSourceKind[];
}

async function dedupe<T>(
  database: GatewayDatabase,
  auth: AuthService,
  request: FastifyRequest,
  commandId: string,
  operation: string,
  payload: unknown,
  execute: () => Promise<T>,
): Promise<T> {
  return database.deduplicate(auth.context(request).deviceKey, commandId, operation, payload, execute);
}

function withoutCommandId<T extends { commandId: string }>(value: T): Omit<T, "commandId"> {
  const { commandId: _commandId, ...rest } = value;
  return rest;
}

function httpError(statusCode: number, code: string, message: string): Error {
  const error = new Error(message);
  Object.assign(error, { statusCode, code });
  return error;
}


function nestedString(value: unknown, parent: string, key: string): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const nested = (value as Record<string, unknown>)[parent];
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) return null;
  const result = (nested as Record<string, unknown>)[key];
  return typeof result === "string" && result !== "" ? result : null;
}

export async function noContent(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await reply.code(204).send();
}

function viewOrigin(config:GatewayConfig,request:FastifyRequest):string {
  const origin=[...config.allowedOrigins].find(value=>new URL(value).host===request.headers.host);
  if(!origin) throw httpError(400,"INVALID_VIEW_ORIGIN","查看地址尚未配置，请从已连接的 Relay 入口打开。");
  return origin;
}
function htmlViewPolicy(origin:string, strictLocalOnly = false):string {
  const resources = `${origin}/api/v1/view-resources/`;
  const external = strictLocalOnly ? "" : " https:";
  return `default-src 'none'; script-src 'unsafe-inline' ${resources}${external}; style-src 'unsafe-inline' ${resources}${external}; img-src ${resources}${external} data: blob:; font-src ${resources}${external} data:; media-src ${resources}${external} data: blob:; connect-src ${resources}; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`;
}
async function sendFileRange(request:FastifyRequest,reply:FastifyReply,size:number,stream:(range?:{start:number;end:number})=>Promise<NodeJS.ReadableStream>) {
  reply.header("Accept-Ranges","bytes");
  const value=request.headers.range;
  if(!value){reply.header("Content-Length",String(size));return reply.send(await stream());}
  const match=/^bytes=(\d*)-(\d*)$/.exec(value);
  if(!match || (!match[1]&&!match[2]) || size===0){reply.header("Content-Range",`bytes */${size}`);return reply.code(416).send();}
  const start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
  const end=match[1]&&match[2]?Math.min(Number(match[2]),size-1):size-1;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start> end||start>=size){reply.header("Content-Range",`bytes */${size}`);return reply.code(416).send();}
  reply.code(206).header("Content-Range",`bytes ${start}-${end}/${size}`).header("Content-Length",String(end-start+1));
  return reply.send(await stream({start,end}));
}
