import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Layers,
  MessageSquareText,
  RefreshCw,
  Sparkles,
  Target,
  Users,
} from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { request } from "./lib/api";
import { copyText } from "./lib/clipboard";
import { filePreviewHref } from "./lib/file-preview";
import { normalizeAntigravityMarkdown } from "./lib/antigravity-markdown";

interface SwarmMember {
  name: string;
  conversationId: string | null;
  role: "coordinator" | "worker";
  model: string | null;
  modelLabel: string | null;
  phase: string;
  desiredState: string;
  workspaceMode: string;
  killed: boolean;
  lastReadSeq: number;
  task: string | null;
}

interface SwarmPlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

interface SwarmPlan {
  goal: { title: string; line: string } | null;
  tasks: Record<string, string>;
  threads: SwarmPlanThread[];
}

interface SwarmBoardPost {
  seq: number;
  agent: string;
  text: string;
  time: string | null;
  kind: string | null;
  mentions: string[];
}

interface SwarmSnapshot {
  available: boolean;
  swarmId: string;
  title: string | null;
  createdAt: string | null;
  active: boolean;
  members: SwarmMember[];
  plan: SwarmPlan | null;
  posts: SwarmBoardPost[];
}

function memberTone(name: string, role?: string, model?: string | null): "coord" | "claude" | "gemini" | "worker" {
  if (role === "coordinator" || name === "coordinator") return "coord";
  const lower = `${name} ${model ?? ""}`.toLowerCase();
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet")) return "claude";
  if (lower.includes("gemini") || lower.includes("carbon") || lower.includes("neon")) return "gemini";
  return "worker";
}

function memberPhaseLabel(member: SwarmMember): { text: string; tone: "running" | "waiting" | "done" } {
  if (member.killed) return { text: "已结束", tone: "done" };
  const p = member.phase.toUpperCase();
  if (p === "RUNNING" || p === "WORKING") return { text: "讨论中", tone: "running" };
  if (p === "WAITING" || p === "IDLE") return { text: "待命", tone: "waiting" };
  return { text: member.phase, tone: "waiting" };
}

function shortTime(raw: string | null): string {
  if (!raw) return "";
  const m = /\b(\d{2}:\d{2})(?::\d{2})?/u.exec(raw);
  return m ? m[1]! : raw;
}

