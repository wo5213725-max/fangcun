import { Fragment, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowUp,
  Archive,
  ArchiveRestore,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  Code2,
  Copy,
  Download,
  FileText,
  Folder,
  GitFork,
  Inbox,
  Link2,
  MessageSquare,
  Maximize2,
  MoreHorizontal,
  Monitor,
  Moon,
  Plus,
  Radio,
  RefreshCw,
  QrCode,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  TerminalSquare,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { demoThreads, demoTimeline, type DemoThread } from "./demo";
import { AUTO_NIGHT_KEY, DENSITY_KEY, THEME_KEY, loadThemeChoice, resolveTheme, syncSystemAppearance, systemNight, type DensityMode, type ThemeName } from "./lib/appearance";
import { GatewayApiError, commandId, gatewayApi, hasGatewayCapability } from "./lib/api";
import { configureAndroidGateways } from "./lib/android-gateways";
import { androidVersionFromUserAgent, compareAndroidVersions, hasAndroidUpdate, parseAndroidUpdateManifest, type AndroidUpdateManifest } from "./lib/android-update";
import { normalizeChatMarkdown } from "./lib/chat-markdown";
import { copyText } from "./lib/clipboard";
import type { Health, HostAppId, HostAppStatus, PendingRequest, PendingResolution, ThreadContextUsage, UsageLimit, UsageWindow } from "./lib/contracts";
import { desktopBridge, isDesktopEnvironment, isExternalWebUrl, type DesktopBootstrapResult, type DesktopSettings } from "./lib/desktop";
import { toDataURL } from "qrcode";
import { useGatewayEvents, backendConnection, type LiveConnection } from "./lib/events";
import { filePreviewHref } from "./lib/file-preview";
import { pairingReturnPath } from "./lib/pairing";
import FilePreviewPage from "./FilePreviewPage";
import AntigravityPage from "./AntigravityPage";
import SwarmBoardPage from "./SwarmBoardPage";
import DshPage from "./DshPage";
import { BrandSvgDefs } from "./ui/BrandMark";
import { Dock } from "./ui/Dock";
import { ThemePicker } from "./ui/ThemePicker";
import { Avatar } from "./ui/Avatar";
import { BottomSheet } from "./ui/BottomSheet";
import { StatusCapsule } from "./ui/StatusCapsule";
import { ProcessRail } from "./ui/ProcessRail";
import { Gauge } from "./ui/Gauge";
import { SegBar } from "./ui/SegBar";
import { RunGlyph, WaveBars } from "./ui/BrandMark";
import { AudioMessageCard, VoiceHoldButton, VoiceModeToggle } from "./ui/VoiceHoldBar";
import { InlineMediaCard, attachmentToInlineMedia, isVideoAttachment } from "./ui/InlineMediaCard";
import { isAudioAttachment, type VoiceCaptureResult } from "./lib/voice-recorder";
import { captureTimelinePosition, maintainTimelinePosition, readTimelinePosition, writeTimelinePosition } from "./lib/timeline-position";
import { activeTurnId, activityElapsedDuration, activityTurnState, turnElapsedDuration, composeThreadPages, extractThreadId, formatElapsedDuration, groupTimelineByTurn, groupThreadsByProject, hasQueuedSend, modelOptions, normalizeProject, normalizeThread, normalizeTimeline, reasoningEffortsForModel, relayCompletionTransitions, runningThreads, threadDetailState, validReasoningEffort, type ActivityTurnState, type DisplayProject, type DisplayThread, type TimelineAttachmentModel, type TimelineItemModel } from "./lib/normalize";

type ConnectionState = LiveConnection;
type SendOperation =
  | { id: string; kind: "steer"; threadId: string; turnId: string; text: string; files: File[]; uploadIds: string[] }
  | { id: string; kind: "start"; threadId: string; text: string; files: File[]; uploadIds: string[]; model: string; effort: string };
type InterruptOperation = { id: string; threadId: string; turnId: string };
type ModelChoice = { id: string; label: string; reasoningEfforts: string[] };
export type AppearanceState = {
  theme: ThemeName;
  resolvedTheme: ThemeName;
  autoNight: boolean;
  density: DensityMode;
  setTheme: (value: ThemeName) => void;
  setAutoNight: (value: boolean) => void;
  setDensity: (value: DensityMode) => void;
};

/** Only these requests require a response from the remote user. */
export function isUserActionablePending(request: Pick<PendingRequest, "kind" | "status">): boolean {
  return request.status === "pending" && (request.kind === "userInput" || request.kind === "mcpElicitation");
}

/** A result from an earlier connection generation must not re-enable a write. */
export function pendingResolutionAllowed(connection: ConnectionState, writable: boolean, connectionGeneration: number, refreshedGeneration: number): boolean {
  return connection === "live" && writable && connectionGeneration !== 0 && connectionGeneration === refreshedGeneration;
}

function usePendingWriteAccess(connection: ConnectionState, writable: boolean, refreshKey: string, refetch: () => Promise<{ isSuccess: boolean }>) {
  const connectionKey = `${connection}:${writable}:${refreshKey}`;
  const seenConnectionKey = useRef<string | null>(null);
  const connectionGeneration = useRef(0);
  if (seenConnectionKey.current !== connectionKey) {
    seenConnectionKey.current = connectionKey;
    connectionGeneration.current += 1;
  }
  const [refreshedGeneration, setRefreshedGeneration] = useState(0);
  const allowed = pendingResolutionAllowed(connection, writable, connectionGeneration.current, refreshedGeneration);
  const allowedRef = useRef(false);
  allowedRef.current = allowed;

  useEffect(() => {
    const generation = connectionGeneration.current;
    if (connection !== "live" || !writable) return;
    void refetch().then((result) => {
      if (result.isSuccess && connectionGeneration.current === generation) setRefreshedGeneration(generation);
    }).catch(() => undefined);
  }, [connection, writable, refreshKey, refetch]);

  return { writable: allowed, canResolve: () => allowedRef.current };
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: Array<{ label: string; description: string }>;
  isSecret: boolean;
}

export function userInputQuestions(value: unknown): UserInputQuestion[] {
  const summary = asRecord(value);
  if (!Array.isArray(summary.questions)) return [];
  return summary.questions.flatMap((raw, index) => {
    const question = asRecord(raw);
    const id = textValue(question.id) || textValue(question.header) || `answer-${index + 1}`;
    const options = Array.isArray(question.options) ? question.options.flatMap((rawOption) => {
      if (typeof rawOption === "string") return rawOption.trim() === "" ? [] : [{ label: rawOption.trim(), description: "" }];
      const option = asRecord(rawOption);
      const label = textValue(option.label).trim();
      return label === "" ? [] : [{ label, description: textValue(option.description).trim() }];
    }) : [];
    return [{
      id,
      header: textValue(question.header),
      question: textValue(question.question) || textValue(question.title) || textValue(question.header) || "补充信息",
      options,
      isSecret: question.isSecret === true,
    }];
  });
}

export function userInputAnswerPayload(questions: readonly UserInputQuestion[], answers: Readonly<Record<string, string>>): Record<string, { answers: string[] }> {
  return Object.fromEntries(questions.map((question) => [question.id, { answers: [answers[question.id]?.trim() ?? ""] }]));
}

const DEMO_MODELS: ModelChoice[] = [
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
];
const DEMO_PROJECTS: DisplayProject[] = [
  { id: "demo-relay", name: "Fangcun", roots: ["C:\\Projects\\fangcun"] },
  { id: "demo-studio", name: "SampleStudio", roots: ["C:\\Projects\\sample-studio"] },
];

function useAppearance(): AppearanceState {
  const [initial] = useState(() => loadThemeChoice(localStorage));
  const [theme, setThemeState] = useState<ThemeName>(initial.theme);
  const [autoNight, setAutoNightState] = useState<boolean>(initial.autoNight);
  const [isNight, setIsNight] = useState<boolean>(() => systemNight());
  const [density, setDensityState] = useState<DensityMode>(() => storedChoice(DENSITY_KEY, ["comfortable", "compact"], "comfortable"));

  useEffect(() => {
    if (window.FangcunAndroidAppearance?.isSystemNight || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setIsNight(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const resolvedTheme = resolveTheme(theme, autoNight, isNight);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.dataset.themeChoice = theme;
    document.documentElement.dataset.density = density;
    try {
      localStorage.setItem(THEME_KEY, theme);
      localStorage.setItem(AUTO_NIGHT_KEY, autoNight ? "1" : "0");
      localStorage.setItem(DENSITY_KEY, density);
    } catch {
      // Ignore storage failures in restricted browsers.
    }
    syncSystemAppearance(resolvedTheme);
  }, [theme, autoNight, resolvedTheme, density]);

  return {
    theme,
    resolvedTheme,
    autoNight,
    density,
    setTheme: setThemeState,
    setAutoNight: setAutoNightState,
    setDensity: setDensityState,
  };
}

function storedChoice<T extends string>(key: string, choices: readonly T[], fallback: T): T {
  const value = localStorage.getItem(key);
  return value !== null && choices.includes(value as T) ? value as T : fallback;
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("preview") === "phone") return <PhonePreview params={params} />;
  const demo = params.get("demo") === "1";
  return demo ? <DemoApp /> : <LiveGate />;
}

function PhonePreview({ params }: { params: URLSearchParams }) {
  const childParams = new URLSearchParams(params);
  childParams.delete("preview");
  const query = childParams.toString();
  const source = `${window.location.pathname}${query === "" ? "" : `?${query}`}${window.location.hash}`;
  return (
    <main className="phone-preview-stage">
      <iframe className="phone-preview-frame" title="Fangcun 手机预览" src={source} />
    </main>
  );
}

function LiveGate() {
  const location = useLocation();
  const health = useQuery({ queryKey: ["health"], queryFn: gatewayApi.health, retry: false, refetchInterval: 10_000 });
  useEffect(() => {
    const onAuthLost = () => { void health.refetch(); };
    window.addEventListener("fangcun-auth-lost", onAuthLost);
    return () => window.removeEventListener("fangcun-auth-lost", onAuthLost);
  }, [health]);
  if (location.pathname === "/pair" && !isDesktopEnvironment()) return <PairPage />;
  if (health.isLoading) return <LoadingPage />;
  if (health.error instanceof GatewayApiError && health.error.status === 401 && isDesktopEnvironment()) return <DesktopBootstrapRecovery failure={{ state: "failed", reason: "exchange-failed" }} />;
  if (health.error instanceof GatewayApiError && health.error.status === 401) return <PairPage />;
  if (health.isError || health.data === undefined) return <ConnectionFailure error={health.error} onRetry={() => void health.refetch()} />;
  return <LiveApp health={health.data} />;
}

function useWideDesktopViewport(): boolean {
  const [wide, setWide] = useState(() => {
    if (typeof window === "undefined") return true;
    if (navigator.userAgent.includes("FangcunAndroid/")) return false;
    return typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 901px)").matches : window.innerWidth >= 901;
  });
  useEffect(() => {
    if (navigator.userAgent.includes("FangcunAndroid/") || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 901px)");
    const sync = () => setWide(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return wide;
}

function LiveApp({ health }: { health: Health }) {
  const location = useLocation();
  const codexReady = health.state === "ready";
  const hostConnection = useGatewayEvents(true, codexReady);
  const connection = backendConnection(hostConnection, health.state);
  const wideViewport = useWideDesktopViewport();
  const showCodexRail = /^\/(?:threads|pending)(?:\/|$)/u.test(location.pathname);
  const [pendingOpen, setPendingOpen] = useState(false);
  const appearance = useAppearance();
  const pending = useQuery({ queryKey: ["pending"], queryFn: gatewayApi.pending, enabled: codexReady, refetchInterval: connection === "live" ? 20_000 : false });
  const actionablePending = (pending.data ?? []).filter(isUserActionablePending);
  return (
    <div className={`app-shell ${showCodexRail ? "" : "is-no-rail"} ${wideViewport ? "" : "m2"}`}>
      <BrandSvgDefs />
      <AndroidGatewaySync health={health} />
      <AndroidCompletionObserver enabled={codexReady && hostConnection !== "live"} />
      {wideViewport && <LiveSidebar hostConnection={hostConnection} codexConnection={connection} pendingCount={actionablePending.length} />}
      <MainStage>
        <Routes>
          <Route path="/" element={<Navigate to="/antigravity" replace />} />
          <Route path="/pair" element={<Navigate to="/antigravity" replace />} />
          <Route path="/threads" element={<LiveThreadIndex connection={connection} />} />
          <Route path="/dsh-workspace/*" element={<DshPage />} />
          <Route path="/antigravity/:conversationId/swarm" element={<SwarmBoardPage />} />
          <Route path="/antigravity/*" element={<AntigravityPage />} />
          <Route path="/threads/:threadId" element={<LiveThreadPage connection={connection} health={health} onOpenPending={() => setPendingOpen(true)} />} />
          <Route path="/markdown-preview" element={<FilePreviewPage />} />
          <Route path="/file-preview" element={<FilePreviewPage />} />
          <Route path="/pending" element={<LivePendingPage connection={connection} writable={health.writeEnabled} />} />
          <Route path="/connection" element={<DesktopConnectionPage />} />
          <Route path="/settings" element={<LiveSettingsPage hostConnection={hostConnection} health={health} appearance={appearance} pendingCount={actionablePending.length} />} />
          <Route path="*" element={<Navigate to="/antigravity" replace />} />
        </Routes>
      </MainStage>
      {showCodexRail && <LiveActivityRail open={pendingOpen} onClose={() => setPendingOpen(false)} connection={connection} writable={health.writeEnabled} />}
      {!wideViewport && <Dock pendingCount={actionablePending.length} />}
    </div>
  );
}

function AndroidGatewaySync({ health }: { health: Health }) {
  const android = navigator.userAgent.includes("FangcunAndroid/");
  const lanOrigin = health.clientOrigins?.lan[0] ?? null;
  const publicOrigin = health.clientOrigins?.public[0] ?? null;
  useEffect(() => {
    if (android) configureAndroidGateways(health, window);
  }, [android, lanOrigin, publicOrigin]);
  return null;
}

function DemoApp() {
  const location = useLocation();
  const navigate = useNavigate();
  const [connection, setConnection] = useState<ConnectionState>("live");
  const [pendingOpen, setPendingOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const wideViewport = useWideDesktopViewport();
  const showCodexRail = /^\/(?:threads|pending)(?:\/|$)/u.test(location.pathname);
  const appearance = useAppearance();
  if (location.pathname === "/pair") return <PairPage demo />;
  return (
    <div className={`app-shell ${showCodexRail ? "" : "is-no-rail"} ${wideViewport ? "" : "m2"}`}>
      <BrandSvgDefs />
      {wideViewport && <DesktopSidebar connection={connection} onCreateThread={() => setCreateOpen(true)} />}
      <MainStage>
        <Routes>
          <Route path="/" element={<Navigate to="/antigravity?demo=1" replace />} />
          <Route path="/pair" element={<PairPage demo />} />
          <Route path="/threads" element={<ThreadIndex />} />
          <Route path="/dsh-workspace/*" element={<DshPage demo />} />
          <Route path="/antigravity/:conversationId/swarm" element={<SwarmBoardPage />} />
          <Route path="/antigravity/*" element={<AntigravityPage demo />} />
          <Route path="/threads/:threadId" element={<ThreadPage connection={connection} onOpenPending={() => setPendingOpen(true)} />} />
          <Route path="/pending" element={<PendingPage />} />
          <Route path="/connection" element={<DesktopConnectionPage />} />
          <Route path="/settings" element={<SettingsPage connection={connection} setConnection={setConnection} appearance={appearance} />} />
          <Route path="*" element={<Navigate to="/antigravity?demo=1" replace />} />
        </Routes>
      </MainStage>
      {showCodexRail && <ActivityRail open={pendingOpen} onClose={() => setPendingOpen(false)} />}
      {!wideViewport && <Dock pendingCount={0} />}
      <NewThreadSheet open={createOpen} projects={DEMO_PROJECTS} loading={false} projectsError={null} createError={null} busy={false} modelChoices={DEMO_MODELS} onCreate={() => { setCreateOpen(false); navigate("/threads/demo?demo=1"); }} onClose={() => setCreateOpen(false)} />
    </div>
  );
}

function MainStage({ children }: { children: ReactNode }) {
  const location = useLocation();
  const threadDetail = /^\/(?:threads|antigravity|dsh-workspace)\/[^/]+$/u.test(location.pathname);
  return <main className={`main-stage ${threadDetail ? "is-thread-detail" : ""}`}>{children}</main>;
}

function ModelPicker({ open, options, model, inheritedModel = "", effort, onModel, onEffort, onClose }: {
  open: boolean;
  options: ModelChoice[];
  model: string;
  inheritedModel?: string;
  effort: string;
  onModel: (value: string) => void;
  onEffort: (value: string) => void;
  onClose: () => void;
}) {
  const choices = [{ id: "", label: "Codex 默认" }, ...options];
  const effortChoices = [["", "Codex 默认"], ...reasoningEffortsForModel(options, model || inheritedModel).map((value) => [value, effortLabel(value)])];
  return (
    <BottomSheet open={open} onClose={onClose} title="模型与推理强度" subtitle="发送设置" ariaLabel="选择模型与推理强度">
      <div className="model-picker-sheet">
        <div className="model-picker-group">
          <h3>模型</h3>
          <div>
            {choices.map((choice) => (
              <button type="button" key={choice.id || "default"} className={model === choice.id ? "is-selected" : ""} onClick={() => onModel(choice.id)}>
                <span>{choice.label}</span>{model === choice.id && <Check />}
              </button>
            ))}
          </div>
        </div>
        <div className="model-picker-group">
          <h3>推理强度</h3>
          <div>
            {effortChoices.map(([value, label]) => (
              <button type="button" key={value || "inherited"} className={effort === value ? "is-selected" : ""} onClick={() => onEffort(value!)}>
                <span>{label}</span>{effort === value && <Check />}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="m2-go" onClick={onClose}>完成</button>
      </div>
    </BottomSheet>
  );
}

function UsageSheet({ open, contextUsage, onClose }: { open: boolean; contextUsage: ThreadContextUsage | null | undefined; onClose: () => void }) {
  const usage = useQuery({ queryKey: ["usage"], queryFn: gatewayApi.usage, enabled: open, staleTime: 30_000 });
  const limits = (usage.data?.limits ?? []).filter((limit) => limit.primary !== null || limit.secondary !== null);
  const contextPercent = contextUsage?.usedPercent ?? null;
  const contextSub = contextUsage
    ? `上下文 · ${formatInteger(contextUsage.inputTokens)}${contextUsage.modelContextWindowTokens === null ? " Tokens" : ` / ${formatInteger(contextUsage.modelContextWindowTokens)} Tokens`}`
    : "这个会话还没有可读取的模型输入记录";

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      tall
      title="上下文与额度"
      subtitle="实时读取 Codex"
      ariaLabel="查看使用额度"
      headerAction={
        <button type="button" className="m2-ib" aria-label="刷新额度" disabled={usage.isFetching} onClick={() => void usage.refetch()}>
          <RefreshCw size={17} className={usage.isFetching ? "spin" : ""} />
        </button>
      }
    >
      <Gauge percent={contextPercent} subtitle={contextSub} />
      {contextUsage && (
        <>
          <div className="m2-stats">
            <div className="m2-stat"><small>估算大小</small><b className="tnum">约 {formatCompactNumber(contextUsage.estimatedKilobytes)} KB</b></div>
            <div className="m2-stat"><small>账户方案</small><b>{planTypeLabel(usage.data?.planType ?? null)}</b></div>
          </div>
          <p className="m2-usage-note">KB 按 Codex 的 Token 数以 4 字节/Token 换算，仅作直观参考；占用比例使用 Codex 原始上下文窗口数据。</p>
        </>
      )}

      {usage.isLoading && <p className="m2-banner" role="status">正在读取额度…</p>}
      {usage.error && <InlineError error={usage.error} />}
      {!usage.isLoading && !usage.error && limits.length === 0 && (
        <div className="m2-qcard">
          <strong>账户额度<span>{planTypeLabel(usage.data?.planType ?? null)}</span></strong>
          <p className="m2-usage-note" style={{ marginTop: 0 }}>Codex 当前没有返回可显示的额度窗口。</p>
        </div>
      )}
      {limits.map((limit, index) => <UsageLimitCard key={limit.id ?? `limit-${index}`} limit={limit} />)}
      {usage.data?.resetCreditsAvailable !== null && usage.data?.resetCreditsAvailable !== undefined && usage.data.resetCreditsAvailable > 0 && (
        <p className="m2-usage-note">可用额度重置次数：{usage.data.resetCreditsAvailable}</p>
      )}
    </BottomSheet>
  );
}

function UsageLimitCard({ limit }: { limit: UsageLimit }) {
  const windows = [["主要额度", limit.primary], ["次要额度", limit.secondary]] as const;
  return (
    <section className="m2-qcard">
      <strong>{limit.name?.trim() || usageLimitLabel(limit.id)}<span>共享额度</span></strong>
      {windows.flatMap(([fallback, window]) => window === null ? [] : [<UsageWindowRow key={fallback} fallback={fallback} window={window} />])}
    </section>
  );
}

function UsageWindowRow({ fallback, window }: { fallback: string; window: UsageWindow }) {
  const remaining = Math.max(0, 100 - window.usedPercent);
  return (
    <div>
      <div className="m2-qrow">
        <span>{usageWindowLabel(window.windowDurationMins, fallback)}</span>
        <SegBar percent={remaining} />
        <b className="tnum">{formatCompactNumber(remaining)}%</b>
      </div>
      <p className="m2-qreset tnum">已用 {formatCompactNumber(window.usedPercent)}%{window.resetsAt === null ? "" : ` · ${formatDateTime(window.resetsAt)} 重置`}</p>
    </div>
  );
}

function effortLabel(value: string): string {
  return value === "low" ? "低" : value === "medium" ? "中" : value === "high" ? "高" : value === "xhigh" ? "极高" : value === "max" ? "最大" : value === "ultra" ? "Ultra" : value || "默认";
}

function modelLabel(options: ModelChoice[], model: string): string {
  return options.find((item) => item.id === model)?.label ?? (model || "默认");
}

function branchableAssistantIds(items: readonly TimelineValue[]): Set<string> {
  const lastByTurn = new Map<string, string>();
  for (const item of items) {
    if (item.type === "assistant" && "turnId" in item && item.turnId) lastByTurn.set(item.turnId, item.id);
  }
  return new Set(lastByTurn.values());
}

function useLiveThreads(
  archived = false,
  searchTerm = "",
  refetchInterval: number | false = false,
  refetchIntervalInBackground = false,
  enabled = true,
) {
  return useInfiniteQuery({
    queryKey: ["threads", archived, searchTerm.trim()],
    queryFn: ({ pageParam }) => gatewayApi.threads(archived, searchTerm, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled,
    refetchInterval,
    refetchIntervalInBackground,
  });
}

function threadResults(query: ReturnType<typeof useLiveThreads>): DisplayThread[] {
  return (query.data?.pages ?? []).flatMap((page) => page.data.map(normalizeThread).filter((thread): thread is DisplayThread => thread !== null));
}

function displayThreadsForConnection(threads: readonly DisplayThread[], connection: ConnectionState): DisplayThread[] {
  return connection === "live" ? [...threads] : threads.map((thread) => thread.state === "running" ? { ...thread, state: "unknown" } : thread);
}

function AndroidCompletionObserver({ enabled }: { enabled: boolean }) {
  const android = navigator.userAgent.includes("FangcunAndroid/");
  const threads = useLiveThreads(false, "", android && enabled ? 15_000 : false, android && enabled, false);
  const initialized = useRef(false);
  const previousRunning = useRef(new Map<string, string>());
  useEffect(() => {
    if (!android || !threads.isSuccess) return;
    const transition = relayCompletionTransitions(previousRunning.current, threadResults(threads));
    if (initialized.current) {
      for (const completed of transition.completed) {
        window.FangcunAndroidNotifications?.notifyTaskEvent("turn_completed", completed.threadId, completed.turnId);
      }
    }
    previousRunning.current = transition.running;
    initialized.current = true;
  }, [android, threads.dataUpdatedAt, threads.isSuccess]);
  return null;
}

function projectResults(projects: unknown[]): DisplayProject[] {
  return projects.map(normalizeProject).filter((project): project is DisplayProject => project !== null);
}

function useThreadCreator(onCreated?: () => void) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const createCommand = useRef<string | null>(null);
  const createTarget = useRef<string | null | undefined>(undefined);
  return useMutation({
    mutationFn: ({ projectId, initialPrompt, model, effort }: { projectId: string | null; initialPrompt: string; model: string; effort: string }) => {
      const targetKey = `${projectId ?? "other"}\0${initialPrompt.trim()}\0${model.trim()}\0${effort.trim()}`;
      if (createTarget.current !== targetKey) createCommand.current = null;
      createTarget.current = targetKey;
      return gatewayApi.startThread(createCommand.current ??= commandId(), projectId, initialPrompt, model, effort);
    },
    onSuccess: async (result) => {
      createCommand.current = null;
      createTarget.current = undefined;
      await Promise.all([
        client.invalidateQueries({ queryKey: ["threads"] }),
        client.invalidateQueries({ queryKey: ["projects"] }),
      ]);
      onCreated?.();
      const id = extractThreadId(result);
      navigate(id === null ? "/threads" : `/threads/${id}`);
    },
  });
}

function NewThreadSheet({ open, projects, loading, projectsError, createError, busy, modelChoices, onCreate, onClose }: {
  open: boolean;
  projects: DisplayProject[];
  loading: boolean;
  projectsError: unknown;
  createError: unknown;
  busy: boolean;
  modelChoices?: ModelChoice[];
  onCreate: (projectId: string | null, initialPrompt: string, model: string, effort: string) => void;
  onClose: () => void;
}) {
  const [initialPrompt, setInitialPrompt] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const models = useQuery({ queryKey: ["models"], queryFn: gatewayApi.models, staleTime: 10 * 60_000, enabled: open && modelChoices === undefined });
  const choices = modelChoices ?? modelOptions(models.data);
  const reasoningEfforts = reasoningEffortsForModel(choices, model);
  useEffect(() => { if (!open) { setInitialPrompt(""); setModel(""); setEffort(""); } }, [open]);
  return (
    <BottomSheet open={open} onClose={onClose} busy={busy} title="选择位置和模型" subtitle="新建 Codex 任务" ariaLabel="选择新任务位置和模型">
      <div className="new-thread-sheet">
        <label className="new-thread-prompt"><span>第一条消息</span><textarea value={initialPrompt} onChange={(event) => setInitialPrompt(event.target.value)} rows={3} placeholder="告诉 Codex 要做什么…" disabled={busy} /></label>
        <label className="new-thread-model"><span>模型</span><select value={model} onChange={(event) => { const next = event.target.value; setModel(next); if (!choices.find((choice) => choice.id === next)?.reasoningEfforts.includes(effort)) setEffort(""); }} disabled={busy || models.isLoading}><option value="">Codex 默认</option>{choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}</select></label>
        <label className="new-thread-model"><span>思考强度</span><select value={effort} onChange={(event) => setEffort(event.target.value)} disabled={busy || model === "" || reasoningEfforts.length === 0}><option value="">Codex 默认</option>{reasoningEfforts.map((value) => <option key={value} value={value}>{effortLabel(value)}</option>)}</select></label>
        {modelChoices === undefined && models.isError && <p className="new-thread-status">暂时无法读取模型，仍可使用 Codex 默认模型创建。</p>}
        <div className="new-thread-options">
          <button type="button" disabled={busy || !initialPrompt.trim()} onClick={() => onCreate(null, initialPrompt, model, effort)}>
            <span><MessageSquare /></span><p><strong>其他会话</strong><small>不归入项目，使用电脑默认工作目录</small></p><Plus />
          </button>
          {projects.map((project) => <button type="button" key={project.id} disabled={busy || !initialPrompt.trim()} onClick={() => onCreate(project.id, initialPrompt, model, effort)}>
            <span><Folder /></span><p><strong>{project.name}</strong><small>{project.roots[0] ?? "项目工作目录"}</small></p><Plus />
          </button>)}
        </div>
        {loading && <p className="new-thread-status">正在读取电脑项目…</p>}
        {projectsError !== null && projectsError !== undefined && <InlineError error={projectsError} />}
        {createError !== null && createError !== undefined && <InlineError error={createError} />}
        {busy && <p className="new-thread-status"><RefreshCw className="spin" />正在电脑上创建任务…</p>}
      </div>
    </BottomSheet>
  );
}

function LiveSidebar({ hostConnection, codexConnection, pendingCount = 0 }: { hostConnection: ConnectionState; codexConnection: ConnectionState; pendingCount?: number }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const codexReady = codexConnection === "live";
  const inAntigravity = location.pathname.startsWith("/antigravity");
  const inDsh = location.pathname.startsWith("/dsh-workspace");
  const threads = useLiveThreads(false, query, false, false, codexReady);
  const projects = useQuery({ queryKey: ["projects"], queryFn: gatewayApi.allProjects, enabled: codexReady, staleTime: 60_000 });
  const createThread = useThreadCreator(() => setCreateOpen(false));
  const filtered = displayThreadsForConnection(threadResults(threads), codexConnection);
  const handleCreate = () => {
    if (inAntigravity) {
      navigate("/antigravity?new=1");
      return;
    }
    if (inDsh) {
      navigate("/dsh-workspace?new=1");
      return;
    }
    if (codexReady) {
      setCreateOpen(true);
      return;
    }
    navigate("/antigravity?new=1");
  };
  const createLabel = inAntigravity
    ? "新建反重力会话"
    : inDsh
      ? "新建 DSH 会话"
      : codexReady
        ? (createThread.isPending ? "正在创建" : "新建任务")
        : "新建反重力会话";
  return (
    <>
      <aside className="sidebar">
        <header className="sidebar-head"><Brand /><ConnectionPill state={hostConnection} /></header>
        <SidebarProviders />
        <button className="new-thread-button" type="button" disabled={!inAntigravity && !inDsh && codexReady && createThread.isPending} onClick={handleCreate}><Plus size={18} />{createLabel}</button>
        {codexReady ? (
          <>
            <section className="workspace-card"><span className="eyebrow">固定工作区</span><span className="workspace-name"><Folder size={16} />当前 Gateway 工作区</span></section>
            <label className="search-box"><Search size={16} aria-hidden="true" /><span className="sr-only">搜索会话</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索当前会话" /><kbd>⌘K</kbd></label>
            <div className="sidebar-section-title"><span>最近会话</span><button type="button" aria-label="刷新会话" onClick={() => void threads.refetch()}><RefreshCw size={16} /></button></div>
            <nav className="thread-list" aria-label="最近会话">
              {threads.isLoading && <ListSkeleton />}
              {threads.isError && <InlineError error={threads.error} />}
              {filtered.map((thread) => <ThreadRow key={thread.id} thread={thread} />)}
              {!threads.isLoading && filtered.length === 0 && <p className="list-empty">没有匹配的会话</p>}
              {threads.hasNextPage && <button type="button" className="load-more" disabled={threads.isFetchingNextPage} onClick={() => void threads.fetchNextPage()}>{threads.isFetchingNextPage ? "正在加载" : "加载更早会话"}</button>}
            </nav>
          </>
        ) : (
          <section className="sidebar-offline-note" role="status">
            <strong>Codex 未运行</strong>
            <p>电脑网关在线，反重力与 DSH 可正常使用。</p>
          </section>
        )}
        <nav className="sidebar-foot" aria-label="其他页面"><NavLink to="/pending"><Inbox size={17} /><span>待办</span>{pendingCount > 0 && <b className="tnum">{pendingCount}</b>}</NavLink>{isDesktopEnvironment() && <NavLink to="/connection"><Radio size={17} /><span>连接</span></NavLink>}<NavLink to="/settings"><Settings size={17} /><span>设置</span></NavLink></nav>
      </aside>
      <NewThreadSheet open={createOpen} projects={projects.isSuccess ? projectResults(projects.data) : []} loading={projects.isLoading} projectsError={projects.error} createError={createThread.error} busy={createThread.isPending} onCreate={(projectId, initialPrompt, model, effort) => createThread.mutate({ projectId, initialPrompt, model, effort })} onClose={() => setCreateOpen(false)} />
    </>
  );
}

function RefreshButton({ onRefresh }: { onRefresh: () => Promise<unknown> }) {
  const [state, setState] = useState<"idle" | "refreshing" | "done" | "error">("idle");
  const resetTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
  }, []);
  const refresh = async () => {
    if (state === "refreshing") return;
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    setState("refreshing");
    try {
      await onRefresh();
      setState("done");
    } catch {
      setState("error");
    }
    resetTimer.current = window.setTimeout(() => setState("idle"), 1600);
  };
  const label = state === "refreshing" ? "刷新中" : state === "done" ? "已刷新" : state === "error" ? "刷新失败" : "刷新";
  return <button type="button" className={`refresh-button is-${state}`} disabled={state === "refreshing"} aria-live="polite" onClick={() => void refresh()}><RefreshCw className={state === "refreshing" ? "spin" : undefined} size={16} />{label}</button>;
}

function LiveThreadIndex({ connection }: { connection: ConnectionState }) {
  const navigate = useNavigate();
  const location = useLocation();
  const client = useQueryClient();
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [mode, setMode] = useState<"recent" | "projects" | "running" | "waiting" | "archived">("recent");
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("new") === "1") {
      params.delete("new");
      const next = params.toString();
      navigate(`${location.pathname}${next ? `?${next}` : ""}`, { replace: true });
      if (connection === "live") setCreateOpen(true);
    }
  }, [location.search, location.pathname, connection, navigate]);

  const threads = useLiveThreads(mode === "archived", query);
  const summaryThreads = useLiveThreads(false, query);
  const projects = useQuery({ queryKey: ["projects"], queryFn: gatewayApi.allProjects, staleTime: 60_000 });
  const pending = useQuery({ queryKey: ["pending"], queryFn: gatewayApi.pending });
  const all = displayThreadsForConnection(threadResults(threads), connection);
  const summaryAll = displayThreadsForConnection(threadResults(summaryThreads), connection);
  const actionablePending = (pending.data ?? []).filter(isUserActionablePending);
  const actionableThreadIds = new Set(actionablePending.flatMap((item) => item.threadId === null ? [] : [item.threadId]));
  const running = runningThreads(summaryAll);
  const filtered = mode === "running" ? running : mode === "waiting" ? all.filter((thread) => actionableThreadIds.has(thread.id)) : all;
  const projectGroups = mode === "projects" && projects.isSuccess ? groupThreadsByProject(filtered, projectResults(projects.data)) : null;
  const runningCount = running.length;
  const waitingCount = actionablePending.length;
  const createThread = useThreadCreator(() => setCreateOpen(false));
  const refreshIndex = async () => {
    await Promise.all([
      client.refetchQueries({ queryKey: ["threads"], type: "active" }, { throwOnError: true }),
      client.refetchQueries({ queryKey: ["projects"], type: "active" }, { throwOnError: true }),
      client.refetchQueries({ queryKey: ["pending"], type: "active" }, { throwOnError: true }),
    ]);
  };
  const hero = running[0];
  const leadPending = actionablePending[0];
  const now = new Date();
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const dateLabel = `${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;

  return (
    <>
    <section className="mobile-page thread-index m2-home">
      <div className="m2-htop">
        <span className="m2-date">{dateLabel}</span>
        <div className="m2-hbtns">
          <button type="button" className="m2-ib" aria-label="新建任务" title="新建任务" disabled={connection !== "live" || createThread.isPending} onClick={() => setCreateOpen(true)}>
            <Plus size={18} />
          </button>
          <button type="button" className="m2-ib" aria-label="搜索会话" aria-expanded={searchOpen} onClick={() => setSearchOpen((v) => !v)}>
            <Search size={18} />
          </button>
          <button type="button" className="m2-ib" aria-label="刷新会话列表" onClick={() => void refreshIndex()}>
            <RefreshCw size={18} />
          </button>
        </div>
      </div>

      <h1 className="m2-greet m2-grad-text">Codex</h1>
      <div className="m2-live">
        <span>
          <span className={connection === "live" ? "m2-okdot" : "m2-wdot"} aria-hidden="true" />
          <span>{connection === "live" ? "电脑在线 · 会话实时同步" : "当前只读 · 草稿仍会保留"}</span>
        </span>
      </div>

      {searchOpen && (
        <div className="m2-search-wrap">
          <label className="m2-search">
            <Search size={17} aria-hidden="true" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索会话" />
            {query && <button type="button" className="m2-search-clear" aria-label="清除搜索" onClick={() => setQuery("")}><X size={14} /></button>}
          </label>
        </div>
      )}

      {hero ? (
        <Link className="m2-hero" to={`/threads/${hero.id}`}>
          <div className="m2-hero-k">
            <RunGlyph />
            <span>正在工作</span>
            <span className="m2-hero-cnt tnum">{runningCount}</span>
          </div>
          <div className="m2-hero-t">{hero.title}</div>
          <div className="m2-hero-m tnum">{hero.workspace} · {hero.updated}</div>
          <WaveBars />
          <div className="m2-hero-f">
            <span>{running.length > 1 ? <>另 {running.length - 1} 个：<b>{running[1]!.title}</b></> : "点击查看实时进度"}</span>
            <span className="m2-hero-go" aria-hidden="true"><ChevronRight size={18} /></span>
          </div>
        </Link>
      ) : (
        <div className="m2-hero-idle">
          <RunGlyph staticMode />
          <span>没有正在运行的任务</span>
        </div>
      )}

      {leadPending && (
        <div className={`m2-stack ${waitingCount > 1 ? "has-stack" : ""}`}>
          <Link className="m2-wcard" to={leadPending.threadId ? `/threads/${leadPending.threadId}` : "/pending"}>
            <span className="m2-wic" aria-hidden="true"><CircleAlert size={20} /></span>
            <span className="m2-wcard-copy">
              <strong>{pendingTitle(leadPending.kind)}{waitingCount > 1 ? ` +${waitingCount - 1}` : ""}</strong>
              <small>需要你补充信息或确认</small>
            </span>
            <span className="m2-wbtn">去处理</span>
          </Link>
        </div>
      )}

      <div className="m2-sh">
        <h2>全部会话</h2>
      </div>

      <div className="m2-fl" role="group" aria-label="会话筛选">
        <button className={`m2-chip ${mode === "recent" ? "is-active" : ""}`} type="button" onClick={() => setMode("recent")}>最近</button>
        <button className={`m2-chip ${mode === "projects" ? "is-active" : ""}`} type="button" onClick={() => setMode("projects")}>项目</button>
        <button className={`m2-chip ${mode === "running" ? "is-active" : ""}`} type="button" onClick={() => setMode("running")}>运行中{runningCount > 0 && <em className="tnum">{runningCount}</em>}</button>
        <button className={`m2-chip ${mode === "waiting" ? "is-active" : ""}`} type="button" onClick={() => setMode("waiting")}>等我{waitingCount > 0 && <em className="tnum">{waitingCount}</em>}</button>
        <button className={`m2-chip ${mode === "archived" ? "is-active" : ""}`} type="button" onClick={() => setMode("archived")}>已归档</button>
      </div>

      <div className="m2-list">
        {threads.isLoading && <ListSkeleton />}
        {threads.isError && <InlineError error={threads.error} />}
        {!threads.isLoading && !threads.isError && mode !== "projects" && filtered.map((thread) => (
          <button key={thread.id} type="button" className="m2-it" onClick={() => navigate(`/threads/${thread.id}${mode === "archived" ? "?archived=1" : ""}`)}>
            <Avatar name={thread.workspace || thread.title} state={thread.state} />
            <strong>{thread.title}</strong>
            <time className="tnum">{thread.updated}</time>
            <span className="m2-it-meta">
              <b className={`is-${thread.state}`}>{stateLabel(thread.state)}</b>
              <span>·</span>
              <span>{thread.workspace}</span>
            </span>
          </button>
        ))}
        {!threads.isLoading && !threads.isError && mode === "projects" && projectGroups !== null && (
          <ProjectFolderGroups groups={projectGroups} onOpenThread={(thread) => navigate(`/threads/${thread.id}`)} onCreateProject={() => setCreateOpen(true)} creatingProjectId={null} createError={createThread.error} />
        )}
        {!threads.isLoading && !threads.isError && mode === "projects" && projects.isError && <InlineError error={projects.error} />}
        {!threads.isLoading && !threads.isError && mode === "projects" && !projects.isError && projectGroups === null && <ListSkeleton />}
        {!threads.isLoading && !threads.isError && filtered.length === 0 && (mode !== "projects" || projectGroups !== null) && (
          <div className="m2-empty">
            <RunGlyph staticMode />
            <span>这个筛选下没有会话</span>
          </div>
        )}
        {threads.hasNextPage && (
          <button type="button" className="m2-load-pill" disabled={threads.isFetchingNextPage} onClick={() => void threads.fetchNextPage()}>
            {threads.isFetchingNextPage ? "正在加载" : "加载更早会话"}
          </button>
        )}
      </div>
    </section>
    <NewThreadSheet open={createOpen} projects={projects.isSuccess ? projectResults(projects.data) : []} loading={projects.isLoading} projectsError={projects.error} createError={createThread.error} busy={createThread.isPending} onCreate={(projectId, initialPrompt, model, effort) => createThread.mutate({ projectId, initialPrompt, model, effort })} onClose={() => setCreateOpen(false)} />
    </>
  );
}

function ProjectFolderGroups({ groups, onOpenThread, onCreateProject, creatingProjectId, createError }: {
  groups: ReturnType<typeof groupThreadsByProject>;
  onOpenThread: (thread: DisplayThread) => void;
  onCreateProject: (projectId: string) => void;
  creatingProjectId: string | null;
  createError: unknown;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleGroup = (groupId: string) => setExpanded((current) => {
    const next = new Set(current);
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    return next;
  });
  return (
    <section className="m2-proj-list" style={{ margin: "6px 0 0" }} aria-label="按项目浏览">
      {createError !== null && createError !== undefined && <InlineError error={createError} />}
      {groups.map((group) => {
        const groupId = group.id === null ? "unassigned" : group.id;
        const isExpanded = expanded.has(groupId);
        return (
          <section className={`m2-proj-card ${isExpanded ? "is-open" : ""}`} key={groupId}>
            <div className="m2-proj-head">
              <button className="m2-proj-toggle" type="button" aria-expanded={isExpanded} onClick={() => toggleGroup(groupId)}>
                <span className="m2-proj-ic"><Folder size={19} /></span>
                <span className="m2-proj-copy"><strong>{group.name}</strong><small>{group.threads.length} 个会话</small></span>
                <ChevronDown size={18} className="m2-proj-chev" />
              </button>
              {group.id !== null && (
                <button className="m2-proj-new" type="button" disabled={creatingProjectId !== null} onClick={() => onCreateProject(group.id!)} aria-label={`在${group.name}中新建任务`}>
                  {creatingProjectId === group.id ? <RefreshCw size={14} className="spin" /> : <Plus size={14} />}
                  <span>{creatingProjectId === group.id ? "创建中" : "新建"}</span>
                </button>
              )}
            </div>
            {isExpanded && (
              <div className="m2-proj-body">
                {group.threads.map((thread) => (
                  <button className="m2-it" key={thread.id} type="button" onClick={() => onOpenThread(thread)}>
                    <Avatar name={thread.workspace || thread.title} state={thread.state} />
                    <strong>{thread.title}</strong>
                    <time className="tnum">{thread.updated}</time>
                    <span className="m2-it-meta"><b className={`is-${thread.state}`}>{stateLabel(thread.state)}</b><span>·</span><span>{thread.preview}</span></span>
                  </button>
                ))}
                {group.threads.length === 0 && <p className="project-folder-empty">这个项目还没有会话</p>}
              </div>
            )}
          </section>
        );
      })}
    </section>
  );
}

function LiveThreadPage({ connection, health, onOpenPending }: { connection: ConnectionState; health: Health; onOpenPending: () => void }) {
  const { threadId = "" } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const wideViewport = useWideDesktopViewport();
  const pageRef = useRef<HTMLElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const lastScrollTop = useRef(0);
  const composerScrollLock = useRef(false);
  const sendOperation = useRef<SendOperation | null>(null);
  const interruptOperation = useRef<InterruptOperation | null>(null);
  const actionOperation = useRef<{ kind: string; id: string } | null>(null);
  const scrollCaptureTimer = useRef<number | null>(null);
  const [fastPollUntil, setFastPollUntil] = useState(0);
  const [unconfirmedSend, setUnconfirmedSend] = useState(false);
  const thread = useInfiniteQuery({
    queryKey: ["thread", threadId],
    queryFn: ({ pageParam }) => gatewayApi.thread(threadId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: threadId !== "",
    refetchInterval: (query) => {
      if (connection !== "live") return false;
      const latest = query.state.data?.pages[0];
      if (latest !== undefined && activeTurnId(latest) !== null) return 1_000;
      if (Date.now() < fastPollUntil) return 1_000;
      return false;
    },
  });
  const models = useQuery({ queryKey: ["models"], queryFn: gatewayApi.models, staleTime: 10 * 60_000 });
  const capabilities = useQuery({ queryKey: ["capabilities"], queryFn: gatewayApi.capabilities, staleTime: 10 * 60_000 });
  const pending = useQuery({ queryKey: ["pending", threadId], queryFn: () => gatewayApi.pendingForThread(threadId), enabled: threadId !== "", refetchInterval: connection === "live" ? 1_500 : false });
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [composerHidden, setComposerHidden] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [answerItemId, setAnswerItemId] = useState<string | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [copiedId, setCopiedId] = useState(false);
  const [nearBottom, setNearBottom] = useState(true);
  const [queuedNoticeId, setQueuedNoticeId] = useState<string | null>(null);
  const [voiceMode, setVoiceMode] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const full = composeThreadPages(thread.data?.pages ?? []);
  const selected = full === undefined ? null : normalizeThread(full.result.thread);
  const timeline = full === undefined ? [] : normalizeTimeline(full);
  const branchableReplies = branchableAssistantIds(timeline);
  const active = connection === "live" && full !== undefined ? activeTurnId(full) : null;
  const options = modelOptions(models.data);
  const canFork = hasGatewayCapability(capabilities.data, "threads.fork");
  const computerModel = full?.executionSettings?.model ?? "";
  const computerEffort = full?.executionSettings?.effort ?? "";
  const effectiveModel = model || computerModel;
  const effectiveEffort = effort || (model === "" ? validReasoningEffort(options, computerModel, computerEffort) : "");
  const settingsOverridden = model !== "" || effort !== "";
  const writable = connection === "live" && health.writeEnabled;
  const pendingWrite = usePendingWriteAccess(connection, writable, threadId, pending.refetch);
  const relevantPending = (pending.data ?? []).filter((item) => item.threadId === threadId && isUserActionablePending(item));
  const archived = new URLSearchParams(window.location.search).get("archived") === "1" || selected?.raw.archived === true;
  const draftKey = `fangcun.draft.${threadId}`;
  const olderLoadScroll = useRef<{ top: number; height: number } | null>(null);
  const initialTimelinePosition = useRef<string | null>(null);
  const timelineRestoreActive = useRef(false);
  const stopTimelineRestore = useRef<(() => void) | null>(null);
  const leavingForPreview = useRef(false);
  const queuedSendCount = full?.queuedSends?.length ?? 0;
  const queuedNoticeVisible = hasQueuedSend(full?.queuedSends, queuedNoticeId);

  useEffect(() => {
    sendOperation.current = null;
    interruptOperation.current = null;
    actionOperation.current = null;
    setUnconfirmedSend(false);
    setFastPollUntil(0);
    setDraft(localStorage.getItem(`fangcun.draft.${threadId}`) ?? "");
    setFiles([]);
    setModel("");
    setEffort("");
    setQueuedNoticeId(null);
    setComposerHidden(false);
    setModelPickerOpen(false);
    setUsageOpen(false);
  }, [threadId]);

  useEffect(() => () => {
    if (scrollCaptureTimer.current !== null) window.clearTimeout(scrollCaptureTimer.current);
  }, []);

  useEffect(() => {
    if (!unconfirmedSend || !sendOperation.current || full === undefined) return;
    const op = sendOperation.current;
    const inQueue = (full.queuedSends ?? []).some((queued) => queued.id === op.id);
    const lastUser = [...timeline].reverse().find((item) => item.type === "user");
    const matchedTimeline = lastUser && "text" in lastUser && typeof lastUser.text === "string" && lastUser.text.trim() === op.text;
    if (inQueue || (matchedTimeline && active !== null)) {
      sendOperation.current = null;
      setUnconfirmedSend(false);
      setDraft("");
      localStorage.removeItem(draftKey);
      setFiles([]);
    }
  }, [unconfirmedSend, full, timeline, active, draftKey]);

  useEffect(() => {
    if (draft.trim() === "") localStorage.removeItem(draftKey);
    else localStorage.setItem(draftKey, draft);
  }, [draft, draftKey]);

  useEffect(() => {
    if (queuedSendCount === 0) return;
    const timer = window.setInterval(() => {
      void client.invalidateQueries({ queryKey: ["thread", threadId] });
    }, 1_500);
    return () => window.clearInterval(timer);
  }, [client, queuedSendCount, threadId]);

  useEffect(() => {
    const element = timelineRef.current;
    if (element === null || initialTimelinePosition.current === threadId) return;
    const saved = readTimelinePosition(threadId);
    leavingForPreview.current = false;
    initialTimelinePosition.current = threadId;
    if (saved && !saved.atBottom) {
      timelineRestoreActive.current = true;
      setNearBottom(false);
      stopTimelineRestore.current = maintainTimelinePosition(element, saved, () => {
        timelineRestoreActive.current = false;
        lastScrollTop.current = element.scrollTop;
      });
      lastScrollTop.current = element.scrollTop;
    } else {
      element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
      lastScrollTop.current = element.scrollTop;
      setNearBottom(true);
    }
    return () => {
      const wasRestoring = timelineRestoreActive.current;
      stopTimelineRestore.current?.();
      stopTimelineRestore.current = null;
      if (!wasRestoring && !leavingForPreview.current && element.isConnected && element.clientHeight > 0) captureTimelinePosition(threadId, element);
      initialTimelinePosition.current = null;
    };
  }, [threadId, full !== undefined]);

  useEffect(() => {
    if (thread.isFetchingNextPage || olderLoadScroll.current === null) return;
    const snapshot = olderLoadScroll.current;
    const element = timelineRef.current;
    if (element === null) return;
    const frame = requestAnimationFrame(() => {
      element.scrollTop = snapshot.top + element.scrollHeight - snapshot.height;
      lastScrollTop.current = element.scrollTop;
      olderLoadScroll.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [thread.data?.pages.length, thread.isFetchingNextPage]);

  useEffect(() => {
    const element = timelineRef.current;
    if (initialTimelinePosition.current === threadId && element !== null && nearBottom && !timelineRestoreActive.current && olderLoadScroll.current === null) element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [timeline.length, active, nearBottom, thread.data?.pages.length]);

  const send = useMutation({
    mutationFn: async (override?: { text?: string; extraFiles?: File[] }) => {
      let operation = sendOperation.current;
      if (operation?.threadId !== threadId) operation = null;
      if (operation === null) {
        const text = (override?.text ?? draft).trim();
        if (text === "") throw new Error("消息不能为空");
        const combinedFiles = [...files, ...(override?.extraFiles ?? [])].slice(0, 10);
        operation = active !== null
          ? { id: commandId(), kind: "steer", threadId, turnId: active, text, files: combinedFiles, uploadIds: combinedFiles.map(() => commandId()) }
          : { id: commandId(), kind: "start", threadId, text, files: combinedFiles, uploadIds: combinedFiles.map(() => commandId()), model, effort: validReasoningEffort(options, effectiveModel, effort) };
        sendOperation.current = operation;
      }
      const uploaded = [] as Array<{ artifactId: string; kind: "image" | "file" }>;
      for (const [index, file] of operation.files.entries()) {
        if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} 超过 25 MB`);
        const artifact = await gatewayApi.upload(file, operation.uploadIds[index]!);
        uploaded.push({ artifactId: artifact.id, kind: file.type.startsWith("image/") ? "image" : "file" });
      }
      if (operation.kind === "steer") {
        return gatewayApi.steer(operation.threadId, operation.turnId, {
          text: operation.text,
          ...(uploaded.length === 0 ? {} : { attachments: uploaded }),
        }, operation.id);
      }
      return gatewayApi.startTurn(operation.threadId, {
        text: operation.text,
        ...(uploaded.length === 0 ? {} : { attachments: uploaded }),
        ...(operation.model === "" ? {} : { model: operation.model }),
        ...(operation.effort === "" ? {} : { effort: operation.effort }),
      }, operation.id);
    },
    onSuccess: async (result) => {
      const submittedClientMessageId = isQueuedSendResult(result) ? sendOperation.current?.id ?? null : null;
      sendOperation.current = null;
      setUnconfirmedSend(false);
      setFastPollUntil(Date.now() + 8_000);
      setDraft("");
      localStorage.removeItem(draftKey);
      setFiles([]);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["thread", threadId] }),
        client.invalidateQueries({ queryKey: ["threads"] }),
      ]);
      setQueuedNoticeId(submittedClientMessageId);
    },
    onError: (error) => {
      if (error instanceof GatewayApiError && (error.code === "COMMAND_OUTCOME_UNKNOWN" || error.status === 504)) {
        setUnconfirmedSend(true);
        setFastPollUntil(Date.now() + 8_000);
        return;
      }
      if (sendOperation.current?.kind === "steer") {
        sendOperation.current = null;
      }
    },
  });
  const interrupt = useMutation({
    mutationFn: () => {
      let operation = interruptOperation.current;
      if (operation?.threadId !== threadId) operation = null;
      operation ??= active === null ? null : { id: commandId(), threadId, turnId: active };
      if (operation === null) return Promise.reject(new Error("当前没有可中止的 turn"));
      interruptOperation.current = operation;
      return gatewayApi.interrupt(operation.threadId, operation.turnId, operation.id);
    },
    onSettled: async () => {
      interruptOperation.current = null;
      await Promise.all([
        client.invalidateQueries({ queryKey: ["thread", threadId] }),
        client.invalidateQueries({ queryKey: ["threads"] }),
      ]);
    },
  });
  const cancelQueued = useMutation({
    mutationFn: (queueId: string) => gatewayApi.cancelQueued(threadId, queueId, commandId()),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ["thread", threadId] });
    },
  });
  const prioritizeQueued = useMutation({
    mutationFn: (queueId: string) => gatewayApi.prioritizeQueued(threadId, queueId, commandId()),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ["thread", threadId] });
    },
  });

  function operationId(kind: string): string {
    if (actionOperation.current?.kind !== kind) actionOperation.current = { kind, id: commandId() };
    return actionOperation.current.id;
  }

  const renameThread = useMutation({
    mutationFn: () => gatewayApi.renameThread(threadId, renameValue.trim(), operationId("rename")),
    onSuccess: async () => {
      actionOperation.current = null;
      setRenameOpen(false);
      setActionsOpen(false);
      await Promise.all([client.invalidateQueries({ queryKey: ["thread", threadId] }), client.invalidateQueries({ queryKey: ["threads"] })]);
    },
  });
  const forkThread = useMutation({
    mutationFn: (lastTurnId: string) => gatewayApi.forkThread(threadId, lastTurnId, operationId(`fork:${lastTurnId}`)),
    onSuccess: async (result) => {
      actionOperation.current = null;
      await client.invalidateQueries({ queryKey: ["threads"] });
      const id = extractThreadId(result);
      navigate(id === null ? "/threads" : `/threads/${id}`);
    },
  });
  const archiveThread = useMutation({
    mutationFn: () => archived ? gatewayApi.unarchiveThread(threadId, operationId("unarchive")) : gatewayApi.archiveThread(threadId, operationId("archive")),
    onSuccess: async () => {
      actionOperation.current = null;
      await client.invalidateQueries({ queryKey: ["threads"] });
      navigate("/threads", { replace: true });
    },
  });

  const actionError = renameThread.error ?? archiveThread.error;
  const actionPending = renameThread.isPending || forkThread.isPending || archiveThread.isPending;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (writable && !send.isPending && !interrupt.isPending) {
      setVoiceError("");
      setVoiceNotice("");
      send.mutate(undefined);
    }
  }

  function handleSendVoice(captured: VoiceCaptureResult) {
    if (!writable || send.isPending || interrupt.isPending || unconfirmedSend) return;
    const sec = Math.max(1, Math.round(captured.durationMs / 1000));
    const voiceText = draft.trim() || `请收听我的语音消息（${sec} 秒）并直接处理。`;
    setVoiceError("");
    setVoiceNotice("");
    sendOperation.current = null;
    send.mutate({ text: voiceText, extraFiles: [captured.file] });
  }

  function loadOlder(): void {
    const element = timelineRef.current;
    if (element !== null) olderLoadScroll.current = { top: element.scrollTop, height: element.scrollHeight };
    void thread.fetchNextPage();
  }

  useEffect(() => {
    const form = composerRef.current;
    const page = pageRef.current;
    if (wideViewport || !form || !page || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      page.style.setProperty("--composer-h", `${Math.ceil(form.getBoundingClientRect().height)}px`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(form);
    return () => observer.disconnect();
  }, [wideViewport, thread.isLoading, full === undefined]);

  if (thread.isLoading) return <ThreadLoading />;
  if (thread.isError || full === undefined || selected === null) return <ConnectionFailure error={thread.error} onRetry={() => void thread.refetch()} compact />;
  const detailState = threadDetailState(selected.state, active, relevantPending.length > 0);
  const capsuleSub = `${stateLabel(detailState)} · ${modelLabel(options, effectiveModel)} · ${effortLabel(effectiveEffort)} · ${ownershipLabel(full.ownership)}`;
  return (
    <section ref={pageRef} className={`thread-page ${composerHidden ? "is-composer-hidden" : ""} ${files.length > 0 ? "has-composer-attachments" : ""}`}>
      <StatusCapsule
        title={selected.title}
        subtitle={capsuleSub}
        state={detailState}
        backLabel="返回会话列表"
        onBack={() => navigate("/threads")}
        onOpenMenu={() => { setRenameValue(selected.title); setActionsOpen(true); }}
        ringPercent={full.contextUsage?.usedPercent ?? null}
        onOpenUsage={() => setUsageOpen(true)}
        usageLabel="查看使用额度"
        hasAlert={relevantPending.length > 0}
      />
      {connection !== "live" && <OfflineBanner state={connection} />}
      <div className="timeline" ref={timelineRef} aria-label="会话消息" onClickCapture={event => {
        if ((event.target as HTMLElement).closest('a[href^="/file-preview"]')) {
          leavingForPreview.current = true;
          event.currentTarget.scrollTo({ top: event.currentTarget.scrollTop, behavior: "instant" });
          const saved = captureTimelinePosition(threadId, event.currentTarget);
          writeTimelinePosition(threadId, { ...saved, atBottom: false });
        }
      }} onScroll={(event) => {
        const element = event.currentTarget;
        const current = element.scrollTop;
        if (timelineRestoreActive.current || leavingForPreview.current) return;
        if (scrollCaptureTimer.current === null) {
          scrollCaptureTimer.current = window.setTimeout(() => {
            scrollCaptureTimer.current = null;
            const latestEl = timelineRef.current;
            if (latestEl !== null && latestEl.isConnected && !timelineRestoreActive.current && !leavingForPreview.current) {
              captureTimelinePosition(threadId, latestEl);
            }
          }, 200);
        }
        const delta = current - lastScrollTop.current;
        setNearBottom(element.scrollHeight - current - element.clientHeight < 120);
        if (!composerScrollLock.current && Math.abs(delta) >= 10 && !composerRef.current?.contains(document.activeElement)) {
          const shouldHide = delta < 0;
          if (shouldHide !== composerHidden) {
            composerScrollLock.current = true;
            setComposerHidden(shouldHide);
            window.setTimeout(() => {
              composerScrollLock.current = false;
              lastScrollTop.current = timelineRef.current?.scrollTop ?? current;
            }, 220);
          }
        }
        lastScrollTop.current = current;
      }}>
        {thread.hasNextPage && <button type="button" className="m2-load-pill" disabled={thread.isFetchingNextPage} onClick={loadOlder}>{thread.isFetchingNextPage ? "正在加载" : "加载更早消息"}</button>}
        {thread.isFetchNextPageError && <InlineError error={new Error("无法加载更早消息")} />}
        <div className="date-separator"><span>会话历史</span></div>
        {timeline.length === 0 ? <div className="m2-empty"><RunGlyph staticMode /><strong>这是一个空会话</strong><span>在下方发送第一条消息。</span></div> : <TimelineStream items={timeline} live={connection === "live"} renderItem={(item) => <TimelineItem item={item} onAnswer={item.type === "assistant" && "unansweredQuestionIds" in item && (item.unansweredQuestionIds?.length ?? 0) > 0 ? () => setAnswerItemId(item.id) : undefined} answerDisabled={!writable} onFork={canFork && branchableReplies.has(item.id) ? (turnId) => forkThread.mutate(turnId) : undefined} forkState={forkThread.isPending && forkThread.variables === (item.type === "assistant" ? item.turnId : undefined) ? "pending" : "idle"} forkDisabled={!writable || forkThread.isPending} />} />}
        {(() => {
          const allQueued = full.queuedSends ?? [];
          const firstManageableQueuedId = allQueued.find((q) => !q.readOnly && q.status === "queued")?.id ?? null;
          return allQueued.map((queued, index) => {
            const officialDesktop = queued.source === "official-desktop";
            const unconfirmed = queued.status === "unknown";
            const canPrioritize = !queued.readOnly
              && queued.status === "queued"
              && firstManageableQueuedId !== null
              && queued.id !== firstManageableQueuedId;
            return <article className={`queued-send m2-queued ${officialDesktop ? "is-official" : ""}`} key={queued.id} role="status">
              <span className="m2-queued-ic"><Clock3 size={16} /></span>
              <div>
                <strong>{unconfirmed ? "消息接收状态待确认" : officialDesktop ? `电脑端 Codex 排队 · 第 ${index + 1} 条` : `等待当前任务结束 · 第 ${index + 1} 条`}</strong>
                <p>{queued.text}</p>
                <div className="m2-queued-foot">
                  <small>{unconfirmed ? "可能已发送；请检查任务记录，Relay 不会自动重发。" : officialDesktop
                    ? "由电脑端 Codex 管理 · 手机端同步显示（只读）"
                    : `Relay 会确认任务空闲后再启动，消息不会丢失${queued.attachments.length > 0 ? ` · ${queued.attachments.length} 个附件` : ""}`}</small>
                  {!queued.readOnly && (
                    <span className="m2-queued-actions">
                      {canPrioritize && (
                        <button
                          type="button"
                          className="is-primary"
                          disabled={prioritizeQueued.isPending || cancelQueued.isPending}
                          onClick={() => prioritizeQueued.mutate(queued.id)}
                        >
                          {prioritizeQueued.isPending && prioritizeQueued.variables === queued.id ? "插队中" : "插队"}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={cancelQueued.isPending || prioritizeQueued.isPending}
                        onClick={() => cancelQueued.mutate(queued.id)}
                      >
                        {cancelQueued.isPending && cancelQueued.variables === queued.id ? "正在处理" : unconfirmed ? "移除此提示" : "取消发送"}
                      </button>
                    </span>
                  )}
                </div>
              </div>
            </article>;
          });
        })()}
        {relevantPending.map((item) => <LivePendingCard key={item.requestId} pending={item} writable={pendingWrite.writable} canResolve={pendingWrite.canResolve} />)}
        {forkThread.error && <InlineError error={forkThread.error} />}
      </div>
      {!nearBottom && <button type="button" className="jump-latest" onClick={() => { stopTimelineRestore.current?.(); setComposerHidden(false); timelineRef.current?.scrollTo({ top: timelineRef.current.scrollHeight, behavior: "smooth" }); }}><ChevronDown />回到最新</button>}
      <form ref={composerRef} className={`composer m2-composer ${composerHidden ? "is-hidden" : ""}`} onSubmit={submit}>
        {active !== null && <div className="m2-composer-hint"><Clock3 size={13} aria-hidden="true" /><span>忙时自动排队</span></div>}
        {files.length > 0 && <div className="attachment-strip" aria-label="待发送附件">{files.map((file, index) => <ComposerAttachmentPreview key={`${file.name}-${file.lastModified}-${index}`} file={file} disabled={send.isPending} onRemove={() => { if (!unconfirmedSend) sendOperation.current = null; setFiles((items) => items.filter((_, itemIndex) => itemIndex !== index)); }} />)}</div>}
        {voiceNotice && !voiceError && <div className="m2-composer-alert" role="status"><span>{voiceNotice}</span></div>}
        {voiceMode ? (
          <VoiceHoldButton
            disabled={!writable || send.isPending || interrupt.isPending || unconfirmedSend}
            sending={send.isPending}
            queueMode={active !== null}
            onSendVoice={handleSendVoice}
            onStatusMessage={(message, isErr) => {
              if (!message) { setVoiceNotice(""); setVoiceError(""); return; }
              if (isErr) { setVoiceError(message); setVoiceNotice(""); }
              else { setVoiceError(""); setVoiceNotice(message); }
            }}
          />
        ) : (
          <textarea
            value={draft}
            onChange={(event) => { if (!unconfirmedSend) sendOperation.current = null; setQueuedNoticeId(null); setDraft(event.target.value); }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                composerRef.current?.requestSubmit();
              }
            }}
            placeholder={writable ? "告诉 Codex 接下来做什么…" : "当前只读，暂时不能发送"}
            disabled={!writable || send.isPending || interrupt.isPending}
            rows={2}
          />
        )}
        {queuedNoticeVisible && <div className="composer-notice" role="status"><Clock3 />消息已安全保存；Relay 会在任务真正空闲后发送。</div>}
        {unconfirmedSend && <div className="composer-notice" role="status"><CircleAlert />上次发送结果未确认；已锁定新发送以免重复提交。<button type="button" onClick={() => void thread.refetch()}>刷新核对</button><button type="button" onClick={() => { setUnconfirmedSend(false); sendOperation.current = null; }}>已核对解锁</button></div>}
        {(voiceError || send.error || interrupt.error || cancelQueued.error) && <div className="composer-error" role="alert">{voiceError || errorMessage(send.error ?? interrupt.error ?? cancelQueued.error)}</div>}
        <div className="m2-composer-row">
          <input ref={fileInput} type="file" hidden multiple onChange={(event) => { if (!unconfirmedSend) sendOperation.current = null; setQueuedNoticeId(null); const selectedFiles = Array.from(event.target.files ?? []); setFiles((current) => [...current, ...selectedFiles].slice(0, 10)); event.currentTarget.value = ""; }} />
          <button type="button" className="m2-cp-plus" aria-label="添加附件" disabled={!writable || send.isPending || interrupt.isPending || unconfirmedSend} onClick={() => fileInput.current?.click()}><Plus size={19} /></button>
          <VoiceModeToggle active={voiceMode} disabled={send.isPending} onToggle={() => { setVoiceNotice(""); setVoiceError(""); setVoiceMode((v) => !v); }} />
          <button type="button" className="m2-model-chip" disabled={send.isPending || active !== null} onClick={() => setModelPickerOpen(true)} aria-label={active === null ? "切换模型与推理强度" : "当前任务运行中，模型设置只读"}>
            <span>{settingsOverridden ? "下次：" : ""}{modelLabel(options, effectiveModel)} · {effortLabel(effectiveEffort)}</span>
            {active === null && <ChevronDown size={14} aria-hidden="true" />}
          </button>
          <span className="sp" />
          {active !== null && (
            <button type="button" className="m2-stop" aria-label="中止任务" disabled={!writable || interrupt.isPending} onClick={() => interrupt.mutate()}>
              <i aria-hidden="true" />
            </button>
          )}
          <button type="submit" className={`send-button m2-send ${active !== null ? "is-queue" : ""}`} disabled={!writable || !draft.trim() || send.isPending || interrupt.isPending || unconfirmedSend} aria-label={unconfirmedSend ? "等待核对上次发送" : send.isPending ? "正在发送" : "发送消息"}>
            {send.isPending ? <RefreshCw className="spin" size={17} /> : active !== null ? <><ArrowUp size={16} /><span>排队</span></> : <ArrowUp size={18} />}
          </button>
        </div>
      </form>
      <BottomSheet open={actionsOpen} onClose={() => setActionsOpen(false)} busy={actionPending} title={selected.title} subtitle="任务操作" ariaLabel="会话操作">
        {renameOpen ? (
          <form className="rename-form" onSubmit={(event) => { event.preventDefault(); if (renameValue.trim()) renameThread.mutate(); }}>
            <label><span>任务名称</span><input autoFocus value={renameValue} maxLength={120} onChange={(event) => { actionOperation.current = null; setRenameValue(event.target.value); }} /></label>
            <div>
              <button type="button" disabled={actionPending} onClick={() => setRenameOpen(false)}>取消</button>
              <button type="submit" className="primary-sheet-button" disabled={actionPending || !renameValue.trim()}>{renameThread.isPending ? "保存中" : "保存"}</button>
            </div>
          </form>
        ) : (
          <div className="m2-menu">
            {relevantPending.length > 0 && (
              <button type="button" className="m2-menu-item" onClick={() => { setActionsOpen(false); onOpenPending(); }}>
                <span className="m2-menu-ic"><CircleAlert size={18} /></span>
                <span><strong>处理待办（{relevantPending.length}）</strong><small>有需要你回答的问题</small></span>
                <ChevronRight size={17} />
              </button>
            )}
            <button type="button" className="m2-menu-item" disabled={actionPending} onClick={() => setRenameOpen(true)}>
              <span className="m2-menu-ic"><Sparkles size={18} /></span>
              <span><strong>重命名</strong><small>让任务更容易搜索</small></span>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="m2-menu-item" onClick={() => { void copyText(threadId).then(() => { setCopiedId(true); window.setTimeout(() => setCopiedId(false), 1600); }).catch(() => window.alert("复制失败，请选中任务 ID 后复制。")); }}>
              <span className="m2-menu-ic">{copiedId ? <CheckCircle2 size={18} /> : <Copy size={18} />}</span>
              <span><strong>{copiedId ? "已复制" : "复制任务 ID"}</strong><small>用于定位和排查</small></span>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="m2-menu-item" disabled={actionPending} onClick={() => { setActionsOpen(false); void thread.refetch(); }}>
              <span className="m2-menu-ic"><RefreshCw size={18} /></span>
              <span><strong>刷新真实状态</strong><small>重新读取电脑端记录</small></span>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="m2-menu-item is-danger" disabled={actionPending} onClick={() => archiveThread.mutate()}>
              <span className="m2-menu-ic">{archived ? <ArchiveRestore size={18} /> : <Archive size={18} />}</span>
              <span><strong>{archived ? "恢复任务" : "归档任务"}</strong><small>{archived ? "放回最近任务" : "从最近列表移除"}</small></span>
              <ChevronRight size={17} />
            </button>
          </div>
        )}
        {actionError && <InlineError error={actionError} />}
      </BottomSheet>
      <UsageSheet open={usageOpen} contextUsage={full.contextUsage} onClose={() => setUsageOpen(false)} />
      {answerItemId !== null && <AsyncQuestionAnswerSheet key={`${threadId}:${answerItemId}`} threadId={threadId} itemId={answerItemId} connection={connection} writable={writable} onClose={() => setAnswerItemId(null)} />}
      <ModelPicker open={modelPickerOpen} options={options} model={model} inheritedModel={computerModel} effort={effort} onModel={(value) => { if (!unconfirmedSend) sendOperation.current = null; setModel(value); setEffort((current) => validReasoningEffort(options, value || computerModel, current)); }} onEffort={(value) => { if (!unconfirmedSend) sendOperation.current = null; setEffort(validReasoningEffort(options, effectiveModel, value)); }} onClose={() => setModelPickerOpen(false)} />
    </section>
  );
}

function ComposerAttachmentPreview({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove: () => void }) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const image = file.type.startsWith("image/");
  useEffect(() => {
    if (!image) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file, image]);
  return (
    <article className={`composer-attachment ${image ? "is-image" : "is-file"}`}>
      {image && previewUrl !== null ? <img src={previewUrl} alt="" /> : <span className="composer-file-icon"><FileText /></span>}
      <p><strong>{file.name}</strong><small>{formatFileSize(file.size)}</small></p>
      <button type="button" disabled={disabled} onClick={onRemove} aria-label={`移除 ${file.name}`}><X /></button>
    </article>
  );
}

