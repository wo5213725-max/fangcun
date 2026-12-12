import { spawn, execFile, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, isAbsolute, join, win32 } from "node:path";
import type { FastifyInstance } from "fastify";
import type { GatewayConfig } from "../config.js";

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

export type DesktopLaunchTarget =
  | { kind: "path"; path: string }
  | { kind: "aumid"; aumid: string };

interface HostAppsFileConfig {
  antigravity?: {
    launchPath?: unknown;
    executablePath?: unknown;
  };
  dsh?: {
    launchPath?: unknown;
    executablePath?: unknown;
  };
  codex?: {
    launchPath?: unknown;
    executablePath?: unknown;
    appUserModelId?: unknown;
  };
  windowsMcp?: {
    executablePath?: unknown;
    port?: unknown;
  };
}

interface ResolvedHostAppsConfig {
  antigravityTarget: DesktopLaunchTarget | null;
  dshTarget: DesktopLaunchTarget | null;
  dshPort: number;
  codexTarget: DesktopLaunchTarget | null;
  windowsMcpExecutable: string | null;
  windowsMcpPort: number;
}

interface ManagedProcess {
  child: ChildProcess;
  pid: number;
  startedAt: string;
  exited: boolean;
  exitCode: number | null;
}

export interface HostAppsRuntimeDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  readConfigFile?: (path: string) => string | null;
  probeTcp?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  probePipe?: (pipePath: string, timeoutMs?: number) => Promise<boolean>;
  isProcessRunning?: (imageName: string) => Promise<boolean>;
  launchDetachedTarget?: (target: DesktopLaunchTarget) => Promise<void>;
  spawnManagedService?: (
    executablePath: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  killProcessTree?: (pid: number) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => string;
  startWaitTimeoutMs?: number;
  stopWaitTimeoutMs?: number;
}

const DEFAULT_WINDOWS_MCP_PORT = 8000;
const DEFAULT_DSH_PORT = 43130;
const DEFAULT_CODEX_PACKAGE_FAMILY = "OpenAI.Codex_2p2nqsd0c76g0";
const DEFAULT_CODEX_AUMID = `${DEFAULT_CODEX_PACKAGE_FAMILY}!App`;
const CODEX_IPC_PIPE_PATH = "\\\\.\\pipe\\codex-ipc";
const AUMID_PATTERN = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/u;

function normalizeExecutablePath(raw: unknown, exists: (path: string) => boolean): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !(isAbsolute(trimmed) || win32.isAbsolute(trimmed))) return null;
  if (!trimmed.toLowerCase().endsWith(".exe")) return null;
  return exists(trimmed) ? trimmed : null;
}

function normalizeDesktopLaunchPath(raw: unknown, exists: (path: string) => boolean): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !(isAbsolute(trimmed) || win32.isAbsolute(trimmed))) return null;
  const lower = trimmed.toLowerCase();
  if (!lower.endsWith(".exe") && !lower.endsWith(".lnk")) return null;
  return exists(trimmed) ? trimmed : null;
}

function normalizeAumid(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return AUMID_PATTERN.test(trimmed) ? trimmed : null;
}

function normalizePort(raw: unknown, fallback: number): number {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return fallback;
  return raw >= 1024 && raw <= 65535 ? raw : fallback;
}

function parseDshPort(dshOrigin: string | undefined): number {
  if (!dshOrigin) return DEFAULT_DSH_PORT;
  try {
    const parsed = new URL(dshOrigin);
    if (parsed.port) {
      const numeric = Number(parsed.port);
      if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 65535) return numeric;
    }
  } catch {
    // ignore malformed url
  }
  return DEFAULT_DSH_PORT;
}

