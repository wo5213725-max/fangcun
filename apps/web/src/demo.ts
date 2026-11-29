export interface DemoThread {
  id: string;
  title: string;
  preview: string;
  workspace: string;
  updated: string;
  state: "running" | "waiting" | "idle" | "done";
  unread?: boolean;
}

export const demoThreads: DemoThread[] = [
  {
    id: "demo",
    title: "整理素材校验工作流",
    preview: "正在检查文件清单和缺失资源…",
    workspace: "sample-studio",
    updated: "刚刚",
    state: "waiting",
    unread: true,
  },
  {
    id: "backend",
    title: "方寸手机远程后端",
    preview: "后端 MVP 已完成并通过全量审计。",
    workspace: "fangcun",
    updated: "18 分钟",
    state: "done",
  },
  {
    id: "storyboard",
    title: "示例项目 · 结构修订",
    preview: "已完成 110 个条目的连续性检查。",
    workspace: "sample-docs",
    updated: "昨天",
    state: "idle",
  },
  {
    id: "sync",
    title: "同步目录诊断",
    preview: "16,076 个文件已同步，当前无待处理项目。",
    workspace: "workspace-root",
    updated: "2 天",
    state: "done",
  },
];

export const demoTimeline = [
  {
    id: "m1",
    type: "user",
    text: "检查目前的素材整理脚本，找出还没有进入正式资源库的环境参考。不要重新生成图片。",
    time: "14:26",
    attachments: [
      {
        id: "demo-image",
        name: "环境参考图.png",
        mimeType: "image/svg+xml",
        sizeBytes: 248_000,
        kind: "image",
        url: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='900' height='560'%3E%3Cdefs%3E%3ClinearGradient id='g' x2='1' y2='1'%3E%3Cstop stop-color='%2317223f'/%3E%3Cstop offset='1' stop-color='%235868eb'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='900' height='560' fill='url(%23g)'/%3E%3Ccircle cx='690' cy='145' r='76' fill='%2370e1f5' opacity='.7'/%3E%3Cpath d='M0 420L210 250 390 390 570 210 900 470V560H0Z' fill='%23090e1d' opacity='.72'/%3E%3C/svg%3E",
      },
      {
        id: "demo-file",
        name: "素材缺口清单.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1_840_000,
        kind: "file",
        url: "data:text/plain;charset=utf-8,Demo%20document",
      },
    ],
  },
  {
    id: "m2",
    type: "assistant",
    turnId: "turn-demo-1",
    text: "我会先对照正式资源清单和当前项目目录，只做读取与核对。重点检查根配置、颜色变体和已经选中的稳定条目，避免把临时研究图误当成正式资源。",
    time: "14:27",
  },
  {
    id: "tool1",
    type: "tool",
    title: "扫描资源清单",
    detail: "读取 manifest.json · 14 个条目",
    state: "complete",
    time: "14:27",
  },
  {
    id: "tool2",
    type: "tool",
    title: "核对本地素材目录",
    detail: "发现 1 个缺失的环境根条目：室外工地区",
    state: "complete",
    time: "14:28",
  },
  {
    id: "m3",
    type: "assistant",
    turnId: "turn-demo-1",
    text: "核对完成。现有 14 个配置本身可用，但覆盖不完整：缺少“室外工地区”的独立根条目。它不应该被现有室内场景或颜色变体替代。\n\n我可以下一步只补这一项，并把相关依赖重新挂接；不会触发任何远程生成。",
    time: "14:28",
  },
] as const;

export const demoAntigravityProjects = [
  { id: "proj-studio", name: "SampleStudio" },
  { id: "proj-relay", name: "Fangcun" },
  { id: "proj-docs", name: "SampleDocs" },
] as const;

export const demoAntigravityConversations = [
  {
    id: "demo-ag-1",
    title: "提示词结构诊断与修订",
    status: "RUNNING",
    stepCount: 1204,
    updatedAt: "2026-11-28T05:42:00.000Z",
    waitingCount: 0,
    workspaces: ["C:\\Projects\\sample-studio"],
    project: { id: "proj-studio", name: "SampleStudio" },
  },
  {
    id: "demo-ag-2",
    title: "整理素材校验工作流",
    status: "IDLE",
    stepCount: 86,
    updatedAt: "2026-11-28T05:45:00.000Z",
    waitingCount: 1,
    workspaces: ["C:\\Projects\\sample-studio"],
    project: { id: "proj-studio", name: "SampleStudio" },
  },
  {
    id: "demo-ag-3",
    title: "文档架构 · 第三章修订",
    status: "RUNNING",
    stepCount: 412,
    updatedAt: "2026-11-28T05:30:00.000Z",
    waitingCount: 0,
    workspaces: ["C:\\Projects\\sample-docs"],
    project: { id: "proj-docs", name: "SampleDocs" },
  },
  {
    id: "demo-ag-4",
    title: "方寸手机远程后端",
    status: "IDLE",
    stepCount: 2310,
    updatedAt: "2026-11-28T03:08:00.000Z",
    waitingCount: 0,
    workspaces: ["C:\\Projects\\fangcun"],
    project: { id: "proj-relay", name: "Fangcun" },
  },
  {
    id: "demo-ag-5",
    title: "同步目录诊断",
    status: "IDLE",
    stepCount: 96,
    updatedAt: "2026-11-27T09:15:00.000Z",
    waitingCount: 0,
    workspaces: ["C:\\Projects"],
  },
  {
    id: "demo-ag-6",
    title: "示例设计稿 · 视觉台账",
    status: "IDLE",
    stepCount: 688,
    updatedAt: "2026-11-25T12:20:00.000Z",
    waitingCount: 0,
    workspaces: ["C:\\Projects\\sample-design"],
  },
];