function LiveActivityRail({ open, onClose, connection, writable }: { open: boolean; onClose: () => void; connection: ConnectionState; writable: boolean }) {
  const location = useLocation();
  const threadId = /^\/threads\/([^/]+)$/u.exec(location.pathname)?.[1];
  const pending = useQuery({ queryKey: threadId ? ["pending", threadId] : ["pending"], queryFn: () => threadId ? gatewayApi.pendingForThread(threadId) : gatewayApi.pending() });
  const pendingWrite = usePendingWriteAccess(connection, writable, threadId ?? "all", pending.refetch);
  const actionablePending = (pending.data ?? []).filter(isUserActionablePending);
  return (
    <aside className={`activity-rail ${open ? "is-open" : ""}`} aria-label="当前活动">
      <header><div><span className="eyebrow">当前活动</span><h2>{actionablePending.length ? "需要你回答" : "暂时没有待办"}</h2></div><button type="button" className="icon-button mobile-only" onClick={onClose} aria-label="关闭"><X /></button></header>
      {pending.isError && <InlineError error={pending.error} />}
      {actionablePending.map((item) => <LivePendingCard key={item.requestId} pending={item} writable={pendingWrite.writable} canResolve={pendingWrite.canResolve} />)}
      {!pending.isLoading && !pending.isError && actionablePending.length === 0 && <div className="empty-note compact"><ShieldCheck /><strong>Codex 正在自行工作</strong><span>需要你的回答时会立即出现在这里。</span></div>}
    </aside>
  );
}

