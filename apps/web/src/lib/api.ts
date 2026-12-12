import type {
  Artifact,
  AccountUsageSnapshot,
  GatewayEnvelope,
  GatewayErrorBody,
  Health,
  HostAppId,
  HostAppStatus,
  PairingResult,
  PendingRequest,
  PendingResolution,
  ProjectPageData,
  ThreadFullData,
  ThreadPageData,
} from "./contracts";

const CSRF_STORAGE_KEY = "fangcun.csrf.v1";
export const HEALTH_REQUEST_TIMEOUT_MS = 5_000;
export const READ_REQUEST_TIMEOUT_MS = 15_000;
export const WRITE_REQUEST_TIMEOUT_MS = 50_000;
let fallbackCommandIdSequence = 0;

export function hasGatewayCapability(capabilities: unknown, method: string): boolean {
  if (typeof capabilities !== "object" || capabilities === null || Array.isArray(capabilities)) return false;
  const methods = (capabilities as Record<string, unknown>).methods;
  return Array.isArray(methods) && methods.includes(method);
}

function formatUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function randomValuesUuid(randomValues: (values: Uint8Array) => Uint8Array): string {
  const bytes = randomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuid(bytes);
}

function fallbackUuid(): string {
  const bytes = new Uint8Array(16);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }

  const timestamp = Date.now();
  for (let index = 0; index < 6; index += 1) {
    bytes[index] = Math.floor(timestamp / 2 ** ((5 - index) * 8)) & 0xff;
  }
  fallbackCommandIdSequence = (fallbackCommandIdSequence + 1) >>> 0;
  bytes[10] ^= fallbackCommandIdSequence >>> 24;
  bytes[11] ^= fallbackCommandIdSequence >>> 16;
  bytes[12] ^= fallbackCommandIdSequence >>> 8;
  bytes[13] ^= fallbackCommandIdSequence;

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuid(bytes);
}

export class GatewayApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly retryable: boolean;

  constructor(status: number, body?: GatewayErrorBody) {
    super(body?.error.message ?? `Gateway request failed (${status})`);
    this.name = "GatewayApiError";
    this.status = status;
    this.code = body?.error.code ?? "HTTP_ERROR";
    this.requestId = body?.error.requestId ?? null;
    this.retryable = body?.error.retryable ?? status >= 500;
  }
}

export function commandId(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === "function") return webCrypto.randomUUID();
  if (typeof webCrypto?.getRandomValues === "function") {
    return randomValuesUuid((bytes) => webCrypto.getRandomValues(bytes));
  }
  return fallbackUuid();
}

export function csrfToken(): string | null {
  return localStorage.getItem(CSRF_STORAGE_KEY);
}

export function storeCsrfToken(token: string): void {
  localStorage.setItem(CSRF_STORAGE_KEY, token);
}

export function clearDeviceSession(): void {
  localStorage.removeItem(CSRF_STORAGE_KEY);
}

export function startThreadRequestBody(operationId: string, projectId?: string | null, initialPrompt?: string, model?: string, effort?: string): Record<string, string> {
  return {
    commandId: operationId,
    ...(projectId === undefined || projectId === null ? {} : { projectId }),
    ...(initialPrompt === undefined || initialPrompt.trim() === "" ? {} : { initialPrompt: initialPrompt.trim() }),
    ...(model === undefined || model.trim() === "" ? {} : { model: model.trim() }),
    ...(effort === undefined || effort.trim() === "" ? {} : { effort: effort.trim() }),
  };
}

function isAbortOrTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function readGatewayResponseBody<T>(response: Pick<Response, "json">, signal: AbortSignal | undefined): Promise<GatewayEnvelope<T> | GatewayErrorBody | undefined> {
  try {
    return await awaitWithSignal(response.json(), signal) as GatewayEnvelope<T> | GatewayErrorBody;
  } catch (error) {
    if (isAbortOrTimeout(error)) throw error;
    return undefined;
  }
}

let inFlightCsrfRefresh: Promise<string | null> | null = null;

/**
 * Re-syncs the device CSRF token from the same-origin Gateway when the
 * HttpOnly session cookie is still valid but localStorage lost its copy
 * (e.g. after a transient 401 from another service or storage eviction).
 */
