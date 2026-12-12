import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  Copy,
  ExternalLink,
  Folder,
  ListChecks,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { copyText } from "./lib/clipboard";
import {
  dshPendingCount,
  dshPresetLabel,
  dshProcessPreview,
  dshRpc,
  dshSessionTitle,
  dshStatus,
  dshTodosOf,
  dshTokenUsageOf,
  dshModelSelectionOf,
  groupDshTimeline,
  isDshRunning,
  normalizeDshModelSelection,
  parseDshMessages,
  type DshAgentPreset,
  type DshBlock,
  type DshEventRecord,
  type DshModelCatalog,
  type DshModelSelection,
  type DshPendingQuestion,
  type DshProjections,
  type DshSessionSummary,
  type DshTodo,
  type DshTokenUsage,
  type DshWorkspace,
} from "./lib/dsh";
import { demoDshEvents, demoDshSessions, demoDshWorkspaces } from "./demo";
import { Avatar } from "./ui/Avatar";
import { BottomSheet } from "./ui/BottomSheet";
import { BrandMark, RunGlyph, WaveBars } from "./ui/BrandMark";
import { ProcessRail } from "./ui/ProcessRail";
import { commandId, gatewayApi, request } from "./lib/api";
import { StatusCapsule } from "./ui/StatusCapsule";
import { AudioMessageCard, VoiceHoldButton, VoiceModeToggle } from "./ui/VoiceHoldBar";
import type { VoiceCaptureResult } from "./lib/voice-recorder";