export default function SwarmBoardPage() {
  const { conversationId = "" } = useParams<{ conversationId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [data, setData] = useState<SwarmSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"board" | "overview">("board");
  const [agentFilter, setAgentFilter] = useState<string | null>(null);
  const [expandedBriefs, setExpandedBriefs] = useState<Record<number, boolean>>({});
  const [copiedSeq, setCopiedSeq] = useState<number | null>(null);

  const loadSwarm = useCallback(async (manual = false) => {
    if (!conversationId) return;
    if (manual) setRefreshing(true);
    try {
      const snapshot = await request<SwarmSnapshot>(
        `/antigravity/conversations/${encodeURIComponent(conversationId)}/swarm`,
      );
      setData(snapshot);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法读取集群讨论板");
    } finally {
      setLoading(false);
      if (manual) setRefreshing(false);
    }
  }, [conversationId]);

  useEffect(() => {
    setLoading(true);
    void loadSwarm(false);
  }, [loadSwarm]);

  // Poll every 4s while active, 12s while idle so live discussions update automatically.
  useEffect(() => {
    if (!conversationId) return;
    const interval = data?.active ? 4_000 : 12_000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void loadSwarm(false);
      }
    }, interval);
    return () => window.clearInterval(timer);
  }, [conversationId, data?.active, loadSwarm]);

  const memberMap = useMemo(() => {
    const map = new Map<string, SwarmMember>();
    for (const m of data?.members ?? []) map.set(m.name, m);
    return map;
  }, [data?.members]);

  const visiblePosts = useMemo(() => {
    const posts = data?.posts ?? [];
    if (!agentFilter) return posts;
    return posts.filter((p) => p.agent === agentFilter);
  }, [data?.posts, agentFilter]);

  const goBack = () => {
    const returnTo = (location.state as { returnTo?: unknown } | null)?.returnTo;
    if (typeof returnTo === "string" && returnTo.startsWith("/antigravity") && Number(window.history.state?.idx) > 0) {
      navigate(-1);
    } else if (conversationId) {
      navigate(`/antigravity/${conversationId}`, { replace: true });
    } else {
      navigate("/antigravity", { replace: true });
    }
  };

  const handleCopy = async (post: SwarmBoardPost) => {
    try {
      await copyText(post.text);
      setCopiedSeq(post.seq);
      window.setTimeout(() => setCopiedSeq((prev) => (prev === post.seq ? null : prev)), 1800);
    } catch {
      // Ignore clipboard failure.
    }
  };

  const title = data?.title || data?.plan?.goal?.title || "跨模型集群讨论";
  const memberCount = data?.members.length ?? 0;
  const postCount = data?.posts.length ?? 0;

  return (
    <section className="swarm-page">
      {/* Top bar */}
      <header className="swarm-top">
        <button type="button" className="swarm-icon-btn" aria-label="返回会话" onClick={goBack}>
          <ArrowLeft size={20} />
        </button>

        <div className="swarm-top-meta">
          <strong>{title}</strong>
          <small>
            <span className={`swarm-dot${data?.active ? " is-live" : ""}`} aria-hidden="true" />
            {data?.active ? "讨论进行中" : "集群讨论板"}
            {memberCount > 0 ? ` · ${memberCount} 位成员` : ""}
            {postCount > 0 ? ` · ${postCount} 条发言` : ""}
          </small>
        </div>

        <button
          type="button"
          className={`swarm-icon-btn${refreshing ? " is-spinning" : ""}`}
          aria-label="刷新讨论板"
          onClick={() => void loadSwarm(true)}
        >
          <RefreshCw size={18} />
        </button>
      </header>

      {/* Segmented switcher */}
      <div className="swarm-tabs" role="tablist" aria-label="讨论板视图">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "board"}
          className={tab === "board" ? "is-active" : ""}
          onClick={() => setTab("board")}
        >
          <MessageSquareText size={15} />
          <span>讨论板</span>
          {postCount > 0 && <em className="tnum">{postCount}</em>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "overview"}
          className={tab === "overview" ? "is-active" : ""}
          onClick={() => setTab("overview")}
        >
          <Users size={15} />
          <span>总览与成员</span>
          {memberCount > 0 && <em className="tnum">{memberCount}</em>}
        </button>
      </div>

      {/* Scroll body */}
      <main className="swarm-body">
        {loading && !data ? (
          <div className="swarm-empty">
            <Sparkles size={22} />
            <p>正在读取跨模型讨论板…</p>
          </div>
        ) : error && !data ? (
          <div className="swarm-empty is-error">
            <p>{error}</p>
            <button type="button" className="swarm-action-btn" onClick={() => void loadSwarm(true)}>重试</button>
          </div>
        ) : !data?.available ? (
          <div className="swarm-empty">
            <Layers size={24} />
            <strong>该会话暂未记录集群讨论板</strong>
            <p>只有启动了反重力集群（Swarm / Loop）的会话才会生成实时讨论板。</p>
            <button type="button" className="swarm-action-btn" onClick={goBack}>返回会话</button>
          </div>
        ) : tab === "board" ? (
          <div className="swarm-feed-wrap">
            {/* Compact goal & member filter bar */}
            {(data.plan?.goal || data.members.length > 0) && (
              <div className="swarm-summary-card">
                {data.plan?.goal && (
                  <div className="swarm-goal-row">
                    <Target size={15} className="swarm-goal-ic" />
                    <div className="swarm-goal-copy">
                      <strong>{data.plan.goal.title}</strong>
                      {data.plan.goal.line && <p>{data.plan.goal.line}</p>}
                    </div>
                  </div>
                )}

                {data.members.length > 0 && (
                  <div className="swarm-roster-pills" role="group" aria-label="按成员筛选发言">
                    <button
                      type="button"
                      className={`swarm-member-pill${agentFilter === null ? " is-selected" : ""}`}
                      onClick={() => setAgentFilter(null)}
                    >
                      <span>全部</span>
                      <em className="tnum">{postCount}</em>
                    </button>
                    {data.members.map((m) => {
                      const tone = memberTone(m.name, m.role, m.model);
                      const phase = memberPhaseLabel(m);
                      const count = data.posts.filter((p) => p.agent === m.name).length;
                      return (
                        <button
                          key={m.name}
                          type="button"
                          className={`swarm-member-pill tone-${tone}${agentFilter === m.name ? " is-selected" : ""}`}
                          onClick={() => setAgentFilter((cur) => (cur === m.name ? null : m.name))}
                        >
                          <span className={`swarm-pill-dot is-${phase.tone}`} />
                          <span>{m.role === "coordinator" ? "主控" : m.name}</span>
                          {m.modelLabel && <small>{shortModel(m.modelLabel)}</small>}
                          <em className="tnum">{count}</em>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Posts timeline */}
            {visiblePosts.length === 0 ? (
              <div className="swarm-empty">
                <p>{agentFilter ? `${agentFilter} 暂时还没有发帖。` : "讨论板暂时还没有帖子，等待成员首轮发言…"}</p>
              </div>
            ) : (
              <ol className="swarm-posts">
                {visiblePosts.map((post, idx) => {
                  const member = memberMap.get(post.agent);
                  const tone = memberTone(post.agent, member?.role, member?.model);
                  const isLatest = idx === visiblePosts.length - 1;
                  const isLongBrief = (post.kind === "brief" || post.seq === 1) && post.text.length > 900 && !isLatest;
                  const collapsed = isLongBrief && !expandedBriefs[post.seq];
                  return (
                    <li key={post.seq} className={`swarm-post tone-${tone}`}>
                      <div className="swarm-post-head">
                        <div className="swarm-post-who">
                          <span className={`swarm-avatar tone-${tone}`} aria-hidden="true">
                            {member?.role === "coordinator" ? "主" : post.agent.slice(0, 1).toUpperCase()}
                          </span>
                          <div className="swarm-post-title">
                            <div className="swarm-post-name-row">
                              <strong>{member?.role === "coordinator" ? `主控 · ${post.agent}` : post.agent}</strong>
                              <span className="swarm-seq tnum">#{post.seq}</span>
                              {post.kind === "brief" && <span className="swarm-badge">派工 Brief</span>}
                            </div>
                            <div className="swarm-post-sub">
                              {member?.modelLabel && <span>{member.modelLabel}</span>}
                              {post.time && <span>{shortTime(post.time)}</span>}
                            </div>
                          </div>
                        </div>

                        <button
                          type="button"
                          className="swarm-copy-btn"
                          aria-label={`复制第 ${post.seq} 条讨论`}
                          onClick={() => void handleCopy(post)}
                        >
                          {copiedSeq === post.seq ? <Check size={14} /> : <Copy size={14} />}
                          <span>{copiedSeq === post.seq ? "已复制" : "复制"}</span>
                        </button>
                      </div>

                      {post.mentions.length > 0 && (
                        <div className="swarm-mentions">
                          {post.mentions.map((mention) => (
                            <span key={mention} className="swarm-mention-chip">@{mention}</span>
                          ))}
                        </div>
                      )}

                      <div className={`swarm-post-body message-copy${collapsed ? " is-collapsed" : ""}`}>
                        <ReactMarkdown
                          remarkPlugins={[remarkGfm]}
                          components={{
                            a: ({ href, children }) => {
                              const preview = filePreviewHref(href, typeof children === "string" ? children : "文件");
                              return preview ? (
                                <Link to={preview} state={{ returnTo: location.pathname }}>{children}</Link>
                              ) : (
                                <a href={href} rel="noreferrer">{children}</a>
                              );
                            },
                          }}
                        >
                          {normalizeAntigravityMarkdown(post.text)}
                        </ReactMarkdown>
                      </div>

                      {isLongBrief && (
                        <button
                          type="button"
                          className="swarm-expand-btn"
                          onClick={() => setExpandedBriefs((prev) => ({ ...prev, [post.seq]: !prev[post.seq] }))}
                        >
                          {collapsed ? (
                            <>
                              <ChevronDown size={15} />
                              <span>展开完整 Brief（约 {post.text.length} 字）</span>
                            </>
                          ) : (
                            <>
                              <ChevronUp size={15} />
                              <span>收起 Brief</span>
                            </>
                          )}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        ) : (
          <div className="swarm-overview-wrap">
            {data.plan?.goal && (
              <section className="swarm-card">
                <h2 className="swarm-card-title"><Target size={15} /> 讨论目标</h2>
                <strong className="swarm-goal-heading">{data.plan.goal.title}</strong>
                {data.plan.goal.line && <p className="swarm-card-desc">{data.plan.goal.line}</p>}
              </section>
            )}

            {data.plan && data.plan.threads.length > 0 && (
              <section className="swarm-card">
                <h2 className="swarm-card-title"><Layers size={15} /> 议题分组</h2>
                <div className="swarm-thread-list">
                  {data.plan.threads.map((thread) => (
                    <div key={thread.id} className="swarm-thread-item">
                      <strong>{thread.title}</strong>
                      {thread.goal && <p>{thread.goal}</p>}
                      {thread.tasks.length > 0 && (
                        <div className="swarm-mentions">
                          {thread.tasks.map((memberName) => (
                            <span key={memberName} className="swarm-mention-chip">{memberName}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="swarm-card">
              <h2 className="swarm-card-title"><Users size={15} /> 参与成员（{memberCount}）</h2>
              <div className="swarm-member-list">
                {data.members.map((m) => {
                  const tone = memberTone(m.name, m.role, m.model);
                  const phase = memberPhaseLabel(m);
                  const canOpenSubsession = Boolean(m.conversationId && m.conversationId !== conversationId);
                  return (
                    <div key={m.name} className={`swarm-member-card tone-${tone}`}>
                      <div className="swarm-member-head">
                        <span className={`swarm-avatar tone-${tone}`}>{m.role === "coordinator" ? "主" : m.name.slice(0, 1).toUpperCase()}</span>
                        <div className="swarm-member-info">
                          <div className="swarm-post-name-row">
                            <strong>{m.name}</strong>
                            <span className="swarm-badge">{m.role === "coordinator" ? "主控" : "协作成员"}</span>
                          </div>
                          <small>{m.modelLabel || m.model || "默认模型"}</small>
                        </div>
                        <span className={`swarm-status-chip is-${phase.tone}`}>{phase.text}</span>
                      </div>

                      {m.task && <p className="swarm-member-task">{m.task}</p>}

                      <div className="swarm-member-foot">
                        <span className="tnum">已读进度 #{m.lastReadSeq} / {postCount}</span>
                        {canOpenSubsession && (
                          <Link
                            className="swarm-subsession-link"
                            to={`/antigravity/${m.conversationId}`}
                            state={{ returnTo: location.pathname }}
                          >
                            查看独立思考会话 <ChevronRight size={14} />
                          </Link>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        )}
      </main>
    </section>
  );
}

function shortModel(label: string): string {
  return label
    .replace(/\s*\((?:High|Medium|Low|XHigh)\)\s*$/iu, "")
    .replace(/^Gemini 4\s+/iu, "")
    .replace(/^Claude\s+/iu, "");
}