export async function refreshCsrfToken(): Promise<string | null> {
  if (inFlightCsrfRefresh !== null) return inFlightCsrfRefresh;
  inFlightCsrfRefresh = (async () => {
    try {
      const response = await fetch("/api/v1/auth/csrf", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body = await response.json() as GatewayEnvelope<{ csrfToken?: string }> | undefined;
      const token = body?.data?.csrfToken;
      if (typeof token === "string" && token.length > 0) {
        storeCsrfToken(token);
        return token;
      }
      return null;
    } catch {
      return null;
    } finally {
      inFlightCsrfRefresh = null;
    }
  })();
  return inFlightCsrfRefresh;
}

export async function request<T>(path: string, init: RequestInit = {}, allowCsrfRetry = true): Promise<T> {
  const headers = new Headers(init.headers);
  const stateChanging = init.method !== undefined && !["GET", "HEAD"].includes(init.method.toUpperCase());
  const isUpload = init.body instanceof FormData;
  const externalSignal = init.signal;
  const signal = externalSignal ?? (isUpload ? undefined : AbortSignal.timeout(stateChanging ? WRITE_REQUEST_TIMEOUT_MS : READ_REQUEST_TIMEOUT_MS));
  const needsDeviceCsrf = stateChanging && path !== "/pairing/complete" && path !== "/desktop/bootstrap/complete";
  if (stateChanging) {
    const csrf = csrfToken();
    if (csrf !== null) headers.set("X-CSRF-Token", csrf);
    if (init.body !== undefined && !isUpload) headers.set("Content-Type", "application/json");
  }
  let response: Response;
  let body: GatewayEnvelope<T> | GatewayErrorBody | undefined;
  try {
    response = await fetch(`/api/v1${path}`, {
      ...init,
      headers,
      signal,
      credentials: "include",
    });
    body = await readGatewayResponseBody<T>(response, signal);
  } catch (error) {
    if (stateChanging && !externalSignal && isAbortOrTimeout(error)) {
      throw new GatewayApiError(504, {
        error: {
          code: path.startsWith("/antigravity/") ? "ANTIGRAVITY_OUTCOME_UNKNOWN" : "COMMAND_OUTCOME_UNKNOWN",
          message: "请求超时，发送结果尚未确认，请刷新检查会话后再决定是否重试。",
          requestId: "",
          retryable: false,
        },
      });
    }
    throw error;
  }
  if (!response.ok) {
    const errorCode = body && "error" in body ? body.error.code : undefined;
    if (response.status === 403 && errorCode === "CSRF_DENIED" && needsDeviceCsrf && allowCsrfRetry) {
      const refreshed = await refreshCsrfToken();
      if (refreshed !== null) {
        return request<T>(path, init, false);
      }
    }
    if (
      (response.status === 401 && errorCode === "AUTH_REQUIRED" && path !== "/pairing/complete")
      || (response.status === 403 && errorCode === "CSRF_DENIED")
    ) {
      clearDeviceSession();
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("fangcun-auth-lost"));
    }
    throw new GatewayApiError(response.status, body as GatewayErrorBody | undefined);
  }
  if (body === undefined || !("data" in body)) {
    throw new GatewayApiError(502, {
      error: {
        code: "INVALID_GATEWAY_RESPONSE",
        message: "网关返回了非预期的响应格式。",
        requestId: "",
        retryable: true,
      },
    });
  }
  return (body as GatewayEnvelope<T>).data;
}