function readDshSaved<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`fangcun.dsh.${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function useDshSaved<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(() => readDshSaved(key, fallback));
  const save = (next: T | ((current: T) => T)) =>
    setValue((current) => {
      const resolved = typeof next === "function" ? (next as (c: T) => T)(current) : next;
      try { localStorage.setItem(`fangcun.dsh.${key}`, JSON.stringify(resolved)); } catch { /* ignore */ }
      return resolved;
    });
  return [value, save] as const;
}

function formatDateHeader(): string {
  const now = new Date();
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
}

function formatDshTime(value: number | string): string {
  const ts = typeof value === "number" ? value : Date.parse(value);
  if (Number.isNaN(ts)) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString("zh-CN");
}

function prettyJson(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") {
    try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
  }
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function parseRecommended(label: string): { label: string; recommended: boolean } {
  const match = /\s*\((Recommended|推荐)\)\s*$/i.exec(label);
  if (!match) return { label, recommended: false };
  return { label: label.slice(0, match.index).trim(), recommended: true };
}

export default function DshPage({ demo = false }: { demo?: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sessionId = location.pathname.split("/")[2] ?? "";
  const demoSuffix = demo ? "?demo=1" : "";

  const [search, setSearch] = useDshSaved("search", "");
  const [searchOpen, setSearchOpen] = useState(() => Boolean(readDshSaved("search", "").trim()));
  const [mode, setMode] = useDshSaved<"recent" | "workspaces" | "running" | "waiting">("list-mode", "recent");
  const [expanded, setExpanded] = useDshSaved<Record<string, boolean>>("ws-folders", {});
  const [creating, setCreating] = useState(false);
  const [createWorkspaceId, setCreateWorkspaceId] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const [launchingDsh, setLaunchingDsh] = useState(false);
  const [launchDshError, setLaunchDshError] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("new") === "1" && !sessionId) {
      params.delete("new");
      const next = params.toString();
      navigate(`${location.pathname}${next ? `?${next}` : ""}`, { replace: true });
      setCreateError("");
      setCreating(true);
    }
  }, [location.search, location.pathname, sessionId, navigate]);

  const statusQuery = useQuery({
    queryKey: ["dsh-status"],
    queryFn: dshStatus,
    enabled: !demo,
    retry: false,
    refetchInterval: 5_000,
  });

  const dshAvailable = demo || statusQuery.data?.available === true;

  const workspacesQuery = useQuery({
    queryKey: ["dsh-workspaces"],
    queryFn: () => dshRpc<{ items?: DshWorkspace[]; archivedSessionIds?: string[] }>("workspace.list", {}),
    enabled: !demo && dshAvailable,
    retry: false,
    refetchInterval: 10_000,
  });

  const sessionsQuery = useQuery({
    queryKey: ["dsh-sessions"],
    queryFn: () => dshRpc<{ items?: DshSessionSummary[] }>("session.list", {}),
    enabled: !demo && dshAvailable,
    retry: false,
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((item) => item.running) ? 2_500 : 5_000;
    },
  });

  const workspaces: DshWorkspace[] = demo ? demoDshWorkspaces : (workspacesQuery.data?.items ?? []);
  const archivedSet = useMemo(() => new Set(workspacesQuery.data?.archivedSessionIds ?? []), [workspacesQuery.data?.archivedSessionIds]);
  const allSessions: DshSessionSummary[] = demo ? demoDshSessions : (sessionsQuery.data?.items ?? []);

  const workspaceBySession = useMemo(() => {
    const map = new Map<string, DshWorkspace>();
    for (const ws of workspaces) {
      for (const sid of ws.sessionIds ?? []) {
        if (!map.has(sid)) map.set(sid, ws);
      }
    }
    return map;
  }, [workspaces]);

  const activeSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allSessions
      .filter((s) => !archivedSet.has(s.sessionId))
      .filter((s) => {
        if (!q) return true;
        const ws = workspaceBySession.get(s.sessionId);
        const hay = `${dshSessionTitle(s)} ${ws?.title ?? ""} ${ws?.path ?? ""} ${s.cwd ?? ""}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
  }, [allSessions, archivedSet, search, workspaceBySession]);

  const running = useMemo(() => activeSessions.filter((s) => s.running), [activeSessions]);
  const waiting = useMemo(() => activeSessions.filter((s) => dshPendingCount(s) > 0), [activeSessions]);
  const visible = mode === "running" ? running : mode === "waiting" ? waiting : activeSessions;

  const selectedSession = allSessions.find((s) => s.sessionId === sessionId);
  const selectedWorkspace = sessionId ? workspaceBySession.get(sessionId) : undefined;

  async function handleCreateSession(targetWorkspaceId: string) {
    if (!targetWorkspaceId || createBusy) return;
    if (demo) {
      setCreating(false);
      navigate(`/dsh-workspace/${demoDshSessions[0].sessionId}?demo=1`);
      return;
    }
    setCreateBusy(true);
    setCreateError("");
    try {
      const created = await dshRpc<{ sessionId: string; agentPreset?: string }>("session.create", { workspaceId: targetWorkspaceId });
      setCreating(false);
      void queryClient.invalidateQueries({ queryKey: ["dsh-workspaces"] });
      void queryClient.invalidateQueries({ queryKey: ["dsh-sessions"] });
      navigate(`/dsh-workspace/${encodeURIComponent(created.sessionId)}`);
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : "创建会话失败，请重试。");
    } finally {
      setCreateBusy(false);
    }
  }

  const refreshAll = async () => {
    await Promise.all([
      statusQuery.refetch(),
      workspacesQuery.refetch(),
      sessionsQuery.refetch(),
    ]);
  };

  if (sessionId) {
    return (
      <section className="mobile-page ag-page">
        <DshSessionView
          key={sessionId}
          sessionId={sessionId}
          summary={selectedSession}
          workspace={selectedWorkspace}
          demo={demo}
          onBack={() => navigate(`/dsh-workspace${demoSuffix}`)}
          onOpenNew={() => {
            setCreateWorkspaceId(selectedWorkspace?.workspaceId ?? workspaces[0]?.workspaceId ?? "");
            setCreateError("");
            setCreating(true);
          }}
        />
        <DshNewSessionSheet
          open={creating}
          workspaces={workspaces}
          selectedId={createWorkspaceId || workspaces[0]?.workspaceId || ""}
          onSelect={setCreateWorkspaceId}
          busy={createBusy}
          error={createError}
          onClose={() => setCreating(false)}
          onCreate={handleCreateSession}
        />
      </section>
    );
  }

  const hero = running[0];
  const heroWs = hero ? workspaceBySession.get(hero.sessionId) : undefined;
  const leadWaiting = waiting[0];
  const isFetching = statusQuery.isFetching || workspacesQuery.isFetching || sessionsQuery.isFetching;

  return (
    <section className="mobile-page ag-page m2-home">
      <div className="m2-htop">
        <span className="m2-date">{formatDateHeader()}</span>
        <div className="m2-hbtns">
          <button
            type="button"
            className="m2-ib"
            aria-label="搜索 DSH 会话"
            aria-expanded={searchOpen}
            onClick={() => setSearchOpen((v) => !v)}
          >
            <Search size={18} />
          </button>
          {!demo && (
            <a className="m2-ib" href="/dsh/" aria-label="打开 DSH 原版界面" title="打开 DSH 原版界面">
              <ExternalLink size={18} />
            </a>
          )}
        </div>
      </div>

      <h1 className="m2-greet only-midnight">
        {running.length > 0 ? (
          <>
            <span className="m2-greet-num m2-grad-text tnum">{running.length}</span>
            个 DSH
            <br />
            正在跑
          </>
        ) : (
          "DSH 就绪"
        )}
      </h1>
      <h1 className="m2-greet only-claude">DSH</h1>
      <h1 className="m2-greet only-gemini m2-grad-text">DSH</h1>

      <div className="m2-live">
        <span>
          <span className={dshAvailable ? "m2-okdot" : "m2-wdot"} aria-hidden="true" />
          <span>
            {demo
              ? "DSH 演示模式 · 原生 v2 界面"
              : dshAvailable
                ? `DSH 在线 · ${workspaces.length} 个工作区已同步`
                : "等待电脑上的 DSH Desktop 连接…"}
          </span>
        </span>
        {!demo && (
          <button
            type="button"
            className="m2-live-refresh"
            aria-label="刷新 DSH 会话"
            disabled={isFetching}
            onClick={() => void refreshAll()}
          >
            <RefreshCw size={16} className={isFetching ? "spin" : ""} />
          </button>
        )}
      </div>

      {searchOpen && (
        <div className="m2-search-wrap">
          <label className="m2-search">
            <Search size={17} aria-hidden="true" />
            <input
              aria-label="搜索 DSH 会话或工作区"
              placeholder="搜索会话或工作区"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search && (
              <button type="button" className="m2-search-clear" aria-label="清除搜索" onClick={() => setSearch("")}>
                <X size={14} />
              </button>
            )}
          </label>
        </div>
      )}

      {!demo && !statusQuery.isPending && !dshAvailable && (
        <div className="m2-banner is-warn" role="status">
          <span>
            {launchDshError || "电脑上的 DSH Desktop 未运行，可远程按需启动，恢复后会自动同步。"}
          </span>
          <span className="m2-banner-actions">
            <button
              type="button"
              className="is-primary"
              disabled={launchingDsh}
              onClick={() => {
                setLaunchingDsh(true);
                setLaunchDshError("");
                void gatewayApi
                  .startHostApp("dsh")
                  .then(() => {
                    void refreshAll();
                    setTimeout(() => void refreshAll(), 2_500);
                  })
                  .catch((error: unknown) => {
                    setLaunchDshError(error instanceof Error ? error.message : "启动 DSH Desktop 失败");
                  })
                  .finally(() => setLaunchingDsh(false));
              }}
            >
              {launchingDsh ? "正在启动…" : "启动 DSH"}
            </button>
            <button type="button" onClick={() => void refreshAll()}>重新检查</button>
          </span>
        </div>
      )}

      {!demo && (workspacesQuery.isError || sessionsQuery.isError) && (
        <div className="m2-banner is-error" role="alert">
          <span>{(workspacesQuery.error ?? sessionsQuery.error) instanceof Error ? (workspacesQuery.error ?? sessionsQuery.error)?.message : "读取 DSH 会话失败"}</span>
          <button type="button" onClick={() => void refreshAll()}>重试</button>
        </div>
      )}

      {hero ? (
        <Link className="m2-hero" to={`/dsh-workspace/${encodeURIComponent(hero.sessionId)}${demoSuffix}`}>
          <div className="m2-hero-k">
            <RunGlyph />
            <span>正在工作</span>
            <span className="m2-hero-cnt tnum">{running.length}</span>
          </div>
          <div className="m2-hero-t">{dshSessionTitle(hero)}</div>
          <div className="m2-hero-m tnum">
            {heroWs?.title || heroWs?.path.split(/[\\/]/u).filter(Boolean).at(-1) || "DSH"}
            {formatDshTime(hero.updatedAt) ? ` · ${formatDshTime(hero.updatedAt)} 更新` : ""}
          </div>
          <WaveBars />
          <div className="m2-hero-f">
            <span>
              {running.length > 1 ? (
                <>
                  另 {running.length - 1} 个：<b>{dshSessionTitle(running[1])}</b>
                </>
              ) : (
                "点击查看实时流进度"
              )}
            </span>
            <span className="m2-hero-go" aria-hidden="true">
              <ChevronRight size={18} />
            </span>
          </div>
        </Link>
      ) : dshAvailable ? (
        <div className="m2-hero-idle">
          <RunGlyph staticMode />
          <span>没有正在运行的 DSH 任务</span>
        </div>
      ) : null}

      {leadWaiting && (
        <div className={`m2-stack ${waiting.length > 1 ? "has-stack" : ""}`}>
          <Link className="m2-wcard" to={`/dsh-workspace/${encodeURIComponent(leadWaiting.sessionId)}${demoSuffix}`}>
            <span className="m2-wic" aria-hidden="true">
              <CircleAlert size={20} />
            </span>
            <span className="m2-wcard-copy">
              <strong>
                {dshSessionTitle(leadWaiting)}
                {waiting.length > 1 ? ` +${waiting.length - 1}` : ""}
              </strong>
              <small>DSH 正在等你回复问题</small>
            </span>
            <span className="m2-wbtn">去回复</span>
          </Link>
        </div>
      )}

      <div className="m2-sh">
        <h2>全部会话</h2>
        <button
          type="button"
          className="m2-proj-new"
          style={{ marginRight: 0 }}
          disabled={!dshAvailable || workspaces.length === 0}
          onClick={() => {
            setCreateWorkspaceId(workspaces[0]?.workspaceId ?? "");
            setCreateError("");
            setCreating(true);
          }}
        >
          <Plus size={15} />
          <span>新建</span>
        </button>
      </div>

      <div className="m2-fl" role="group" aria-label="DSH 会话筛选">
        {(
          [
            ["recent", "最近", null],
            ["workspaces", "工作区", workspaces.length > 0 ? workspaces.length : null],
            ["running", "运行中", running.length > 0 ? running.length : null],
            ["waiting", "等我", waiting.length > 0 ? waiting.length : null],
          ] as const
        ).map(([value, label, count]) => (
          <button
            type="button"
            key={value}
            className={`m2-chip ${mode === value ? "is-active" : ""}`}
            aria-pressed={mode === value}
            onClick={() => setMode(value)}
          >
            <span>{label}</span>
            {count !== null && <em className="tnum">{count}</em>}
          </button>
        ))}
      </div>

      {mode === "workspaces" ? (
        <section className="m2-proj-list" aria-label="按工作区浏览 DSH 会话">
          {workspaces.map((ws) => {
            const wsSessions = activeSessions.filter((s) => ws.sessionIds.includes(s.sessionId));
            const open = expanded[ws.workspaceId] ?? (Boolean(search.trim()) || workspaces.length <= 2);
            const wsName = ws.title || ws.path.split(/[\\/]/u).filter(Boolean).at(-1) || ws.path;
            return (
              <section className={`m2-proj-card ${open ? "is-open" : ""}`} key={ws.workspaceId}>
                <div className="m2-proj-head">
                  <button
                    type="button"
                    className="m2-proj-toggle"
                    aria-expanded={open}
                    onClick={() => setExpanded({ ...expanded, [ws.workspaceId]: !open })}
                  >
                    <span className="m2-proj-ic" aria-hidden="true"><Folder size={19} /></span>
                    <span className="m2-proj-copy">
                      <strong>{wsName}</strong>
                      <small>{wsSessions.length} 个会话</small>
                    </span>
                    <ChevronDown size={18} className="m2-proj-chev" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="m2-proj-new"
                    aria-label={`在 ${wsName} 中新建 DSH 会话`}
                    disabled={createBusy}
                    onClick={() => void handleCreateSession(ws.workspaceId)}
                  >
                    <Plus size={15} />
                    <span>新建</span>
                  </button>
                </div>
                {open && (
                  <div className="m2-proj-body">
                    <p className="m2-proj-path">{ws.path}</p>
                    <div className="m2-list" style={{ margin: 0 }}>
                      {wsSessions.map((item) => (
                        <DshSessionRow key={item.sessionId} item={item} workspaceName={wsName} suffix={demoSuffix} />
                      ))}
                      {wsSessions.length === 0 && <p className="project-folder-empty">这个工作区还没有会话</p>}
                    </div>
                  </div>
                )}
              </section>
            );
          })}
        </section>
      ) : (
        <div className="m2-list">
          {visible.map((item) => {
            const ws = workspaceBySession.get(item.sessionId);
            const wsName = ws?.title || ws?.path.split(/[\\/]/u).filter(Boolean).at(-1);
            return <DshSessionRow key={item.sessionId} item={item} workspaceName={wsName} suffix={demoSuffix} />;
          })}
        </div>
      )}

      {dshAvailable && !sessionsQuery.isPending && visible.length === 0 && (mode !== "workspaces" || workspaces.length === 0) && (
        <div className="m2-empty">
          <RunGlyph staticMode />
          <span>{search ? "没有找到匹配的 DSH 会话。" : "这个筛选下还没有会话，点上方或中央 ＋ 新建一个。"}</span>
        </div>
      )}

      <DshNewSessionSheet
        open={creating}
        workspaces={workspaces}
        selectedId={createWorkspaceId || workspaces[0]?.workspaceId || ""}
        onSelect={setCreateWorkspaceId}
        busy={createBusy}
        error={createError}
        onClose={() => setCreating(false)}
        onCreate={handleCreateSession}
      />
    </section>
  );
}