export const demoDshWorkspaces = [
  {
    workspaceId: "demo-ws-1",
    path: "C:\\Projects\\sample-studio",
    title: "SampleStudio",
    sessionIds: ["demo-dsh-1", "demo-dsh-2", "demo-dsh-3"],
  },
  {
    workspaceId: "demo-ws-2",
    path: "C:\\Projects\\fangcun",
    title: "Fangcun",
    sessionIds: ["demo-dsh-4"],
  },
];

export const demoDshSessions = [
  {
    sessionId: "demo-dsh-1",
    updatedAt: Date.now() - 120_000,
    running: true,
    blank: false,
    cwd: "C:\\Projects\\sample-studio",
    agentPreset: "standard",
    projections: {
      values: {
        title: "第一阶段连续性复查",
        tokenUsage: { uncachedInputTokens: 48_200, outputTokens: 12_400, cacheReadTokens: 420_000, cacheWriteTokens: 0 },
        todos: [
          { content: "读取清单与资源对照表", status: "completed" as const },
          { content: "排查命名与引用偏差", status: "in_progress" as const },
          { content: "输出修订清单", status: "pending" as const },
        ],
      },
    },
  },
  {
    sessionId: "demo-dsh-2",
    updatedAt: Date.now() - 360_000,
    running: false,
    blank: false,
    cwd: "C:\\Projects\\sample-studio",
    agentPreset: "ptc",
    projections: {
      values: {
        title: "环境资源补录审批",
        userQuestions: { active: [{ id: "q1" }], settled: [] },
        tokenUsage: { uncachedInputTokens: 18_000, outputTokens: 6_200, cacheReadTokens: 110_000, cacheWriteTokens: 0 },
      },
    },
  },
  {
    sessionId: "demo-dsh-3",
    updatedAt: Date.now() - 3_600_000,
    running: false,
    blank: false,
    cwd: "C:\\Projects\\sample-studio",
    agentPreset: "standard",
    projections: { values: { title: "色板与视觉校准记录" } },
  },
  {
    sessionId: "demo-dsh-4",
    updatedAt: Date.now() - 86_400_000,
    running: false,
    blank: false,
    cwd: "C:\\Projects\\fangcun",
    agentPreset: "standard",
    projections: { values: { title: "手机端联调检查" } },
  },
];

export const demoDshEvents = [
  { seq: 1, event: { type: "turn/start", time: Date.now() - 60_000 } },
  {
    seq: 2,
    event: {
      type: "user/message",
      data: { message: { source: { kind: "user" }, content: [{ type: "text", text: "复查 12 个模块的依赖衔接，把有循环引用风险的列出来。" }] } },
    },
  },
  {
    seq: 3,
    event: {
      type: "assistant/message",
      data: {
        turn: 1,
        step: 0,
        message: {
          content: [
            { type: "reasoning", text: "先读取模块清单，核对 01-12 号入口的导入方向与边界。" },
            { type: "tool-call", id: "call-1", name: "read_manifest", arguments: '{"stage":1,"items":"1-12"}' },
          ],
        },
      },
    },
  },
  {
    seq: 4,
    event: {
      type: "tool/result",
      data: {
        turn: 1,
        step: 0,
        message: { content: [{ type: "tool-result", toolCallId: "call-1", content: [{ type: "text", text: "已读取 12 项，发现 S04→S05 反向依赖。" }] }] },
      },
    },
  },
  {
    seq: 5,
    event: {
      type: "assistant/message",
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            {
              type: "text",
              text: "已经过了一遍全部 12 项配置，大部分衔接顺畅，只有 **S04 → S05** 有一处反向依赖风险：\n\n- **S04**：直接引用了 S05 的输出类型\n- **S05**：回调中又读取了 S04 的初始化状态\n\n建议把共享契约抽到独立的 types 模块里，两侧单向依赖即可。",
            },
          ],
        },
      },
    },
  },
  { seq: 6, event: { type: "turn/end", time: Date.now() - 10_000 } },
];