export const gatewayApi = {
  antigravity: () => request<{ url: string | null }>("/integrations/antigravity"),
  hostApps: () => request<{ apps: HostAppStatus[] }>("/host-apps"),
  startHostApp: (appId: HostAppId) => request<{ app: HostAppStatus }>(`/host-apps/${encodeURIComponent(appId)}/start`, {
    method: "POST",
    body: "{}",
  }),
  stopHostApp: (appId: HostAppId) => request<{ app: HostAppStatus }>(`/host-apps/${encodeURIComponent(appId)}/stop`, {
    method: "POST",
    body: "{}",
  }),
  health: () => request<Health>("/health", { signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS) }),
  capabilities: () => request<Record<string, unknown>>("/capabilities"),
  threads: (archived: boolean, searchTerm = "", cursor?: string | null) => {
    const query = new URLSearchParams({ archived: archived ? "true" : "false", limit: "100" });
    if (searchTerm.trim() !== "") query.set("searchTerm", searchTerm.trim());
    if (cursor) query.set("cursor", cursor);
    return request<ThreadPageData>(`/threads?${query.toString()}`);
  },
  projects: (cursor?: string | null) => {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    return request<ProjectPageData>(`/projects?${query.toString()}`);
  },
  allProjects: async () => {
    const projects: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const page = await gatewayApi.projects(cursor);
      projects.push(...page.data);
      const next = page.nextCursor ?? null;
      if (next === null) return projects;
      if (seenCursors.has(next)) throw new Error("项目列表分页游标重复");
      seenCursors.add(next);
      cursor = next;
    }
  },
  thread: (threadId: string, cursor?: string | null) => {
    const query = new URLSearchParams({ view: "full" });
    if (cursor) query.set("cursor", cursor);
    return request<ThreadFullData>(`/threads/${encodeURIComponent(threadId)}?${query.toString()}`)
      .then((page) => ({ ...page, receivedAtMs: Date.now() }));
  },
  artifactUrl: (artifactId: string, inline = false) => `/api/v1/artifacts/${encodeURIComponent(artifactId)}${inline ? "?disposition=inline" : ""}`,
  pending: () => request<PendingRequest[]>("/pending"),
  pendingForThread: (threadId: string) => request<PendingRequest[]>(`/pending?threadId=${encodeURIComponent(threadId)}`),
  historicalQuestions: (threadId: string, itemId: string) => request<PendingRequest[]>(`/threads/${encodeURIComponent(threadId)}/questions/${encodeURIComponent(itemId)}`),
  models: () => request<unknown>("/models"),
  usage: () => request<AccountUsageSnapshot>("/usage"),
  permissionProfiles: () => request<unknown>("/permission-profiles"),
  collaborationModes: () => request<unknown>("/collaboration-modes"),
  pair: async (code: string, deviceName: string) => {
    const result = await request<PairingResult>("/pairing/complete", {
      method: "POST",
      body: JSON.stringify({ code, deviceName }),
    });
    storeCsrfToken(result.csrfToken);
    return result;
  },
  logout: async () => {
    try {
      return await request<{ loggedOut: boolean }>("/auth/logout", { method: "POST", body: "{}" });
    } finally {
      clearDeviceSession();
    }
  },
  startThread: (operationId: string, projectId?: string | null, initialPrompt?: string, model?: string, effort?: string) => request<unknown>("/threads", {
    method: "POST",
    body: JSON.stringify(startThreadRequestBody(operationId, projectId, initialPrompt, model, effort)),
  }),
  renameThread: (threadId: string, name: string, operationId: string) => request<unknown>(`/threads/${encodeURIComponent(threadId)}`, {
    method: "PATCH",
    body: JSON.stringify({ commandId: operationId, name }),
  }),
  forkThread: (threadId: string, lastTurnId: string, operationId: string) => request<unknown>(`/threads/${encodeURIComponent(threadId)}/fork`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId, lastTurnId }),
  }),
  archiveThread: (threadId: string, operationId: string) => request<unknown>(`/threads/${encodeURIComponent(threadId)}/archive`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId }),
  }),
  unarchiveThread: (threadId: string, operationId: string) => request<unknown>(`/threads/${encodeURIComponent(threadId)}/unarchive`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId }),
  }),
  startTurn: (threadId: string, input: {
    text: string;
    attachments?: Array<{ artifactId: string; kind: "image" | "file" }>;
    model?: string;
    effort?: string;
    priority?: "normal" | "front";
  }, operationId: string) => request<unknown>(`/threads/${encodeURIComponent(threadId)}/turns`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId, ...input }),
  }),
  steer: (threadId: string, turnId: string, input: {
    text: string;
    attachments?: Array<{ artifactId: string; kind: "image" | "file" }>;
  }, operationId: string) => request<unknown>(`/threads/${encodeURIComponent(threadId)}/steer`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId, expectedTurnId: turnId, ...input }),
  }),
  interrupt: (threadId: string, turnId: string, operationId: string) => request<unknown>(`/threads/${encodeURIComponent(threadId)}/interrupt`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId, turnId }),
  }),
  cancelQueued: (threadId: string, queueId: string, operationId: string) => request<{ cancelled: boolean; queueId: string }>(`/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(queueId)}/cancel`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId }),
  }),
  prioritizeQueued: (threadId: string, queueId: string, operationId: string) => request<{ prioritized: boolean; queueId: string }>(`/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(queueId)}/prioritize`, {
    method: "POST",
    body: JSON.stringify({ commandId: operationId }),
  }),
  resolvePending: (requestId: string, resolution: PendingResolution) => request<{ resolved: boolean }>(`/pending/${encodeURIComponent(requestId)}/resolve`, {
    method: "POST",
    body: JSON.stringify(resolution),
  }),
  sendTestNotification: (delayMs = 5_000, message?: string) => request<{ scheduled: boolean; delayMs: number; testId: string }>("/notifications/test", {
    method: "POST",
    body: JSON.stringify({ delayMs, ...(message ? { message } : {}) }),
  }),
  upload: async (file: File, operationId: string): Promise<Artifact> => {
    const body = new FormData();
    body.append("file", file, file.name);
    return request<Artifact>("/uploads", {
      method: "POST",
      headers: { "X-Command-Id": operationId },
      body,
    });
  },
};

export function eventSocket(cursor: number, instanceId?: string | null): WebSocket {
  const csrf = csrfToken();
  if (csrf === null) throw new Error("Device CSRF token is missing; pair this browser again");
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const query = new URLSearchParams({ cursor: String(cursor) });
  if (instanceId) query.set("instance", instanceId);
  const url = `${protocol}//${location.host}/api/v1/events?${query.toString()}`;
  return new WebSocket(url, ["codex-gateway-v1", `csrf.${csrf}`]);
}