function DshSessionRow({ item, workspaceName, suffix }: { item: DshSessionSummary; workspaceName?: string; suffix: string }) {
  const title = dshSessionTitle(item);
  const waitCount = dshPendingCount(item);
  const state = waitCount > 0 ? "waiting" : item.running ? "running" : "idle";
  const timeText = formatDshTime(item.updatedAt);
  const draft = readDshSaved(`draft.${item.sessionId}`, "");
  return (
    <Link className={`m2-it is-${state}`} to={`/dsh-workspace/${encodeURIComponent(item.sessionId)}${suffix}`}>
      <Avatar name={workspaceName || title} state={state} />
      <strong>{title}</strong>
      {timeText && <time className="tnum">{timeText}</time>}
      <span className="m2-it-meta">
        <b className={`is-${state}`}>{waitCount > 0 ? "等你回复" : item.running ? "运行中" : "空闲"}</b>
        {workspaceName && <><span>·</span><span>{workspaceName}</span></>}
        {item.agentPreset && <><span>·</span><span>{item.agentPreset}</span></>}
        {draft && <><span>·</span><span>有草稿</span></>}
      </span>
    </Link>
  );
}

function DshNewSessionSheet({
  open,
  workspaces,
  selectedId,
  onSelect,
  busy,
  error,
  onClose,
  onCreate,
}: {
  open: boolean;
  workspaces: readonly DshWorkspace[];
  selectedId: string;
  onSelect: (id: string) => void;
  busy: boolean;
  error: string;
  onClose: () => void;
  onCreate: (workspaceId: string) => Promise<void>;
}) {
  return (
    <BottomSheet open={open} onClose={onClose} busy={busy} title="新建 DSH 会话" subtitle="选择电脑上的工作区">
      {workspaces.length === 0 ? (
        <p className="m2-banner">暂无可用工作区，请先在电脑端 DSH Desktop 中打开至少一个工作区。</p>
      ) : (
        <div role="radiogroup" aria-label="DSH 工作区">
          {workspaces.map((ws) => {
            const checked = ws.workspaceId === selectedId;
            const name = ws.title || ws.path.split(/[\\/]/u).filter(Boolean).at(-1) || ws.path;
            return (
              <label key={ws.workspaceId} className={`m2-option ${checked ? "is-on" : ""}`}>
                <input
                  type="radio"
                  name="dsh-new-workspace"
                  checked={checked}
                  disabled={busy}
                  onChange={() => onSelect(ws.workspaceId)}
                />
                <span className="m2-option-key" aria-hidden="true"><Folder size={17} /></span>
                <span className="m2-option-copy">
                  <strong>{name}</strong>
                  <small className="mono">{ws.path}</small>
                </span>
              </label>
            );
          })}
        </div>
      )}
      {error && <p className="m2-banner is-error" role="alert" style={{ margin: "8px 0" }}>{error}</p>}
      <button
        type="button"
        className="m2-go"
        disabled={busy || !selectedId}
        onClick={() => void onCreate(selectedId)}
      >
        {busy ? "正在创建…" : "进入新会话"}
      </button>
    </BottomSheet>
  );
}