function LivePendingPage({ connection, writable }: { connection: ConnectionState; writable: boolean }) {
  const navigate = useNavigate();
  const pending = useQuery({ queryKey: ["pending"], queryFn: gatewayApi.pending, refetchInterval: connection === "live" ? 20_000 : false });
  const pendingWrite = usePendingWriteAccess(connection, writable, "all", pending.refetch);
  const actionablePending = (pending.data ?? []).filter(isUserActionablePending);
  return (
    <section className="mobile-page pending-page m2-home">
      <div className="m2-htop">
        <button type="button" className="m2-ib" aria-label="返回" onClick={() => navigate(-1)}><ArrowLeft size={20} /></button>
        <span className="m2-pill is-wait tnum">{actionablePending.length} 项待处理</span>
      </div>
      <h1 className="m2-greet m2-grad-text">待办</h1>
      <div className="page-copy"><p>这里只显示需要你补充信息或处理外部工具请求的事项。</p></div>
      {pending.isLoading && <ListSkeleton />}
      {pending.isError && <InlineError error={pending.error} />}
      {actionablePending.map((item) => <LivePendingCard key={item.requestId} pending={item} writable={pendingWrite.writable} canResolve={pendingWrite.canResolve} />)}
      {!pending.isLoading && actionablePending.length === 0 && (
        <div className="m2-empty"><RunGlyph staticMode /><strong>暂无待处理</strong><span>Codex 可以继续自行工作。</span></div>
      )}
    </section>
  );
}