function findExecutableOnPath(
  executableName: string,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string | null {
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathEnv.split(";")) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = join(dir, executableName);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function firstDesktopPath(
  candidates: unknown[],
  exists: (path: string) => boolean,
): DesktopLaunchTarget | null {
  for (const candidate of candidates) {
    const valid = normalizeDesktopLaunchPath(candidate, exists);
    if (valid) return { kind: "path", path: valid };
  }
  return null;
}

export function resolveHostAppsConfig(
  dataDir: string,
  dshConfig: GatewayConfig["dsh"],
  deps: Pick<HostAppsRuntimeDeps, "env" | "exists" | "readConfigFile"> = {},
): ResolvedHostAppsConfig {
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const readConfigFile =
    deps.readConfigFile ??
    ((filePath: string) => {
      try {
        return readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    });

  let parsed: HostAppsFileConfig = {};
  const rawJson = readConfigFile(join(dataDir, "host-apps.json"));
  if (rawJson !== null) {
    try {
      const value = JSON.parse(rawJson) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as HostAppsFileConfig;
      }
    } catch {
      parsed = {};
    }
  }

  const antigravityTarget = firstDesktopPath(
    [
      parsed.antigravity?.launchPath,
      parsed.antigravity?.executablePath,
      env.FANGCUN_ANTIGRAVITY_PATH,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "antigravity", "Antigravity.exe") : null,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "Antigravity", "Antigravity.exe") : null,
    ],
    exists,
  );

  const dshTarget = firstDesktopPath(
    [
      parsed.dsh?.launchPath,
      parsed.dsh?.executablePath,
      env.FANGCUN_DSH_EXECUTABLE,
      env.ProgramFiles ? join(env.ProgramFiles, "DSH Desktop", "DSH Desktop.exe") : null,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "DSH Desktop", "DSH Desktop.exe") : null,
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "dsh-desktop", "DSH Desktop.exe") : null,
    ],
    exists,
  );

  let codexTarget: DesktopLaunchTarget | null = null;
  const configuredCodexAumid = normalizeAumid(parsed.codex?.appUserModelId) ?? normalizeAumid(env.FANGCUN_CODEX_AUMID);
  if (configuredCodexAumid) {
    codexTarget = { kind: "aumid", aumid: configuredCodexAumid };
  } else {
    codexTarget = firstDesktopPath(
      [parsed.codex?.launchPath, parsed.codex?.executablePath],
      exists,
    );
    if (!codexTarget && env.LOCALAPPDATA && exists(join(env.LOCALAPPDATA, "Packages", DEFAULT_CODEX_PACKAGE_FAMILY))) {
      codexTarget = { kind: "aumid", aumid: DEFAULT_CODEX_AUMID };
    }
  }

  const windowsMcpCandidates: unknown[] = [
    parsed.windowsMcp?.executablePath,
    env.FANGCUN_WINDOWS_MCP_PATH,
    findExecutableOnPath("windows-mcp.exe", env, exists),
  ];
  let windowsMcpExecutable: string | null = null;
  for (const candidate of windowsMcpCandidates) {
    const valid = normalizeExecutablePath(candidate, exists);
    if (valid) {
      windowsMcpExecutable = valid;
      break;
    }
  }

  return {
    antigravityTarget,
    dshTarget,
    dshPort: parseDshPort(dshConfig?.origin),
    codexTarget,
    windowsMcpExecutable,
    windowsMcpPort: normalizePort(parsed.windowsMcp?.port, DEFAULT_WINDOWS_MCP_PORT),
  };
}

function defaultProbeTcp(host: string, port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function defaultProbePipe(pipePath: string, timeoutMs = 300): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = createConnection(pipePath);
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function defaultIsProcessRunning(imageName: string): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      "tasklist.exe",
      ["/FI", `IMAGENAME eq ${imageName}`, "/FO", "CSV", "/NH"],
      { windowsHide: true, timeout: 3_000 },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        const needle = `"${imageName.toLowerCase()}"`;
        resolve(stdout.toLowerCase().includes(needle));
      },
    );
  });
}

function defaultLaunchDetachedTarget(target: DesktopLaunchTarget): Promise<void> {
  return new Promise((resolve, reject) => {
    // Delegating to explorer.exe launches GUI apps and MSIX packages through the
    // active user shell on WinSta0\Default, keeping them outside the Gateway JobObject
    // so restarting Fangcun never terminates the user's AI desktop clients.
    const launchArg = target.kind === "aumid" ? `shell:AppsFolder\\${target.aumid}` : target.path;
    const launcher = process.platform === "win32" ? "explorer.exe" : launchArg;
    const args = process.platform === "win32" ? [launchArg] : [];
    const child = spawn(launcher, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.once("error", reject);
    child.unref();
    resolve();
  });
}

function defaultSpawnManagedService(
  executablePath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): ChildProcess {
  return spawn(executablePath, args, {
    stdio: "ignore",
    windowsHide: true,
    env,
  });
}

function defaultKillProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile(
        "taskkill.exe",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000 },
        () => resolve(),
      );
    });
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already exited
  }
  return Promise.resolve();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostAppHttpError(statusCode: number, code: string, message: string): Error {
  const error = new Error(message);
  Object.assign(error, { statusCode, code });
  return error;
}

