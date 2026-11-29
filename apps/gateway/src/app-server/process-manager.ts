import { spawn, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, readdir, stat } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { GatewayConfig } from "../config.js";
import { JsonRpcPeer, RpcTransportError, type RpcNotification, type RpcServerRequest } from "./json-rpc-peer.js";
import { probeCodexProtocolCompatibility } from "./protocol-compatibility.js";

const execFileAsync = promisify(execFile);
const WINDOWS_APPX_PACKAGES_KEY = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
export type HostState = "stopped" | "codex-starting" | "ready" | "reconnecting" | "error";

export interface ProcessStatus {
  state: HostState;
  codexVersion: string | null;
  compatible: boolean;
  lastError: string | null;
}

export class AppServerProcessManager extends EventEmitter {
  readonly #config: GatewayConfig;
  #child: ChildProcessWithoutNullStreams | null = null;
  #peer: JsonRpcPeer | null = null;
  #status: ProcessStatus = {
    state: "stopped",
    codexVersion: null,
    compatible: false,
    lastError: null,
  };
  #stopping = false;
  #restartAttempt = 0;
  #restartTimer: NodeJS.Timeout | null = null;
  #startPromise: Promise<void> | null = null;
  #compatibilityKey: string | null = null;
  #protocolCompatible = false;

  constructor(config: GatewayConfig) {
    super();
    this.#config = config;
  }

  get status(): Readonly<ProcessStatus> {
    return this.#status;
  }

  get canWrite(): boolean {
    return this.#status.state === "ready" && this.#status.compatible;
  }

  async start(): Promise<void> {
    if (this.#status.state === "ready") return;
    if (this.#startPromise !== null) return this.#startPromise;
    if (this.#restartTimer !== null) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    this.#stopping = false;
    const nextState = this.#status.state === "reconnecting" ? "reconnecting" : "codex-starting";
    this.#startPromise = this.#startChild(nextState).finally(() => {
      this.#startPromise = null;
    });
    return this.#startPromise;
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#restartTimer !== null) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = null;
    }
    if (this.#startPromise !== null) {
      await this.#startPromise.catch(() => undefined);
    }
    const child = this.#child;
    const peer = this.#peer;
    this.#child = null;
    this.#peer = null;
    peer?.close(new RpcTransportError("Gateway is shutting down"));
    if (child !== null && child.exitCode === null) {
      child.stdin.end();
      await Promise.race([
        new Promise<void>((resolve) => child.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 750)),
      ]);
      if (child.exitCode === null) {
        child.kill();
        await Promise.race([
          new Promise<void>((resolve) => child.once("exit", () => resolve())),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
      if (child.exitCode === null) {
        throw new Error("Codex app-server did not exit after termination");
      }
    }
    this.#setStatus({ state: "stopped", lastError: null });
  }

  async request<T>(method: string, params: unknown = {}): Promise<T> {
    if (this.#status.state !== "ready" || this.#peer === null) {
      throw new GatewayUnavailableError("Codex app-server is not ready");
    }
    return this.#peer.request<T>(method, params);
  }

  respond(id: number | string, result: unknown): void {
    if (this.#peer === null) {
      throw new GatewayUnavailableError("Codex app-server is not ready");
    }
    this.#peer.respond(id, result);
  }

  respondError(id: number | string, code: number, message: string): void {
    if (this.#peer === null) {
      throw new GatewayUnavailableError("Codex app-server is not ready");
    }
    this.#peer.respondError(id, code, message);
  }

  async #startChild(nextState: "codex-starting" | "reconnecting"): Promise<void> {
    this.#setStatus({ state: nextState, lastError: null });
    try {
      const executable = await resolveCodexExecutable(this.#config.codexPath);
      if (this.#stopping) return;
      const versionResult = await execFileAsync(executable, ["--version"], { windowsHide: true, timeout: 10_000 });
      if (this.#stopping) return;
      const codexVersion = versionResult.stdout.trim();
      const compatibilityKey = `${executable}\0${codexVersion}`;
      if (compatibilityKey !== this.#compatibilityKey) {
        this.#protocolCompatible = await probeCodexProtocolCompatibility(executable, codexVersion, this.#config.dataDir);
        if (this.#stopping) return;
        if (this.#protocolCompatible) {
          this.#compatibilityKey = compatibilityKey;
        }
      }
      this.#status = {
        ...this.#status,
        codexVersion,
        compatible: this.#protocolCompatible,
      };

      const child = spawn(executable, ["app-server", "--listen", "stdio://"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        env: sanitizedChildEnvironment(),
      });
      if (this.#stopping) {
        child.kill();
        return;
      }
      this.#child = child;
      child.stderr.resume();
      const peer = new JsonRpcPeer(child.stdout, child.stdin, this.#config.requestTimeoutMs);
      this.#peer = peer;
      peer.on("notification", (notification: RpcNotification) => this.emit("notification", notification));
      peer.on("request", (request: RpcServerRequest) => this.emit("request", request));
      child.on("exit", (code, signal) => this.#handleExit(child, code, signal));
      child.on("error", (error) => void this.#handleFailure(error, child));

      await peer.request("initialize", {
        clientInfo: {
          name: "fangcun",
          title: "Codex Remote Personal Gateway",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true },
      });
      if (this.#stopping) return;
      peer.notify("initialized", {});
      await delay(350);
      if (this.#stopping) return;
      await peer.request("thread/list", { limit: 1, archived: false, useStateDbOnly: true });
      if (this.#stopping) return;
      this.#restartAttempt = 0;
      this.#setStatus({ state: "ready", lastError: null });
    } catch (error) {
      await this.#handleFailure(error, this.#child);
      throw error;
    }
  }

  #handleExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#child !== child) return;
    this.#peer?.close(new RpcTransportError("Codex app-server exited"));
    this.#peer = null;
    this.#child = null;
    if (this.#stopping) {
      return;
    }
    void this.#scheduleRestart(`Codex app-server exited (code=${String(code)}, signal=${String(signal)})`);
  }

  async #handleFailure(error: unknown, failedChild: ChildProcessWithoutNullStreams | null): Promise<void> {
    if (failedChild !== null && this.#child !== failedChild) return;
    this.#peer?.close(new RpcTransportError("Codex app-server failed", error));
    this.#peer = null;
    const child = this.#child;
    this.#child = null;
    if (child !== null && child.exitCode === null) {
      child.kill();
    }
    if (!this.#stopping) {
      await this.#scheduleRestart(safeErrorMessage(error));
    }
  }

  async #scheduleRestart(message: string): Promise<void> {
    if (this.#stopping || this.#restartTimer !== null) {
      return;
    }
    this.#restartAttempt += 1;
    if (this.#restartAttempt > 5) {
      this.#setStatus({ state: "error", lastError: message });
      return;
    }
    this.#setStatus({ state: "reconnecting", lastError: message });
    const waitMs = [500, 1_000, 2_000, 5_000, 10_000][this.#restartAttempt - 1] ?? 10_000;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      void this.start().catch(() => undefined);
    }, waitMs);
    this.#restartTimer.unref();
  }

  #setStatus(update: Pick<ProcessStatus, "state" | "lastError">): void {
    this.#status = { ...this.#status, ...update };
    this.emit("state", this.#status);
  }
}

export function sanitizedChildEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment = { ...source };
  delete environment.FANGCUN_CONTROL_TOKEN;
  return environment;
}

export class GatewayUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayUnavailableError";
  }
}

async function resolveCodexExecutable(configured: string): Promise<string> {
  if (isAbsolute(configured)) {
    if (process.platform === "win32" && extname(configured).toLowerCase() !== ".exe") {
      throw new Error("Codex path must point to codex.exe, not a .cmd or .bat launcher");
    }
    await access(configured);
    return configured;
  }
  if (process.platform !== "win32") {
    return configured;
  }
  const result = await execFileAsync("where.exe", [configured], { windowsHide: true, timeout: 10_000 }).catch(() => ({ stdout: "" }));
  const candidates = result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (const candidate of candidates) {
    if (extname(candidate).toLowerCase() !== ".exe") continue;
    if (await stat(candidate).then((entry) => entry.isFile(), () => false)) return candidate;
  }
  const appxRoots = await discoverWindowsAppxCodexRoots();
  return resolveWindowsCodexExecutable(candidates, process.env.LOCALAPPDATA, appxRoots);
}

// Explorer does not inherit the temporary PATH additions made by Codex itself.
// Resolve the actual binary without invoking a command shell or pinning an
// update-specific directory. Never try to spawn a .cmd launcher as an .exe.
export async function resolveWindowsCodexExecutable(
  candidates: readonly string[],
  localAppData?: string,
  appxPackageRoots: readonly string[] = [],
): Promise<string> {
  for (const candidate of candidates) {
    if (extname(candidate).toLowerCase() !== ".exe") continue;
    if (await stat(candidate).then((entry) => entry.isFile(), () => false)) return candidate;
  }
  const executableCandidates: string[] = [];
  if (localAppData !== undefined) {
    const root = join(localAppData, "OpenAI", "Codex", "bin");
    const directories = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of directories) {
      if (entry.isDirectory()) executableCandidates.push(join(root, entry.name, "codex.exe"));
    }
  }
  for (const root of appxPackageRoots) {
    const trimmed = root.trim();
    if (trimmed) executableCandidates.push(join(trimmed, "app", "resources", "codex.exe"));
  }
  const latest = await pickLatestExecutable(executableCandidates);
  if (latest !== undefined) return latest;
  throw new Error("Codex executable was not found. Install Codex or set the path to codex.exe in Relay settings.");
}

function extractNumericVersionSegments(path: string): number[] {
  const match = /(?:OpenAI\.Codex_|[\\/])v?(\d+(?:\.\d+){1,3})(?:_|[\\/]|$)/iu.exec(path);
  if (!match?.[1]) return [];
  return match[1].split(".").map((part) => Number.parseInt(part, 10)).filter((n) => Number.isFinite(n));
}

function compareVersionSegmentsDesc(left: readonly number[], right: readonly number[]): number {
  const maxLen = Math.max(left.length, right.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a !== b) return b - a;
  }
  return 0;
}

async function pickLatestExecutable(paths: readonly string[]): Promise<string | undefined> {
  const uniquePaths = [...new Set(paths)];
  const binaries = await Promise.all(uniquePaths.map(async (path) => {
    const info = await stat(path).catch(() => null);
    return info?.isFile() ? { path, modified: info.mtimeMs, version: extractNumericVersionSegments(path) } : null;
  }));
  const latest = binaries
    .filter((entry): entry is { path: string; modified: number; version: number[] } => entry !== null)
    .sort((a, b) => {
      if (a.version.length > 0 && b.version.length > 0) {
        const versionCmp = compareVersionSegmentsDesc(a.version, b.version);
        if (versionCmp !== 0) return versionCmp;
      }
      return (b.modified - a.modified) || (b.version.length - a.version.length) || b.path.localeCompare(a.path);
    })[0];
  return latest?.path;
}

/** Parses registry key lines returned by `reg.exe query` for OpenAI.Codex MSIX packages. */
export function parseWindowsAppxPackageKeys(stdout: string): string[] {
  const keys = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (/^HKEY_CURRENT_USER\\.+\\OpenAI\.Codex_[^\\]+$/iu.test(line)) {
      keys.add(line);
    }
  }
  return [...keys];
}