function LiveSettingsPage({ hostConnection, health, appearance, pendingCount }: { hostConnection: ConnectionState; health: Health; appearance: AppearanceState; pendingCount: number }) {
  const logout = useMutation({ mutationFn: gatewayApi.logout, onSuccess: () => window.location.replace("/pair") });
  const androidVersion = androidVersionFromUserAgent(navigator.userAgent);
  const isAndroid = navigator.userAgent.includes("FangcunAndroid/");
  return (
    <section className="mobile-page settings-page m2-home">
      <div className="m2-htop">
        <span className="m2-date">{androidVersion ? `方寸 · v${androidVersion}` : "方寸 · Fangcun"}</span>
        <span />
      </div>
      <h1 className="m2-greet m2-grad-text" style={{ marginTop: 6 }}>设置</h1>

      <section className="m2-dev">
        <div className="m2-dev-top">
          <span className="m2-logo" aria-hidden="true"><Radio size={22} /></span>
          <span>
            <strong>Windows 工作站</strong>
            <small>本地 Gateway · 这台设备已配对</small>
          </span>
          <span className={`m2-pill ${hostConnection === "live" ? "is-ok" : hostConnection === "reconnecting" ? "is-wait" : "is-danger"}`}>
            {hostConnection === "live" ? "在线" : hostConnection === "reconnecting" ? "重连中" : "离线"}
          </span>
        </div>
        <div className="m2-dev-m">
          <div>
            Windows 工作站
            <b>
              <span className={hostConnection === "live" ? "m2-okdot" : "m2-wdot"} aria-hidden="true" />
              {hostConnection === "live" ? "已连接" : hostConnection === "reconnecting" ? "正在重连" : "未连接"}
            </b>
          </div>
          <div>
            Codex 后端
            <b>
              <span className={health.state === "ready" && health.compatible ? "m2-okdot" : "m2-wdot"} aria-hidden="true" />
              {health.state === "ready" ? (health.compatible ? (health.writeEnabled ? "兼容 · 可写" : "兼容 · 只读") : "版本不兼容") : "未运行"}
            </b>
          </div>
        </div>
      </section>

      <div className="m2-sec-label">主题</div>
      <ThemePicker
        theme={appearance.theme}
        autoNight={appearance.autoNight}
        density={appearance.density}
        onTheme={appearance.setTheme}
        onAutoNight={appearance.setAutoNight}
        onDensity={appearance.setDensity}
      />

      <div className="m2-grp">
        <Link className="m2-sr" to="/pending">
          <span className="m2-si"><Inbox size={18} /></span>
          <span className="m2-sr-copy">
            <strong>待办</strong>
            <small>{pendingCount > 0 ? `${pendingCount} 项待处理` : "暂无待处理"}</small>
          </span>
          <em>
            {pendingCount > 0 && <span className="m2-pill is-wait tnum">{pendingCount}</span>}
            <ChevronRight size={16} />
          </em>
        </Link>
        {isAndroid && (
          <a className="m2-sr" href="fangcun://settings/gateway">
            <span className="m2-si"><Link2 size={18} /></span>
            <span className="m2-sr-copy">
              <strong>连接方式与地址</strong>
              <small>局域网 / 公网线路切换</small>
            </span>
            <em><ChevronRight size={16} /></em>
          </a>
        )}
      </div>

      <AndroidPushSettings />
      <HostAppsSettings />
      <AndroidAppUpdateSettings />
      <DesktopHostSettings />

      <div className="m2-sec-label">设备</div>
      <div className="m2-grp">
        <div className="m2-sr">
          <span className="m2-si"><ShieldCheck size={18} /></span>
          <span className="m2-sr-copy">
            <strong>这台设备</strong>
            <small>永久有效，可随时撤销</small>
          </span>
          <em>已配对</em>
        </div>
      </div>
      <div className="m2-grp" style={{ marginTop: 14 }}>
        <button className="m2-danger-row" type="button" disabled={logout.isPending} onClick={() => logout.mutate()}>
          {logout.isPending ? "正在撤销…" : "退出并撤销此设备"}
        </button>
      </div>
      {logout.error && <InlineError error={logout.error} />}
      <p className="settings-footnote">方寸不在手机保存登录凭据或完整会话历史。</p>
    </section>
  );
}

