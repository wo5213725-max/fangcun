import { storeCsrfToken } from "./api";

const DESKTOP_BOOTSTRAP_FRAGMENT_KEY = "desktop-bootstrap";
const DESKTOP_BOOTSTRAP_CODE = /^[A-Za-z0-9_-]{43,128}$/u;

export type DesktopHostStatus = {
  version: string;
  gatewayState: "stopped" | "starting" | "ready" | "degraded" | "error";
  gatewayAddress: string;
  startupEnabled: boolean;
  codexAvailable: boolean;
  detail?: string | null;
};

export type DesktopPairingCode = { code: string; expiresAt: string };

export type DesktopDevice = {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  /** Empty for permanent device authorization. */
  expiresAt: string;
  revokedAt: string | null;
};

export type DesktopSettings = {
  startupEnabled: boolean;
  notificationsEnabled: boolean;
  publicOrigin: string | null;
  lanOrigin: string | null;
  workspaceRoot: string;
  codexPath: string;
};

export type DesktopSettingsUpdate = Pick<DesktopSettings, "notificationsEnabled" | "publicOrigin" | "lanOrigin" | "workspaceRoot" | "codexPath">;
export type DesktopTaskNotificationEvent = "turn_completed" | "user_input_requested" | "task_failed";

type DesktopCommandMap = {
  get_host_status: { args: undefined; result: DesktopHostStatus };
  start_gateway: { args: undefined; result: DesktopHostStatus };
  restart_gateway: { args: undefined; result: DesktopHostStatus };
  set_startup_enabled: { args: { enabled: boolean }; result: DesktopHostStatus };
  create_pairing_code: { args: undefined; result: DesktopPairingCode };
  list_devices: { args: undefined; result: DesktopDevice[] };
  revoke_device: { args: { deviceId: string }; result: { revoked: boolean } };
  get_desktop_settings: { args: undefined; result: DesktopSettings };
  update_desktop_settings_command: { args: { update: DesktopSettingsUpdate }; result: DesktopSettings };
  open_logs: { args: undefined; result: void };
  open_external_url: { args: { url: string }; result: void };
  export_diagnostics: { args: undefined; result: { path: string } };
  notify_task_event: { args: { event: DesktopTaskNotificationEvent; threadId: string; turnId: string }; result: boolean };
};

type TauriInternals = {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
};

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export class DesktopBridgeUnavailableError extends Error {
  constructor() {
    super("Windows desktop host bridge is unavailable");
    this.name = "DesktopBridgeUnavailableError";
  }
}

function recordDesktopBootstrapDiagnostic(stage: string): void {
  if (typeof sessionStorage !== "undefined") {
    sessionStorage.setItem("fangcun.desktop-bootstrap-diagnostic", stage);
  }
}

export function isDesktopEnvironment(target: Window | undefined = typeof window === "undefined" ? undefined : window): boolean {
  return typeof target?.__TAURI_INTERNALS__?.invoke === "function";
}

async function invokeDesktop<C extends keyof DesktopCommandMap>(command: C, args: DesktopCommandMap[C]["args"]): Promise<DesktopCommandMap[C]["result"]> {
  const invoke = typeof window === "undefined" ? undefined : window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") throw new DesktopBridgeUnavailableError();
  return invoke(command, args) as Promise<DesktopCommandMap[C]["result"]>;
}

export const desktopBridge = {
  available: () => isDesktopEnvironment(),
  getHostStatus: () => invokeDesktop("get_host_status", undefined),
  startGateway: () => invokeDesktop("start_gateway", undefined),
  restartGateway: () => invokeDesktop("restart_gateway", undefined),
  setStartupEnabled: (enabled: boolean) => invokeDesktop("set_startup_enabled", { enabled }),
  createPairingCode: () => invokeDesktop("create_pairing_code", undefined),
  listDevices: () => invokeDesktop("list_devices", undefined),
  revokeDevice: (deviceId: string) => invokeDesktop("revoke_device", { deviceId }),
  getDesktopSettings: () => invokeDesktop("get_desktop_settings", undefined),
  updateDesktopSettings: (update: DesktopSettingsUpdate) => invokeDesktop("update_desktop_settings_command", { update }),
  openLogs: () => invokeDesktop("open_logs", undefined),
  openExternalUrl: (url: string) => invokeDesktop("open_external_url", { url }),
  exportDiagnostics: () => invokeDesktop("export_diagnostics", undefined),
  notifyTaskEvent: (event: DesktopTaskNotificationEvent, threadId: string, turnId: string) => invokeDesktop("notify_task_event", { event, threadId, turnId }),
};

