import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { commandId, gatewayApi, GatewayApiError, READ_REQUEST_TIMEOUT_MS, request } from "./lib/api";
import { copyText } from "./lib/clipboard";
import { filePreviewHref } from "./lib/file-preview";
import { normalizeAntigravityMarkdown } from "./lib/antigravity-markdown";
import { cleanPreviewLine, formatThinkingDuration, groupAntigravityProcess, processPreview, summarizeProcessGroup, type ChecklistItem } from "./lib/antigravity-process";
import { latestAntigravityTurn } from "./lib/antigravity-reply";
import { conversationProject, conversationWorkspaces, groupAntigravityProjects, recentConversations } from "./lib/antigravity-list";
import { captureTimelinePosition, maintainTimelinePosition, readTimelinePosition, restoreTimelinePosition, writeTimelinePosition, type TimelinePosition } from "./lib/timeline-position";
import { demoAntigravityConversations, demoAntigravityProjects } from "./demo";
import { Avatar } from "./ui/Avatar";
import { BottomSheet } from "./ui/BottomSheet";
import { BrandMark, RunGlyph, WaveBars } from "./ui/BrandMark";
import { Gauge } from "./ui/Gauge";
import { ProcessRail } from "./ui/ProcessRail";
import { SegBar } from "./ui/SegBar";
import { StatusCapsule } from "./ui/StatusCapsule";
import { AudioMessageCard, VoiceHoldButton, VoiceModeToggle } from "./ui/VoiceHoldBar";
import { InlineMediaCard, attachmentToInlineMedia, isVideoAttachment, type InlineMediaGroup } from "./ui/InlineMediaCard";
import { isAudioAttachment, type VoiceCaptureResult } from "./lib/voice-recorder";

type Conversation = {
  id: string;
  title: string;
  status: string;
  stepCount: number;
  updatedAt: string;
  waitingCount: number;
  isSubagent?: boolean;
  parentId?: string | null;
  workspaces?: string[];
  project?: { id: string; name: string };
};
type Message = { role: "user" | "assistant" | "tool" | "reasoning"; text: string };
type Question = { question: string; options?: { id: string; text: string }[]; isMultiSelect?: boolean; selectionOnly?: boolean };
type Pending = { kind: string; index: number; trajectoryId: string | null; questions: Question[] };
type Attachment = { id?: string; url: string; displayName: string; kind: "image" | "file"; mimeType?: string; sizeBytes?: number; previewUrl?: string };
type Step = { index: number; type: string; status: string; kind?: "focus" | "steps" | "tool"; focus?: string; checklist?: ChecklistItem[]; subagentId?: string; thinkingDurationSec?: number; messages?: Message[]; label?: string; detail?: string; pending?: Pending; attachments?: Attachment[]; inlineMedia?: InlineMediaGroup };
type Configuration = { modelId?: string; modelLabel?: string; workspaces?: string[]; mode?: string; modelSelectionAvailable?: boolean };
type QueuedSend = { id: string; text: string; modelId: string | null; attachments: Array<{ artifactId: string; kind: "image" | "file"; name: string }>; status: "queued" | "delivering" | "unknown"; errorMessage?: string | null; createdAt: string; source?: "relay" | "official-desktop"; readOnly?: boolean };
type StepPage = { id: string; status: string; totalSteps: number; steps: Step[]; pending?: Pending[]; nextBefore: number | null; sendAvailable?: boolean; queueAvailable?: boolean; sendUnavailableReason?: string; createAvailable?: boolean; createUnavailableReason?: string; configuration?: Configuration; operationError?: string; stopAvailable?: boolean; uncommittedFrom?: number | null; queuedSends?: QueuedSend[] };
type SummaryPage = { conversations: Conversation[]; streamState: string; projects?: { id: string; name: string }[]; projectState?: "loading" | "ready" | "unavailable"; transport?: "desktop" | "acp" };
type UsageSnapshot = {
  usage: { calls: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null } | null;
  context: { used: number; limit: number; step: number | null } | null;
  quotaGroups: { label: string; buckets: { id: string; window: string; label: string; remainingFraction: number | null; resetAt: string | null; disabled: boolean }[] }[];
  complete: boolean;
  usageAvailable: boolean;
  quotaAvailable: boolean;
  updatedAt: string;
  quotaUpdatedAt?: string;
};

const base = "/antigravity/conversations";
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
type PendingUploadFile = { file: File; uploadId: string };

const normalizeTurnText = (value: string) => value.replace(/\s+/gu, " ").trim();
const statusLabel = (value: string) => (/CANCELING/.test(value) ? "正在停止" : /RUNNING|BUSY/.test(value) ? "进行中" : /IDLE/.test(value) ? "空闲" : "状态待同步");
const errorText = (error: unknown) => (error instanceof Error ? error.message : "连接失败，请重试。");
const uncertainResult = (error: unknown) => !(error instanceof GatewayApiError) || error.code === "ANTIGRAVITY_OUTCOME_UNKNOWN";
const historyCache = new Map<string, { steps: Step[]; before: number | null }>();