function AsyncQuestionAnswerSheet({ threadId, itemId, connection, writable, onClose }: {
  threadId: string; itemId: string; connection: ConnectionState; writable: boolean; onClose: () => void;
}) {
  const client = useQueryClient();
  const questions = useQuery({ queryKey: ["historicalQuestions", threadId, itemId],
    queryFn: () => gatewayApi.historicalQuestions(threadId, itemId), retry: false,
    refetchInterval: connection === "live" ? 1_500 : false });
  const write = usePendingWriteAccess(connection, writable, `${threadId}:${itemId}`, questions.refetch);
  useEffect(() => {
    if (questions.isSuccess && questions.data.length === 0) {
      void client.invalidateQueries({ queryKey: ["thread", threadId] });
      onClose();
    }
  }, [questions.isSuccess, questions.data, client, threadId, onClose]);
  return (
    <BottomSheet open onClose={onClose} title="回答问题" ariaLabel="回答问题" className="question-answer-sheet">
      {questions.isLoading && <p className="m2-banner" role="status">正在读取问题…</p>}
      {questions.error && <><InlineError error={questions.error} /><button type="button" className="m2-go" onClick={() => void questions.refetch()}>重新读取</button></>}
      {(questions.data ?? []).map((question) => <LivePendingCard key={question.requestId} pending={question} writable={write.writable} canResolve={write.canResolve} onResolved={onClose} />)}
    </BottomSheet>
  );
}

function LivePendingCard({ pending, writable, canResolve, onResolved }: { pending: PendingRequest; writable: boolean; canResolve: () => boolean; onResolved?: () => void }) {
  const client = useQueryClient();
  const answerGroupId = useId();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const summary = asRecord(pending.safeSummary);
  const questions = userInputQuestions(summary);
  const heading = textValue(summary.reason) || textValue(summary.message);
  const resolve = useMutation({
    mutationFn: (resolution: PendingResolution) => canResolve() ? gatewayApi.resolvePending(pending.requestId, resolution) : Promise.reject(new Error("连接恢复后正在刷新待办，请稍后再提交")),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["pending"] });
      if (pending.threadId !== null) await client.invalidateQueries({ queryKey: ["thread", pending.threadId] });
      await client.invalidateQueries({ queryKey: ["historicalQuestions"] });
      onResolved?.();
    },
  });
  const cancelMcpRequest = () => { if (writable && canResolve()) resolve.mutate({ commandId: commandId(), kind: "mcpElicitation", action: "cancel" }); };
  const submitAnswer = () => {
    if (writable && canResolve()) resolve.mutate({ commandId: commandId(), kind: "userInput", answers: userInputAnswerPayload(questions, answers) });
  };
  const allAnswered = questions.length > 0 && questions.every((question) => answers[question.id]?.trim());
  const answerUnconfirmed = resolve.error instanceof GatewayApiError && ["COMMAND_OUTCOME_UNKNOWN", "DESKTOP_ASYNC_INPUT_UNCONFIRMED"].includes(resolve.error.code);
  if (!isUserActionablePending(pending)) return null;
  return (
    <article className="approval-card live-approval">
      <header><span><ShieldCheck size={17} />{pendingTitle(pending.kind)}</span>{pending.method !== "desktop/asyncUserInput" && <time><Clock3 size={13} />{expiryCopy(pending.expiresAt)}</time>}</header>
      {heading && !questions.some((question) => question.question === heading) && <h3>{heading}</h3>}
      {textValue(summary.serverName) && <div className="approval-meta"><span>外部工具</span><strong>{textValue(summary.serverName)}</strong></div>}
      {pending.kind === "userInput" && <div className="answer-list">{questions.map((question) => <fieldset className="m2-ask-fieldset" key={question.id}>
        <legend className="m2-ask-q">{question.header && question.header !== question.question && <small style={{ display: "block", fontSize: 12, color: "var(--ink-3)", marginBottom: 4 }}>{question.header}</small>}<span>{question.question}</span></legend>
        {question.options.length > 0 && <div role="radiogroup" aria-label={question.question}>{question.options.map((option, optIndex) => {
          const selected = answers[question.id] === option.label;
          return <label key={option.label} className={`m2-option ${selected ? "is-on" : ""}`}><input type="radio" name={`answer-${answerGroupId}-${question.id}`} value={option.label} checked={selected} disabled={!writable} onChange={() => setAnswers((current) => ({ ...current, [question.id]: option.label }))} /><span className="m2-option-key" aria-hidden="true">{String.fromCharCode(65 + (optIndex % 26))}</span><span className="m2-option-copy"><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span></label>;
        })}</div>}
        {question.isSecret
          ? <input className="m2-wi" style={{ minHeight: 48 }} type="password" autoComplete="off" value={answers[question.id] ?? ""} disabled={!writable} onChange={(event) => setAnswers((current) => ({ ...current, [question.id]: event.target.value }))} placeholder="输入回答" />
          : question.options.length > 0
            ? <input className="m2-wi" style={{ minHeight: 48 }} value={question.options.some((option) => option.label === answers[question.id]) ? "" : answers[question.id] ?? ""} disabled={!writable} onChange={(event) => setAnswers((current) => ({ ...current, [question.id]: event.target.value }))} placeholder="其他答案（可直接输入）" />
            : <textarea className="m2-wi" value={answers[question.id] ?? ""} disabled={!writable} onChange={(event) => setAnswers((current) => ({ ...current, [question.id]: event.target.value }))} rows={3} />}
      </fieldset>)}</div>}
      {resolve.error && <div className="approval-error" role="alert">{errorMessage(resolve.error)}</div>}
      <div className="approval-actions is-single">
        {pending.kind === "mcpElicitation" && <button type="button" className="decline-button" onClick={cancelMcpRequest} disabled={!writable || resolve.isPending}>取消请求</button>}
        {pending.kind === "userInput" && <button type="button" className="m2-go" onClick={submitAnswer} disabled={!writable || resolve.isPending || answerUnconfirmed || !allAnswered}><Send size={17} />{answerUnconfirmed ? "等待确认回答" : "提交回答"}</button>}
      </div>
    </article>
  );
}

function OfflineBanner({ state }: { state: ConnectionState }) {
  return <div className="offline-banner" role="status"><WifiOff size={17} />{state === "offline" ? "电脑已离线。当前只读，草稿会保留在本机。" : "正在重新连接。确认真实状态前不会发送任何操作。"}</div>;
}

function LoadingPage() {
  return (
    <main className="m2-fullscreen-state">
      <BrandSvgDefs />
      <RunGlyph />
      <p>正在连接你的电脑…</p>
    </main>
  );
}

export function DesktopBootstrapRecovery({ failure }: { failure: Extract<DesktopBootstrapResult, { state: "failed" }> }) {
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState("");
  const message = failure.reason === "missing-code"
    ? "桌面应用没有收到安全启动码。"
    : failure.reason === "invalid-code"
      ? "桌面应用收到的安全启动码无效。"
      : "桌面应用未能完成安全登录。";
  const recover = async () => {
    setBusy(true);
    setStatusNote("");
    try {
      await desktopBridge.startGateway();
      window.location.reload();
    } catch (error) {
      setStatusNote(error instanceof Error ? error.message : "重新连接失败，请查看日志。");
      setBusy(false);
    }
  };
  return (
    <main className="connection-failure">
      <span><Monitor /></span>
      <h1>需要恢复桌面连接</h1>
      <p>{message} 启动码已从地址栏清除。可先尝试重新拉起本地连接，若仍失败可打开日志排查或关闭桌面应用后重开。</p>
      {statusNote && <p role="alert">{statusNote}</p>}
      <div className="composer-actions">
        <button type="button" disabled={busy} onClick={() => void recover()}><RefreshCw className={busy ? "spin" : ""} />{busy ? "正在恢复…" : "重试连接"}</button>
        <button type="button" onClick={() => void desktopBridge.openLogs().catch(() => undefined)}>打开日志</button>
      </div>
    </main>
  );
}

function ThreadLoading() {
  return <section className="thread-page"><div className="thread-header skeleton-block" /><div className="timeline"><ListSkeleton /><ListSkeleton /><ListSkeleton /></div></section>;
}

function ListSkeleton() {
  return <div className="list-skeleton" aria-label="正在加载"><i /><i /><i /></div>;
}

function ConnectionFailure({ error, onRetry, compact = false }: { error: unknown; onRetry: () => void; compact?: boolean }) {
  return (
    <main className={`m2-fullscreen-state ${compact ? "is-compact" : ""}`}>
      <BrandSvgDefs />
      <RunGlyph staticMode />
      <h1>暂时连不上电脑</h1>
      <p>{errorMessage(error)}</p>
      <button type="button" onClick={onRetry}><RefreshCw size={17} />重新连接</button>
    </main>
  );
}

function InlineError({ error }: { error: unknown }) {
  return <div className="inline-error" role="alert"><CircleAlert />{errorMessage(error)}</div>;
}

function Brand() {
  return (
    <div className="brand" aria-label="方寸 Fangcun">
      <span className="brand-mark brand-mark-icon"><img src="/icon.svg" alt="" width={28} height={28} /></span>
      <span><strong>方寸</strong><small>Fangcun</small></span>
      <i aria-hidden="true" />
    </div>
  );
}

function ConnectionPill({ state }: { state: ConnectionState }) {
  const labels = { live: "实时连接", reconnecting: "正在重连", offline: "主机离线" };
  const Icon = state === "offline" ? WifiOff : state === "reconnecting" ? RefreshCw : Wifi;
  return (
    <span className={`connection-pill is-${state}`} role="status">
      <Icon size={14} aria-hidden="true" />
      {labels[state]}
    </span>
  );
}

function DesktopSidebar({ connection, onCreateThread }: { connection: ConnectionState; onCreateThread: () => void }) {
  const [query, setQuery] = useState("");
  const filtered = demoThreads.filter((thread) => `${thread.title}${thread.preview}${thread.workspace}`.toLowerCase().includes(query.toLowerCase()));
  return (
    <aside className="sidebar">
      <header className="sidebar-head">
        <Brand />
        <ConnectionPill state={connection} />
      </header>
      <SidebarProviders demo />
      <button className="new-thread-button" type="button" onClick={onCreateThread}><Plus size={18} />新建任务</button>
      <section className="workspace-card">
        <span className="eyebrow">固定工作区</span>
        <span className="workspace-name"><Folder size={16} /> fangcun</span>
      </section>
      <label className="search-box">
        <Search size={16} aria-hidden="true" />
        <span className="sr-only">搜索会话</span>
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索会话" />
        <kbd>⌘K</kbd>
      </label>
      <div className="sidebar-section-title"><span>最近会话</span><button type="button" aria-label="会话筛选"><MoreHorizontal size={18} /></button></div>
      <nav className="thread-list" aria-label="最近会话">
        {filtered.map((thread) => <ThreadRow key={thread.id} thread={thread} />)}
      </nav>
      <nav className="sidebar-foot" aria-label="其他页面">
        <NavLink to="/pending?demo=1"><Inbox size={17} /><span>待办</span></NavLink>
        <NavLink to="/connection?demo=1"><Radio size={17} /><span>连接</span></NavLink>
        <NavLink to="/settings?demo=1"><Settings size={17} /><span>设置</span></NavLink>
      </nav>
    </aside>
  );
}

function ThreadRow({ thread }: { thread: DemoThread | DisplayThread }) {
  const suffix = "raw" in thread ? "" : "?demo=1";
  return (
    <NavLink className="thread-row" to={`/threads/${thread.id}${suffix}`}>
      <span className={`thread-state state-${thread.state}`} aria-hidden="true" />
      <span className="thread-copy">
        <span className="thread-title">{thread.title}{thread.unread && <i aria-label="未读" />}</span>
        <span className="thread-preview">{thread.preview}</span>
        <span className="thread-meta"><span>{thread.workspace}</span><time>{thread.updated}</time></span>
      </span>
    </NavLink>
  );
}

function ThreadIndex() {
  const navigate = useNavigate();
  const location = useLocation();
  const [createOpen, setCreateOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"recent" | "running" | "waiting" | "archived">("recent");

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("new") === "1") {
      params.delete("new");
      const next = params.toString();
      navigate(`${location.pathname}${next ? `?${next}` : ""}`, { replace: true });
      setCreateOpen(true);
    }
  }, [location.search, location.pathname, navigate]);

  const filtered = demoThreads.filter((thread) => {
    if (query.trim() && !`${thread.title} ${thread.workspace} ${thread.preview}`.toLowerCase().includes(query.toLowerCase())) return false;
    if (mode === "running") return thread.state === "running";
    if (mode === "waiting") return thread.state === "waiting";
    return true;
  });
  const waiting = demoThreads.filter((t) => t.state === "waiting");

  return (
    <>
    <section className="mobile-page thread-index m2-home">
      <div className="m2-htop">
        <span className="m2-date">Codex · 演示模式</span>
        <div className="m2-hbtns">
          <button type="button" className="m2-ib" aria-label="搜索会话" onClick={() => setSearchOpen((v) => !v)}><Search size={18} /></button>
        </div>
      </div>
      <h1 className="m2-greet m2-grad-text">Codex</h1>
      <div className="m2-live"><span><span className="m2-okdot" aria-hidden="true" /><span>电脑在线 · 会话实时同步</span></span></div>
      {searchOpen && (
        <div className="m2-search-wrap">
          <label className="m2-search"><Search size={17} /><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索演示会话" /></label>
        </div>
      )}
      {waiting[0] && (
        <div className="m2-stack">
          <Link className="m2-wcard" to={`/threads/${waiting[0].id}?demo=1`}>
            <span className="m2-wic"><CircleAlert size={20} /></span>
            <span className="m2-wcard-copy"><strong>{waiting[0].title}</strong><small>{waiting[0].preview}</small></span>
            <span className="m2-wbtn">去查看</span>
          </Link>
        </div>
      )}
      <div className="m2-sh"><h2>全部会话</h2></div>
      <div className="m2-fl" role="group" aria-label="会话筛选">
        <button className={`m2-chip ${mode === "recent" ? "is-active" : ""}`} type="button" onClick={() => setMode("recent")}>最近</button>
        <button className={`m2-chip ${mode === "running" ? "is-active" : ""}`} type="button" onClick={() => setMode("running")}>运行中</button>
        <button className={`m2-chip ${mode === "waiting" ? "is-active" : ""}`} type="button" onClick={() => setMode("waiting")}>等我<em>{waiting.length}</em></button>
        <button className={`m2-chip ${mode === "archived" ? "is-active" : ""}`} type="button" onClick={() => setMode("archived")}>已归档</button>
      </div>
      <div className="m2-list">
        {filtered.map((thread) => (
          <button key={thread.id} type="button" className="m2-it" onClick={() => navigate(`/threads/${thread.id}?demo=1`)}>
            <Avatar name={thread.workspace || thread.title} state={thread.state} />
            <strong>{thread.title}</strong>
            <time className="tnum">{thread.updated}</time>
            <span className="m2-it-meta"><b className={`is-${thread.state}`}>{stateLabel(thread.state)}</b><span>·</span><span>{thread.workspace}</span></span>
          </button>
        ))}
      </div>
    </section>
    <NewThreadSheet open={createOpen} projects={DEMO_PROJECTS} loading={false} projectsError={null} createError={null} busy={false} modelChoices={DEMO_MODELS} onCreate={() => navigate("/threads/demo?demo=1")} onClose={() => setCreateOpen(false)} />
    </>
  );
}

function ThreadRowContent({ thread }: { thread: DemoThread | DisplayThread }) {
  return (
    <>
      <span className={`thread-state state-${thread.state}`} aria-hidden="true" />
      <span className="thread-copy">
        <span className="thread-title">{thread.title}<em className={`state-label state-label-${thread.state}`}>{stateLabel(thread.state)}</em>{thread.unread && <i aria-label="未读" />}</span>
        <span className="thread-preview">{thread.preview}</span>
        <span className="thread-meta"><span>{thread.workspace}</span><time>{thread.updated}</time></span>
      </span>
    </>
  );
}