export class HostAppsManager {
  private managedWindowsMcp: ManagedProcess | null = null;
  private readonly ops = new Map<HostAppId, Promise<HostAppStatus>>();
  private readonly probeTcp: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  private readonly probePipe: (pipePath: string, timeoutMs?: number) => Promise<boolean>;
  private readonly isProcessRunning: (imageName: string) => Promise<boolean>;
  private readonly launchDetachedTarget: (target: DesktopLaunchTarget) => Promise<void>;
  private readonly spawnManagedService: (
    executablePath: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => ChildProcess;
  private readonly killProcessTree: (pid: number) => Promise<void>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => string;
  private readonly startWaitTimeoutMs: number;
  private readonly stopWaitTimeoutMs: number;

  constructor(
    private readonly dataDir: string,
    private readonly dshConfig: GatewayConfig["dsh"],
    private readonly deps: HostAppsRuntimeDeps = {},
  ) {
    this.probeTcp = deps.probeTcp ?? defaultProbeTcp;
    this.probePipe = deps.probePipe ?? defaultProbePipe;
    this.isProcessRunning = deps.isProcessRunning ?? defaultIsProcessRunning;
    this.launchDetachedTarget = deps.launchDetachedTarget ?? defaultLaunchDetachedTarget;
    this.spawnManagedService = deps.spawnManagedService ?? defaultSpawnManagedService;
    this.killProcessTree = deps.killProcessTree ?? defaultKillProcessTree;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.startWaitTimeoutMs = deps.startWaitTimeoutMs ?? 6_000;
    this.stopWaitTimeoutMs = deps.stopWaitTimeoutMs ?? 3_000;
  }

  private resolvedConfig(): ResolvedHostAppsConfig {
    return resolveHostAppsConfig(this.dataDir, this.dshConfig, this.deps);
  }

  async list(): Promise<HostAppStatus[]> {
    const resolved = this.resolvedConfig();
    const [antigravity, dsh, codex, windowsMcp] = await Promise.all([
      this.getAntigravityStatus(resolved),
      this.getDshStatus(resolved),
      this.getCodexStatus(resolved),
      this.getWindowsMcpStatus(resolved),
    ]);
    return [antigravity, dsh, codex, windowsMcp];
  }

  async getAntigravityStatus(resolved = this.resolvedConfig()): Promise<HostAppStatus> {
    const configured = resolved.antigravityTarget !== null;
    const running = await this.isProcessRunning("Antigravity.exe");
    const state: HostAppState = running ? "running" : "stopped";
    return {
      id: "antigravity",
      name: "Antigravity（反重力）",
      description: "在电脑真实桌面启动反重力客户端",
      configured,
      running,
      state,
      canStart: configured,
      canStop: false,
      managed: false,
      startedAt: null,
      detail: running ? "进程运行中" : configured ? null : "未找到 Antigravity 启动路径",
    };
  }

  async getDshStatus(resolved = this.resolvedConfig()): Promise<HostAppStatus> {
    const configured = resolved.dshTarget !== null;
    const imageName =
      resolved.dshTarget?.kind === "path" && resolved.dshTarget.path.toLowerCase().endsWith(".exe")
        ? basename(resolved.dshTarget.path)
        : "DSH Desktop.exe";
    const portReady = await this.probeTcp("127.0.0.1", resolved.dshPort, 350);
    const procRunning = portReady ? true : await this.isProcessRunning(imageName);
    const state: HostAppState = portReady ? "running" : procRunning ? "starting" : "stopped";
    return {
      id: "dsh",
      name: "DSH Desktop",
      description: "在电脑真实桌面启动 DSH 客户端",
      configured,
      running: state !== "stopped",
      state,
      canStart: configured,
      canStop: false,
      managed: false,
      startedAt: null,
      detail: portReady
        ? "服务已就绪"
        : procRunning
          ? "进程已拉起，等待连接就绪"
          : configured
            ? null
            : "未找到 DSH Desktop.exe",
    };
  }

  async getCodexStatus(resolved = this.resolvedConfig()): Promise<HostAppStatus> {
    const configured = resolved.codexTarget !== null;
    // Codex CLI app-server runs as codex.exe, so detect the Desktop GUI via its
    // IPC pipe or its Store package GUI binary (ChatGPT.exe), never codex.exe.
    const pipeReady = await this.probePipe(CODEX_IPC_PIPE_PATH, 300);
    const guiRunning = pipeReady ? true : await this.isProcessRunning("ChatGPT.exe");
    const state: HostAppState = pipeReady ? "running" : guiRunning ? "starting" : "stopped";
    return {
      id: "codex",
      name: "Codex Desktop",
      description: "在电脑真实桌面启动 Codex 桌面端",
      configured,
      running: state !== "stopped",
      state,
      canStart: configured,
      canStop: false,
      managed: false,
      startedAt: null,
      detail: pipeReady
        ? "桌面端已就绪"
        : guiRunning
          ? "窗口已拉起，等待就绪"
          : configured
            ? null
            : "未检测到 Codex Desktop 安装包",
    };
  }

  async getWindowsMcpStatus(resolved = this.resolvedConfig()): Promise<HostAppStatus> {
    const configured = resolved.windowsMcpExecutable !== null;
    const managedAlive = this.managedWindowsMcp !== null && !this.managedWindowsMcp.exited;
    const portReady = await this.probeTcp("127.0.0.1", resolved.windowsMcpPort, 350);
    const state: HostAppState = portReady ? "running" : managedAlive ? "starting" : "stopped";
    const detailBase = `127.0.0.1:${resolved.windowsMcpPort}`;
    return {
      id: "windows-mcp",
      name: "Windows MCP",
      description: "按需开启真实桌面控制服务，用完即关",
      configured,
      running: state !== "stopped",
      state,
      canStart: configured,
      canStop: true,
      managed: managedAlive,
      startedAt: managedAlive ? this.managedWindowsMcp!.startedAt : null,
      detail: !configured
        ? "未配置 windows-mcp.exe 路径"
        : portReady
          ? managedAlive
            ? `${detailBase} · 方寸托管`
            : `${detailBase} · 外部已运行`
          : managedAlive
            ? `${detailBase} · 启动中`
            : detailBase,
    };
  }

  private runSerialized(appId: HostAppId, task: () => Promise<HostAppStatus>): Promise<HostAppStatus> {
    const existing = this.ops.get(appId);
    if (existing) return existing;
    const promise = task().finally(() => {
      this.ops.delete(appId);
    });
    this.ops.set(appId, promise);
    return promise;
  }

  async start(appId: HostAppId): Promise<HostAppStatus> {
    if (appId === "antigravity") return this.runSerialized(appId, () => this.startDesktopClient("antigravity"));
    if (appId === "dsh") return this.runSerialized(appId, () => this.startDesktopClient("dsh"));
    if (appId === "codex") return this.runSerialized(appId, () => this.startDesktopClient("codex"));
    if (appId === "windows-mcp") return this.runSerialized(appId, () => this.startWindowsMcp());
    throw hostAppHttpError(404, "HOST_APP_NOT_FOUND", `Unsupported host app: ${String(appId)}`);
  }

  async stop(appId: HostAppId): Promise<HostAppStatus> {
    if (appId === "antigravity" || appId === "dsh" || appId === "codex") {
      throw hostAppHttpError(400, "HOST_APP_STOP_UNSUPPORTED", "不支持远程强行关闭 AI 桌面客户端。");
    }
    if (appId === "windows-mcp") {
      return this.runSerialized(appId, () => this.stopWindowsMcp());
    }
    throw hostAppHttpError(404, "HOST_APP_NOT_FOUND", `Unsupported host app: ${String(appId)}`);
  }

  async close(): Promise<void> {
    const active = this.managedWindowsMcp;
    if (!active || active.exited) {
      this.managedWindowsMcp = null;
      return;
    }
    this.managedWindowsMcp = null;
    await this.killProcessTree(active.pid);
  }

  private async startDesktopClient(appId: "antigravity" | "dsh" | "codex"): Promise<HostAppStatus> {
    const resolved = this.resolvedConfig();
    const target =
      appId === "antigravity"
        ? resolved.antigravityTarget
        : appId === "dsh"
          ? resolved.dshTarget
          : resolved.codexTarget;
    const label =
      appId === "antigravity"
        ? "Antigravity（反重力）"
        : appId === "dsh"
          ? "DSH Desktop"
          : "Codex Desktop";

    if (!target) {
      throw hostAppHttpError(
        409,
        "HOST_APP_NOT_CONFIGURED",
        `电脑上未找到 ${label}，请在 %LOCALAPPDATA%\\Fangcun\\host-apps.json 中配置启动项。`,
      );
    }

    const readStatus = () =>
      appId === "antigravity"
        ? this.getAntigravityStatus(resolved)
        : appId === "dsh"
          ? this.getDshStatus(resolved)
          : this.getCodexStatus(resolved);

    const current = await readStatus();
    if (current.running) return current;

    try {
      await this.launchDetachedTarget(target);
    } catch (error) {
      throw hostAppHttpError(
        502,
        "HOST_APP_LAUNCH_FAILED",
        `启动 ${label} 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const deadline = Date.now() + Math.min(this.startWaitTimeoutMs, 2_500);
    while (Date.now() < deadline) {
      await this.sleep(250);
      const next = await readStatus();
      if (next.running) return next;
    }
    return readStatus();
  }

  private async startWindowsMcp(): Promise<HostAppStatus> {
    const resolved = this.resolvedConfig();
    if (!resolved.windowsMcpExecutable) {
      throw hostAppHttpError(
        409,
        "HOST_APP_NOT_CONFIGURED",
        "未找到 windows-mcp.exe，请在 %LOCALAPPDATA%\\Fangcun\\host-apps.json 中配置 windowsMcp.executablePath。",
      );
    }
    const current = await this.getWindowsMcpStatus(resolved);
    if (current.running) return current;

    const baseEnv = this.deps.env ?? process.env;
    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      ANONYMIZED_TELEMETRY: "false",
      PYTHONIOENCODING: "utf-8",
    };
    const args = [
      "serve",
      "--transport",
      "streamable-http",
      "--host",
      "127.0.0.1",
      "--port",
      String(resolved.windowsMcpPort),
    ];

    let child: ChildProcess;
    try {
      child = this.spawnManagedService(resolved.windowsMcpExecutable, args, childEnv);
    } catch (error) {
      throw hostAppHttpError(
        502,
        "HOST_APP_LAUNCH_FAILED",
        `启动 Windows MCP 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const pid = child.pid;
    if (typeof pid !== "number" || pid <= 0) {
      throw hostAppHttpError(502, "HOST_APP_LAUNCH_FAILED", "启动 Windows MCP 失败：未获得有效进程 PID。");
    }

    const record: ManagedProcess = {
      child,
      pid,
      startedAt: this.now(),
      exited: false,
      exitCode: null,
    };
    this.managedWindowsMcp = record;

    child.once("exit", (code) => {
      record.exited = true;
      record.exitCode = code;
      if (this.managedWindowsMcp === record) {
        this.managedWindowsMcp = null;
      }
    });
    child.once("error", () => {
      record.exited = true;
      if (this.managedWindowsMcp === record) {
        this.managedWindowsMcp = null;
      }
    });

    const deadline = Date.now() + this.startWaitTimeoutMs;
    while (Date.now() < deadline) {
      if (record.exited) {
        throw hostAppHttpError(
          502,
          "HOST_APP_EXITED_EARLY",
          `Windows MCP 启动后立即退出（退出码 ${record.exitCode ?? "未知"}）。`,
        );
      }
      if (await this.probeTcp("127.0.0.1", resolved.windowsMcpPort, 300)) {
        return this.getWindowsMcpStatus(resolved);
      }
      await this.sleep(200);
    }

    return this.getWindowsMcpStatus(resolved);
  }

  private async stopWindowsMcp(): Promise<HostAppStatus> {
    const resolved = this.resolvedConfig();
    const active = this.managedWindowsMcp;
    if (!active || active.exited) {
      this.managedWindowsMcp = null;
      const portOpen = await this.probeTcp("127.0.0.1", resolved.windowsMcpPort, 300);
      if (portOpen) {
        throw hostAppHttpError(
          409,
          "HOST_APP_UNMANAGED",
          "Windows MCP 由外部手动启动，方寸不会擅自终止外部进程。",
        );
      }
      return this.getWindowsMcpStatus(resolved);
    }

    this.managedWindowsMcp = null;
    await this.killProcessTree(active.pid);

    const deadline = Date.now() + this.stopWaitTimeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.probeTcp("127.0.0.1", resolved.windowsMcpPort, 250))) {
        break;
      }
      await this.sleep(150);
    }
    return this.getWindowsMcpStatus(resolved);
  }
}

function parseHostAppId(raw: unknown): HostAppId {
  if (raw === "antigravity" || raw === "dsh" || raw === "codex" || raw === "windows-mcp") {
    return raw;
  }
  throw hostAppHttpError(404, "HOST_APP_NOT_FOUND", "不支持的主机应用标识。");
}

export function registerHostAppsIntegration(
  app: FastifyInstance,
  dataDir: string,
  dshConfig: GatewayConfig["dsh"],
  deps?: HostAppsRuntimeDeps,
): HostAppsManager {
  const manager = new HostAppsManager(dataDir, dshConfig, deps);

  app.addHook("onClose", async () => {
    await manager.close();
  });

  app.get("/api/v1/host-apps", async () => ({
    data: { apps: await manager.list() },
  }));

  app.post("/api/v1/host-apps/:appId/start", async (request) => {
    const appId = parseHostAppId((request.params as Record<string, unknown>).appId);
    return { data: { app: await manager.start(appId) } };
  });

  app.post("/api/v1/host-apps/:appId/stop", async (request) => {
    const appId = parseHostAppId((request.params as Record<string, unknown>).appId);
    return { data: { app: await manager.stop(appId) } };
  });

  return manager;
}