function readSaved<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`fangcun.antigravity.${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function useSaved<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(() => readSaved(key, fallback));
  const save = (next: T | ((current: T) => T)) => setValue((current) => {
    const resolved = typeof next === "function" ? (next as (c: T) => T)(current) : next;
    try { localStorage.setItem(`fangcun.antigravity.${key}`, JSON.stringify(resolved)); } catch { /* ignore */ }
    return resolved;
  });
  return [value, save] as const;
}

function stateColor(status: string, waitingCount = 0): "running" | "waiting" | "idle" {
  return waitingCount > 0 || /CANCELING/.test(status) ? "waiting" : /RUNNING|BUSY/.test(status) ? "running" : "idle";
}

function formatDateHeader(): string {
  const now = new Date();
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
}

function claudeGreeting(): string {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 11) return "早上好";
  if (hour >= 11 && hour < 18) return "下午好";
  return "晚上好";
}

function formatTimeShort(iso: string): string {
  const d = new Date(iso || "");
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function formatCompactTokens(value: number | null): string {
  if (value === null) return "未记录";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return value.toLocaleString("zh-CN");
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function AntigravityPage({ demo = false }: { demo?: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const id = location.pathname.split("/")[2] ?? "";
  const [search, setSearch] = useSaved("search", "");
  const [searchOpen, setSearchOpen] = useState(() => Boolean(readSaved("search", "").trim()));
  const [showSubagents, setShowSubagents] = useSaved("show-subagents", false);
  const [creating, setCreating] = useState(false);
  const [createSource, setCreateSource] = useState("");
  const [createProject, setCreateProject] = useState<string | null>(null);
  const [mode, setMode] = useSaved<"recent" | "projects" | "running" | "waiting">("list-mode", "recent");
  const [expanded, setExpanded] = useSaved<Record<string, boolean>>("project-folders", {});
  const [launchingAg, setLaunchingAg] = useState(false);
  const [launchAgError, setLaunchAgError] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("new") === "1" && !id) {
      params.delete("new");
      const next = params.toString();
      navigate(`${location.pathname}${next ? `?${next}` : ""}`, { replace: true });
      if (!demo) {
        setCreateProject(null);
        setCreateSource("");
        setCreating(true);
      }
    }
  }, [location.search, location.pathname, id, demo, navigate]);

  const summaries = useQuery({
    queryKey: ["antigravity-local"],
    queryFn: () => request<SummaryPage>(base),
    enabled: !demo,
    retry: false,
    refetchInterval: (query) => {
      const list = query.state.data?.conversations ?? [];
      return list.some((item) => /RUNNING|BUSY|CANCELING/.test(item.status)) ? 2_500 : 4_000;
    },
  });
  const official = useQuery({
    queryKey: ["antigravity-official-link"],
    queryFn: () => request<{ url: string | null }>("/integrations/antigravity"),
    enabled: !demo,
    staleTime: 300_000,
    retry: false,
  });

  const officialUrl = official.data?.url ?? null;
  const transport = demo ? "desktop" : summaries.data?.transport;
  const streamState = demo ? "ready" : summaries.data?.streamState;
  const conversations: Conversation[] = demo ? demoAntigravityConversations : (summaries.data?.conversations ?? []);
  const allProjects = demo ? [...demoAntigravityProjects] : (summaries.data?.projects ?? []);

  const matching = recentConversations(
    conversations.filter(
      (item) =>
        (showSubagents || !item.isSubagent) &&
        `${item.title} ${conversationProject(item, conversations)?.name ?? ""} ${conversationWorkspaces(item, conversations).join(" ")}`
          .toLocaleLowerCase()
          .includes(search.toLocaleLowerCase()),
    ),
  );
  const running = matching.filter((item) => /RUNNING|BUSY|CANCELING/.test(item.status));
  const waiting = matching.filter((item) => item.waitingCount > 0);
  const visible = mode === "running" ? running : mode === "waiting" ? waiting : matching;
  const groups = groupAntigravityProjects(
    visible,
    conversations,
    allProjects.filter((project) => !search.trim() || project.name.toLocaleLowerCase().includes(search.toLocaleLowerCase())),
  );
  const conversation = conversations.find((item) => item.id === id);
  const creationSources = conversations.filter(
    (item) => !item.isSubagent && (!createProject || conversationProject(item, conversations)?.id === createProject),
  );
  const demoSuffix = demo ? "?demo=1" : "";

  if (id) {
    if (demo) {
      return (
        <section className="mobile-page ag-page">
          <StatusCapsule
            title={conversation?.title || "反重力会话"}
            subtitle="演示模式 · 需连接电脑"
            state="idle"
            backLabel="返回反重力会话"
            onBack={() => navigate(`/antigravity${demoSuffix}`)}
            onOpenMenu={() => navigate(`/settings${demoSuffix}`)}
            ringPercent={null}
            onOpenUsage={() => undefined}
          />
          <div className="m2-empty">
            <RunGlyph staticMode />
            <strong>连接电脑上的反重力</strong>
            <span>请先连接 Relay 网关，并在电脑上打开反重力。手机会使用电脑上已有的会话。</span>
            <Link className="m2-go" style={{ maxWidth: 200, textDecoration: "none" }} to="/settings?demo=1">
              设置连接
            </Link>
          </div>
        </section>
      );
    }
    return (
      <section className="mobile-page ag-page">
        <ConversationView
          key={id}
          id={id}
          conversation={conversation}
          transport={transport}
          officialUrl={officialUrl}
          onBack={() => navigate("/antigravity")}
          onOpenNew={() => {
            setCreateProject(null);
            setCreateSource(id);
            setCreating(true);
          }}
        />
        {creating && (
          <NewConversation
            conversations={creationSources}
            preferredId={createSource}
            projectName={createProject ? allProjects.find((p) => p.id === createProject)?.name : undefined}
            onClose={() => setCreating(false)}
            onCreated={(newId) => {
              setCreating(false);
              void summaries.refetch({ cancelRefetch: false });
              navigate(`/antigravity/${encodeURIComponent(newId)}`);
            }}
          />
        )}
      </section>
    );
  }

  const hero = running[0];
  const heroProject = hero ? conversationProject(hero, conversations)?.name : undefined;
  const heroUpdated = hero ? formatTimeShort(hero.updatedAt) : "";
  const leadWaiting = waiting[0];
  const liveLabel =
    streamState !== "ready"
      ? "正在连接电脑"
      : transport === "desktop"
        ? "电脑在线 · 窗口实时双向同步"
        : "电脑在线 · 后台兼容模式（开启桌面桥接插件可实时同步窗口）";

  return (
    <section className="mobile-page ag-page m2-home">
      <div className="m2-htop">
        <span className="m2-date">{formatDateHeader()}</span>
        <div className="m2-hbtns">
          {!demo && (
            <button
              type="button"
              className="m2-ib"
              aria-label="新建反重力会话"
              title="新建反重力会话"
              disabled={creationSources.length === 0}
              onClick={() => {
                setCreateProject(null);
                setCreateSource(creationSources[0]?.id ?? null);
                setCreating(true);
              }}
            >
              <Plus size={18} />
            </button>
          )}
          <button
            type="button"
            className="m2-ib"
            aria-label="搜索会话"
            aria-expanded={searchOpen}
            onClick={() => setSearchOpen((open) => !open)}
          >
            <Search size={18} />
          </button>
          {officialUrl && (
            <a
              className="m2-ib"
              href={officialUrl}
              target="_blank"
              rel="noreferrer"
              aria-label="打开官方云端控制台"
            >
              <ExternalLink size={18} />
            </a>
          )}
        </div>
      </div>

      <h1 className="m2-greet only-midnight">
        {running.length > 0 ? (
          <>
            <span className="m2-greet-num m2-grad-text tnum">{running.length}</span>
            个任务
            <br />
            正在跑
          </>
        ) : (
          "一切就绪"
        )}
      </h1>
      <h1 className="m2-greet only-claude">{claudeGreeting()}</h1>
      <h1 className="m2-greet only-gemini m2-grad-text">你好</h1>

      <div className="m2-live">
        <span>
          <span className={streamState === "ready" ? "m2-okdot" : "m2-wdot"} aria-hidden="true" />
          <span>{liveLabel}</span>
        </span>
        {!demo && (
          <button
            type="button"
            className="m2-live-refresh"
            aria-label="刷新会话列表"
            onClick={() => void summaries.refetch({ cancelRefetch: false })}
            disabled={summaries.isFetching}
          >
            <RefreshCw size={16} className={summaries.isFetching ? "spin" : ""} />
          </button>
        )}
      </div>

      {searchOpen && (
        <div className="m2-search-wrap">
          <label className="m2-search">
            <Search size={17} aria-hidden="true" />
            <input
              aria-label="搜索反重力会话"
              placeholder="搜索会话或项目"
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

      {hero ? (
        <Link className="m2-hero" to={`/antigravity/${encodeURIComponent(hero.id)}${demoSuffix}`}>
          <div className="m2-hero-k">
            <RunGlyph />
            <span>正在工作</span>
            <span className="m2-hero-cnt tnum">{running.length}</span>
          </div>
          <div className="m2-hero-t">{hero.title || "未命名会话"}</div>
          <div className="m2-hero-m tnum">
            第 {hero.stepCount.toLocaleString("zh-CN")} 步
            {heroProject ? ` · ${heroProject}` : ""}
            {heroUpdated ? ` · ${heroUpdated} 更新` : ""}
          </div>
          <WaveBars />
          <div className="m2-hero-f">
            <span>
              {running.length > 1 ? (
                <>
                  另 {running.length - 1} 个：<b>{running[1].title || "未命名会话"}</b>
                </>
              ) : (
                "点击查看实时进度"
              )}
            </span>
            <span className="m2-hero-go" aria-hidden="true">
              <ChevronRight size={18} />
            </span>
          </div>
        </Link>
      ) : (
        <div className="m2-hero-idle">
          <RunGlyph staticMode />
          <span>没有正在运行的任务</span>
        </div>
      )}

      {leadWaiting && (
        <div className={`m2-stack ${waiting.length > 1 ? "has-stack" : ""}`}>
          <Link className="m2-wcard" to={`/antigravity/${encodeURIComponent(leadWaiting.id)}${demoSuffix}`}>
            <span className="m2-wic" aria-hidden="true">
              <CircleAlert size={20} />
            </span>
            <span className="m2-wcard-copy">
              <strong>
                {leadWaiting.title || "未命名会话"}
                {waiting.length > 1 ? ` +${waiting.length - 1}` : ""}
              </strong>
              <small>
                反重力在等你回复
                {readSaved(`draft.${leadWaiting.id}`, "") ? " · 有草稿" : ""}
              </small>
            </span>
            <span className="m2-wbtn">去回复</span>
          </Link>
        </div>
      )}

      <div className="m2-sh">
        <h2>全部会话</h2>
        <label className="m2-sub-toggle">
          <span>子代理 {conversations.filter((item) => item.isSubagent).length}</span>
          <input
            type="checkbox"
            checked={showSubagents}
            onChange={(event) => setShowSubagents(event.target.checked)}
          />
        </label>
      </div>

      <div className="m2-fl" role="group" aria-label="反重力会话筛选">
        {(
          [
            ["recent", "最近", null],
            ["projects", "项目", null],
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

      {!demo && summaries.isPending && (
        <p className="m2-banner" role="status">正在连接电脑上的反重力…</p>
      )}
      {!demo && summaries.isError && (
        <div className="m2-banner is-error" role="alert">
          <span>{launchAgError || errorText(summaries.error)}</span>
          <span className="m2-banner-actions">
            <button
              type="button"
              className="is-primary"
              disabled={launchingAg}
              onClick={() => {
                setLaunchingAg(true);
                setLaunchAgError("");
                void gatewayApi
                  .startHostApp("antigravity")
                  .then(() => {
                    void summaries.refetch({ cancelRefetch: false });
                    setTimeout(() => void summaries.refetch({ cancelRefetch: false }), 3_000);
                  })
                  .catch((error: unknown) => {
                    setLaunchAgError(error instanceof Error ? error.message : "启动反重力失败");
                  })
                  .finally(() => setLaunchingAg(false));
              }}
            >
              {launchingAg ? "正在启动…" : "启动反重力"}
            </button>
            <button type="button" onClick={() => void summaries.refetch({ cancelRefetch: false })}>重试</button>
          </span>
        </div>
      )}
      {!demo && summaries.data?.streamState !== "ready" && summaries.data && (
        <div className="m2-banner is-warn" role="status">
          <span>
            {launchAgError ||
              (summaries.data.streamState === "reconnecting"
                ? "连接已中断，可远程启动电脑上的反重力，恢复后会自动重连。"
                : "正在同步会话列表…")}
          </span>
          {summaries.data.streamState === "reconnecting" && (
            <span className="m2-banner-actions">
              <button
                type="button"
                className="is-primary"
                disabled={launchingAg}
                onClick={() => {
                  setLaunchingAg(true);
                  setLaunchAgError("");
                  void gatewayApi
                    .startHostApp("antigravity")
                    .then(() => {
                      void summaries.refetch({ cancelRefetch: false });
                      setTimeout(() => void summaries.refetch({ cancelRefetch: false }), 3_000);
                    })
                    .catch((error: unknown) => {
                      setLaunchAgError(error instanceof Error ? error.message : "启动反重力失败");
                    })
                    .finally(() => setLaunchingAg(false));
                }}
              >
                {launchingAg ? "正在启动…" : "启动反重力"}
              </button>
            </span>
          )}
        </div>
      )}
      {!demo && mode === "projects" && summaries.data?.projectState === "loading" && (
        <p className="m2-banner" role="status">正在同步反重力项目归属…</p>
      )}

      {!demo && mode === "projects" && summaries.data?.projectState === "loading" ? null : mode === "projects" ? (
        <section className="m2-proj-list" aria-label="按项目浏览">
          {groups.map((group) => {
            const open = expanded[group.id] ?? !!search.trim();
            return (
              <section className={`m2-proj-card ${open ? "is-open" : ""}`} key={group.id}>
                <div className="m2-proj-head">
                  <button
                    type="button"
                    className="m2-proj-toggle"
                    aria-expanded={open}
                    onClick={() => setExpanded({ ...expanded, [group.id]: !open })}
                  >
                    <span className="m2-proj-ic" aria-hidden="true">
                      <Folder size={19} />
                    </span>
                    <span className="m2-proj-copy">
                      <strong>{group.name}</strong>
                      <small>{group.conversations.length} 个会话{group.path ? " · 工作区" : ""}</small>
                    </span>
                    <ChevronDown size={18} className="m2-proj-chev" aria-hidden="true" />
                  </button>
                  {!demo && group.conversations.some((item) => !item.isSubagent) && (
                    <button
                      type="button"
                      className="m2-proj-new"
                      aria-label={`在${group.name}中新建会话`}
                      onClick={() => {
                        const source =
                          group.conversations.find((item) => !item.isSubagent && item.workspaces?.length) ??
                          group.conversations.find((item) => !item.isSubagent);
                        setCreateProject(group.id.startsWith("project:") ? group.id.slice(8) : null);
                        setCreateSource(source?.id ?? "");
                        setCreating(true);
                      }}
                    >
                      <Plus size={15} />
                      <span>新建</span>
                    </button>
                  )}
                </div>
                {open && (
                  <div className="m2-proj-body">
                    {group.path && <p className="m2-proj-path">{group.path}</p>}
                    <div className="m2-list" style={{ margin: 0 }}>
                      {group.conversations.map((item) => (
                        <ConversationRow key={item.id} item={item} all={conversations} suffix={demoSuffix} />
                      ))}
                      {group.conversations.length === 0 && <p className="project-folder-empty">这个项目还没有会话</p>}
                    </div>
                  </div>
                )}
              </section>
            );
          })}
        </section>
      ) : (
        <div className="m2-list">
          {visible.map((item) => (
            <ConversationRow key={item.id} item={item} all={conversations} suffix={demoSuffix} />
          ))}
        </div>
      )}

      {streamState === "ready" && visible.length === 0 && (mode !== "projects" || groups.length === 0) && (
        <div className="m2-empty">
          <RunGlyph staticMode />
          <span>{search ? "没有找到匹配的会话。" : "暂时没有会话，请在电脑上创建第一个工作区会话。"}</span>
        </div>
      )}

      {creating && (
        <NewConversation
          conversations={creationSources}
          preferredId={createSource}
          projectName={createProject ? allProjects.find((project) => project.id === createProject)?.name : undefined}
          onClose={() => setCreating(false)}
          onCreated={(newId) => {
            setCreating(false);
            void summaries.refetch({ cancelRefetch: false });
            navigate(`/antigravity/${encodeURIComponent(newId)}`);
          }}
        />
      )}
    </section>
  );
}

function ConversationRow({ item, all, suffix }: { item: Conversation; all: readonly Conversation[]; suffix: string }) {
  const state = stateColor(item.status, item.waitingCount);
  const project = conversationProject(item, all)?.name;
  const timeText = formatTimeShort(item.updatedAt);
  const hasDraft = Boolean(readSaved(`draft.${item.id}`, ""));
  return (
    <Link className={`m2-it is-${state}`} to={`/antigravity/${encodeURIComponent(item.id)}${suffix}`}>
      <Avatar name={project || item.title || "会"} state={state} />
      <strong>{item.title || "未命名会话"}</strong>
      {timeText && <time className="tnum" dateTime={item.updatedAt}>{timeText}</time>}
      <span className="m2-it-meta">
        <b className={`is-${state}`}>{item.waitingCount > 0 ? "等你回复" : statusLabel(item.status)}</b>
        <span>·</span>
        <span className="tnum">{item.stepCount.toLocaleString("zh-CN")} 步</span>
        {project && <><span>·</span><span>{project}</span></>}
        {item.isSubagent && <><span>·</span><span>子代理</span></>}
        {hasDraft && <><span>·</span><span>有草稿</span></>}
      </span>
    </Link>
  );
}

function useAntigravityUsage(id: string, open: boolean) {
  return useQuery({
    queryKey: ["antigravity-usage", id, open],
    queryFn: () => request<UsageSnapshot>(`${base}/${encodeURIComponent(id)}/usage?quota=${open ? "1" : "0"}`),
    placeholderData: (previous) => previous,
    retry: false,
    refetchInterval: 15_000,
  });
}

function UsageSheet({
  open,
  onClose,
  query,
}: {
  open: boolean;
  onClose: () => void;
  query: ReturnType<typeof useAntigravityUsage>;
}) {
  const data = query.data;
  const usage = data?.usage;
  const context = data?.context;
  const groups = data?.quotaGroups ?? [];
  const num = (value: number) => value.toLocaleString("zh-CN");
  const percentage = (value: number) => `${(value * 100).toFixed(1)}%`;
  const contextPercent = context && context.limit > 0 ? (context.used / context.limit) * 100 : null;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      tall
      title="上下文与额度"
      headerAction={
        <button
          type="button"
          className="m2-ib"
          aria-label="刷新用量"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw size={17} className={query.isFetching ? "spin" : ""} />
        </button>
      }
    >
      {query.isPending && <p className="m2-banner" role="status" style={{ margin: "0 0 12px" }}>正在读取反重力用量…</p>}
      {query.isError && (
        <div className="m2-banner is-error" role="alert" style={{ margin: "0 0 12px" }}>
          <span>用量暂时无法同步{data ? "，以下为上次读取结果" : ""}。</span>
          <button type="button" onClick={() => void query.refetch()}>重试</button>
        </div>
      )}

      <Gauge
        percent={contextPercent}
        subtitle={
          context
            ? `上下文 · ${num(context.used)} / ${num(context.limit)} tokens`
            : "反重力尚未提供上下文估算"
        }
      />
      {context && (
        <p className="m2-usage-note" style={{ textAlign: "center" }}>
          反重力最近一次请求的估算{context.step != null ? ` · 第 ${num(context.step)} 步` : ""}，不是累计用量。
        </p>
      )}

      {usage ? (
        <div className="m2-stats">
          <div className="m2-stat"><small>模型调用</small><b className="tnum">{num(usage.calls)} 次</b></div>
          <div className="m2-stat"><small>输入</small><b className="tnum">{formatCompactTokens(usage.inputTokens)}</b></div>
          <div className="m2-stat"><small>输出</small><b className="tnum">{formatCompactTokens(usage.outputTokens)}</b></div>
          <div className="m2-stat"><small>缓存读取</small><b className="tnum">{formatCompactTokens(usage.cacheReadTokens)}</b></div>
          {usage.cacheWriteTokens !== null && (
            <div className="m2-stat" style={{ gridColumn: "1 / -1" }}>
              <small>缓存写入</small>
              <b className="tnum">{formatCompactTokens(usage.cacheWriteTokens)}</b>
            </div>
          )}
        </div>
      ) : (
        <p className="m2-usage-note">{data?.usageAvailable ? "尚无已记录的模型用量" : "用量数据暂不可用"}</p>
      )}
      <p className="m2-usage-note">
        {data && !data.complete ? "当前仅有部分记录。" : ""}按主会话模型调用记录累计，不含子代理及额外重试；不是账单金额。
      </p>

      {groups.length === 0 ? (
        <div className="m2-qcard">
          <strong>账号模型组额度</strong>
          <p className="m2-usage-note" style={{ marginTop: 0 }}>
            {query.isFetching ? "正在读取账户额度…" : data?.quotaAvailable ? "反重力暂未提供额度明细" : "额度暂未获取，请稍后刷新"}
          </p>
        </div>
      ) : (
        groups.map((group) => (
          <section className="m2-qcard" key={group.label}>
            <strong>
              {group.label === "Gemini Models" ? "Gemini 模型" : group.label === "Claude and GPT models" ? "Claude 与 GPT 模型" : group.label}
              <span>共享额度</span>
            </strong>
            {!group.buckets.some((bucket) => bucket.window === "5h") && <p className="m2-usage-note">5 小时额度：未获取</p>}
            {!group.buckets.some((bucket) => bucket.window === "weekly") && <p className="m2-usage-note">周额度：未获取</p>}
            {group.buckets.map((bucket) => {
              const pct = !bucket.disabled && bucket.remainingFraction != null ? bucket.remainingFraction * 100 : null;
              return (
                <div key={bucket.id || bucket.window}>
                  <div className="m2-qrow">
                    <span>{bucket.window === "5h" ? "5 小时" : bucket.window === "weekly" ? "周额度" : bucket.label}</span>
                    <SegBar percent={pct} />
                    <b className="tnum">
                      {bucket.disabled ? "不可用" : bucket.remainingFraction != null ? percentage(bucket.remainingFraction) : "--"}
                    </b>
                  </div>
                  {bucket.resetAt && (
                    <p className="m2-qreset tnum">
                      重置：{new Date(bucket.resetAt).toLocaleString("zh-CN", { timeZoneName: "short" })}
                    </p>
                  )}
                </div>
              );
            })}
          </section>
        ))
      )}

      <p className="m2-usage-note">同组模型共享 5 小时和周额度；两个周期分别计算，均不是当前会话的独立配额。</p>
      {data && (
        <p className="m2-usage-note">
          更新于 {new Date(data.quotaUpdatedAt ?? data.updatedAt).toLocaleTimeString("zh-CN")} · 自动刷新
        </p>
      )}
    </BottomSheet>
  );
}

function AgAttachmentPreview({ file, disabled, onRemove }: { file: File; disabled: boolean; onRemove: () => void }) {
  const image = file.type.startsWith("image/");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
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
    <div className={`composer-attachment ${image ? "is-image" : "is-file"}`}>
      {image && previewUrl ? (
        <img src={previewUrl} alt={file.name} />
      ) : (
        <span className="composer-file-icon" aria-hidden="true">
          <FileText size={18} />
        </span>
      )}
      <p>
        <strong>{file.name}</strong>
        <small>{formatAttachmentSize(file.size)}</small>
      </p>
      <button type="button" disabled={disabled} onClick={onRemove} aria-label={`移除附件 ${file.name}`}>
        <X size={15} />
      </button>
    </div>
  );
}

function ConversationView({
  id,
  conversation,
  transport,
  officialUrl,
  onBack,
  onOpenNew,
}: {
  id: string;
  conversation?: Conversation;
  transport?: "desktop" | "acp";
  officialUrl?: string | null;
  onBack: () => void;
  onOpenNew: () => void;
}) {
  const path = `${base}/${encodeURIComponent(id)}`;
  const queryClient = useQueryClient();
  const [menuOpen, setMenuOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [optimistic, setOptimistic] = useState<{ text: string; fileNames: string[]; from: number; at: number } | null>(null);
  const optimisticRef = useRef(false);
  optimisticRef.current = optimistic !== null;

  const usageQuery = useAntigravityUsage(id, usageOpen);
  const contextUsage = usageQuery.data?.context;
  const contextPercent = contextUsage && contextUsage.limit > 0 ? (contextUsage.used / contextUsage.limit) * 100 : null;

  const detail = useQuery({
    queryKey: ["antigravity-steps", id],
    queryFn: () => request<StepPage>(`${path}/steps?limit=30`),
    retry: false,
    refetchInterval: (query) => {
      if (optimisticRef.current) return 1_000;
      if ((query.state.data?.queuedSends?.length ?? 0) > 0) return 1_000;
      const currentStatus = query.state.data?.status ?? conversation?.status ?? "";
      return /RUNNING|BUSY|CANCELING/.test(currentStatus) ? 1_000 : 3_000;
    },
  });

  const [older, setOlder] = useState<Step[]>(() => historyCache.get(id)?.steps ?? []);
  const [before, setBefore] = useState<number | null | undefined>(() => historyCache.get(id)?.before);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingGap, setLoadingGap] = useState<number | null>(null);
  const [text, setText] = useSaved(`draft.${id}`, "");
  const [files, setFiles] = useState<PendingUploadFile[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [sendModelId, setSendModelId] = useSaved(`send-model.${id}`, "");
  const sendModels = useQuery({
    queryKey: ["antigravity-models"],
    queryFn: () => request<{ models: { id: string; label: string }[] }>("/antigravity/models"),
    retry: false,
  });
  useEffect(() => {
    const list = sendModels.data?.models;
    if (sendModelId && list?.length && !list.some((model) => model.id === sendModelId)) setSendModelId("");
  }, [sendModelId, sendModels.data]);

  const [busy, setBusy] = useState<"send" | "stop" | null>(null);
  const [cancellingQueueId, setCancellingQueueId] = useState<string | null>(null);
  const [prioritizingQueueId, setPrioritizingQueueId] = useState<string | null>(null);
  const [injectingQueueId, setInjectingQueueId] = useState<string | null>(null);
  const [injectOnSend, setInjectOnSend] = useState(false);
  const [actionError, setActionError] = useState("");
  const [voiceMode, setVoiceMode] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState("");
  const [unknown, setUnknown] = useSaved(`uncertain.${id}`, false);
  const [atBottom, setAtBottom] = useState(true);
  const retainedSteps = useRef(new Map<number, Step>(older.map((step) => [step.index, step])));
  const uncommittedFrom = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const initial = useRef(false);
  const leavingForPreview = useRef(false);
  const pinned = useRef(true);
  const programmaticScroll = useRef(false);
  const lastScrollTop = useRef(0);
  const restore = useRef<TimelinePosition | null>(null);
  const restoring = useRef(false);
  const stopRestoring = useRef<(() => void) | null>(null);
  const [replyJump, setReplyJump] = useState<number | null>(null);

  useEffect(() => {
    const form = composerRef.current;
    const container = containerRef.current;
    if (!form || !container || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      container.style.setProperty("--composer-h", `${Math.ceil(form.getBoundingClientRect().height)}px`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(form);
    return () => observer.disconnect();
  }, []);

  const snapshot = detail.data;
  const cursor = before === undefined ? snapshot?.nextBefore : before;
  if (snapshot) {
    const tail = uncommittedFrom.current;
    for (const index of retainedSteps.current.keys()) {
      if (index >= snapshot.totalSteps || (tail !== null && index >= tail)) retainedSteps.current.delete(index);
    }
    uncommittedFrom.current = snapshot.uncommittedFrom ?? null;
  }
  for (const step of [...older, ...(snapshot?.steps ?? [])]) {
    if (!snapshot || step.index < snapshot.totalSteps) retainedSteps.current.set(step.index, step);
  }
  const steps = [...retainedSteps.current.values()].sort((a, b) => a.index - b.index);
  const latestPage = snapshot?.steps ?? [];
  const turnOnLatestPage = latestAntigravityTurn(latestPage);
  const turnLookback = turnOnLatestPage ? null : snapshot?.nextBefore ?? null;
  const earlierTurn = useQuery({
    queryKey: ["antigravity-latest-turn", id, turnLookback],
    enabled: turnLookback !== null && !optimistic,
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      let next = turnLookback;
      const pages: Step[][] = [];
      while (next != null) {
        const page = await request<StepPage>(`${path}/steps?before=${next}&limit=30`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(READ_REQUEST_TIMEOUT_MS)]),
        });
        pages.unshift(page.steps);
        if (page.nextBefore !== null && page.nextBefore >= next) throw new Error("会话历史分页未能继续");
        next = page.nextBefore;
        if (latestAntigravityTurn(page.steps)) break;
      }
      return { steps: pages.flat(), nextBefore: next };
    },
  });
  const lastTurn = optimistic
    ? { text: (optimistic.text || optimistic.fileNames.join("、")).replace(/\s+/gu, " ").trim(), reply: null }
    : turnOnLatestPage ?? (earlierTurn.data ? latestAntigravityTurn([...earlierTurn.data.steps, ...latestPage]) : null);
  const state = snapshot?.status ?? conversation?.status ?? "";
  const running = /RUNNING|BUSY|CANCELING/.test(state);
  const queuedSends = snapshot?.queuedSends ?? [];
  const canQueue = snapshot?.queueAvailable === true;
  const willQueue = running || queuedSends.length > 0;
  const canSend =
    (snapshot?.sendAvailable === true || canQueue) &&
    (!sendModelId || snapshot?.configuration?.modelSelectionAvailable === true) &&
    !detail.isError &&
    !busy &&
    !unknown &&
    !optimistic &&
    (!!text.trim() || files.length > 0);

  const jumpLatest = () => {
    stopRestoring.current?.();
    const element = scroll.current;
    if (element) {
      programmaticScroll.current = true;
      element.scrollTop = element.scrollHeight;
      lastScrollTop.current = element.scrollTop;
      requestAnimationFrame(() => {
        programmaticScroll.current = false;
      });
    }
    pinned.current = true;
    setAtBottom(true);
  };

  useLayoutEffect(() => {
    if (!snapshot || !scroll.current) return;
    const element = scroll.current;
    if (replyJump !== null) {
      stopRestoring.current?.();
      pinned.current = false;
      setAtBottom(false);
      const position = { anchor: `message-${replyJump}`, offset: 8, top: element.scrollTop, atBottom: false };
      restoring.current = true;
      stopRestoring.current = maintainTimelinePosition(element, position, () => {
        restoring.current = false;
      });
      const saved = captureTimelinePosition(`ag:${id}`, element);
      writeTimelinePosition(`ag:${id}`, { ...saved, atBottom: false });
      setReplyJump(null);
    } else if (restore.current) {
      restoreTimelinePosition(element, restore.current);
      restore.current = null;
    } else if (!initial.current) {
      const saved = readTimelinePosition(`ag:${id}`);
      if (saved && !saved.atBottom) {
        pinned.current = false;
        setAtBottom(false);
        restoring.current = true;
        stopRestoring.current = maintainTimelinePosition(element, saved, () => {
          restoring.current = false;
        });
      } else jumpLatest();
      initial.current = true;
      if (before === undefined) setBefore(snapshot.nextBefore);
    } else if (pinned.current) jumpLatest();
    historyCache.set(id, {
      steps: [...retainedSteps.current.values()].filter((step) => snapshot.uncommittedFrom == null || step.index < snapshot.uncommittedFrom),
      before: cursor ?? null,
    });
    if (historyCache.size > 20) historyCache.delete(historyCache.keys().next().value!);
  }, [snapshot, older, before, optimistic, id, replyJump]);

  useEffect(() => {
    if (!optimistic || !snapshot) return;
    const expected = normalizeTurnText(optimistic.text);
    const matched = snapshot.steps.some(
      (step) =>
        step.index >= optimistic.from &&
        ((expected !== "" && step.messages?.some((message) => message.role === "user" && normalizeTurnText(message.text) === expected)) ||
          (optimistic.fileNames.length > 0 && (step.attachments?.length ?? 0) > 0)),
    );
    const advanced = snapshot.totalSteps > optimistic.from && (/RUNNING|BUSY|CANCELING/.test(snapshot.status) || Date.now() - optimistic.at >= 4_000);
    if (matched || advanced) setOptimistic(null);
  }, [snapshot, optimistic]);

  useEffect(() => {
    if (!optimistic) return;
    const remaining = Math.max(0, 12_000 - (Date.now() - optimistic.at));
    const timer = window.setTimeout(() => setOptimistic(null), remaining);
    return () => window.clearTimeout(timer);
  }, [optimistic]);

  useEffect(() => {
    const refreshOnResume = () => {
      if (document.visibilityState === "visible") {
        void detail.refetch({ cancelRefetch: false });
        void queryClient.invalidateQueries({ queryKey: ["antigravity-local"] });
      }
    };
    document.addEventListener("visibilitychange", refreshOnResume);
    window.addEventListener("focus", refreshOnResume);
    return () => {
      document.removeEventListener("visibilitychange", refreshOnResume);
      window.removeEventListener("focus", refreshOnResume);
    };
  }, [id, detail, queryClient]);

  const followUpRefetch = useRef<number | null>(null);
  useEffect(() => () => { if (followUpRefetch.current !== null) window.clearTimeout(followUpRefetch.current); }, []);
  useLayoutEffect(() => {
    const element = scroll.current;
    return () => {
      stopRestoring.current?.();
      if (!leavingForPreview.current && element && element.isConnected && element.clientHeight > 0) {
        captureTimelinePosition(`ag:${id}`, element);
      }
    };
  }, [id]);

  function jumpToReply() {
    if (lastTurn?.reply == null) return;
    if (!retainedSteps.current.has(lastTurn.reply) && earlierTurn.data) {
      const history = earlierTurn.data;
      setOlder((current) => [...history.steps, ...current]);
      if (cursor != null && (history.nextBefore == null || history.nextBefore < cursor)) setBefore(history.nextBefore);
    }
    restore.current = null;
    setReplyJump(lastTurn.reply);
  }

  async function loadOlder() {
    if (cursor == null || loadingOlder) return;
    setLoadingOlder(true);
    setActionError("");
    try {
      const page = await request<StepPage>(`${path}/steps?before=${cursor}&limit=30`);
      if (scroll.current) restore.current = captureTimelinePosition(`ag:${id}`, scroll.current);
      pinned.current = false;
      setOlder((current) => [...page.steps, ...current]);
      setBefore(page.nextBefore);
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setLoadingOlder(false);
    }
  }

  async function loadGap(end: number, previous: number) {
    if (loadingGap !== null) return;
    setLoadingGap(end);
    setActionError("");
    try {
      const page = await request<StepPage>(`${path}/steps?before=${end}&limit=${Math.min(30, end - previous - 1)}`);
      if (scroll.current) restore.current = captureTimelinePosition(`ag:${id}`, scroll.current);
      pinned.current = false;
      setOlder((current) => [...page.steps, ...current]);
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setLoadingGap(null);
    }
  }

  async function cancelQueued(queueId: string) {
    if (cancellingQueueId !== null || prioritizingQueueId !== null || injectingQueueId !== null) return;
    setCancellingQueueId(queueId);
    setActionError("");
    try {
      await request(`${path}/queue/${encodeURIComponent(queueId)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ commandId: commandId() }),
      });
      await detail.refetch({ cancelRefetch: false });
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setCancellingQueueId(null);
    }
  }

  async function prioritizeQueued(queueId: string) {
    if (prioritizingQueueId !== null || cancellingQueueId !== null || injectingQueueId !== null) return;
    setPrioritizingQueueId(queueId);
    setActionError("");
    try {
      await request(`${path}/queue/${encodeURIComponent(queueId)}/prioritize`, {
        method: "POST",
        body: JSON.stringify({ commandId: commandId() }),
      });
      await detail.refetch({ cancelRefetch: false });
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setPrioritizingQueueId(null);
    }
  }

  async function injectQueued(queueId: string) {
    if (injectingQueueId !== null || prioritizingQueueId !== null || cancellingQueueId !== null) return;
    setInjectingQueueId(queueId);
    setActionError("");
    try {
      await request(`${path}/queue/${encodeURIComponent(queueId)}/inject`, {
        method: "POST",
        body: JSON.stringify({ commandId: commandId() }),
      });
      pinned.current = true;
      await detail.refetch({ cancelRefetch: false });
      void queryClient.invalidateQueries({ queryKey: ["antigravity-local"] });
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setInjectingQueueId(null);
    }
  }

  async function sendVoice(captured: VoiceCaptureResult) {
    if (busy || unknown || (!snapshot?.sendAvailable && !canQueue)) return;
    const extraText = text.trim();
    const extraFiles = [...files];
    setBusy("send");
    setActionError("");
    setVoiceNotice("");
    let uploading = true;
    try {
      const voiceArtifact = await gatewayApi.upload(captured.file, commandId());
      const uploaded: Array<{ artifactId: string; kind: "image" | "file" }> = [
        { artifactId: voiceArtifact.id, kind: "file" },
      ];
      for (const item of extraFiles) {
        if (item.file.size > MAX_ATTACHMENT_BYTES) throw new Error(`${item.file.name} 超过 25 MB 上限`);
        const artifact = await gatewayApi.upload(item.file, item.uploadId);
        uploaded.push({ artifactId: artifact.id, kind: item.file.type.startsWith("image/") ? "image" : "file" });
      }
      uploading = false;
      const useInject = running && injectOnSend;
      const response = await request<{ accepted?: boolean; queued?: boolean; injected?: boolean; queueId?: string }>(`${path}/send`, {
        method: "POST",
        body: JSON.stringify({
          commandId: commandId(),
          text: extraText,
          queueWhenBusy: true,
          ...(useInject ? { delivery: "inject" } : {}),
          ...(sendModelId ? { modelId: sendModelId } : {}),
          attachments: uploaded,
        }),
      });
      setText("");
      setFiles([]);
      setInjectOnSend(false);
      const sec = Math.max(1, Math.round(captured.durationMs / 1000));
      if (response?.queued !== true) {
        setOptimistic({
          text: extraText || `语音消息（${sec} 秒）`,
          fileNames: [captured.file.name, ...extraFiles.map((item) => item.file.name)],
          from: snapshot?.totalSteps ?? 0,
          at: Date.now(),
        });
      }
      pinned.current = true;
      if (followUpRefetch.current !== null) window.clearTimeout(followUpRefetch.current);
      followUpRefetch.current = window.setTimeout(() => {
        followUpRefetch.current = null;
        void detail.refetch({ cancelRefetch: false });
        void queryClient.invalidateQueries({ queryKey: ["antigravity-local"] });
      }, 350);
      await detail.refetch({ cancelRefetch: false });
      void queryClient.invalidateQueries({ queryKey: ["antigravity-local"] });
    } catch (error) {
      setActionError(errorText(error));
      if (!uploading && uncertainResult(error)) setUnknown(true);
    } finally {
      setBusy(null);
    }
  }

  async function act(kind: "send" | "stop") {
    if (busy || unknown || (kind === "send" && !canSend)) return;
    const sentText = text.trim();
    const pendingFiles = kind === "send" ? [...files] : [];
    setBusy(kind);
    setActionError("");
    let uploaded: Array<{ artifactId: string; kind: "image" | "file" }> = [];
    let uploading = false;
    try {
      if (kind === "send" && pendingFiles.length > 0) {
        uploading = true;
        for (const item of pendingFiles) {
          if (item.file.size > MAX_ATTACHMENT_BYTES) throw new Error(`${item.file.name} 超过 25 MB 上限`);
          const artifact = await gatewayApi.upload(item.file, item.uploadId);
          uploaded.push({ artifactId: artifact.id, kind: item.file.type.startsWith("image/") ? "image" : "file" });
        }
        uploading = false;
      }
      const useInject = kind === "send" && running && injectOnSend;
      const response = await request<{ accepted?: boolean; queued?: boolean; injected?: boolean; queueId?: string }>(`${path}/${kind}`, {
        method: "POST",
        body: JSON.stringify({
          commandId: commandId(),
          ...(kind === "send"
            ? {
                text: sentText,
                queueWhenBusy: true,
                ...(useInject ? { delivery: "inject" } : {}),
                ...(sendModelId ? { modelId: sendModelId } : {}),
                ...(uploaded.length > 0 ? { attachments: uploaded } : {}),
              }
            : {}),
        }),
      });
      if (kind === "send") {
        setText("");
        setFiles([]);
        setInjectOnSend(false);
        if (response?.queued !== true) {
          setOptimistic({ text: sentText, fileNames: pendingFiles.map((item) => item.file.name), from: snapshot?.totalSteps ?? 0, at: Date.now() });
        }
        pinned.current = true;
        if (followUpRefetch.current !== null) window.clearTimeout(followUpRefetch.current);
        followUpRefetch.current = window.setTimeout(() => {
          followUpRefetch.current = null;
          void detail.refetch({ cancelRefetch: false });
          void queryClient.invalidateQueries({ queryKey: ["antigravity-local"] });
        }, 350);
      }
      await detail.refetch({ cancelRefetch: false });
      void queryClient.invalidateQueries({ queryKey: ["antigravity-local"] });
    } catch (error) {
      setActionError(errorText(error));
      if (!uploading && uncertainResult(error)) setUnknown(true);
    } finally {
      setBusy(null);
    }
  }

  const pendingCount = snapshot?.pending?.length ?? 0;
  const visualState = stateColor(state, pendingCount);
  const selectedModelLabel = sendModelId
    ? (sendModels.data?.models.find((m) => m.id === sendModelId)?.label ?? sendModelId)
    : (snapshot?.configuration?.modelLabel || "沿用当前模型");
  const subtitle = detail.isError
    ? "连接中断，正在重新读取…"
    : `${pendingCount > 0 ? "等你回复" : statusLabel(state)}${snapshot?.configuration?.modelLabel ? ` · ${snapshot.configuration.modelLabel}` : ""}`;

  const grouped = groupAntigravityProcess(steps);
  const composerHint = optimistic
    ? "消息已提交，正在同步最新状态…"
    : files.length > 0
      ? `已选 ${files.length}/${MAX_ATTACHMENTS} 个附件（单文件 ≤ 25 MB）`
      : willQueue && canQueue
        ? `忙时自动排队${queuedSends.length > 0 ? ` · 当前 ${queuedSends.length} 条待发` : ""}`
        : composerFocused
          ? transport === "desktop"
            ? "草稿自动保存 · 与电脑窗口实时双向同步"
            : "草稿自动保存 · 后台独立续跑，开启桥接插件可实时同步窗口"
          : "";

  return (
    <div className="ag-conversation" ref={containerRef}>
      <StatusCapsule
        title={conversation?.title || "反重力会话"}
        subtitle={subtitle}
        state={visualState}
        error={detail.isError}
        backLabel="返回反重力会话"
        onBack={onBack}
        onOpenMenu={() => setMenuOpen(true)}
        ringPercent={contextPercent}
        onOpenUsage={() => setUsageOpen(true)}
        usageLabel="上下文与额度"
        hasAlert={pendingCount > 0}
      />

      {(lastTurn || earlierTurn.isError) && (
        <div className="m2-last-turn-wrap">
          {lastTurn ? (
            <button
              type="button"
              className="m2-last-turn"
              aria-label={lastTurn.reply === null ? "上一条消息，等待回复" : "跳到上一条消息的回复"}
              aria-describedby="ag-last-turn-text"
              disabled={lastTurn.reply === null}
              onClick={jumpToReply}
            >
              <strong>上一条</strong>
              <span className="m2-last-turn-text" id="ag-last-turn-text">{lastTurn.text}</span>
              {lastTurn.reply === null ? <span>待回复</span> : <ArrowDown size={14} aria-hidden="true" />}
            </button>
          ) : (
            <button type="button" className="m2-last-turn" onClick={() => void earlierTurn.refetch()}>
              重试读取上一条消息
            </button>
          )}
        </div>
      )}

      <div
        className="ag-timeline"
        ref={scroll}
        onClickCapture={(event) => {
          if ((event.target as HTMLElement).closest('a[href^="/file-preview"]') && scroll.current) {
            leavingForPreview.current = true;
            const saved = captureTimelinePosition(`ag:${id}`, scroll.current);
            writeTimelinePosition(`ag:${id}`, { ...saved, atBottom: false });
            pinned.current = false;
          }
        }}
        onScroll={() => {
          const element = scroll.current;
          if (!element || restoring.current || leavingForPreview.current || programmaticScroll.current) return;
          const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 90;
          const scrolledUp = element.scrollTop < lastScrollTop.current - 4;
          lastScrollTop.current = element.scrollTop;
          if (!nearBottom && !scrolledUp && pinned.current) return;
          pinned.current = nearBottom;
          setAtBottom(nearBottom);
          captureTimelinePosition(`ag:${id}`, element);
        }}
      >
        {detail.isPending && <p className="m2-banner" role="status">正在读取会话…</p>}
        {detail.isError && (
          <div className="m2-banner is-error" role="alert">
            <span>{errorText(detail.error)}</span>
            <button type="button" onClick={() => void detail.refetch({ cancelRefetch: false })}>重试</button>
          </div>
        )}
        {cursor != null && (
          <button type="button" className="m2-load-pill" onClick={() => void loadOlder()} disabled={loadingOlder}>
            {loadingOlder ? "正在加载…" : "加载更早内容"}
          </button>
        )}

        {grouped.map((group, index, groups) => {
          const first = group.steps[0];
          const lastPrevious = index > 0 ? groups[index - 1].steps.at(-1) : undefined;
          const explore = () => {
            pinned.current = false;
            setAtBottom(false);
          };
          const isLatestActiveProcess = running && index === groups.length - 1;
          return (
            <div key={`${group.kind}-${first.index}`}>
              {lastPrevious && first.index > lastPrevious.index + 1 && (
                <button
                  type="button"
                  className="m2-load-pill"
                  disabled={loadingGap !== null}
                  onClick={() => void loadGap(first.index, lastPrevious.index)}
                >
                  {loadingGap === first.index ? "正在加载…" : `加载这段历史（${first.index - lastPrevious.index - 1} 条）`}
                </button>
              )}
              <div data-timeline-anchor={`${group.kind}-${first.index}`}>
                {group.kind === "process" ? (
                  <ProcessGroupView
                    conversationId={id}
                    storageId={`${id}.process.${first.index}`}
                    steps={group.steps}
                    active={isLatestActiveProcess}
                    onExplore={explore}
                  />
                ) : (
                  <StepView conversationId={id} step={first} onExplore={explore} />
                )}
              </div>
            </div>
          );
        })}

        {optimistic && (
          <article className="m2-msg-user is-optimistic">
            <header><span>已提交，等待同步</span></header>
            {optimistic.text ? <p>{optimistic.text}</p> : null}
            {optimistic.fileNames.length > 0 ? (
              <p className="ag-optimistic-files">已附带 {optimistic.fileNames.length} 个文件：{optimistic.fileNames.join("、")}</p>
            ) : null}
          </article>
        )}

        {snapshot?.pending?.map((pending) => (
          <DecisionCard
            key={`${pending.trajectoryId}:${pending.index}`}
            pending={pending}
            path={path}
            officialUrl={officialUrl}
            onDone={() => void detail.refetch({ cancelRefetch: false })}
          />
        ))}

        {running && (
          <p className="m2-working" role="status">
            <RunGlyph />
            <span className="m2-shim">
              {pendingCount > 0 ? "正在等你回复" : /CANCELING/.test(state) ? "正在停止…" : "反重力正在处理…"}
            </span>
          </p>
        )}

        {queuedSends.length > 0 && (() => {
          const firstManageableQueuedId = queuedSends.find((q) => !q.readOnly && q.status === "queued")?.id ?? null;
          return (
            <div className="ag-queued-list" aria-label="排队待发送消息">
              {queuedSends.map((queued, index) => {
                const officialDesktop = queued.source === "official-desktop";
                const unconfirmed = queued.status === "unknown";
                const delivering = queued.status === "delivering";
                const canPrioritize = !queued.readOnly
                  && queued.status === "queued"
                  && firstManageableQueuedId !== null
                  && queued.id !== firstManageableQueuedId;
                const modelLabel = queued.modelId
                  ? (sendModels.data?.models.find((m) => m.id === queued.modelId)?.label ?? queued.modelId)
                  : null;
                return (
                  <article className={`m2-queued ${officialDesktop ? "is-official" : ""}`} key={queued.id} role="status">
                    <span className="m2-queued-ic" aria-hidden="true"><Clock3 size={16} /></span>
                    <div>
                      <strong>
                        {unconfirmed
                          ? "排队消息状态待确认"
                          : officialDesktop
                            ? `电脑端反重力排队 · 第 ${index + 1} 条`
                            : delivering
                              ? "正在发出排队消息…"
                              : `等待当前回复结束 · 第 ${index + 1} 条`}
                      </strong>
                      <p>{queued.text || `仅发送 ${queued.attachments.length} 个附件：${queued.attachments.map((a) => a.name).join("、")}`}</p>
                      <div className="m2-queued-foot">
                        <span>
                          {unconfirmed
                            ? queued.errorMessage || "未能确认是否已送达，请先核对会话，避免重复发送。"
                            : officialDesktop
                              ? "由电脑端反重力管理 · 同步显示（只读）"
                              : `本轮空闲后自动按顺序发送${queued.attachments.length > 0 ? ` · ${queued.attachments.length} 个附件` : ""}${modelLabel ? ` · ${modelLabel}` : ""}`}
                        </span>
                        {!delivering && !queued.readOnly && (
                          <span className="m2-queued-actions">
                            {queued.status === "queued" && (
                              <button
                                type="button"
                                className="is-primary"
                                disabled={injectingQueueId !== null || prioritizingQueueId !== null || cancellingQueueId !== null}
                                onClick={() => void injectQueued(queued.id)}
                              >
                                {injectingQueueId === queued.id ? "发送中" : "直接发给会话"}
                              </button>
                            )}
                            {canPrioritize && (
                              <button
                                type="button"
                                disabled={prioritizingQueueId !== null || cancellingQueueId !== null || injectingQueueId !== null}
                                onClick={() => void prioritizeQueued(queued.id)}
                              >
                                {prioritizingQueueId === queued.id ? "置顶中" : "置顶"}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={cancellingQueueId !== null || prioritizingQueueId !== null || injectingQueueId !== null}
                              onClick={() => void cancelQueued(queued.id)}
                            >
                              {cancellingQueueId === queued.id ? "正在处理" : unconfirmed ? "移除此提示" : "取消排队"}
                            </button>
                          </span>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          );
        })()}

        {snapshot && steps.length === 0 && (
          <div className="m2-empty">
            <RunGlyph staticMode />
            <span>这个会话尚无内容。</span>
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
        className="ag-composer m2-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void act("send");
        }}
      >
        {composerHint && (
          <div className="m2-composer-hint">
            <Clock3 size={13} aria-hidden="true" />
            <span>{running && injectOnSend ? "不停止当前回复，直接送入会话让模型立刻读取" : composerHint}</span>
            {running && canQueue && (
              <button
                type="button"
                className={`m2-queue-front-toggle ${injectOnSend ? "is-active" : ""}`}
                onClick={() => setInjectOnSend((current) => !current)}
                disabled={busy === "send"}
              >
                {injectOnSend ? "已选直接发" : "不停止直接发"}
              </button>
            )}
          </div>
        )}
        {sendModels.isError && (
          <div className="m2-composer-alert">
            <span>模型列表暂时无法读取。</span>
            <button type="button" onClick={() => void sendModels.refetch()}>重新读取</button>
          </div>
        )}
        {(actionError || snapshot?.operationError) && (
          <div className="m2-composer-alert is-error" role="alert">
            <span>{actionError || snapshot?.operationError}</span>
          </div>
        )}
        {unknown && (
          <div className="m2-composer-alert is-error" role="alert">
            <span>上次操作结果未确认，请先刷新并检查会话，避免重复发送。</span>
            <button
              type="button"
              onClick={() => {
                setUnknown(false);
                setActionError("");
                void request(`${path}/acknowledge`, { method: "POST", body: JSON.stringify({ commandId: commandId() }) })
                  .catch(() => {})
                  .finally(() => void detail.refetch({ cancelRefetch: false }));
              }}
            >
              已核对
            </button>
          </div>
        )}
        {snapshot?.sendAvailable === false && !canQueue && snapshot.sendUnavailableReason && (
          <div className="m2-composer-alert" role="status">
            <span>{snapshot.sendUnavailableReason}</span>
          </div>
        )}
        {files.length > 0 && (
          <div className="attachment-strip" aria-label="待发送附件">
            {files.map((item, index) => (
              <AgAttachmentPreview
                key={item.uploadId}
                file={item.file}
                disabled={busy === "send"}
                onRemove={() => setFiles((current) => current.filter((_, itemIndex) => itemIndex !== index))}
              />
            ))}
          </div>
        )}

        {voiceNotice && !actionError && (
          <div className="m2-composer-alert" role="status">
            <span>{voiceNotice}</span>
          </div>
        )}

        {voiceMode ? (
          <VoiceHoldButton
            disabled={busy === "send" || unknown || (!snapshot?.sendAvailable && !canQueue)}
            sending={busy === "send"}
            queueMode={willQueue && canQueue}
            onSendVoice={sendVoice}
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
            aria-label="发送给反重力"
            placeholder={
              willQueue && canQueue
                ? "正在处理中，可直接发送并自动排队，本轮结束后按顺序发给反重力…"
                : snapshot?.sendAvailable === false && !canQueue
                  ? snapshot.sendUnavailableReason || "当前暂时无法发送"
                  : "继续这个会话，或添加图片/文件…"
            }
            value={text}
            onFocus={() => setComposerFocused(true)}
            onBlur={() => setComposerFocused(false)}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void act("send");
              }
            }}
            disabled={busy === "send"}
            rows={2}
          />
        )}

        <div className="m2-composer-row">
          <input
            ref={fileInput}
            type="file"
            hidden
            multiple
            onChange={(event) => {
              const selectedFiles = Array.from(event.target.files ?? []);
              if (selectedFiles.length > 0) {
                setActionError("");
                setFiles((current) =>
                  [...current, ...selectedFiles.map((file) => ({ file, uploadId: commandId() }))].slice(0, MAX_ATTACHMENTS),
                );
              }
              event.currentTarget.value = "";
            }}
          />
          <button
            type="button"
            className="m2-cp-plus"
            aria-label="添加附件"
            disabled={busy === "send" || unknown || files.length >= MAX_ATTACHMENTS}
            onClick={() => fileInput.current?.click()}
          >
            <Plus size={19} />
          </button>

          <VoiceModeToggle
            active={voiceMode}
            disabled={busy === "send"}
            onToggle={() => {
              setVoiceNotice("");
              setActionError("");
              setVoiceMode((v) => !v);
            }}
          />

          <label className="m2-model-chip">
            <span>{selectedModelLabel}</span>
            <ChevronDown size={14} aria-hidden="true" />
            <select
              aria-label="发送模型"
              value={sendModelId}
              onChange={(event) => setSendModelId(event.target.value)}
              disabled={!!busy || sendModels.isError || snapshot?.configuration?.modelSelectionAvailable === false}
            >
              <option value="">{snapshot?.configuration?.modelLabel ? `当前：${snapshot.configuration.modelLabel}` : "沿用当前模型"}</option>
              {sendModels.data?.models.map((model) => (
                <option key={model.id} value={model.id}>{model.label}</option>
              ))}
            </select>
          </label>

          <span className="sp" />

          {running && snapshot?.stopAvailable !== false && (
            <button
              type="button"
              className="m2-stop"
              aria-label="停止当前回复"
              onClick={() => void act("stop")}
              disabled={!!busy || unknown || detail.isError}
            >
              <i aria-hidden="true" />
            </button>
          )}

          <button
            className={`ag-send m2-send ${willQueue && canQueue ? "is-queue" : ""}`}
            type="submit"
            disabled={!canSend}
          >
            {busy === "send" ? (
              <span>提交中</span>
            ) : willQueue && canQueue ? (
              <>
                <ArrowUp size={16} aria-hidden="true" />
                <span>{running && injectOnSend ? "直接发" : "排队"}</span>
              </>
            ) : (
              <>
                <ArrowUp size={18} aria-hidden="true" />
                <span className="sr-only">发送</span>
              </>
            )}
          </button>
        </div>
      </form>

      <BottomSheet open={menuOpen} onClose={() => setMenuOpen(false)} title={conversation?.title || "反重力会话"} subtitle={subtitle}>
        <div className="m2-menu">
          <button
            type="button"
            className="m2-menu-item"
            disabled={detail.isFetching}
            onClick={() => {
              setMenuOpen(false);
              void detail.refetch({ cancelRefetch: false });
            }}
          >
            <span className="m2-menu-ic"><RefreshCw size={18} /></span>
            <span><strong>刷新当前会话</strong><small>重新拉取最新步骤与状态</small></span>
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
            <span><strong>上下文与额度</strong><small>{contextPercent !== null ? `上下文占用 ${contextPercent.toFixed(1)}%` : "查看调用量与模型额度"}</small></span>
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
            <span><strong>新建反重力会话</strong><small>沿用当前工作区配置开始新任务</small></span>
            <ChevronRight size={17} />
          </button>
          {officialUrl && (
            <a className="m2-menu-item" href={officialUrl} target="_blank" rel="noreferrer" onClick={() => setMenuOpen(false)}>
              <span className="m2-menu-ic"><ExternalLink size={18} /></span>
              <span><strong>打开官方云端控制台</strong><small>在浏览器中查看云端台</small></span>
              <ChevronRight size={17} />
            </a>
          )}
        </div>
      </BottomSheet>

      <UsageSheet open={usageOpen} onClose={() => setUsageOpen(false)} query={usageQuery} />
    </div>
  );
}

function ProcessGroupView({
  conversationId,
  storageId,
  steps,
  active,
  onExplore,
}: {
  conversationId: string;
  storageId: string;
  steps: Step[];
  active: boolean;
  onExplore: () => void;
}) {
  const [open, setOpen] = useSaved(`fold.${storageId}`, false);
  const summary = summarizeProcessGroup(steps);
  const activeChecklistTitle = summary.checklist.find((item) => item.status === "in_progress")?.title ?? null;
  const title = summary.focus ?? activeChecklistTitle ?? `思考与操作 · ${summary.visibleStepCount} 步`;
  const subtitle = summary.focus || activeChecklistTitle ? `${summary.visibleStepCount} 步` : undefined;
  const preview = processPreview(steps, 3).map((item, idx, arr) => ({
    ...item,
    active: active && idx === arr.length - 1,
  }));
  return (
    <ProcessRail
      title={title}
      subtitle={subtitle}
      checklist={summary.checklist}
      nodes={preview}
      open={open}
      onToggle={() => {
        onExplore();
        setOpen((current) => !current);
      }}
    >
      {summary.detailSteps.map((step) => (
        <StepView key={step.index} conversationId={conversationId} step={step} onExplore={onExplore} />
      ))}
    </ProcessRail>
  );
}

function NewConversation({
  conversations,
  preferredId,
  projectName,
  onClose,
  onCreated,
}: {
  conversations: Conversation[];
  preferredId: string;
  projectName?: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [source, setSource] = useSaved("new-source", "");
  const [chosenSource, setChosenSource] = useState(preferredId || source);
  const [text, setText] = useSaved("new-text", "");
  const [files, setFiles] = useState<PendingUploadFile[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [modelId, setModelId] = useSaved("new-model", "");
  const [workspaceChoice, setWorkspaceChoice] = useSaved(`new-workspace.${projectName ? "project." : ""}${preferredId || "global"}`, "");
  const [customWorkspace, setCustomWorkspace] = useSaved(`new-workspace-custom.${preferredId || "global"}`, "");
  const workspaces = useQuery({
    queryKey: ["antigravity-workspaces"],
    queryFn: () => request<{ workspaces: { path: string; name: string }[] }>("/antigravity/workspaces"),
    retry: false,
    refetchOnMount: "always",
    refetchInterval: 4_000,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unknown, setUnknown] = useSaved("new-uncertain", false);
  const sourceId = conversations.some((item) => item.id === chosenSource) ? chosenSource : conversations[0]?.id || "";
  const configuration = useQuery({
    queryKey: ["antigravity-configuration", sourceId],
    queryFn: () => request<StepPage>(`${base}/${encodeURIComponent(sourceId)}/steps?limit=1`),
    enabled: !!sourceId,
    retry: false,
    refetchInterval: 4_000,
  });
  const models = useQuery({
    queryKey: ["antigravity-models"],
    queryFn: () => request<{ models: { id: string; label: string }[] }>("/antigravity/models"),
    retry: false,
  });

  useEffect(() => {
    if (sourceId && sourceId !== chosenSource) setChosenSource(sourceId);
  }, [sourceId, chosenSource]);
  useEffect(() => {
    const list = models.data?.models;
    if (modelId && list?.length && !list.some((model) => model.id === modelId)) setModelId("");
  }, [modelId, models.data]);
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [busy, onClose]);

  const selected = configuration.data?.configuration;
  const workspaceOptions = [
    ...new Set([
      ...(projectName ? [] : workspaces.data?.workspaces.map((item) => item.path) ?? []),
      ...(selected?.workspaces ?? []),
      ...(!projectName && workspaceChoice && workspaceChoice !== "__custom" ? [workspaceChoice] : []),
    ]),
  ];
  const isCustom = !projectName && workspaceChoice === "__custom";
  const workspacePath = isCustom
    ? customWorkspace.trim()
    : (workspaceOptions.includes(workspaceChoice) ? workspaceChoice : selected?.workspaces?.[0]) || workspaceOptions[0] || "";
  const chosenModelLabel = modelId
    ? (models.data?.models.find((m) => m.id === modelId)?.label ?? modelId)
    : (selected?.modelLabel ? `沿用 ${selected.modelLabel}` : "沿用原会话模型");
  const canCreate = !busy && !unknown && (!!text.trim() || files.length > 0) && !!workspacePath && configuration.data?.createAvailable === true;

  return (
    <div className="m2-new-screen">
      <form
        className="ag-dialog"
        style={{ display: "contents" }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ag-new-title"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!canCreate) return;
          setBusy(true);
          setError("");
          let uploading = false;
          try {
            const uploaded: Array<{ artifactId: string; kind: "image" | "file" }> = [];
            if (files.length > 0) {
              uploading = true;
              for (const item of files) {
                if (item.file.size > MAX_ATTACHMENT_BYTES) throw new Error(`${item.file.name} 超过 25 MB 上限`);
                const artifact = await gatewayApi.upload(item.file, item.uploadId);
                uploaded.push({ artifactId: artifact.id, kind: item.file.type.startsWith("image/") ? "image" : "file" });
              }
              uploading = false;
            }
            const result = await request<{ id: string; initialAccepted?: boolean }>(base, {
              method: "POST",
              body: JSON.stringify({
                commandId: commandId(),
                sourceId,
                text: text.trim(),
                workspacePaths: [workspacePath],
                ...(modelId ? { modelId } : {}),
                ...(uploaded.length > 0 ? { attachments: uploaded } : {}),
              }),
            });
            if (result.initialAccepted === false) {
              try { localStorage.setItem(`fangcun.antigravity.draft.${result.id}`, JSON.stringify(text)); } catch { /* ignore */ }
            }
            if (result.initialAccepted !== false || readSaved(`draft.${result.id}`, "") === text) {
              setText("");
              setFiles([]);
            }
            onCreated(result.id);
          } catch (failure) {
            setError(errorText(failure));
            if (!uploading && uncertainResult(failure)) setUnknown(true);
          } finally {
            setBusy(false);
          }
        }}
      >
        <header className="m2-new-top">
          <button type="button" className="m2-ib" aria-label="关闭新建会话" disabled={busy} onClick={onClose}>
            <X size={20} />
          </button>
          <span id="ag-new-title">{projectName ? `在 ${projectName} 中新建` : "新会话"}</span>
          <span style={{ width: 44 }} />
        </header>

        <div className="m2-new-body">
          <h2 className="m2-ng only-midnight m2-grad-text">新任务，<br />交给电脑去跑。</h2>
          <h2 className="m2-ng only-claude">今天想让反重力<br />做点什么？</h2>
          <h2 className="m2-ng only-gemini m2-grad-text">从哪里开始？</h2>
          <p className="m2-ng-s">新会话会在所选工作区中开始；不带入旧会话的消息历史。</p>

          <div className="m2-new-box">
            <textarea
              aria-label="新会话第一条消息"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="你想让反重力做什么？"
              rows={5}
              disabled={busy}
            />
            <div className="m2-composer-row">
              <input
                ref={fileInput}
                type="file"
                hidden
                multiple
                onChange={(event) => {
                  const selectedFiles = Array.from(event.target.files ?? []);
                  if (selectedFiles.length > 0) {
                    setError("");
                    setFiles((current) =>
                      [...current, ...selectedFiles.map((file) => ({ file, uploadId: commandId() }))].slice(0, MAX_ATTACHMENTS),
                    );
                  }
                  event.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                className="m2-cp-plus"
                aria-label="添加图片或文件"
                disabled={busy || files.length >= MAX_ATTACHMENTS}
                onClick={() => fileInput.current?.click()}
              >
                <Paperclip size={18} />
              </button>

              <label className="m2-model-chip">
                <span>{chosenModelLabel}</span>
                <ChevronDown size={14} aria-hidden="true" />
                <select
                  aria-label="新会话模型"
                  value={modelId}
                  onChange={(event) => setModelId(event.target.value)}
                  disabled={busy || models.isError || selected?.modelSelectionAvailable === false}
                >
                  <option value="">{selected?.modelLabel ? `沿用 ${selected.modelLabel}` : "沿用原会话模型"}</option>
                  {models.data?.models.map((model) => (
                    <option key={model.id} value={model.id}>{model.label}</option>
                  ))}
                </select>
              </label>

              <span className="sp" />

              <button className="ag-send m2-send" type="submit" disabled={!canCreate} aria-label="创建并发送">
                {busy ? (
                  <span>正在创建…</span>
                ) : (
                  <>
                    <ArrowUp size={18} aria-hidden="true" />
                    <span className="sr-only">创建并发送</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {files.length > 0 && (
            <div className="attachment-strip" style={{ paddingInline: 16 }} aria-label="待发送附件">
              {files.map((item, index) => (
                <AgAttachmentPreview
                  key={item.uploadId}
                  file={item.file}
                  disabled={busy}
                  onRemove={() => setFiles((current) => current.filter((_, itemIndex) => itemIndex !== index))}
                />
              ))}
            </div>
          )}

          {models.isError && <p className="m2-banner">模型列表暂不可用，可沿用原会话模型。</p>}
          {configuration.isPending && <p className="m2-banner" role="status">正在读取工作区和模型…</p>}
          {configuration.isError && (
            <div className="m2-banner is-error" role="alert">
              <span>{errorText(configuration.error)}</span>
              <button type="button" onClick={() => void configuration.refetch()}>重试</button>
            </div>
          )}
          {configuration.data?.createAvailable === false && (
            <p className="m2-banner is-error" role="alert">
              {configuration.data.createUnavailableReason || "这个会话暂时不能作为新建来源，请选择其他会话。"}
            </p>
          )}
          {error && <p className="m2-banner is-error" role="alert">{error}</p>}
          {unknown && (
            <div className="m2-banner is-error" role="alert">
              <span>创建结果未确认，请先检查会话列表。</span>
              <button type="button" onClick={() => setUnknown(false)}>已核对</button>
            </div>
          )}

          <div className="m2-ws-head">
            <span>工作区</span>
            <small>{files.length > 0 ? `已选 ${files.length}/${MAX_ATTACHMENTS} 个` : "最多 10 个附件 · 每个 25 MB"}</small>
          </div>
          {!projectName && workspaces.isError && (
            <div className="m2-banner">
              <span>工作区列表暂不可用，仍可选择“其他文件夹”填写路径。</span>
              <button type="button" onClick={() => void workspaces.refetch()}>重试</button>
            </div>
          )}
          <div className="m2-ws-row" role="radiogroup" aria-label="新会话工作区">
            {workspaceOptions.map((ws) => {
              const checked = !isCustom && workspacePath === ws;
              const name = ws.split(/[\\/]/u).filter(Boolean).at(-1) || ws;
              return (
                <label className={`m2-wsc ${checked ? "is-on" : ""}`} key={ws}>
                  <input
                    type="radio"
                    name="ag-workspace"
                    value={ws}
                    checked={checked}
                    disabled={busy}
                    onChange={() => {
                      setWorkspaceChoice(ws);
                      setError("");
                    }}
                  />
                  {checked && (
                    <span className="m2-wsc-ck" aria-hidden="true"><Check size={13} /></span>
                  )}
                  <span className="m2-wsc-ic" aria-hidden="true"><Folder size={18} /></span>
                  <strong>{name}</strong>
                  <small>{ws}</small>
                </label>
              );
            })}
            {!projectName && (
              <label className={`m2-wsc ${isCustom ? "is-on" : ""}`}>
                <input
                  type="radio"
                  name="ag-workspace"
                  value="__custom"
                  checked={isCustom}
                  disabled={busy}
                  onChange={() => {
                    setWorkspaceChoice("__custom");
                    setError("");
                  }}
                />
                {isCustom && (
                  <span className="m2-wsc-ck" aria-hidden="true"><Check size={13} /></span>
                )}
                <span className="m2-wsc-ic" aria-hidden="true"><Plus size={18} /></span>
                <strong>其他文件夹…</strong>
                <small>填写电脑上的路径</small>
              </label>
            )}
          </div>

          {isCustom && (
            <label className="m2-custom-ws">
              <span>电脑上的文件夹路径</span>
              <input
                aria-label="工作区文件夹路径"
                placeholder="例如 G:\项目\新项目"
                value={customWorkspace}
                onChange={(event) => {
                  setCustomWorkspace(event.target.value);
                  setError("");
                }}
                disabled={busy}
              />
            </label>
          )}

          <details className="m2-more-details">
            <summary>
              <span>更多设置 · 其他设置沿用</span>
              <ChevronRight size={17} aria-hidden="true" />
            </summary>
            <label>
              基础设置来源
              <select
                aria-label="基础设置来源"
                value={sourceId}
                onChange={(event) => {
                  setSource(event.target.value);
                  setChosenSource(event.target.value);
                  setModelId("");
                  setError("");
                }}
                disabled={busy}
              >
                {conversations.map((item) => (
                  <option value={item.id} key={item.id}>{item.title || "未命名会话"}</option>
                ))}
              </select>
            </label>
          </details>
        </div>
      </form>
    </div>
  );
}

function Fold({ storageId, label, children, onExplore }: { storageId: string; label: string; children: ReactNode; onExplore: () => void }) {
  const [open, setOpen] = useSaved(`fold.${storageId}`, false);
  return (
    <details
      className="m2-subfold"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next !== open) setOpen(next);
      }}
    >
      <summary aria-expanded={open} onClick={onExplore}>
        {label === "思考" ? (open ? "收起思考" : "展开思考") : label}
      </summary>
      <div className="m2-subfold-body">{children}</div>
    </details>
  );
}

function MessageCopy({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  return (
    <button
      type="button"
      className="m2-copy-btn"
      aria-label="复制消息"
      onClick={() =>
        void copyText(text)
          .then(() => {
            setCopied(true);
            setError(false);
            setTimeout(() => setCopied(false), 2000);
          })
          .catch(() => setError(true))
      }
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      <span>{error ? "复制失败" : copied ? "已复制" : "复制"}</span>
    </button>
  );
}

function attachmentCardLabel(fileName: string) {
  if (/\.(?:mp4|webm|mov|m4v|mkv|ogv)$/i.test(fileName)) return "播放视频";
  if (/\.(?:mp3|wav|m4a|flac|ogg|aac|opus)$/i.test(fileName)) return "播放音频";
  return "打开文档";
}

function StepView({ conversationId, step, onExplore }: { conversationId: string; step: Step; onExplore: () => void }) {
  const messages = step.messages ?? [];
  const inlineMedia = step.inlineMedia && step.inlineMedia.items.length > 0 ? step.inlineMedia : null;
  const inlineMediaUrls = new Set(inlineMedia?.items.map((item) => item.url) ?? []);
  const attachments = (step.attachments ?? []).filter(
    (file) =>
      !inlineMediaUrls.has(file.url)
      && !messages.some((message) => message.text.includes(file.url) || (!!file.previewUrl && message.text.includes(file.previewUrl))),
  );
  const returnTo = `/antigravity/${conversationId}`;
  return (
    <>
      {messages.length === 0 && !inlineMedia && step.label && (
        <Fold storageId={`${conversationId}.${step.index}.tool`} label={step.label} onExplore={onExplore}>
          {step.detail ? <pre>{step.detail}</pre> : <p>操作已记录。</p>}
          {step.subagentId && (
            <Link className="m2-subagent-link" to={`/antigravity/${encodeURIComponent(step.subagentId)}`}>
              打开子代理会话 →
            </Link>
          )}
        </Fold>
      )}
      {inlineMedia && <InlineMediaCard media={inlineMedia} returnTo={returnTo} />}
      {messages.map((message, index) => {
        if (message.role === "tool" || message.role === "reasoning") {
          const duration = message.role === "reasoning" ? formatThinkingDuration(step.thinkingDurationSec) : "";
          const snippet = message.role === "reasoning" ? cleanPreviewLine(message.text, 26) : "";
          const foldLabel = message.role === "reasoning"
            ? [duration ? `思考 ${duration}` : "思考", snippet].filter(Boolean).join(" · ")
            : (step.label || "操作记录");
          return (
            <Fold
              key={`${message.role}-${index}`}
              storageId={`${conversationId}.${step.index}.${message.role}.${index}`}
              label={foldLabel}
              onExplore={onExplore}
            >
              <ConversationMarkdown text={message.text} conversationId={conversationId} />
            </Fold>
          );
        }
        return message.role === "user" ? (
          <article className="m2-msg-user" key={`user-${index}`}>
            <header>
              <span>你</span>
              <MessageCopy text={message.text} />
            </header>
            <ConversationMarkdown text={message.text} conversationId={conversationId} />
          </article>
        ) : (
          <article className="m2-msg-assistant" key={`assistant-${index}`}>
            <header>
              <span>
                <BrandMark />
                <span>反重力</span>
              </span>
              <MessageCopy text={message.text} />
            </header>
            <div className="m2-msg-body">
              <ConversationMarkdown text={message.text} conversationId={conversationId} />
            </div>
          </article>
        );
      })}
      {attachments.length > 0 && (
        <div className="m2-attachments">
          {attachments.map((file) =>
            file.kind === "image" ? (
              <ConversationImage key={file.url} src={file.url} name={file.displayName} conversationId={conversationId} />
            ) : isVideoAttachment(file.displayName, file.mimeType) ? (
              <InlineMediaCard
                key={file.url}
                media={attachmentToInlineMedia({
                  id: file.id,
                  url: file.url,
                  displayName: file.displayName,
                  mimeType: file.mimeType,
                  sizeBytes: file.sizeBytes,
                })}
                returnTo={returnTo}
              />
            ) : isAudioAttachment(file.displayName, file.mimeType) ? (
              <AudioMessageCard key={file.url} src={file.url} name={file.displayName} downloadHref={file.url} />
            ) : (
              <Link
                className="m2-file-card"
                key={file.url}
                to={filePreviewHref(file.previewUrl ?? file.url, file.displayName) ?? file.url}
                state={{ returnTo }}
              >
                <span className="m2-file-ic" aria-hidden="true"><FileText size={18} /></span>
                <span>
                  <strong>{file.displayName}</strong>
                  <small>{attachmentCardLabel(file.displayName)}</small>
                </span>
              </Link>
            ),
          )}
        </div>
      )}
    </>
  );
}

function ConversationMarkdown({ text, conversationId }: { text: string; conversationId: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children }) => {
          const isSwarmLink = typeof href === "string" && (/^sidecar:\/\/swarm\b/iu.test(href.trim()) || href.trim() === "#swarm-board");
          if (isSwarmLink) {
            return (
              <Link
                className="swarm-entry-card"
                to={`/antigravity/${conversationId}/swarm`}
                state={{ returnTo: `/antigravity/${conversationId}` }}
              >
                <span className="swarm-entry-ic" aria-hidden="true"><Users size={18} /></span>
                <span className="swarm-entry-copy">
                  <strong>跨模型集群讨论板</strong>
                  <small>查看实时交锋记录、成员分工与独立思考会话</small>
                </span>
                <ChevronRight size={18} className="swarm-entry-arrow" aria-hidden="true" />
              </Link>
            );
          }
          const preview = filePreviewHref(href, typeof children === "string" ? children : "文件");
          return preview ? (
            <Link to={preview} state={{ returnTo: `/antigravity/${conversationId}` }}>{children}</Link>
          ) : (
            <a href={href} rel="noreferrer">{children}</a>
          );
        },
        img: ({ src, alt }) => {
          if (typeof src !== "string") return null;
          const fileName = (() => {
            try { return new URL(src, window.location.origin).searchParams.get("filename") || alt || "视频"; }
            catch { return alt || "视频"; }
          })();
          if (isVideoAttachment(fileName)) {
            return <InlineMediaCard media={attachmentToInlineMedia({ url: src, displayName: fileName })} returnTo={`/antigravity/${conversationId}`} />;
          }
          return <ConversationImage src={src} name={alt || "图片"} conversationId={conversationId} />;
        },
      }}
    >
      {normalizeAntigravityMarkdown(text)}
    </ReactMarkdown>
  );
}

function ConversationImage({ src, name, conversationId }: { src: string; name: string; conversationId: string }) {
  const [failed, setFailed] = useState(false);
  const preview = filePreviewHref(src, name);
  const content = failed ? (
    <span className="ag-image-error">{name}：图片暂时无法读取，点击重试预览</span>
  ) : (
    <img src={src} alt={name} loading="lazy" onError={() => setFailed(true)} />
  );
  return preview ? (
    <Link className="m2-image-link" to={preview} state={{ returnTo: `/antigravity/${conversationId}` }}>
      {content}
      <span className="m2-image-caption">{name}</span>
    </Link>
  ) : (
    <span className="m2-image-link">{content}</span>
  );
}

function optionLetter(index: number): string {
  return String.fromCharCode(65 + (index % 26));
}

function DecisionCard({
  pending,
  path,
  officialUrl,
  onDone,
}: {
  pending: Pending;
  path: string;
  officialUrl?: string | null;
  onDone: () => void;
}) {
  type Answer = { selectedOptionIds: string[]; writeInResponse: string; skipped: boolean };
  const [answers, setAnswers] = useSaved<Record<number, Answer>>(`answers.${pending.trajectoryId}.${pending.index}`, {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useSaved(`answer-uncertain.${pending.trajectoryId}.${pending.index}`, false);
  const dismissKey = `m2.ask.dismissed.${pending.trajectoryId ?? "none"}:${pending.index}`;
  const [open, setOpen] = useState(() => {
    if (pending.kind !== "askQuestion" || !pending.trajectoryId) return false;
    try {
      return sessionStorage.getItem(dismissKey) !== "1";
    } catch {
      return true;
    }
  });

  const handleClose = () => {
    if (busy) return;
    try { sessionStorage.setItem(dismissKey, "1"); } catch { /* ignore */ }
    setOpen(false);
  };

  const answer = (index: number) => answers[index] ?? { selectedOptionIds: [], writeInResponse: "", skipped: false };

  if (pending.kind !== "askQuestion" || !pending.trajectoryId) {
    return <p className="m2-banner is-warn">请在电脑端处理这个请求。</p>;
  }

  const submitDisabled =
    busy ||
    uncertain ||
    pending.questions.some((_, index) => !answer(index).selectedOptionIds.length && !answer(index).writeInResponse.trim());

  return (
    <>
      <button type="button" className="m2-ask-trigger" onClick={() => setOpen(true)}>
        <span>
          <span className="m2-wdot" aria-hidden="true" />
          <span>反重力需要你决定 · 点此回答</span>
        </span>
        <em>去回复</em>
      </button>

      <BottomSheet open={open} onClose={handleClose} busy={busy} ariaLabel="反重力需要你回复">
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy || uncertain) return;
            setBusy(true);
            setError("");
            try {
              await request(`${path}/interaction`, {
                method: "POST",
                body: JSON.stringify({
                  commandId: commandId(),
                  trajectoryId: pending.trajectoryId,
                  stepIndex: pending.index,
                  kind: "askQuestion",
                  responses: pending.questions.map((_, index) => answer(index)),
                }),
              });
              setOpen(false);
              onDone();
            } catch (failure) {
              setError(errorText(failure));
              if (uncertainResult(failure)) setUncertain(true);
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="m2-ask-k">
            <span className="m2-wdot" aria-hidden="true" />
            <span>反重力需要你决定</span>
          </div>

          {pending.questions.map((question, index) => (
            <fieldset className="m2-ask-fieldset" key={index} disabled={busy}>
              <legend className="m2-ask-q">{question.question}</legend>
              {question.options?.map((option, optIdx) => {
                const checked = answer(index).selectedOptionIds.includes(option.id);
                return (
                  <label
                    key={option.id}
                    className={`m2-option ${checked ? "is-on" : ""} ${question.isMultiSelect ? "is-multi" : ""}`}
                  >
                    <input
                      type={question.isMultiSelect ? "checkbox" : "radio"}
                      name={`question-${pending.index}-${index}`}
                      checked={checked}
                      onChange={(event) =>
                        setAnswers({
                          ...answers,
                          [index]: {
                            ...answer(index),
                            selectedOptionIds: question.isMultiSelect
                              ? event.target.checked
                                ? [...answer(index).selectedOptionIds, option.id]
                                : answer(index).selectedOptionIds.filter((optId) => optId !== option.id)
                              : [option.id],
                          },
                        })
                      }
                    />
                    <span className="m2-option-key" aria-hidden="true">{optionLetter(optIdx)}</span>
                    <span className="m2-option-copy"><strong>{option.text}</strong></span>
                  </label>
                );
              })}
              {!question.selectionOnly && (
                <textarea
                  className="m2-wi"
                  aria-label={`补充回答：${question.question}`}
                  placeholder="补充说明（可选）"
                  value={answer(index).writeInResponse}
                  onChange={(event) =>
                    setAnswers({ ...answers, [index]: { ...answer(index), writeInResponse: event.target.value } })
                  }
                />
              )}
            </fieldset>
          ))}

          {error && (
            <p className="m2-banner is-error" role="alert" style={{ margin: "0 0 10px" }}>
              <span>
                {error}
                {officialUrl ? (
                  <>
                    {" "}
                    <a href={officialUrl} target="_blank" rel="noreferrer" style={{ color: "inherit" }}>
                      前往云端台点选
                    </a>
                  </>
                ) : null}
              </span>
            </p>
          )}
          {uncertain && <p className="m2-banner is-warn" style={{ margin: "0 0 10px" }}>结果尚未确认，请在电脑端核对。</p>}

          <button className="m2-go" type="submit" disabled={submitDisabled}>
            {busy ? "提交中…" : "提交回复"}
          </button>
        </form>
      </BottomSheet>
    </>
  );
}