function ThreadPage({ connection }: { connection: ConnectionState; onOpenPending: () => void }) {
  const { threadId } = useParams();
  const navigate = useNavigate();
  const wideViewport = useWideDesktopViewport();
  const pageRef = useRef<HTMLElement>(null);
  const selected = demoThreads.find((thread) => thread.id === threadId) ?? demoThreads[0]!;
  const [draft, setDraft] = useState("");
  const [sent, setSent] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [model, setModel] = useState(DEMO_MODELS[0]!.id);
  const [effort, setEffort] = useState("high");
  const [composerHidden, setComposerHidden] = useState(false);
  const [branchedTurn, setBranchedTurn] = useState<string | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastScrollTop = useRef(0);
  const composerScrollLock = useRef(false);
  const writable = connection === "live";
  const branchableReplies = branchableAssistantIds(demoTimeline);

  useEffect(() => {
    const form = composerRef.current;
    const page = pageRef.current;
    if (wideViewport || !form || !page || typeof ResizeObserver === "undefined") return;
    const sync = () => page.style.setProperty("--composer-h", `${Math.ceil(form.getBoundingClientRect().height)}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(form);
    return () => observer.disconnect();
  }, [wideViewport]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const element = timelineRef.current;
      if (element === null) return;
      element.scrollTo({ top: element.scrollHeight });
      lastScrollTop.current = element.scrollTop;
    });
    return () => cancelAnimationFrame(frame);
  }, [threadId]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !writable) return;
    setSent((items) => [...items, text]);
    setDraft("");
    setFiles([]);
  }

  return (
    <section ref={pageRef} className={`thread-page ${composerHidden ? "is-composer-hidden" : ""} ${files.length > 0 ? "has-composer-attachments" : ""}`}>
      <StatusCapsule
        title={selected.title}
        subtitle={`${stateLabel(selected.state)} · ${modelLabel(DEMO_MODELS, model)} · ${effortLabel(effort)}`}
        state={selected.state}
        backLabel="返回会话列表"
        onBack={() => navigate("/threads?demo=1")}
        onOpenMenu={() => setActionsOpen(true)}
        ringPercent={46}
        onOpenUsage={() => undefined}
      />

      {connection !== "live" && (
        <div className="offline-banner" role="status"><WifiOff size={17} />{connection === "offline" ? "电脑已离线。当前只读，草稿会保留在本机。" : "正在重新连接。确认真实状态前不会发送任何操作。"}</div>
      )}

      <div className="timeline" ref={timelineRef} aria-label="会话消息" onScroll={(event) => {
        const current = event.currentTarget.scrollTop;
        const delta = current - lastScrollTop.current;
        if (!composerScrollLock.current && Math.abs(delta) >= 10 && !composerRef.current?.contains(document.activeElement)) {
          const shouldHide = delta < 0;
          if (shouldHide !== composerHidden) {
            composerScrollLock.current = true;
            setComposerHidden(shouldHide);
            window.setTimeout(() => {
              composerScrollLock.current = false;
              lastScrollTop.current = timelineRef.current?.scrollTop ?? current;
            }, 220);
          }
        }
        lastScrollTop.current = current;
      }}>
        <div className="date-separator"><span>今天</span></div>
        <TimelineStream items={demoTimeline} renderItem={(item) => <TimelineItem item={item} onFork={branchableReplies.has(item.id) ? (turnId) => setBranchedTurn(turnId) : undefined} forkState={item.type === "assistant" && branchedTurn === item.turnId ? "done" : "idle"} />} />
        <TimelineStream items={sent.map((text, index) => ({ id: `sent-${index}`, type: "user" as const, text, time: "刚刚" }))} renderItem={(item) => <TimelineItem item={item} />} />
      </div>

      <form ref={composerRef} className={`composer m2-composer ${composerHidden ? "is-hidden" : ""}`} onSubmit={submit}>
        {files.length > 0 && <div className="attachment-strip" aria-label="待发送附件">{files.map((file, index) => <ComposerAttachmentPreview key={`${file.name}-${file.lastModified}-${index}`} file={file} disabled={false} onRemove={() => setFiles((items) => items.filter((_, itemIndex) => itemIndex !== index))} />)}</div>}
        <textarea value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={writable ? "告诉 Codex 接下来做什么…" : "主机离线，暂时不能发送"} disabled={!writable} rows={2} />
        <div className="m2-composer-row">
          <input ref={fileInput} type="file" hidden multiple onChange={(event) => { const selectedFiles = Array.from(event.target.files ?? []); setFiles((current) => [...current, ...selectedFiles].slice(0, 10)); event.currentTarget.value = ""; }} />
          <button type="button" className="m2-cp-plus" aria-label="添加附件" disabled={!writable} onClick={() => fileInput.current?.click()}><Plus size={19} /></button>
          <button type="button" className="m2-model-chip" onClick={() => setModelPickerOpen(true)} aria-label="切换模型与推理强度"><span>{modelLabel(DEMO_MODELS, model)} · {effortLabel(effort)}</span><ChevronDown size={14} /></button>
          <span className="sp" />
          <button type="submit" className="send-button m2-send" disabled={!writable || !draft.trim()} aria-label="发送消息"><ArrowUp size={18} /></button>
        </div>
      </form>
      <BottomSheet open={actionsOpen} onClose={() => setActionsOpen(false)} title={selected.title} subtitle="任务操作" ariaLabel="会话操作">
        <div className="m2-menu">
          <button type="button" className="m2-menu-item"><span className="m2-menu-ic"><Sparkles size={18} /></span><span><strong>重命名</strong><small>让任务更容易搜索</small></span><ChevronRight size={17} /></button>
          <button type="button" className="m2-menu-item"><span className="m2-menu-ic"><Copy size={18} /></span><span><strong>复制任务 ID</strong><small>用于定位和排查</small></span><ChevronRight size={17} /></button>
          <button type="button" className="m2-menu-item"><span className="m2-menu-ic"><RefreshCw size={18} /></span><span><strong>刷新真实状态</strong><small>重新读取电脑端记录</small></span><ChevronRight size={17} /></button>
          <button type="button" className="m2-menu-item is-danger"><span className="m2-menu-ic"><Archive size={18} /></span><span><strong>归档任务</strong><small>从最近列表移除</small></span><ChevronRight size={17} /></button>
        </div>
      </BottomSheet>
      <ModelPicker open={modelPickerOpen} options={DEMO_MODELS} model={model} effort={effort} onModel={setModel} onEffort={setEffort} onClose={() => setModelPickerOpen(false)} />
    </section>
  );
}

type TimelineValue = (typeof demoTimeline)[number] | TimelineItemModel | { id: string; type: "user"; text: string; time: string };

function isToolComplete(state: string): boolean {
  return ["complete", "completed", "success", "succeeded"].includes(state.toLowerCase());
}

function activityTurnStateLabel(state: ActivityTurnState): string {
  if (state === "running") return "进行中";
  if (state === "completed") return "已完成";
  if (state === "interrupted") return "已中断";
  if (state === "failed") return "任务失败";
  return "状态待确认";
}

function isQueuedSendResult(value: unknown): value is { queued: true; queueId: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.queued === true && typeof record.queueId === "string";
}

function TimelineStream({ items, renderItem, live = true }: { items: readonly TimelineValue[]; renderItem: (item: TimelineValue) => ReactNode; live?: boolean }) {
  return groupTimelineByTurn(items).map((segment) => segment.kind === "activity"
    ? <TimelineActivityGroup key={`activity-${segment.items[0]!.id}`} items={segment.items} live={live} />
    : <Fragment key={segment.item.id}>{renderItem(segment.item)}</Fragment>);
}

function TimelineActivityGroup({ items, live }: { items: TimelineValue[]; live: boolean }) {
  const { threadId = "" } = useParams();
  const foldKey = `fangcun.activity-fold.${threadId}.${items[0]!.id}`;
  const [expanded, setExpanded] = useState(() => {
    try { return sessionStorage.getItem(foldKey) === "open"; } catch { return false; }
  });
  const toggleExpanded = () => setExpanded(value => {
    const next = !value;
    try { if (next) sessionStorage.setItem(foldKey, "open"); else sessionStorage.removeItem(foldKey); } catch { /* Optional persistence. */ }
    return next;
  });
  const activityItems = items.filter((item): item is TimelineItemModel => item.type === "reasoning" || item.type === "tool");
  const turnState = activityTurnState(activityItems);
  const liveTurn = live && turnState === "running";
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!liveTurn) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [liveTurn]);
  const officialTiming = activityElapsedDuration(activityItems, nowMs);
  const turnTiming = turnElapsedDuration(activityItems, nowMs);
  const visibleTurnState: ActivityTurnState = live ? turnState : "unknown";
  const status = activityTurnStateLabel(visibleTurnState);
  const label = `思考与操作${turnTiming.durationMs !== null ? ` · 本轮用时 ${formatElapsedDuration(turnTiming.durationMs)}` : ""}${officialTiming.durationMs > 0 ? ` · 思考累计 ${formatElapsedDuration(officialTiming.durationMs)}` : ""} · ${items.length}项 · ${status}`;
  const previewNodes = items.slice(-3).map((item, idx, arr) => ({
    id: item.id,
    label: item.type === "tool" ? (item.title || "操作已记录") : "思考",
    active: liveTurn && idx === arr.length - 1,
  }));
  return (
    <section data-timeline-anchor={items[0]!.id}>
      <ProcessRail title={label} nodes={previewNodes} open={expanded} onToggle={toggleExpanded}>
        {items.map((item) => <TimelineItem key={item.id} item={item} activityExpanded activityTurnState={visibleTurnState} />)}
      </ProcessRail>
    </section>
  );
}

function MarkdownContent({ children }: { children: string }) {
  const fileLocation = useLocation();
  const markdown = normalizeChatMarkdown(children);
  const components = useMemo<Components>(() => ({
    a: ({ href, children: linkChildren }) => filePreviewHref(href, typeof linkChildren === "string" ? linkChildren : "文件") ? (
      <Link to={filePreviewHref(href, typeof linkChildren === "string" ? linkChildren : "文件")!} state={{ returnTo: fileLocation.pathname + fileLocation.search }}>{linkChildren}</Link>
    ) : (
      <a
        href={href}
        onClick={(event) => {
          if (!desktopBridge.available() || !isExternalWebUrl(href)) return;
          event.preventDefault();
          void desktopBridge.openExternalUrl(href);
        }}
      >
        {linkChildren}
      </a>
    ),
    img: ({ src, alt }) => filePreviewHref(src, alt ?? "图片") ? <Link className="preview-image-link" to={filePreviewHref(src, alt ?? "图片")!} state={{ returnTo: fileLocation.pathname + fileLocation.search }}><img src={src} alt={alt} loading="lazy" /></Link> : <img src={src} alt={alt} loading="lazy" />,
    table: ({ children: tableChildren }) => (
      <div className="markdown-table-scroll">
        <table>{tableChildren}</table>
      </div>
    ),
  }), [fileLocation.pathname, fileLocation.search]);
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={components}
    >
      {markdown}
    </ReactMarkdown>
  );
}

function TimelineItem({ item, onFork, onAnswer, answerDisabled = false, forkState = "idle", forkDisabled = false, activityExpanded = false, activityTurnState: currentActivityTurnState = "running" }: {
  item: TimelineValue;
  onFork?: (turnId: string) => void;
  onAnswer?: () => void;
  answerDisabled?: boolean;
  forkState?: "idle" | "pending" | "done";
  forkDisabled?: boolean;
  activityExpanded?: boolean;
  activityTurnState?: ActivityTurnState;
}) {
  const [copied, setCopied] = useState(false);
  const attachmentLocation = useLocation();
  const copy = (value: string) => {
    void copyText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => window.alert("复制失败，请长按文字后选择“复制”。"));
  };
  if (item.type === "reasoning") {
    const duration = "durationMs" in item && typeof item.durationMs === "number" ? `思考 ${formatElapsedDuration(item.durationMs)}` : null;
    if (activityExpanded) return <article className="reasoning-card reasoning-card-expanded"><header><Sparkles size={15} />{item.title}{duration && <time>{duration}</time>}</header><div><MarkdownContent>{item.text}</MarkdownContent></div></article>;
    return <details className="reasoning-card"><summary><Sparkles size={15} />{item.title}{duration && <time>{duration}</time>}</summary><div><MarkdownContent>{item.text}</MarkdownContent></div></details>;
  }
  if (item.type === "tool") {
    const complete = currentActivityTurnState === "completed" && isToolComplete(item.state);
    const status = currentActivityTurnState === "running" ? (complete ? "完成" : item.state || "进行中") : activityTurnStateLabel(currentActivityTurnState);
    if (item.title === "运行命令") {
      return (
        <details className="tool-card tool-card-command">
          <summary>
            <span className="tool-icon"><TerminalSquare size={17} /></span>
            <div className="tool-card-command-summary">
              <header><strong>{item.title}</strong><span className={complete || currentActivityTurnState !== "running" ? "" : "is-running"}>{complete ? <Check size={13} /> : <Clock3 size={13} />}{status}</span></header>
              <small>点按查看命令输出</small>
            </div>
            <ChevronDown className="tool-card-command-chevron" size={16} aria-hidden="true" />
          </summary>
          <div className="tool-card-command-content">
            <p>{item.detail || "暂无命令输出"}</p>
            <button type="button" className="copy-item" onClick={() => copy(item.detail)} aria-label="复制命令输出">{copied ? <Check /> : <Copy />}</button>
            <time>{item.time}</time>
          </div>
        </details>
      );
    }
    return (
      <article className="tool-card">
        <span className="tool-icon"><TerminalSquare size={17} /></span>
        <div><header><strong>{item.title}</strong><span className={complete || currentActivityTurnState !== "running" ? "" : "is-running"}>{complete ? <Check size={13} /> : <Clock3 size={13} />}{status}</span></header><p>{item.detail}</p></div><button type="button" className="copy-item" onClick={() => copy(item.detail)} aria-label="复制工具输出">{copied ? <Check /> : <Copy />}</button>
        <time>{item.time}</time>
      </article>
    );
  }
  const isUser = item.type === "user";
  const attachments: readonly TimelineAttachmentModel[] = "attachments" in item && Array.isArray(item.attachments) ? item.attachments : [];
  return (
    <article className={`message ${isUser ? "message-user" : "message-assistant"}`} data-timeline-anchor={item.id}>
      {!isUser && <span className="avatar"><Sparkles size={16} /></span>}
      <div className="message-body">
        <div className="message-label">{isUser ? "你" : "Codex"}<span><time>{item.time}</time><button type="button" className="copy-item" onClick={() => copy(item.text)} aria-label="复制消息">{copied ? <Check /> : <Copy />}</button></span></div>
        <div className="message-copy">
          {item.text && <MarkdownContent>{item.text}</MarkdownContent>}
          {attachments.length > 0 && <div className="message-attachments">{attachments.map((attachment) => {
            const url = attachment.url ?? gatewayApi.artifactUrl(attachment.id, attachment.kind === "image" || isAudioAttachment(attachment.name, attachment.mimeType));
            const previewHref = filePreviewHref(url, attachment.name);
            return attachment.kind === "image" ? (
              <Link key={attachment.id} className="image-attachment" to={previewHref ?? url} state={{ returnTo: attachmentLocation.pathname + attachmentLocation.search }} aria-label={`预览图片 ${attachment.name}`}>
                <img src={url} alt={attachment.name} loading="lazy" />
                <span><Maximize2 />点击放大</span>
              </Link>
            ) : isVideoAttachment(attachment.name, attachment.mimeType) ? (
              <InlineMediaCard
                key={attachment.id}
                media={attachmentToInlineMedia({
                  id: attachment.id,
                  url,
                  displayName: attachment.name,
                  mimeType: attachment.mimeType,
                  sizeBytes: attachment.sizeBytes,
                  downloadUrl: attachment.url ? undefined : gatewayApi.artifactUrl(attachment.id, false),
                })}
                returnTo={attachmentLocation.pathname + attachmentLocation.search}
              />
            ) : isAudioAttachment(attachment.name, attachment.mimeType) ? (
              <AudioMessageCard key={attachment.id} src={url} name={attachment.name} downloadHref={gatewayApi.artifactUrl(attachment.id, false)} />
            ) : (
              <Link key={attachment.id} className="file-attachment" to={previewHref ?? url} state={{ returnTo: attachmentLocation.pathname + attachmentLocation.search }} download={previewHref === null ? attachment.name : undefined}>
                <span><FileText /></span>
                <p><strong>{attachment.name}</strong><small>{attachment.mimeType} · {formatFileSize(attachment.sizeBytes)}</small></p>
                <em>{previewHref === null ? <><Download />下载查看</> : <><FileText />预览文档</>}</em>
              </Link>
            );
          })}</div>}
        </div>
        {onAnswer && <button type="button" className="answer-question-button" disabled={answerDisabled} onClick={onAnswer}><MessageSquare size={15} />回答问题</button>}
        {!isUser && "turnId" in item && item.turnId && onFork && <button type="button" className="reply-fork-button" disabled={forkDisabled || forkState === "pending"} onClick={() => onFork(item.turnId!)}><GitFork />{forkState === "pending" ? "正在复制…" : forkState === "done" ? "已复制为新分支" : "复制为新分支"}</button>}
      </div>
    </article>
  );
}

function ActivityRail({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <aside className={`activity-rail ${open ? "is-open" : ""}`} aria-label="当前活动">
      <header><div><span className="eyebrow">当前活动</span><h2>暂时没有待办</h2></div><button type="button" className="icon-button mobile-only" onClick={onClose} aria-label="关闭"><X /></button></header>
      <div className="empty-note compact"><ShieldCheck /><strong>完全访问已启用</strong><span>命令和文件修改不需要逐次批准；需要你回答的问题仍会出现在待办中。</span></div>
      <section className="activity-section host-card">
        <h3>主机</h3>
        <div><span className="host-dot" /><p><strong>Windows 工作站</strong><small>Codex 0.151.0 · 可写</small></p><Wifi size={17} /></div>
      </section>
    </aside>
  );
}

function PendingPage() {
  const navigate = useNavigate();
  return (
    <section className="mobile-page pending-page m2-home">
      <div className="m2-htop">
        <button type="button" className="m2-ib" aria-label="返回" onClick={() => navigate(-1)}><ArrowLeft size={20} /></button>
        <span className="m2-pill is-ok tnum">0 项待处理</span>
      </div>
      <h1 className="m2-greet m2-grad-text">待办</h1>
      <div className="page-copy"><p>这里只显示需要你补充信息或作出选择的问题。命令和文件修改会按完全访问设置直接执行。</p></div>
      <div className="m2-empty"><RunGlyph staticMode /><strong>暂无待处理</strong><span>Codex 可以继续自行工作。</span></div>
    </section>
  );
}

function SettingsPage({ connection, setConnection, appearance }: { connection: ConnectionState; setConnection: (value: ConnectionState) => void; appearance: AppearanceState }) {
  return (
    <section className="mobile-page settings-page m2-home">
      <div className="m2-htop"><span className="m2-date">方寸 · 演示模式</span><span /></div>
      <h1 className="m2-greet m2-grad-text" style={{ marginTop: 6 }}>设置</h1>

      <section className="m2-dev">
        <div className="m2-dev-top">
          <span className="m2-logo" aria-hidden="true"><Radio size={22} /></span>
          <span><strong>Windows 工作站</strong><small>本地 Gateway · 这台设备已配对</small></span>
          <span className={`m2-pill ${connection === "live" ? "is-ok" : connection === "reconnecting" ? "is-wait" : "is-danger"}`}>
            {connection === "live" ? "在线" : connection === "reconnecting" ? "重连中" : "离线"}
          </span>
        </div>
        <div className="m2-dev-m">
          <div>Windows 工作站<b><span className={connection === "live" ? "m2-okdot" : "m2-wdot"} />{connection === "live" ? "已连接" : connection === "reconnecting" ? "正在重连" : "离线"}</b></div>
          <div>Codex 后端<b><span className="m2-okdot" />兼容 · 可写</b></div>
        </div>
      </section>

      <div className="m2-sec-label">主题</div>
      <ThemePicker
        theme={appearance.theme}
        autoNight={appearance.autoNight}
        density={appearance.density}
        onTheme={appearance.setTheme}
        onAutoNight={appearance.setAutoNight}
        onDensity={appearance.setDensity}
      />

      <div className="m2-sec-label">界面演示</div>
      <div className="m2-grp">
        <div className="m2-sr m2-density-row">
          <span className="m2-sr-copy"><strong>模拟连接状态</strong></span>
          <div className="segmented" style={{ padding: 0 }} role="group" aria-label="模拟连接状态">
            {(["live", "reconnecting", "offline"] as const).map((state) => <button key={state} type="button" className={connection === state ? "is-active" : ""} onClick={() => setConnection(state)}>{state === "live" ? "在线" : state === "reconnecting" ? "重连" : "离线"}</button>)}
          </div>
        </div>
      </div>

      <div className="m2-grp">
        <Link className="m2-sr" to="/pending?demo=1">
          <span className="m2-si"><Inbox size={18} /></span>
          <span className="m2-sr-copy"><strong>待办</strong><small>暂无待处理</small></span>
          <em><ChevronRight size={16} /></em>
        </Link>
      </div>

      <AndroidAppUpdateSettings />
      <DesktopHostSettings />

      <div className="m2-sec-label">设备</div>
      <div className="m2-grp">
        <div className="m2-sr">
          <span className="m2-si"><ShieldCheck size={18} /></span>
          <span className="m2-sr-copy"><strong>这台手机</strong><small>永久有效，可随时撤销</small></span>
          <em>已配对</em>
        </div>
      </div>
      <div className="m2-grp" style={{ marginTop: 14 }}>
        <button className="m2-danger-row" type="button">退出并撤销此设备</button>
      </div>
      <p className="settings-footnote">方寸不在手机保存登录凭据或完整会话历史。</p>
    </section>
  );
}

function DesktopConnectionPage() {
  const desktop = isDesktopEnvironment();
  const status = useQuery({ queryKey: ["desktop-host-status"], queryFn: desktopBridge.getHostStatus, enabled: desktop, refetchInterval: 10_000 });
  const settings = useQuery({ queryKey: ["desktop-settings"], queryFn: desktopBridge.getDesktopSettings, enabled: desktop });
  const devices = useQuery({ queryKey: ["desktop-devices"], queryFn: desktopBridge.listDevices, enabled: desktop });
  const pairedDevices = (devices.data ?? []).filter((device) => device.revokedAt === null);
  const pairing = useMutation({ mutationFn: desktopBridge.createPairingCode });
  const restart = useMutation({ mutationFn: desktopBridge.restartGateway, onSuccess: () => void status.refetch() });
  const openLogs = useMutation({ mutationFn: desktopBridge.openLogs });
  const exportDiagnostics = useMutation({ mutationFn: desktopBridge.exportDiagnostics });
  const revoke = useMutation({
    mutationFn: desktopBridge.revokeDevice,
    onSuccess: () => void devices.refetch(),
  });
  const [copied, setCopied] = useState(false);
  const [selectedEndpoint, setSelectedEndpoint] = useState<"lan" | "public">("lan");
  const lanOrigin = settings.data?.lanOrigin ?? null;
  const publicOrigin = settings.data?.publicOrigin ?? null;
  const origin = selectedEndpoint === "lan" ? lanOrigin : publicOrigin;
  const selectedEndpointLabel = selectedEndpoint === "lan" ? "家庭 Wi-Fi" : "移动网络/公网";
  const pairingLink = pairing.data === undefined || origin === null ? null : `${origin}/pair#pair=${encodeURIComponent(pairing.data.code)}`;
  useEffect(() => {
    if (selectedEndpoint === "lan" && lanOrigin === null && publicOrigin !== null) {
      setSelectedEndpoint("public");
      pairing.reset();
      setCopied(false);
    }
    if (selectedEndpoint === "public" && publicOrigin === null && lanOrigin !== null) {
      setSelectedEndpoint("lan");
      pairing.reset();
      setCopied(false);
    }
  }, [lanOrigin, publicOrigin, selectedEndpoint]);
  const selectEndpoint = (endpoint: "lan" | "public") => {
    if (endpoint === selectedEndpoint) return;
    setSelectedEndpoint(endpoint);
    pairing.reset();
    setCopied(false);
  };
  const copyCode = () => {
    if (pairing.data === undefined) return;
    void copyText(pairing.data.code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => window.alert("复制失败，请选中配对码后复制。"));
  };
  if (!desktop) return <DesktopBridgeRequired />;
  return (
    <section className="connection-center">
      <header className="connection-center-head"><div><span className="eyebrow">DESKTOP CONNECTION</span><h1>连接中心</h1><p>管理本机 Gateway、手机配对和已授权设备。</p></div><button className="refresh-button" type="button" onClick={() => void Promise.all([status.refetch(), settings.refetch(), devices.refetch()])}><RefreshCw size={16} />刷新</button></header>
      {(status.error || settings.error || devices.error || pairing.error || restart.error || openLogs.error || exportDiagnostics.error || revoke.error) && <InlineError error={status.error ?? settings.error ?? devices.error ?? pairing.error ?? restart.error ?? openLogs.error ?? exportDiagnostics.error ?? revoke.error} />}
      <div className="connection-status-grid">
        <ConnectionMetric icon={<Wifi />} label="Gateway" value={status.data?.gatewayState ?? "读取中"} detail={status.data?.gatewayAddress ?? "127.0.0.1"} />
        <ConnectionMetric icon={<TerminalSquare />} label="Codex" value={status.data?.codexAvailable ? "可用" : "待检查"} detail={status.data?.version ?? "桌面 Host"} />
        <ConnectionMetric icon={<Monitor />} label="自启" value={status.data?.startupEnabled ? "已开启" : "已关闭"} detail="当前 Windows 用户" />
        <ConnectionMetric icon={<ShieldCheck />} label="管理状态" value={status.data?.gatewayState === "ready" ? "受管运行" : "需要注意"} detail={status.data?.detail ?? "仅管理本 Host 启动的 Gateway"} />
      </div>
      <div className="connection-columns">
        <section className="connection-card pairing-card"><header><div><Radio /><div><h2>手机配对</h2><p>选择手机正在使用的网络，再生成一次性配对码。</p></div></div><button className="primary-action" type="button" disabled={pairing.isPending || origin === null} onClick={() => pairing.mutate()}>{pairing.isPending ? "生成中" : "生成配对码"}</button></header>
          <div className="gateway-selector" role="group" aria-label="配对网络"><button type="button" className={selectedEndpoint === "lan" ? "is-active" : ""} disabled={lanOrigin === null} onClick={() => selectEndpoint("lan")}><Wifi size={16} />家庭 Wi-Fi</button><button type="button" className={selectedEndpoint === "public" ? "is-active" : ""} disabled={publicOrigin === null} onClick={() => selectEndpoint("public")}><Radio size={16} />移动网络/公网</button></div>
          <p className="connection-note gateway-selection-note">{origin === null ? "这个访问地址尚未配置。" : `当前二维码将使用：${origin}`}</p>
          <p className="connection-note">家庭 Wi-Fi 和移动网络/公网是不同来源；每个地址都需要单独生成并完成一次配对。</p>
          {pairing.data !== undefined && <div className="pairing-result"><PairingQr value={pairingLink ?? pairing.data.code} /><div><code>{pairing.data.code}</code><p>有效至 {formatDateTime(pairing.data.expiresAt)}</p>{origin === null ? <p className="connection-note">请先配置所选地址，再生成新的配对码。</p> : <p className="connection-note">二维码包含你的{selectedEndpointLabel}配对链接。</p>}<button type="button" className="secondary-action" onClick={copyCode}>{copied ? "已复制配对码" : "复制配对码"}</button></div></div>}
        </section>
        <section className="connection-card"><header><div><Wifi /><div><h2>手机访问地址</h2><p>{origin ?? "尚未配置"}</p></div></div></header><p className="connection-note">同一 Wi-Fi 模式仅适合可信家庭网络；离开该 Wi-Fi 后请使用 HTTPS 外网地址。</p><div className="connection-actions"><button className="secondary-action" type="button" disabled={restart.isPending || status.data?.gatewayState !== "ready"} onClick={() => restart.mutate()}>{restart.isPending ? "正在重启" : "重启连接"}</button><button className="secondary-action" type="button" disabled={openLogs.isPending} onClick={() => openLogs.mutate()}>{openLogs.isPending ? "正在打开日志…" : "打开日志目录"}</button><button className="secondary-action" type="button" disabled={exportDiagnostics.isPending} onClick={() => exportDiagnostics.mutate()}>{exportDiagnostics.isPending ? "正在导出…" : "导出诊断包"}</button></div>{exportDiagnostics.data && <p className="connection-note">诊断包已导出：{exportDiagnostics.data.path}</p>}</section>
      </div>
      <section className="connection-card devices-card"><header><div><ShieldCheck /><div><h2>已配对设备</h2><p>永久有效。撤销后，该设备需要重新配对。</p></div></div></header>{devices.isLoading ? <p className="connection-note">正在读取设备…</p> : <div className="device-list">{pairedDevices.map((device) => { const currentDesktop = device.name === "Windows desktop"; return <div className="device-row" key={device.id}><div><strong>{device.name}{currentDesktop ? "（当前桌面会话）" : ""}</strong><small>最近使用 {formatDateTime(device.lastSeenAt)} · 永久有效</small></div><button type="button" className="danger-action" disabled={revoke.isPending || currentDesktop} onClick={() => { if (window.confirm(`撤销“${device.name}”后需要重新配对，继续吗？`)) revoke.mutate(device.id); }}>{currentDesktop ? "当前会话" : "撤销"}</button></div>; })}{devices.data !== undefined && pairedDevices.length === 0 && <p className="connection-note">暂时没有已配对设备。</p>}</div>}</section>
    </section>
  );
}

function DesktopBridgeRequired() {
  return <section className="connection-center connection-required"><Monitor /><h1>连接中心仅在 Windows 桌面应用中可用</h1><p>浏览器和 Android 不会调用电脑 Host；请在 Fangcun 桌面应用中管理配对和连接。</p></section>;
}

function ConnectionMetric({ icon, label, value, detail }: { icon: ReactNode; label: string; value: string; detail: string }) {
  return <article><span>{icon}</span><p><small>{label}</small><strong>{value}</strong><em>{detail}</em></p></article>;
}

function PairingQr({ value }: { value: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => { void toDataURL(value, { width: 180, margin: 1, errorCorrectionLevel: "M" }).then(setSrc).catch(() => setSrc(null)); }, [value]);
  return <div className="pairing-qr" aria-label="手机配对二维码">{src === null ? <QrCode /> : <img src={src} alt="手机配对二维码" />}</div>;
}

type AndroidMonitorStatus = {
  serviceRunning: boolean;
  state: string;
  transport: string;
  lastHeartbeatAt: number;
  lastEventAt: number;
  lastError: string;
  notificationPermission: boolean;
  ignoringBatteryOptimizations: boolean;
  manufacturer: string;
  sdkInt: number;
};

function readAndroidMonitorStatus(): AndroidMonitorStatus | null {
  const raw = window.FangcunAndroidNotifications?.getMonitorStatus?.();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AndroidMonitorStatus>;
    return {
      serviceRunning: Boolean(parsed.serviceRunning),
      state: typeof parsed.state === "string" ? parsed.state : "stopped",
      transport: typeof parsed.transport === "string" ? parsed.transport : "",
      lastHeartbeatAt: typeof parsed.lastHeartbeatAt === "number" ? parsed.lastHeartbeatAt : 0,
      lastEventAt: typeof parsed.lastEventAt === "number" ? parsed.lastEventAt : 0,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : "",
      notificationPermission: Boolean(parsed.notificationPermission),
      ignoringBatteryOptimizations: Boolean(parsed.ignoringBatteryOptimizations),
      manufacturer: typeof parsed.manufacturer === "string" ? parsed.manufacturer : "",
      sdkInt: typeof parsed.sdkInt === "number" ? parsed.sdkInt : 0,
    };
  } catch {
    return null;
  }
}

function AndroidPushSettings() {
  const isAndroid = navigator.userAgent.includes("FangcunAndroid/");
  const [status, setStatus] = useState<AndroidMonitorStatus | null>(() => (isAndroid ? readAndroidMonitorStatus() : null));
  const [testHint, setTestHint] = useState<string | null>(null);
  const testPush = useMutation({
    mutationFn: () => gatewayApi.sendTestNotification(5_000),
    onSuccess: () => {
      setTestHint("已预约 5 秒后推送：现在可切回桌面或锁屏，验证后台是否响铃弹横幅。");
    },
    onError: (err) => {
      setTestHint(errorMessage(err));
    },
  });

  useEffect(() => {
    if (!isAndroid) return;
    const refresh = () => setStatus(readAndroidMonitorStatus());
    refresh();
    const timer = window.setInterval(refresh, 3_000);
    window.addEventListener("fangcun-resume", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("fangcun-resume", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [isAndroid]);

  if (!isAndroid || status === null) return null;

  const isXiaomi = /xiaomi|redmi|poco/iu.test(status.manufacturer);
  const heartbeatAgoSec = status.lastHeartbeatAt > 0
    ? Math.max(0, Math.round((Date.now() - status.lastHeartbeatAt) / 1_000))
    : null;
  const transportLabel = status.transport === "lan"
    ? "家庭 Wi-Fi"
    : status.transport === "public"
      ? "公网线路"
      : "";
  const stateLabelText = status.state === "connected"
    ? `实时已连接${transportLabel ? ` · ${transportLabel}` : ""}`
    : status.state === "fallback_polling"
      ? "兼容轮询中"
      : status.state === "connecting"
        ? "正在连接…"
        : status.state === "reconnecting"
          ? "正在重连…"
          : status.state === "unauthorized"
            ? "等待配对授权"
            : "未运行";
  const statePillClass = status.state === "connected"
    ? "is-ok"
    : status.state === "connecting" || status.state === "reconnecting" || status.state === "fallback_polling"
      ? "is-wait"
      : "is-danger";

  return (
    <>
      <div className="m2-sec-label">后台推送与保活</div>
      <div className="m2-grp">
        <div className="m2-sr">
          <span className="m2-si"><Bell size={18} /></span>
          <span className="m2-sr-copy">
            <strong>实时推送通道</strong>
            <small>
              {status.state === "connected"
                ? `覆盖反重力、Codex 与 DSH${heartbeatAgoSec !== null ? ` · ${heartbeatAgoSec} 秒前心跳` : ""}`
                : status.lastError || "点击右侧立即重连电脑端通知流"}
            </small>
          </span>
          <em style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <span className={`m2-pill ${statePillClass}`}>{stateLabelText}</span>
            <button
              type="button"
              className="m2-pill"
              onClick={() => {
                window.FangcunAndroidNotifications?.reconnectMonitor?.();
                window.setTimeout(() => setStatus(readAndroidMonitorStatus()), 400);
              }}
            >
              重连
            </button>
          </em>
        </div>

        <button
          type="button"
          className="m2-sr"
          style={{ width: "100%", textAlign: "left", background: "transparent", border: 0 }}
          onClick={() => {
            if (!status.notificationPermission) {
              window.FangcunAndroidNotifications?.requestNotificationPermission?.();
            } else {
              window.FangcunAndroidNotifications?.openNotificationSettings?.();
            }
          }}
        >
          <span className="m2-si"><ShieldCheck size={18} /></span>
          <span className="m2-sr-copy">
            <strong>系统通知与横幅</strong>
            <small>
              {status.notificationPermission
                ? "已开启通知权限，点此可检查悬浮通知和锁屏显示"
                : "未开启通知权限，切后台无法弹出任何提醒"}
            </small>
          </span>
          <em>
            <span className={`m2-pill ${status.notificationPermission ? "is-ok" : "is-danger"}`}>
              {status.notificationPermission ? "已开启" : "去开启"}
            </span>
            <ChevronRight size={16} />
          </em>
        </button>

        <button
          type="button"
          className="m2-sr"
          style={{ width: "100%", textAlign: "left", background: "transparent", border: 0 }}
          onClick={() => {
            if (isXiaomi && status.ignoringBatteryOptimizations) {
              window.FangcunAndroidNotifications?.openAppDetailsSettings?.();
            } else {
              window.FangcunAndroidNotifications?.requestIgnoreBatteryOptimizations?.();
            }
          }}
        >
          <span className="m2-si"><Sparkles size={18} /></span>
          <span className="m2-sr-copy">
            <strong>省电策略（切后台防断线）</strong>
            <small>
              {status.ignoringBatteryOptimizations
                ? (isXiaomi
                  ? "已忽略系统省电；小米设备建议同时在最近任务下拉锁定方寸"
                  : "已设为无限制，切后台可稳定保持推送连接")
                : (isXiaomi
                  ? "当前受系统省电限制，小米切后台容易断连，请点此设为无限制"
                  : "当前受系统电池优化限制，建议点此设为无限制")}
            </small>
          </span>
          <em>
            <span className={`m2-pill ${status.ignoringBatteryOptimizations ? "is-ok" : "is-wait"}`}>
              {status.ignoringBatteryOptimizations ? "无限制" : "去设置"}
            </span>
            <ChevronRight size={16} />
          </em>
        </button>

        <div className="m2-sr">
          <span className="m2-si"><RefreshCw size={18} /></span>
          <span className="m2-sr-copy">
            <strong>后台推送实测</strong>
            <small>{testHint ?? "点击后立刻切回桌面或锁屏，5 秒后手机会响并弹横幅"}</small>
          </span>
          <em style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="m2-pill"
              onClick={() => {
                const ok = window.FangcunAndroidNotifications?.showLocalTestNotification?.();
                setTestHint(ok ? "已发本地测试通知，如未弹横幅请点上方开启悬浮通知。" : "未获得通知权限，请先开启系统通知。");
              }}
            >
              本地测
            </button>
            <button
              type="button"
              className="m2-pill is-ok"
              disabled={testPush.isPending}
              onClick={() => testPush.mutate()}
            >
              {testPush.isPending ? "预约中…" : "5 秒后台测"}
            </button>
          </em>
        </div>
      </div>
    </>
  );
}

function HostAppsSettings() {
  const client = useQueryClient();
  const [busyApp, setBusyApp] = useState<HostAppId | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const appsQuery = useQuery({
    queryKey: ["host-apps"],
    queryFn: gatewayApi.hostApps,
    retry: false,
    refetchInterval: 8_000,
  });

  const handleAction = async (app: HostAppStatus, action: "start" | "stop") => {
    setBusyApp(app.id);
    setActionError(null);
    try {
      if (action === "start") {
        await gatewayApi.startHostApp(app.id);
      } else {
        await gatewayApi.stopHostApp(app.id);
      }
      await client.invalidateQueries({ queryKey: ["host-apps"] });
      if (app.id === "dsh") {
        await client.invalidateQueries({ queryKey: ["dsh-status"] });
      } else if (app.id === "antigravity") {
        await client.invalidateQueries({ queryKey: ["antigravity-local"] });
      } else if (app.id === "codex") {
        await client.invalidateQueries({ queryKey: ["health"] });
      }
    } catch (error) {
      setActionError(error);
    } finally {
      setBusyApp(null);
    }
  };

  const apps = appsQuery.data?.apps ?? [];
  if (appsQuery.isError && apps.length === 0) return null;

  return (
    <>
      <div className="m2-sec-label">主机应用与服务</div>
      <div className="m2-grp">
        {appsQuery.isLoading && apps.length === 0 ? (
          <div className="m2-sr">
            <span className="m2-si"><Monitor size={18} /></span>
            <span className="m2-sr-copy">
              <strong>正在检查本机应用…</strong>
              <small>按需在电脑真实桌面启停</small>
            </span>
          </div>
        ) : (
          apps.map((app) => {
            const busy = busyApp === app.id;
            const icon =
              app.id === "antigravity"
                ? <Sparkles size={18} />
                : app.id === "dsh"
                  ? <Radio size={18} />
                  : app.id === "codex"
                    ? <TerminalSquare size={18} />
                    : <Monitor size={18} />;
            const statusText = !app.configured
              ? "未配置"
              : app.state === "running"
                ? (app.canStop && !app.managed ? "外部运行中" : "运行中")
                : app.state === "starting"
                  ? "启动中"
                  : "未运行";
            const statusClass = !app.configured
              ? ""
              : app.state === "running"
                ? "is-ok"
                : app.state === "starting"
                  ? "is-wait"
                  : "";
            return (
              <div className="m2-sr" key={app.id}>
                <span className="m2-si">{icon}</span>
                <span className="m2-sr-copy">
                  <strong>{app.name}</strong>
                  <small>{app.detail ? `${app.description} · ${app.detail}` : app.description}</small>
                </span>
                <em>
                  {!app.configured ? (
                    <span className="m2-pill">未配置</span>
                  ) : app.running && app.canStop && app.managed ? (
                    <button
                      type="button"
                      className="m2-host-app-btn is-stop"
                      disabled={busy}
                      onClick={() => void handleAction(app, "stop")}
                    >
                      {busy ? "关闭中…" : "停止"}
                    </button>
                  ) : app.running ? (
                    <span className={`m2-pill ${statusClass}`}>{statusText}</span>
                  ) : (
                    <button
                      type="button"
                      className="m2-host-app-btn"
                      disabled={busy || !app.canStart}
                      onClick={() => void handleAction(app, "start")}
                    >
                      {busy ? "启动中…" : "启动"}
                    </button>
                  )}
                </em>
              </div>
            );
          })
        )}
      </div>
      {actionError !== null && <InlineError error={actionError} />}
    </>
  );
}

function DesktopHostSettings() {
  const desktop = isDesktopEnvironment();
  const settings = useQuery({ queryKey: ["desktop-settings"], queryFn: desktopBridge.getDesktopSettings, enabled: desktop });
  const [values, setValues] = useState<DesktopSettings | null>(null);
  useEffect(() => { if (settings.data !== undefined) setValues(settings.data); }, [settings.data]);
  const update = useMutation({ mutationFn: desktopBridge.updateDesktopSettings, onSuccess: (saved) => { setValues(saved); void settings.refetch(); } });
  const startup = useMutation({ mutationFn: desktopBridge.setStartupEnabled, onSuccess: () => void settings.refetch() });
  const openLogs = useMutation({ mutationFn: desktopBridge.openLogs });
  const exportDiagnostics = useMutation({ mutationFn: desktopBridge.exportDiagnostics });
  if (!desktop) return null;
  if (settings.isLoading || values === null) return <SettingsGroup title="桌面 Host"><p className="connection-note">正在读取桌面设置…</p></SettingsGroup>;
  return <SettingsGroup title="桌面 Host">
    <form className="desktop-settings-form" onSubmit={(event) => { event.preventDefault(); update.mutate({ notificationsEnabled: values.notificationsEnabled, publicOrigin: values.publicOrigin, lanOrigin: values.lanOrigin, workspaceRoot: values.workspaceRoot, codexPath: values.codexPath }); }}>
      <label><span>同一 Wi-Fi 地址</span><input value={values.lanOrigin ?? ""} placeholder="http://192.168.1.2:43127" onChange={(event) => setValues({ ...values, lanOrigin: event.target.value || null })} /></label>
      <label><span>HTTPS 外网地址</span><input value={values.publicOrigin ?? ""} placeholder="https://relay.example.com" onChange={(event) => setValues({ ...values, publicOrigin: event.target.value || null })} /></label>
      <label><span>默认工作目录</span><input value={values.workspaceRoot} onChange={(event) => setValues({ ...values, workspaceRoot: event.target.value })} /></label>
      <label><span>Codex 命令或绝对路径</span><input value={values.codexPath} onChange={(event) => setValues({ ...values, codexPath: event.target.value })} /></label>
      <label className="checkbox-setting"><input type="checkbox" checked={values.notificationsEnabled} onChange={(event) => setValues({ ...values, notificationsEnabled: event.target.checked })} /><span>任务完成、需要补充信息或已映射的任务失败时显示 Windows 通知</span></label>
      <p className="connection-note">保存后请重启连接。同一 Wi-Fi 地址必须是私有 IPv4，并使用端口 43127。</p><div><button type="button" className="secondary-action" disabled={startup.isPending} onClick={() => startup.mutate(!values.startupEnabled)}>{values.startupEnabled ? "关闭开机自启" : "开启开机自启"}</button><button type="submit" className="primary-action" disabled={update.isPending}>{update.isPending ? "验证并保存中" : "验证并保存"}</button></div>
      <div><button type="button" className="secondary-action" disabled={openLogs.isPending} onClick={() => openLogs.mutate()}>{openLogs.isPending ? "正在打开日志…" : "打开日志目录"}</button><button type="button" className="secondary-action" disabled={exportDiagnostics.isPending} onClick={() => exportDiagnostics.mutate()}>{exportDiagnostics.isPending ? "正在导出…" : "导出诊断包"}</button></div>
      {exportDiagnostics.data && <p className="connection-note">诊断包已导出到固定本地目录：{exportDiagnostics.data.path}</p>}
      {(settings.error || update.error || startup.error || openLogs.error || exportDiagnostics.error) && <InlineError error={settings.error ?? update.error ?? startup.error ?? openLogs.error ?? exportDiagnostics.error} />}
    </form>
  </SettingsGroup>;
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "未知时间" : date.toLocaleString();
}

function formatInteger(value: number): string {
  return Math.round(value).toLocaleString();
}

function formatCompactNumber(value: number): string {
  return Number.isInteger(value) ? value.toLocaleString() : value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function planTypeLabel(value: string | null): string {
  if (value === null || value === "unknown") return "当前账户";
  const labels: Record<string, string> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu" };
  return labels[value] ?? value;
}

function usageLimitLabel(value: string | null): string {
  if (value === "codex") return "Codex";
  return value?.trim() || "Codex 额度";
}

function usageWindowLabel(minutes: number | null, fallback: string): string {
  if (minutes === null) return fallback;
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)} 天额度`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时额度`;
  return `${minutes} 分钟额度`;
}

function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className="settings-group"><h2>{title}</h2><div>{children}</div></section>;
}

function PendingSettingsEntry({ count, demo = false }: { count: number; demo?: boolean }) {
  return <SettingsGroup title="任务"><Link className="settings-row settings-pending-link" to={`/pending${demo ? "?demo=1" : ""}`}>
    <span><Inbox /></span><strong>待办</strong><small>{count > 0 ? `${count} 项待处理` : "暂无待处理"}</small><ChevronDown className="settings-entry-chevron" size={16} />
  </Link></SettingsGroup>;
}

function SettingsRow({ icon, title, detail, trailing }: { icon: ReactNode; title: string; detail: string; trailing?: string }) {
  return <div className="settings-row"><span>{icon}</span><p><strong>{title}</strong><small>{detail}</small></p>{trailing && <em>{trailing}</em>}</div>;
}

function AppearanceSettings({ appearance }: { appearance: AppearanceState }) {
  const themes: Array<{ value: ThemeName; label: string; icon: ReactNode }> = [
    { value: "midnight", label: "黑夜", icon: <Moon /> },
    { value: "claude", label: "暖纸", icon: <Sun /> },
    { value: "gemini", label: "晨光", icon: <Sparkles /> },
  ];
  return (
    <SettingsGroup title="外观">
      <div className="appearance-title">主题</div>
      <div className="theme-picker" role="group" aria-label="主题">
        {themes.map((item) => (
          <button key={item.value} type="button" className={appearance.theme === item.value ? "is-active" : ""} onClick={() => appearance.setTheme(item.value)}>
            {item.icon}<span>{item.label}</span>{appearance.theme === item.value && <Check />}
          </button>
        ))}
      </div>
      <div className="settings-row">
        <span><Moon /></span>
        <p>
          <strong>入夜自动切到黑夜</strong>
          <small>{appearance.theme === "midnight" ? "当前已是黑夜主题" : "跟随系统深色模式"}</small>
        </p>
        <button
          type="button"
          role="switch"
          aria-checked={appearance.autoNight}
          disabled={appearance.theme === "midnight"}
          className={`m2-switch ${appearance.autoNight ? "is-on" : ""}`}
          onClick={() => appearance.setAutoNight(!appearance.autoNight)}
        />
      </div>
      <div className="appearance-title">信息密度</div>
      <div className="segmented density-picker" role="group" aria-label="信息密度">
        <button type="button" className={appearance.density === "comfortable" ? "is-active" : ""} onClick={() => appearance.setDensity("comfortable")}>舒适</button>
        <button type="button" className={appearance.density === "compact" ? "is-active" : ""} onClick={() => appearance.setDensity("compact")}>紧凑</button>
      </div>
    </SettingsGroup>
  );
}

function AndroidGatewaySettingsLink() {
  if (!navigator.userAgent.includes("FangcunAndroid/")) return null;
  return <a className="settings-action" href="fangcun://settings/gateway">连接方式与地址</a>;
}

function AndroidAppUpdateSettings() {
  const onlinePage = window.location.protocol === "http:" || window.location.protocol === "https:";
  const currentVersion = onlinePage ? androidVersionFromUserAgent(navigator.userAgent) : null;
  const [installError, setInstallError] = useState<string | null>(null);
  const update = useQuery({
    queryKey: ["android-app-update", currentVersion],
    enabled: currentVersion !== null,
    retry: false,
    queryFn: async (): Promise<AndroidUpdateManifest> => {
      const response = await fetch("/downloads/android-update.json", { cache: "no-store" });
      if (!response.ok) throw new Error("更新信息暂时不可用");
      const manifest = parseAndroidUpdateManifest(await response.json(), window.location.origin);
      if (manifest === null) throw new Error("更新信息格式无效");
      return manifest;
    },
  });
  if (currentVersion === null) return null;
  const manifest = update.data;
  const available = manifest !== undefined && hasAndroidUpdate(currentVersion, manifest);
  const install = () => {
    if (manifest === undefined) return;
    try {
      window.FangcunAndroidUpdater?.installUpdate(manifest.apkUrl, manifest.sha256);
    } catch {
      setInstallError("无法启动更新，请稍后重试。");
    }
  };
  return <SettingsGroup title="应用更新">
    <div className="android-update-card">
      <div className="settings-row"><span><Download /></span><p><strong>{available ? `发现新版本 v${manifest.versionName}` : "方寸 Android"}</strong><small>{update.isFetching ? "正在检查更新…" : update.isError ? "检查更新失败，请稍后重试。" : available ? `内部版本 ${manifest.versionCode} 已准备好，需由你手动开始下载。` : `当前已是最新版本（v${currentVersion}）。`}</small></p>{available && <em>可更新</em>}</div>
      {available && !update.isFetching && (window.FangcunAndroidUpdater === undefined
        ? <a className="settings-action" href={manifest.apkUrl} download>下载更新</a>
        : <button className="settings-action" type="button" onClick={install}>立即更新</button>)}
      {installError && <p className="android-update-error" role="alert">{installError}</p>}
      <button className="android-update-check" type="button" disabled={update.isFetching} onClick={() => { setInstallError(null); void update.refetch(); }}>{update.isFetching ? "正在检查…" : "检查更新"}</button>
    </div>
  </SettingsGroup>;
}

function PairPage({ demo = false }: { demo?: boolean }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [code, setCode] = useState(demo ? "RELAY-4821" : readPairingCode());
  const [device, setDevice] = useState("我的手机");
  const android = !demo && navigator.userAgent.includes("FangcunAndroid/");
  const returnToDsh = pairingReturnPath(window.location.search) === "/dsh/";
  const ready = code.trim().length >= 8 && device.trim().length > 0;
  const pair = useMutation({
    mutationFn: () => gatewayApi.pair(code.trim(), device.trim()),
    onSuccess: async () => {
      if (returnToDsh) navigate("/dsh-workspace", { replace: true });
      else navigate("/antigravity", { replace: true });
      await client.invalidateQueries({ queryKey: ["health"] });
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    if (demo) navigate("/antigravity?demo=1");
    else pair.mutate();
  }
  return (
    <main className="pair-page">
      <BrandSvgDefs />
      <div className="pair-ambient" aria-hidden="true" />
      <section className="pair-card">
        <div className="pair-heading">
          <span className="pair-icon"><Radio size={28} /></span>
          <h1>{returnToDsh ? "连接 DSH" : "配对这台手机"}</h1>
          <p>{returnToDsh ? "扫描电脑 Fangcun 控制中心的二维码，或输入其中的一次性配对码。DSH 与 Codex 共用连接，完成后会自动进入 DSH。" : "输入电脑端显示的一次性配对码。远程使用时，请从电脑配置好的 HTTPS 地址打开。"}</p>
        </div>
        <form onSubmit={submit}>
          {android && <><a className="pair-scan-button" href="fangcun://pair/scan"><QrCode size={19} />扫描电脑二维码</a><div className="pair-divider"><span>或手动输入</span></div></>}
          <label><span>配对码</span><input className="pair-code-input" value={code} onChange={(event) => setCode(event.target.value)} autoCapitalize="none" autoComplete="one-time-code" placeholder="RELAY-4821" /></label>
          <label><span>设备名称</span><input value={device} onChange={(event) => setDevice(event.target.value)} autoComplete="name" placeholder="我的手机" /></label>
          {pair.error && <div className="pair-error" role="alert">{errorMessage(pair.error)}</div>}
          <button className="pair-button" type="submit" disabled={!ready || pair.isPending}>{pair.isPending ? "正在验证" : "安全连接"} <Radio size={18} /></button>
        </form>
        <div className="pair-security"><ShieldCheck /><p><strong>你的 Codex 登录凭据不会离开电脑</strong><span>配对后永久有效，你可以随时撤销此设备。</span></p></div>
      </section>
    </main>
  );
}

function readPairingCode(): string {
  const match = /^#pair=(.+)$/u.exec(window.location.hash);
  if (match === null) return "";
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  return decodeURIComponent(match[1] ?? "");
}

function MobileHeader({ title, action, badge }: { title: string; action?: ReactNode; badge?: string }) {
  return <header className="mobile-header"><span className="mobile-header-mark" aria-hidden="true"><Code2 /></span><h1>{title}{badge && <b>{badge}</b>}</h1>{action ?? <span className="mobile-header-spacer" />}</header>;
}

function DshWorkspacePage({ demo = false }: { demo?: boolean }) {
  if (demo) {
    return (
      <section className="mobile-page antigravity-connect">
        <h2>连接电脑上的 DSH</h2>
        <p>DSH 需要连接电脑，演示模式不包含 DSH。</p>
      </section>
    );
  }
  return (
    <section className="dsh-embed-page">
      <iframe className="dsh-embed-frame" src="/dsh/?embed=1" title="DSH Desktop" />
    </section>
  );
}

function SidebarProviders({ demo = false }: { demo?: boolean }) {
  const suffix = demo ? "?demo=1" : "";
  return (
    <nav className="sidebar-providers" aria-label="切换平台">
      <NavLink to={`/antigravity${suffix}`}><Monitor size={14} aria-hidden="true" /><span>反重力</span></NavLink>
      <NavLink to={`/dsh-workspace${suffix}`}><Radio size={14} aria-hidden="true" /><span>DSH</span></NavLink>
      <NavLink to={`/threads${suffix}`}><MessageSquare size={14} aria-hidden="true" /><span>Codex</span></NavLink>
    </nav>
  );
}

function MobileTabs({ pendingCount }: { pendingCount: number }) {
  const location = useLocation();
  if (/^\/(?:threads|antigravity)\/[^/]+$/u.test(location.pathname)) return null;
  const demo = new URLSearchParams(window.location.search).get("demo") === "1";
  const suffix = demo ? "?demo=1" : "";
  const androidDemo = demo && navigator.userAgent.includes("FangcunAndroid/");
  const items = [
    { to: androidDemo ? "fangcun://provider/antigravity" : `/antigravity${suffix}`, label: "反重力", icon: Monitor, external: androidDemo },
    { to: androidDemo ? "fangcun://provider/dsh" : "/dsh/", label: "DSH", icon: Radio, external: true },
    { to: `/threads${suffix}`, label: "Codex", icon: MessageSquare },
    { to: `/settings${suffix}`, label: "设置", icon: Settings, badge: pendingCount },
  ];
  return (
    <nav className="mobile-tabs" aria-label="主导航">
      {items.map(({ to, label, icon: Icon, badge, external }) => external
        ? <a key={label} href={to}><span><Icon /></span><small>{label}</small></a>
        : <NavLink key={label} to={to}><span><Icon />{badge ? <b>{badge}</b> : null}</span><small>{label}</small></NavLink>)}
    </nav>
  );
}

function formatFileSize(size: number): string {
  if (size < 1_024) return `${size} B`;
  if (size < 1_024 * 1_024) return `${Math.round(size / 1_024)} KB`;
  return `${(size / (1_024 * 1_024)).toFixed(1)} MB`;
}

function ownershipLabel(value: string): string {
  if (value === "desktop") return "Codex 桌面端管理";
  if (value === "managed") return "Gateway 管理";
  if (value === "imported-idle") return "已导入 · 空闲";
  return "外部或未知";
}

function stateLabel(value: DisplayThread["state"]): string {
  if (value === "running") return "正在工作";
  if (value === "waiting") return "等待你的处理";
  if (value === "done") return "已完成";
  if (value === "error") return "状态异常";
  if (value === "unknown") return "状态未知";
  return "空闲";
}

function pendingTitle(value: string): string {
  if (value === "userInput") return "需要补充信息";
  if (value === "mcpElicitation") return "外部工具请求";
  return "需要你的处理";
}

function expiryCopy(value: string): string {
  const seconds = Math.max(0, Math.floor((new Date(value).getTime() - Date.now()) / 1_000));
  return seconds <= 0 ? "已过期" : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "连接超时，请刷新后重试。";
  if (error instanceof GatewayApiError) {
    if (error.code === "AUTH_REQUIRED") return "设备会话无效，请重新配对。";
    if (error.code === "COMMAND_OUTCOME_UNKNOWN") return "结果暂时无法确认。Relay 不会自动重试，请刷新真实状态。";
    if (error.code === "DESKTOP_THREAD_UNAVAILABLE") return "电脑端 Codex 暂时无法接收消息，请确认电脑端已打开并能进入这项任务后重试。消息草稿已保留。";
    if (error.code === "DESKTOP_SOURCE_CONTEXT_UNAVAILABLE") return "请先在电脑端 Codex 打开一项任务，再从手机创建任务。";
    if (error.code === "DESKTOP_OPERATION_UNSUPPORTED") return "电脑端 Codex 暂未提供这项远程操作，请在电脑端完成。";
    if (error.code === "DESKTOP_PROTOCOL_INCOMPATIBLE") return "Relay 与当前 Codex 桌面版的通信协议不兼容，本次请求未执行。请更新 Relay。";
    if (error.code === "DESKTOP_ASYNC_INPUT_UNAVAILABLE") return "电脑端 Codex 暂时无法接收回答，请打开电脑端 Codex 后重试。";
    if (error.code === "DESKTOP_ASYNC_INPUT_UNCONFIRMED") return "回答的接收状态暂时无法确认，请稍后刷新，避免重复提交。";
    if (error.code === "WRITE_DISABLED") return "当前 Codex 版本或主机状态不允许写操作。";
    if (error.code === "CSRF_DENIED") return "设备安全令牌失效，请重新配对。";
    if (error.code === "STOP_NOT_CONFIRMED") return "Codex 尚未确认停止。Relay 已刷新真实状态，请稍后再试。";
    if (error.code === "CODEX_RPC_ERROR") return "官方 Codex 仍在控制这项任务。Relay 已刷新真实状态；任务停止后可直接发送。";
    return error.message;
  }
  return error instanceof Error ? error.message : "发生未知错误";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
