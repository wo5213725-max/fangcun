export interface GatewayMeta {
  gatewayVersion: string;
  codexVersion: string | null;
  requestId: string;
}

export interface GatewayEnvelope<T> {
  data: T;
  meta: GatewayMeta;
}

export interface GatewayErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    retryable: boolean;
  };
}

export interface Health {
  state: "stopped" | "codex-starting" | "ready" | "reconnecting" | "error" | string;
  compatible: boolean;
  writeEnabled: boolean;
  clientOrigins?: {
    lan: string[];
    public: string[];
  };
}

export interface ThreadPageData {
  data: unknown[];
  nextCursor?: string | null;
  backwardsCursor?: string | null;
}

export interface ProjectPageData {
  data: unknown[];
  nextCursor?: string | null;
  backwardsCursor?: string | null;
}

export interface ThreadFullData {
  ownership: string;
  result: {
    thread: unknown;
    turns: unknown[];
    items: unknown[];
  };
  attachments: ThreadAttachment[];
  queuedSends?: QueuedSend[];
  /** Authoritative active computer-side turn derived from the rollout lifecycle. */
  activeTurnId?: string | null;
  executionSettings?: {
    model: string | null;
    effort: string | null;
    source: "threadSettings" | "turnContext";
  } | null;
  contextUsage?: ThreadContextUsage | null;
  liveReasoning?: { threadId: string; turnId: string; itemId: string; startedAtMs: number } | null;
  /** Host clock at response time, paired with a local receipt time by the API client. */
  serverTimeMs?: number;
  receivedAtMs?: number;
  /** Cursor for the next, older bounded page of turns. */
  nextCursor: string | null;
}

export interface ThreadContextUsage {
  inputTokens: number;
  cachedInputTokens: number;
  modelContextWindowTokens: number | null;
  usedPercent: number | null;
  estimatedKilobytes: number;
  updatedAt: string | null;
}

export interface UsageWindow {
  usedPercent: number;
  resetsAt: string | null;
  windowDurationMins: number | null;
}

export interface UsageLimit {
  id: string | null;
  name: string | null;
  planType: string | null;
  primary: UsageWindow | null;
  secondary: UsageWindow | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
}

export interface AccountUsageSnapshot {
  planType: string | null;
  limits: UsageLimit[];
  resetCreditsAvailable: number | null;
}

export interface ThreadAttachment {
  id: string;
  turnId: string;
  kind: "image" | "file";
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
  url?: string;
}

export interface QueuedSend {
  id: string;
  status?: "queued" | "delivering" | "delivered" | "unknown";
  text: string;
  attachments: Array<{ artifactId: string; kind: "image" | "file" }>;
  createdAt: string;
  source: "relay" | "native" | "official-desktop";
  readOnly: boolean;
}

export interface PendingRequest {
  requestId: string;
  rpcId: string;
  method: string;
  threadId: string | null;
  turnId: string | null;
  kind: "command" | "file" | "permissions" | "userInput" | "mcpElicitation" | string;
  safeSummary: unknown;
  status: "pending" | "resolved" | "expired";
  expiresAt: string;
  updatedAt: string;
}

export interface Artifact {
  id: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  expiresAt: string;
}

export interface GatewayEvent {
  protocol: "gateway.v1";
  eventId?: string;
  sequence?: number;
  occurredAt?: string;
  threadId?: string;
  turnId?: string;
  kind: string;
  payload?: Record<string, unknown>;
  /** True only when the Gateway is replaying history to a newly connected client. */
  replayed?: boolean;
  resyncRequired: boolean;
}

export type HostAppId = "antigravity" | "dsh" | "codex" | "windows-mcp";
export type HostAppState = "running" | "starting" | "stopped";

export interface HostAppStatus {
  id: HostAppId;
  name: string;
  description: string;
  configured: boolean;
  running: boolean;
  state: HostAppState;
  canStart: boolean;
  canStop: boolean;
  managed: boolean;
  startedAt: string | null;
  detail: string | null;
}

export type PendingResolution =
  | { commandId: string; kind: "command" | "file"; decision: "accept" | "decline" | "cancel" }
  | { commandId: string; kind: "permissions"; decision: "decline" }
  | { commandId: string; kind: "mcpElicitation"; action: "decline" | "cancel" }
  | { commandId: string; kind: "userInput"; answers: Record<string, { answers: string[] }> };

export interface PairingResult {
  /** Device expiresAt is empty for permanent authorization. */
  device: { id: string; name: string; createdAt: string; expiresAt: string };
  csrfToken: string;
}