function DshSessionView({
  sessionId,
  summary,
  workspace,
  demo,
  onBack,
  onOpenNew,
}: {
  sessionId: string;
  summary?: DshSessionSummary;
  workspace?: DshWorkspace;
  demo: boolean;
  onBack: () => void;
  onOpenNew: () => void;
}) {
  const queryClient = useQueryClient();
  const containerRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const lastScrollTop = useRef(0);

  const [draft, setDraft] = useDshSaved(`draft.${sessionId}`, "");
  const [events, setEvents] = useState<DshEventRecord[]>(() => (demo ? demoDshEvents : []));
  const [projections, setProjections] = useState<DshProjections | undefined>(() => summary?.projections);
  const [pendingQuestion, setPendingQuestion] = useState<DshPendingQuestion | null>(null);
  const [streamConnected, setStreamConnected] = useState(demo);
  const [loading, setLoading] = useState(!demo);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [awaitingTurnAt, setAwaitingTurnAt] = useState(0);
  const [optimisticList, setOptimisticList] = useState<Array<{ id: string; text: string; targetCount: number }>>([]);
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [voiceMode, setVoiceMode] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const [todosOpen, setTodosOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [modelSelection, setModelSelection] = useState<DshModelSelection | null>(() => dshModelSelectionOf(summary?.projections));
  const [copiedId, setCopiedId] = useState(false);

  const streamRevRef = useRef(0);
  const pendingTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const form = composerRef.current;
    const container = containerRef.current;
    if (!form || !container || typeof ResizeObserver === "undefined") return;
    const sync = () => container.style.setProperty("--composer-h", `${Math.ceil(form.getBoundingClientRect().height)}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(form);
    return () => observer.disconnect();
  }, []);

  const syncPending = async () => {
    if (demo) return;
    try {
      const next = await dshRpc<DshPendingQuestion | null>("interaction.pending", { sessionId });
      setPendingQuestion(next && next.questions?.length ? next : null);
    } catch {
      // 忽略瞬时轮询失败
    }
  };

  const loadHistory = async (showSpinner = false) => {
    if (demo) return;
    if (showSpinner) setLoading(true);
    const rev = streamRevRef.current;
    try {
      const [history, pending] = await Promise.all([
        dshRpc<{ events?: DshEventRecord[]; projections?: DshProjections }>("session.history", { sessionId, maxMessages: 100 }),
        dshRpc<DshPendingQuestion | null>("interaction.pending", { sessionId }).catch(() => null),
      ]);
      setPendingQuestion(pending && pending.questions?.length ? pending : null);
      if (!(streamConnected && streamRevRef.current !== rev)) {
        setEvents(history.events ?? []);
        if (history.projections) {
          setProjections(history.projections);
          const sel = dshModelSelectionOf(history.projections);
          if (sel) setModelSelection(sel);
        }
      }
      setLoadError("");
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "读取会话历史失败");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (demo) return;
    void loadHistory(true);

    const source = new EventSource(`/dsh/api/session/stream?sessionId=${encodeURIComponent(sessionId)}`);
    source.addEventListener("snapshot", (event) => {
      try {
        const frame = JSON.parse((event as MessageEvent).data) as { records?: DshEventRecord[]; projections?: DshProjections };
        streamRevRef.current += 1;
        setStreamConnected(true);
        setEvents(frame.records ?? []);
        if (frame.projections) {
          setProjections(frame.projections);
          const sel = dshModelSelectionOf(frame.projections);
          if (sel) setModelSelection(sel);
        }
        setLoadError("");
        setLoading(false);
      } catch {
        // 忽略非法帧
      }
    });
    source.addEventListener("event", (event) => {
      try {
        const frame = JSON.parse((event as MessageEvent).data) as DshEventRecord;
        const inner = frame.event ?? frame;
        const t = String(inner.type ?? "").toLowerCase();
        if (t === "model/selection") {
          const sel = normalizeDshModelSelection(inner.data);
          if (sel) setModelSelection(sel);
        }
        streamRevRef.current += 1;
        setEvents((prev) => [...prev, frame]);
        if (t !== "assistant/chunk") {
          if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current);
          pendingTimerRef.current = window.setTimeout(() => {
            pendingTimerRef.current = null;
            void syncPending();
          }, 220);
        }
      } catch {
        // 忽略非法帧
      }
    });
    source.onerror = () => {
      setStreamConnected(false);
    };

    const pollTimer = window.setInterval(() => {
      if (!document.hidden) void loadHistory(false);
    }, 6_000);

    return () => {
      source.close();
      window.clearInterval(pollTimer);
      if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current);
    };
  }, [sessionId, demo]);

  const durableMessages = useMemo(() => parseDshMessages(events), [events]);

  // 清除已落盘的乐观发送消息
  const durableUserCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const msg of durableMessages) {
      if (msg.role !== "user") continue;
      const text = msg.blocks.filter((b): b is Extract<DshBlock, { kind: "text" }> => b.kind === "text").map((b) => b.text).join("\n\n").trim();
      if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    return counts;
  }, [durableMessages]);

  useEffect(() => {
    setOptimisticList((current) => current.filter((item) => (durableUserCounts.get(item.text) ?? 0) < item.targetCount));
  }, [durableUserCounts]);

  const combinedMessages = useMemo(() => {
    if (optimisticList.length === 0) return durableMessages;
    return [
      ...durableMessages,
      ...optimisticList.map((item) => ({
        id: `opt-${item.id}`,
        role: "user" as const,
        blocks: [{ kind: "text" as const, text: item.text }],
        optimistic: true,
      })),
    ];
  }, [durableMessages, optimisticList]);

  const segments = useMemo(() => groupDshTimeline(combinedMessages), [combinedMessages]);
  const runningInfo = useMemo(() => isDshRunning(events, awaitingTurnAt), [events, awaitingTurnAt]);
  useEffect(() => {
    if (awaitingTurnAt > 0 && runningInfo.latestStart >= awaitingTurnAt) setAwaitingTurnAt(0);
  }, [awaitingTurnAt, runningInfo.latestStart]);

  const running = runningInfo.running || (demo && summary?.running === true && events.length === 0);
  const todos = useMemo(() => dshTodosOf(projections ?? summary?.projections), [projections, summary?.projections]);
  const tokenUsage = useMemo(() => dshTokenUsageOf(projections ?? summary?.projections), [projections, summary?.projections]);
  const title = projections?.values?.title || projections?.values?.sessionTitle || projections?.values?.["session.title"] || (summary ? dshSessionTitle(summary) : "DSH 会话");
  const isBlank = !combinedMessages.some((m) => m.role === "user") && (summary?.blank ?? true);

  const jumpLatest = () => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastScrollTop.current = el.scrollTop;
    }
    pinnedRef.current = true;
    setAtBottom(true);
  };

  useLayoutEffect(() => {
    if (pinnedRef.current) jumpLatest();
  }, [segments.length, running, pendingQuestion?.rpcId]);

  async function handleSendVoice(captured: VoiceCaptureResult) {
    if (sending || running) return;
    const sec = Math.max(1, Math.round(captured.durationMs / 1000));
    const extraText = draft.trim();
    const labelText = extraText || `语音消息（${sec} 秒）`;
    if (demo) {
      setEvents((prev) => [
        ...prev,
        { seq: prev.length + 1, event: { type: "user/message", data: { message: { source: { kind: "user" }, content: [{ type: "text", text: `${labelText} · ${captured.file.name}` }] } } } },
      ]);
      setDraft("");
      pinnedRef.current = true;
      return;
    }
    const targetCount = (durableUserCounts.get(labelText) ?? 0) + optimisticList.filter((i) => i.text === labelText).length + 1;
    const optId = `${Date.now()}-${Math.random()}`;
    setOptimisticList((prev) => [...prev, { id: optId, text: labelText, targetCount }]);
    setDraft("");
    setActionError("");
    setVoiceNotice("");
    setSending(true);
    setAwaitingTurnAt(Date.now() - 1000);
    pinnedRef.current = true;
    try {
      const artifact = await gatewayApi.upload(captured.file, commandId());
      await request("/integrations/dsh/voice-prompt", {
        method: "POST",
        body: JSON.stringify({
          sessionId,
          artifactId: artifact.id,
          durationSec: sec,
          ...(extraText ? { text: extraText } : {}),
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      });
      void loadHistory(false);
      void queryClient.invalidateQueries({ queryKey: ["dsh-sessions"] });
    } catch (error) {
      setOptimisticList((prev) => prev.filter((item) => item.id !== optId));
      setAwaitingTurnAt(0);
      setDraft(extraText);
      setActionError(error instanceof Error ? error.message : "发送语音失败，请重试。");
    } finally {
      setSending(false);
    }
  }

  async function handleSend() {
    const text = draft.trim();
    if (!text || sending || running) return;
    if (demo) {
      setEvents((prev) => [
        ...prev,
        { seq: prev.length + 1, event: { type: "user/message", data: { message: { source: { kind: "user" }, content: [{ type: "text", text }] } } } },
      ]);
      setDraft("");
      pinnedRef.current = true;
      return;
    }
    const targetCount = (durableUserCounts.get(text) ?? 0) + optimisticList.filter((i) => i.text === text).length + 1;
    const optId = `${Date.now()}-${Math.random()}`;
    setOptimisticList((prev) => [...prev, { id: optId, text, targetCount }]);
    setDraft("");
    setActionError("");
    setSending(true);
    setAwaitingTurnAt(Date.now() - 1000);
    pinnedRef.current = true;
    try {
      await dshRpc("session.prompt", {
        sessionId,
        mode: "steer",
        content: [{ type: "text", text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      void loadHistory(false);
      void queryClient.invalidateQueries({ queryKey: ["dsh-sessions"] });
    } catch (error) {
      setOptimisticList((prev) => prev.filter((item) => item.id !== optId));
      setAwaitingTurnAt(0);
      setDraft(text);
      setActionError(error instanceof Error ? error.message : "发送失败，请重试。");
    } finally {
      setSending(false);
    }
  }

  async function handleCancel() {
    if (cancelling || demo) return;
    setCancelling(true);
    setActionError("");
    try {
      await dshRpc("session.cancel", { sessionId });
      setAwaitingTurnAt(0);
      void loadHistory(false);
      void queryClient.invalidateQueries({ queryKey: ["dsh-sessions"] });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "停止失败，请重试。");
    } finally {
      setCancelling(false);
    }
  }

  const totalTokens = tokenUsage
    ? tokenUsage.uncachedInputTokens + tokenUsage.outputTokens + tokenUsage.cacheReadTokens + tokenUsage.cacheWriteTokens
    : 0;
  const visualState = pendingQuestion ? "waiting" : running ? "running" : "idle";
  const modelDisplay = modelSelection
    ? `${modelSelection.model}${modelSelection.reasoningEffort ? ` · ${modelSelection.reasoningEffort}` : ""}`
    : summary?.agentPreset || "默认模型";
  const subtitle = loadError
    ? "连接异常 · 点击胶囊刷新"
    : `${pendingQuestion ? "等你回复" : running ? "正在工作" : "空闲"} · ${modelDisplay}`;

  const todoDone = todos.filter((t) => t.status === "completed").length;
  const todoActive = todos.filter((t) => t.status === "in_progress").length;

  return (
    <div className="ag-conversation" ref={containerRef}>
      <StatusCapsule
        title={title}
        subtitle={subtitle}
        state={visualState}
        error={Boolean(loadError)}
        backLabel="返回 DSH 会话列表"
        onBack={onBack}
        onOpenMenu={() => setMenuOpen(true)}
        ringPercent={totalTokens > 0 ? Math.min(99, Math.max(8, Math.round((tokenUsage!.uncachedInputTokens / 200_000) * 100))) : null}
        onOpenUsage={() => setUsageOpen(true)}
        usageLabel="查看 DSH 用量"
        hasAlert={Boolean(pendingQuestion)}
      />

      {todos.length > 0 && (
        <div className="m2-todo-bar-wrap">
          <button
            type="button"
            className="m2-todo-pill"
            aria-expanded={todosOpen}
            onClick={() => setTodosOpen((v) => !v)}
          >
            <ListChecks size={15} aria-hidden="true" />
            <strong className="tnum">任务进度 {todoDone}/{todos.length}</strong>
            {todoActive > 0 && <span className="m2-todo-active">{todoActive} 进行中</span>}
            <ChevronDown size={14} className={todosOpen ? "m2-rot180" : ""} aria-hidden="true" />
          </button>
          {todosOpen && (
            <ul className="m2-todo-list">
              {todos.map((item, idx) => (
                <li key={idx} className={`is-${item.status}`}>
                  {item.status === "completed" ? (
                    <CheckCircle2 size={15} />
                  ) : item.status === "in_progress" ? (
                    <span className="m2-todo-dot" />
                  ) : (
                    <Circle size={15} />
                  )}
                  <span>{item.content}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div
        className="ag-timeline"
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
          const scrolledUp = el.scrollTop < lastScrollTop.current - 4;
          lastScrollTop.current = el.scrollTop;
          if (!nearBottom && !scrolledUp && pinnedRef.current) return;
          pinnedRef.current = nearBottom;
          setAtBottom(nearBottom);
        }}
      >
        {loading && <p className="m2-banner" role="status">正在读取 DSH 会话…</p>}
        {loadError && (
          <div className="m2-banner is-error" role="alert">
            <span>{loadError}</span>
            <button type="button" onClick={() => void loadHistory(true)}>重试</button>
          </div>
        )}

        {segments.map((seg, idx) => {
          if (seg.kind === "user") {
            return (
              <article key={seg.id} className={`m2-msg-user ${seg.optimistic ? "is-optimistic" : ""}`}>
                <header>
                  <span>{seg.optimistic ? "已提交，等待同步" : "你"}</span>
                  <DshCopyButton text={seg.text} />
                </header>
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  components={{
                    a: ({ href, children }) => {
                      if (href && /^\/api\/v1\/artifacts\/[0-9a-f-]+\?disposition=inline$/i.test(href)) {
                        const label = typeof children === "string" ? children : "语音消息";
                        return <AudioMessageCard src={href} name={label.replace(/^语音播放\s*·\s*/u, "")} downloadHref={href.replace("?disposition=inline", "")} />;
                      }
                      return <a href={href} rel="noreferrer">{children}</a>;
                    },
                  }}
                >
                  {seg.text}
                </ReactMarkdown>
              </article>
            );
          }
          if (seg.kind === "process") {
            const isActive = Boolean(seg.streaming || (running && idx === segments.length - 1));
            return <DshProcessSegment key={seg.id} storageId={`${sessionId}.${seg.id}`} blocks={seg.blocks} active={isActive} />;
          }
          return (
            <article key={seg.id} className="m2-msg-assistant">
              <header>
                <span>
                  <BrandMark />
                  <span>DSH</span>
                </span>
                <DshCopyButton text={seg.text} />
              </header>
              <div className="m2-msg-body">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  components={{
                    a: ({ href, children }) => {
                      if (href && /^\/api\/v1\/artifacts\/[0-9a-f-]+\?disposition=inline$/i.test(href)) {
                        const label = typeof children === "string" ? children : "语音消息";
                        return <AudioMessageCard src={href} name={label.replace(/^语音播放\s*·\s*/u, "")} downloadHref={href.replace("?disposition=inline", "")} />;
                      }
                      return <a href={href} rel="noreferrer">{children}</a>;
                    },
                  }}
                >
                  {seg.text}
                </ReactMarkdown>
              </div>
            </article>
          );
        })}

        {pendingQuestion && (
          <DshQuestionCard
            pending={pendingQuestion}
            onDone={() => {
              setPendingQuestion(null);
              void loadHistory(false);
              void queryClient.invalidateQueries({ queryKey: ["dsh-sessions"] });
            }}
          />
        )}

        {running && (
          <p className="m2-working" role="status">
            <RunGlyph />
            <span className="m2-shim">{pendingQuestion ? "正在等你回复…" : "DSH 正在处理…"}</span>
          </p>
        )}

        {!loading && !loadError && segments.length === 0 && (
          <div className="m2-empty">
            <RunGlyph staticMode />
            <strong>准备好了</strong>
            <span>{workspace ? `当前工作区：${workspace.title || workspace.path}` : "在下方输入第一条消息，或先切换模型与预设。"}</span>
          </div>
        )}
      </div>

      {!atBottom && (
        <button type="button" className="m2-jump" onClick={jumpLatest}>
          <ArrowDown size={15} />
          <span>回到最新</span>
        </button>
      )}

      <form
        ref={composerRef}
        className="composer m2-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSend();
        }}
      >
        {actionError && (
          <div className="m2-composer-alert is-error" role="alert">
            <span>{actionError}</span>
          </div>
        )}
        {voiceNotice && !actionError && (
          <div className="m2-composer-alert" role="status">
            <span>{voiceNotice}</span>
          </div>
        )}
        {voiceMode ? (
          <VoiceHoldButton
            disabled={running || sending}
            sending={sending}
            onSendVoice={handleSendVoice}
            onStatusMessage={(message, isErr) => {
              if (!message) {
                setVoiceNotice("");
                return;
              }
              if (isErr) {
                setActionError(message);
                setVoiceNotice("");
              } else {
                setActionError("");
                setVoiceNotice(message);
              }
            }}
          />
        ) : (
          <textarea
            aria-label="发送给 DSH"
            placeholder={running ? "DSH 正在处理，点击停止可中断当前轮次…" : "告诉 DSH 接下来做什么…"}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void handleSend();
              }
            }}
            disabled={running || sending}
            rows={2}
          />
        )}
        <div className="m2-composer-row">
          <button
            type="button"
            className="m2-cp-plus"
            aria-label="模型与预设设置"
            onClick={() => setSettingsOpen(true)}
          >
            <SlidersHorizontal size={17} />
          </button>

          <VoiceModeToggle
            active={voiceMode}
            disabled={sending}
            onToggle={() => {
              setVoiceNotice("");
              setActionError("");
              setVoiceMode((v) => !v);
            }}
          />

          <button
            type="button"
            className="m2-model-chip"
            aria-label="切换模型与 Agent 预设"
            onClick={() => setSettingsOpen(true)}
          >
            <span>{modelDisplay}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>

          <span className="sp" />

          {running ? (
            <button
              type="button"
              className="m2-stop"
              aria-label="停止当前回复"
              disabled={cancelling}
              onClick={() => void handleCancel()}
            >
              <i aria-hidden="true" />
            </button>
          ) : (
            <button
              type="submit"
              className="send-button m2-send"
              disabled={!draft.trim() || sending}
              aria-label={sending ? "正在发送" : "发送消息"}
            >
              {sending ? <RefreshCw size={17} className="spin" /> : <ArrowUp size={18} />}
            </button>
          )}
        </div>
      </form>

      <BottomSheet open={menuOpen} onClose={() => setMenuOpen(false)} title={title} subtitle={subtitle}>
        <div className="m2-menu">
          <button
            type="button"
            className="m2-menu-item"
            onClick={() => {
              setMenuOpen(false);
              void loadHistory(true);
            }}
          >
            <span className="m2-menu-ic"><RefreshCw size={18} /></span>
            <span><strong>刷新会话</strong><small>{streamConnected ? "实时流已连接" : "重新拉取历史与状态"}</small></span>
            <ChevronRight size={17} />
          </button>
          <button
            type="button"
            className="m2-menu-item"
            onClick={() => {
              setMenuOpen(false);
              setSettingsOpen(true);
            }}
          >
            <span className="m2-menu-ic"><SlidersHorizontal size={18} /></span>
            <span><strong>模型与 Agent 预设</strong><small>{modelDisplay}</small></span>
            <ChevronRight size={17} />
          </button>
          <button
            type="button"
            className="m2-menu-item"
            onClick={() => {
              setMenuOpen(false);
              setUsageOpen(true);
            }}
          >
            <span className="m2-menu-ic"><Sparkles size={18} /></span>
            <span><strong>本会话 Token 用量</strong><small>{totalTokens > 0 ? `累计 ${formatTokens(totalTokens)} tokens` : "查看输入输出与缓存统计"}</small></span>
            <ChevronRight size={17} />
          </button>
          <button
            type="button"
            className="m2-menu-item"
            onClick={() => {
              setMenuOpen(false);
              onOpenNew();
            }}
          >
            <span className="m2-menu-ic"><Plus size={18} /></span>
            <span><strong>新建 DSH 会话</strong><small>选择工作区开启新对话</small></span>
            <ChevronRight size={17} />
          </button>
          <button
            type="button"
            className="m2-menu-item"
            onClick={() => {
              void copyText(sessionId).then(() => {
                setCopiedId(true);
                window.setTimeout(() => setCopiedId(false), 1600);
              });
            }}
          >
            <span className="m2-menu-ic">{copiedId ? <CheckCircle2 size={18} /> : <Copy size={18} />}</span>
            <span><strong>{copiedId ? "已复制会话 ID" : "复制会话 ID"}</strong><small className="mono">{sessionId}</small></span>
            <ChevronRight size={17} />
          </button>
          {!demo && (
            <a className="m2-menu-item" href="/dsh/" onClick={() => setMenuOpen(false)}>
              <span className="m2-menu-ic"><ExternalLink size={18} /></span>
              <span><strong>打开 DSH 原版界面</strong><small>遇到特殊交互时可切回官方网页</small></span>
              <ChevronRight size={17} />
            </a>
          )}
        </div>
      </BottomSheet>

      <DshUsageSheet open={usageOpen} onClose={() => setUsageOpen(false)} usage={tokenUsage} />

      <DshSettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        sessionId={sessionId}
        demo={demo}
        presetLocked={!isBlank}
        initialSelection={modelSelection}
        initialPreset={summary?.agentPreset ?? ""}
        onModelChanged={setModelSelection}
      />
    </div>
  );
}

function DshProcessSegment({
  storageId,
  blocks,
  active,
}: {
  storageId: string;
  blocks: Array<Extract<DshBlock, { kind: "reasoning" | "tool" }>>;
  active: boolean;
}) {
  const [open, setOpen] = useDshSaved(`fold.${storageId}`, false);
  const nodes = dshProcessPreview(blocks, active, 3);
  return (
    <ProcessRail
      title={`思考与操作 · ${blocks.length} 步`}
      nodes={nodes}
      open={open}
      onToggle={() => setOpen((v) => !v)}
    >
      {blocks.map((block, idx) =>
        block.kind === "reasoning" ? (
          <details className="m2-subfold" key={`r-${idx}`} open={blocks.length === 1}>
            <summary>思考</summary>
            <div className="m2-subfold-body">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{block.text}</ReactMarkdown>
            </div>
          </details>
        ) : (
          <details className="m2-subfold" key={`t-${block.id || idx}`}>
            <summary>
              {block.name} · {block.status === "error" ? "失败" : block.status === "running" ? "执行中…" : "完成"}
            </summary>
            <div className="m2-subfold-body">
              {block.args !== undefined && block.args !== "" && <pre>{prettyJson(block.args)}</pre>}
              {block.result && <pre>{block.result}</pre>}
            </div>
          </details>
        ),
      )}
    </ProcessRail>
  );
}

function DshCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="m2-copy-btn"
      aria-label="复制消息"
      onClick={() =>
        void copyText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        })
      }
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      <span>{copied ? "已复制" : "复制"}</span>
    </button>
  );
}

function DshUsageSheet({ open, onClose, usage }: { open: boolean; onClose: () => void; usage: DshTokenUsage | null }) {
  const total = usage ? usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : 0;
  return (
    <BottomSheet open={open} onClose={onClose} title="DSH 会话用量" subtitle="由 DSH 投影实时统计">
      {usage ? (
        <>
          <div className="m2-stats" style={{ marginTop: 4 }}>
            <div className="m2-stat"><small>未缓存输入</small><b className="tnum">{formatTokens(usage.uncachedInputTokens)}</b></div>
            <div className="m2-stat"><small>输出</small><b className="tnum">{formatTokens(usage.outputTokens)}</b></div>
            <div className="m2-stat"><small>缓存读取</small><b className="tnum">{formatTokens(usage.cacheReadTokens)}</b></div>
            <div className="m2-stat"><small>缓存写入</small><b className="tnum">{formatTokens(usage.cacheWriteTokens)}</b></div>
            <div className="m2-stat" style={{ gridColumn: "1 / -1" }}><small>合计 Tokens</small><b className="tnum">{total.toLocaleString("zh-CN")}</b></div>
          </div>
          <p className="m2-usage-note">按当前 DSH 会话的事件投影累计，仅作参考，不是账单金额。</p>
        </>
      ) : (
        <p className="m2-banner">这个会话尚无已记录的 Token 用量。</p>
      )}
    </BottomSheet>
  );
}

function DshSettingsSheet({
  open,
  onClose,
  sessionId,
  demo,
  presetLocked,
  initialSelection,
  initialPreset,
  onModelChanged,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  demo: boolean;
  presetLocked: boolean;
  initialSelection: DshModelSelection | null;
  initialPreset: string;
  onModelChanged: (next: DshModelSelection) => void;
}) {
  const queryClient = useQueryClient();
  const [catalog, setCatalog] = useState<DshModelCatalog | null>(null);
  const [presets, setPresets] = useState<DshAgentPreset[]>([]);
  const [selectedModelKey, setSelectedModelKey] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");
  const [selectedPreset, setSelectedPreset] = useState(initialPreset);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");

  useEffect(() => {
    if (!open || demo) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    setSavedNotice("");
    void Promise.all([
      dshRpc<DshModelCatalog>("session.models", { sessionId }),
      dshRpc<{ presets?: DshAgentPreset[] }>("agentPreset.list", {}),
    ])
      .then(([modelsRes, presetRes]) => {
        if (cancelled) return;
        setCatalog(modelsRes);
        const list = (presetRes.presets ?? []).filter((p) => !p.broken);
        setPresets(list);
        const cur = initialSelection ?? modelsRes.current ?? modelsRes.default;
        if (cur?.provider && cur?.model) {
          setSelectedModelKey(`${cur.provider} ${cur.model}`);
          setSelectedEffort(cur.reasoningEffort ?? "");
        }
        setSelectedPreset(initialPreset || list.find((p) => p.isDefault)?.id || list[0]?.id || "");
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "读取模型和预设失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, demo, sessionId]);

  const currentModelEntry = useMemo(() => {
    if (!catalog || !selectedModelKey) return null;
    const [provider, ...rest] = selectedModelKey.split(" ");
    const modelId = rest.join(" ");
    const group = catalog.groups.find((g) => g.id === provider);
    const model = group?.models.find((m) => m.id === modelId);
    return group && model ? { group, model } : null;
  }, [catalog, selectedModelKey]);

  const efforts = currentModelEntry?.model.reasoning?.efforts ?? [];

  async function applyModel(nextKey: string, nextEffort?: string) {
    setSelectedModelKey(nextKey);
    const [provider, ...rest] = nextKey.split(" ");
    const model = rest.join(" ");
    if (!provider || !model || demo) return;
    const grp = catalog?.groups.find((g) => g.id === provider);
    const mdl = grp?.models.find((m) => m.id === model);
    const eff = nextEffort ?? mdl?.reasoning?.defaultEffort ?? "";
    setSelectedEffort(eff);
    setSaving(true);
    setError("");
    setSavedNotice("");
    try {
      const res = await dshRpc<{ selected?: unknown }>("session.selectModel", {
        sessionId,
        provider,
        model,
        ...(eff ? { reasoningEffort: eff } : {}),
      });
      const sel = normalizeDshModelSelection(res?.selected) ?? { provider, model, ...(eff ? { reasoningEffort: eff } : {}) };
      onModelChanged(sel);
      setSavedNotice("模型设置已更新");
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换模型失败");
    } finally {
      setSaving(false);
    }
  }

  async function applyPreset(nextPreset: string) {
    if (!nextPreset || presetLocked || demo) return;
    setSelectedPreset(nextPreset);
    setSaving(true);
    setError("");
    setSavedNotice("");
    try {
      await dshRpc("agentPreset.select", { sessionId, agentPreset: nextPreset });
      void queryClient.invalidateQueries({ queryKey: ["dsh-sessions"] });
      setSavedNotice("Agent 预设已更新");
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换预设失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <BottomSheet open={open} onClose={onClose} busy={saving} title="模型与 Agent 预设" subtitle="DSH 会话配置">
      {demo ? (
        <p className="m2-banner">演示模式下不修改电脑端 DSH 配置。</p>
      ) : loading ? (
        <p className="m2-banner" role="status">正在读取可用模型和预设…</p>
      ) : (
        <div className="new-thread-sheet">
          <label className="new-thread-model">
            <span>模型</span>
            <select
              value={selectedModelKey}
              disabled={saving || !catalog?.groups?.length}
              onChange={(event) => void applyModel(event.target.value)}
            >
              {(catalog?.groups ?? []).map((group) => (
                <optgroup label={group.name} key={group.id}>
                  {group.models.map((m) => (
                    <option key={`${group.id} ${m.id}`} value={`${group.id} ${m.id}`}>{m.name}</option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>

          {efforts.length > 0 && (
            <label className="new-thread-model">
              <span>推理强度</span>
              <select
                value={selectedEffort}
                disabled={saving}
                onChange={(event) => void applyModel(selectedModelKey, event.target.value)}
              >
                {efforts.map((eff) => (
                  <option key={eff.id} value={eff.id}>{eff.name}</option>
                ))}
              </select>
            </label>
          )}

          {presets.length > 0 && (
            <label className="new-thread-model">
              <span>Agent 预设</span>
              <select
                value={selectedPreset}
                disabled={saving || presetLocked}
                onChange={(event) => void applyPreset(event.target.value)}
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>{dshPresetLabel(p)}</option>
                ))}
              </select>
            </label>
          )}
          {presetLocked && <p className="m2-usage-note">会话开始后不可更改 Agent 预设。</p>}
          {savedNotice && <p className="m2-banner" role="status" style={{ margin: "4px 0" }}>{savedNotice}</p>}
          {error && <p className="m2-banner is-error" role="alert" style={{ margin: "4px 0" }}>{error}</p>}
          <button type="button" className="m2-go" onClick={onClose}>完成</button>
        </div>
      )}
    </BottomSheet>
  );
}

function DshQuestionCard({ pending, onDone }: { pending: DshPendingQuestion; onDone: () => void }) {
  type Draft = { selected: string[]; custom: string; skipped: boolean };
  const [open, setOpen] = useState(true);
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setIndex(0);
    setDrafts({});
    setError("");
    setOpen(true);
  }, [pending.rpcId]);

  const current = pending.questions[Math.min(index, pending.questions.length - 1)];
  if (!current) return null;
  const draft = drafts[current.id] ?? { selected: [], custom: "", skipped: false };
  const isLast = index >= pending.questions.length - 1;

  const updateDraft = (patch: Partial<Draft>) => {
    setDrafts((prev) => ({ ...prev, [current.id]: { ...draft, ...patch } }));
  };

  async function submitAll() {
    setBusy(true);
    setError("");
    try {
      const answers = pending.questions.map((q) => {
        const d = drafts[q.id] ?? { selected: [], custom: "", skipped: false };
        const custom = d.custom.trim();
        return {
          id: q.id,
          selected: !q.multiSelect && custom ? [] : d.selected,
          ...(custom ? { custom } : {}),
        };
      });
      await dshRpc("interaction.answer", { rpcId: pending.rpcId, sessionId: pending.sessionId, answers });
      setOpen(false);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交回复失败");
    } finally {
      setBusy(false);
    }
  }

  async function cancelRequest() {
    setBusy(true);
    setError("");
    try {
      await dshRpc("interaction.cancel", { rpcId: pending.rpcId, sessionId: pending.sessionId });
      setOpen(false);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "取消失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="m2-ask-trigger" onClick={() => setOpen(true)}>
        <span>
          <span className="m2-wdot" aria-hidden="true" />
          <span>DSH 需要你决定（{pending.questions.length} 题）</span>
        </span>
        <em>去回复</em>
      </button>

      <BottomSheet open={open} onClose={() => !busy && setOpen(false)} busy={busy} ariaLabel="DSH 需要你回复">
        <div className="m2-ask-k">
          <span className="m2-wdot" aria-hidden="true" />
          <span>{current.header || "DSH 需要你决定"} · {index + 1} / {pending.questions.length}</span>
        </div>

        <fieldset className="m2-ask-fieldset" disabled={busy}>
          <legend className="m2-ask-q">{current.question}</legend>
          {current.detail && (
            <div className="m2-msg-body" style={{ fontSize: 14, color: "var(--ink-2)", marginBottom: 14 }}>
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{current.detail}</ReactMarkdown>
            </div>
          )}
          {(current.options ?? []).map((opt, optIdx) => {
            const parsed = parseRecommended(opt.label);
            const checked = draft.selected.includes(opt.label);
            return (
              <label key={opt.label} className={`m2-option ${checked ? "is-on" : ""} ${current.multiSelect ? "is-multi" : ""}`}>
                <input
                  type={current.multiSelect ? "checkbox" : "radio"}
                  name={`dsh-q-${pending.rpcId}-${current.id}`}
                  checked={checked}
                  onChange={(event) => {
                    const nextSelected = current.multiSelect
                      ? event.target.checked
                        ? [...draft.selected, opt.label]
                        : draft.selected.filter((x) => x !== opt.label)
                      : [opt.label];
                    updateDraft({ selected: nextSelected, skipped: false });
                  }}
                />
                <span className="m2-option-key" aria-hidden="true">{String.fromCharCode(65 + (optIdx % 26))}</span>
                <span className="m2-option-copy">
                  <strong>
                    {parsed.label}
                    {parsed.recommended && <span className="m2-rec-tag">推荐</span>}
                  </strong>
                  {opt.description && <small>{opt.description}</small>}
                </span>
              </label>
            );
          })}
          <textarea
            className="m2-wi"
            aria-label={`补充回答：${current.question}`}
            placeholder="补充说明或自定义回答（可选）"
            value={draft.custom}
            onChange={(event) => updateDraft({ custom: event.target.value, skipped: false })}
          />
        </fieldset>

        {error && <p className="m2-banner is-error" role="alert" style={{ margin: "0 0 10px" }}>{error}</p>}

        <div className="m2-dsh-q-actions">
          {index > 0 ? (
            <button type="button" className="m2-q-ghost" disabled={busy} onClick={() => setIndex((i) => Math.max(0, i - 1))}>
              上一题
            </button>
          ) : (
            <button type="button" className="m2-q-ghost" disabled={busy} onClick={() => void cancelRequest()}>
              取消提问
            </button>
          )}
          <button
            type="button"
            className="m2-q-ghost"
            disabled={busy}
            onClick={() => {
              updateDraft({ selected: [], custom: "", skipped: true });
              if (isLast) void submitAll();
              else setIndex((i) => i + 1);
            }}
          >
            跳过
          </button>
          <button
            type="button"
            className="m2-go"
            style={{ marginTop: 0, flex: 1 }}
            disabled={busy}
            onClick={() => {
              if (isLast) void submitAll();
              else setIndex((i) => i + 1);
            }}
          >
            {busy ? "提交中…" : isLast ? "提交回复" : "下一题"}
          </button>
        </div>
      </BottomSheet>
    </>
  );
}