/** Parses a REG_SZ or REG_EXPAND_SZ value from `reg.exe query` output. */
export function parseRegStringValue(stdout: string, valueName: string): string | null {
  const escapedName = valueName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`^\\s*${escapedName}\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.+)$`, "iu");
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = pattern.exec(rawLine);
    if (match?.[1] !== undefined) {
      const value = match[1].trim();
      if (value !== "") return value;
    }
  }
  return null;
}

async function discoverWindowsAppxCodexRoots(): Promise<string[]> {
  try {
    const listing = await execFileAsync(
      "reg.exe",
      ["query", WINDOWS_APPX_PACKAGES_KEY, "/k", "/f", "OpenAI.Codex_"],
      { windowsHide: true, timeout: 10_000 },
    ).catch(() => ({ stdout: "" }));
    const keys = parseWindowsAppxPackageKeys(listing.stdout);
    const resolved = await Promise.all(keys.map(async (key) => {
      const queried = await execFileAsync(
        "reg.exe",
        ["query", key, "/v", "PackageRootFolder"],
        { windowsHide: true, timeout: 10_000 },
      ).catch(() => ({ stdout: "" }));
      return parseRegStringValue(queried.stdout, "PackageRootFolder");
    }));
    const roots = [...new Set(resolved.filter((value): value is string => value !== null))];
    const usable = await Promise.all(roots.map(async (rootDir) => {
      const exeInfo = await stat(join(rootDir, "app", "resources", "codex.exe")).catch(() => null);
      return exeInfo?.isFile() ? rootDir : null;
    }));
    const validRoots = usable.filter((value): value is string => value !== null);
    if (validRoots.length > 0) return validRoots;
  } catch {
    // Fall back to PowerShell Appx query when registry lookup fails.
  }

  try {
    const fallback = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-AppxPackage -Name 'OpenAI.Codex' | ForEach-Object { $_.InstallLocation }"],
      { windowsHide: true, timeout: 10_000 },
    );
    return [...new Set(fallback.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.replace(/[\r\n]+/gu, " ").slice(0, 300) : "Unknown app-server error";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