export function isExternalWebUrl(value: string | undefined): value is string {
  if (value === undefined || value.length > 4_096) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
      && parsed.username === ""
      && parsed.password === "";
  } catch {
    return false;
  }
}

export type DesktopBootstrapFragment =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "valid"; code: string };

export type DesktopBootstrapResult =
  | { state: "not-desktop" }
  | { state: "ready" }
  | { state: "failed"; reason: "missing-code" | "invalid-code" | "exchange-failed" };

type BootstrapResponse = Pick<Response, "ok" | "json">;
type BootstrapLocation = Pick<Location, "hash" | "pathname" | "search">;
type BootstrapHistory = Pick<History, "state" | "replaceState">;

export type DesktopBootstrapRuntime = {
  desktop: boolean;
  location: BootstrapLocation;
  history: BootstrapHistory;
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<BootstrapResponse>;
  persistCsrfToken: (token: string) => void;
};

export function parseDesktopBootstrapFragment(hash: string): DesktopBootstrapFragment {
  const fragment = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const code = fragment.get(DESKTOP_BOOTSTRAP_FRAGMENT_KEY);
  if (code === null) return { kind: "missing" };
  return DESKTOP_BOOTSTRAP_CODE.test(code) ? { kind: "valid", code } : { kind: "invalid" };
}

export function clearDesktopBootstrapFragment(location: BootstrapLocation, history: BootstrapHistory): void {
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}

function defaultRuntime(): DesktopBootstrapRuntime | null {
  if (typeof window === "undefined" || typeof fetch !== "function") return null;
  return {
    desktop: isDesktopEnvironment(),
    location: window.location,
    history: window.history,
    // WebView2 requires Window.fetch to keep its Window receiver. Passing the
    // unbound native function through the runtime object throws "Illegal
    // invocation" before any network request is made.
    fetch: window.fetch.bind(window),
    persistCsrfToken: storeCsrfToken,
  };
}

function csrfTokenFromResponse(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("data" in value)) return null;
  const data = value.data;
  if (typeof data !== "object" || data === null || !("csrfToken" in data)) return null;
  return typeof data.csrfToken === "string" && data.csrfToken.length > 0 ? data.csrfToken : null;
}

export async function completeDesktopBootstrap(runtime: DesktopBootstrapRuntime): Promise<DesktopBootstrapResult> {
  if (!runtime.desktop) return { state: "not-desktop" };

  const fragment = parseDesktopBootstrapFragment(runtime.location.hash);
  // A reload has no fragment but can still reuse the existing HttpOnly session.
  // LiveGate performs the authoritative health check and shows desktop recovery on 401.
  if (fragment.kind === "missing") return { state: "ready" };

  // The one-time code must not survive a network request, reload, or copied URL.
  clearDesktopBootstrapFragment(runtime.location, runtime.history);
  if (fragment.kind === "invalid") {
    recordDesktopBootstrapDiagnostic("invalid-code");
    return { state: "failed", reason: "invalid-code" };
  }

  try {
    recordDesktopBootstrapDiagnostic("exchange-started");
    const response = await runtime.fetch("/api/v1/desktop/bootstrap/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ code: fragment.code }),
    });
    recordDesktopBootstrapDiagnostic(`exchange-http-${"status" in response ? (response as Response).status : response.ok ? "ok" : "error"}`);
    if (!response.ok) return { state: "failed", reason: "exchange-failed" };
    const csrfToken = csrfTokenFromResponse(await response.json());
    if (csrfToken === null) {
      recordDesktopBootstrapDiagnostic("exchange-missing-csrf");
      return { state: "failed", reason: "exchange-failed" };
    }
    runtime.persistCsrfToken(csrfToken);
    recordDesktopBootstrapDiagnostic("exchange-complete");
    return { state: "ready" };
  } catch (error) {
    const detail = error instanceof Error
      ? `${error.name}:${error.message}`.slice(0, 160)
      : "unknown";
    recordDesktopBootstrapDiagnostic(`exchange-error-${detail}`);
    return { state: "failed", reason: "exchange-failed" };
  }
}

export async function initializeDesktopBootstrap(): Promise<DesktopBootstrapResult> {
  const runtime = defaultRuntime();
  const result: DesktopBootstrapResult = runtime === null
    ? { state: "not-desktop" }
    : await completeDesktopBootstrap(runtime);
  if (typeof sessionStorage !== "undefined") {
    // Keep only the non-secret outcome so the local recovery/diagnostics path
    // can explain startup failures. The one-time code is never persisted.
    sessionStorage.setItem("fangcun.desktop-bootstrap-state", JSON.stringify(result));
  }
  return result;
}
