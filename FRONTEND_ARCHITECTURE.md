# Frontend architecture and interface specification

状态：MVP 已实现并完成本地响应式验收  
更新时间：2026-08-29

## 1. 首版范围

前端是一套同时适配手机和电脑浏览器的可安装 PWA，并由一个极薄的 Android WebView 外壳承载。它只连接同源 Gateway，不接触 Codex 登录凭据，不透传任意 app-server 方法，也不模拟 Windows 桌面或终端。

首版包含五条路径：

- `/pair`：输入一次性配对码和设备名。
- `/threads`：任务总览、搜索、运行/等待/归档筛选和新建任务。
- `/threads/:threadId`：消息时间线、运行状态、附件、发送、steer、interrupt，以及重命名、分支、归档/恢复和状态刷新。
- `/pending`：手机端完整待办页；电脑端同一数据以右侧栏/抽屉呈现。
- `/settings`：连接诊断、版本、退出设备。

项目选择、消息队列、任意工作区、Web Push 和语音暂不进入 1.1。Android 原生层只负责 HTTPS 地址、同源边界、系统返回与文件选择，不复制网页业务界面或状态。

## 2. 技术架构

- React + TypeScript + Vite。
- React Router 管理可刷新、可返回的页面路径。
- TanStack Query 只管理可由 Gateway 重新获取的服务器状态。
- 组件局部状态管理草稿、筛选、抽屉和 WebSocket 状态；CSRF、每任务草稿、主题和信息密度保存在当前设备的 localStorage，不引入第二套全局 store。
- Lucide 提供统一线性图标。
- `react-markdown` + GFM 渲染已完成文本；实时事件触发权威快照刷新，不在前端复制一套协议 patch reducer。
- Service Worker 只缓存应用壳和静态资源，明确绕过 `/api/`、WebSocket 和附件响应。
- Android 外壳使用平台 WebView；不注入 JavaScript bridge，只通过 `fangcun://settings/gateway` 让设置页请求原生地址面板。

前端不得直接引用 Codex 生成 schema。`src/lib/contracts.ts` 定义 Gateway v1 的稳定客户端类型；未知上游 item 通过容错 normalizer 转成有限的 UI 模型。

## 3. 数据与恢复

1. 启动先读取 `health`、thread list 和 pending。
2. HTTP snapshot 是权威状态；WebSocket 只负责及时刷新和临时 delta。
3. 事件序列只保存在当前页面内存，不跨 Gateway 重启持久化。
4. 遇到 `resync.required`、序列缺口或 WebSocket 异常关闭时，立即进入只读重连态，重新获取 health、列表、当前 thread 和 pending。
5. 每个写动作首次点击生成 UUID `commandId`。网络超时可用原 ID 重试；`COMMAND_OUTCOME_UNKNOWN` 必须刷新权威状态并让用户决定，绝不自动换 ID 重放。
6. 附件先逐个上传，取得 artifact ID 后再提交 turn。

本地只持久化 CSRF 令牌、每任务未发送草稿、主题和信息密度。完整历史、附件内容、主机绝对路径、设备 Cookie 和 WebSocket 游标不进入前端脚本可读的持久缓存；设备 Cookie 由浏览器以 `HttpOnly` 管理。

## 4. 页面与响应式布局

### 手机

- 底部固定三个顶级入口：任务、待办、设置；导航项始终显示文字。
- 任务首页先显示运行中/等我处理摘要，再提供搜索和最近/运行/等待/归档筛选。
- 会话列表和会话详情分别占满视口，通过浏览器返回手势切换。
- Composer 位于底部导航上方，并避开安全区域和软键盘。
- 任务操作和审批使用底部 sheet；不伪装成普通聊天气泡。
- 未回答的历史异步提问提供“回答问题”入口，按原始消息 ID 重新读取选项；已回答部分隐藏入口，普通待办仍只显示当前轮次。

### 电脑

- 左栏 304 px：品牌、连接状态、固定工作区、搜索和会话列表。
- 中栏自适应：thread 标题、消息时间线和 composer。
- 右栏 336 px：当前任务、待审批、近期工具活动。
- 小于 1100 px 时隐藏右栏；小于 760 px 时切换为手机导航模型。

## 5. 视觉系统

视觉方向是“安静的远程工作台”：暖灰背景、墨色正文、钴蓝主动作、琥珀等待、绿色完成、红色仅用于停止/失败/危险拒绝。避免霓虹渐变、终端绿字和大面积装饰。

- 字体：系统无衬线为正文；时间、状态和命令摘要使用等宽数字。
- 圆角：主卡片 18 px，输入与按钮 12–14 px，状态 pill 为全圆角。
- 触控：手机主要控件至少 48×48 CSS px；危险操作与批准操作不相邻。
- 动效：仅连接点、流式光标、抽屉和状态切换，时长 120–220 ms；遵守 `prefers-reduced-motion`。
- 深浅主题均使用相同语义 token，正文对比目标 4.5:1，焦点和控件边界目标 3:1。
- 所有状态同时提供图标、颜色和文字；流式 token 不进入 live region，完成、离线和待审批使用克制的 `status`/`alert` 通知。

## 6. 组件边界

- `AppShell`：响应式栏位、顶级导航、连接状态。
- `ThreadList`：查询、过滤、会话行和空态。
- `ThreadView`：标题、所有权、timeline、composer。
- `TimelineItem`：用户/助手文本、reasoning、命令、文件、工具和未知项。
- `Composer`：草稿、附件、发送/steer、中断。
- `ThreadActionSheet`：重命名、分支、复制 ID、刷新、归档/恢复。
- `PendingPanel`：命令、文件、权限、补充输入和 MCP 请求。
- `PairPage`：fragment/手工配对码、设备名、安全说明。
- `SettingsPage`：health、兼容性、设备状态和退出。

## 7. 关键界面规则

- 首屏必须同时回答：电脑是否在线、Codex 是否可写、当前 thread 在做什么、是否需要用户处理。
- 断线时保留当前可见历史和草稿，但禁用所有远端写按钮。
- 审批提交后显示“已提交，等待 Codex 确认”，不乐观显示“已执行”。
- 长命令输出折叠；消息正文保留选择和复制能力。
- 手机端不显示假的项目选择器或 queue 按钮，因为当前 Gateway 只支持固定工作区且没有 queue API。

## 8. 验收

- 已在 Chromium 以 360×800、390×844 手机视口和 1440×900 桌面视口检查；没有横向溢出，composer、停止和发送按钮没有被底部导航遮挡。
- iPhone Safari 与 Android Chrome 的真机安装、软键盘和安全区域仍需在公网 DDNS + HTTPS 阶段复验。
- 配对、列表、完整历史、上传、发送、中断、steer、pending resolve 和断线重建均连接真实 Gateway。
- Service Worker 离线缓存中不存在 `/api/` 响应、会话正文或附件。
- 键盘导航、焦点可见、状态 live region 和 44 px 主要触控目标通过检查。

## 9. 设计依据

- [Apple Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars?changes=_5)
- [Apple Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars?changes=la)
- [Apple Layout](https://developer.apple.com/design/human-interface-guidelines/layout?changes=lat_3__1_2)
- [WCAG 2.2 target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum)
- [WCAG status messages](https://www.w3.org/WAI/WCAG22/Understanding/status-messages)
- [MDN installable PWA](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)
- [OpenAI Codex app](https://openai.com/index/introducing-the-codex-app/)
- [Android edge-to-edge](https://developer.android.com/design/ui/mobile/guides/layout-and-content/edge-to-edge)
- [Android 48 dp touch targets](https://developer.android.com/develop/ui/compose/accessibility/api-defaults)
- [LobeHub mobile/PWA patterns](https://github.com/lobehub/lobe-chat)
- [Open WebUI responsive PWA](https://github.com/open-webui/open-webui)
- [Conduit native self-hosted mobile client](https://github.com/mehmetbaykar/conduit-openwebui)

## 10. Android 原生增强路线

1. **通知**：待办、任务完成、连接丢失；需要前台/后台生命周期和通知通道。
2. **系统分享入口**：把其他 App 的文字、图片和文件送入指定任务。
3. **语音输入**：调用 Android 系统识别器，不自建语音服务。
4. **生物识别锁**：保护已经配对的设备会话。
5. **桌面快捷方式**：新建任务、打开待办、继续上一个任务。

这些能力需要 Android 原生桥接，和当前网页 UI 解耦；按顺序实现，不先做完整原生重写。

## 9. 2026-11-15 资源访问与内置查看器更新（现行）

第 1—8 节保留早期 MVP 记录；其中只支持固定工作区、Android 无文档桥接及持久化边界的描述不代表当前实现。资源访问以本节和实际代码为准。

### 资源来源与读取

Codex 与反重力适配器只提取会话中明确的文件引用。主文件读取不再要求属于工作区，也不依赖逐会话目录例外；`thread-media-roots.json` 已退出启动配置和日常读取链路。配对设备认证保持不变。资源只通过已登记的会话 ID 与不透明资源 ID 读取，没有开放任意路径读取接口。

`ThreadMediaStore` 共用当前文件读取、错误分类及范围请求。SQLite 的 `media_references` 只保存引用元数据，不存档文件内容。重启后可恢复引用；文件修改后读取当前内容；文件移动或删除后返回 `SOURCE_FILE_MISSING`。Windows 拒绝读取和文件占用分别返回具体错误。查看器按状态隐藏已失效内容，源文件修改后由用户主动刷新，不自动替换正在阅读的画面。

### HTML 在线查看

在线 `/preview` 使用 parse5、PostCSS 和 Acorn 解析及改写依赖，图片、CSS、字体、模块脚本、明确的 JSON/文本请求通过独立资源地址按需加载。在线查看不进行 Base64 全量打包。原文件下载保持原始字节；便携打包仅保留为显式 `export=portable` 的独立路径。

HTML 在 `allow-scripts`、没有 `allow-same-origin` 的 iframe 中运行。子资源地址含绑定资源、类型和查看设备的临时签名；设备撤销及签名失效都会停止读取。数据请求 CSP 仅允许资源端点，不能调用 Relay 会话控制 API。公开 HTTPS 的静态资源可直接加载；不提供任意远程代理或本机 localhost 代理。

原生上传的 HTML 不自动取得电脑目录中的依赖。带 Windows 互联网来源标记的 HTML 同样不自动读取其他本地文件；此来源判断依赖已有标记，不能识别所有无标记的下载文件。普通本地创作页面的明确依赖不再按项目目录拦截。

支持静态资源字段、相对路径、绝对路径、file URL、srcset、CSS url/import、脚本中的静态 imports/fetch/new URL 及常见画廊对象/数组字面量。任意计算拼接路径、裸包导入、桌面插件、Node/Python 和开发服务器应用不属于通用 HTML 查看器；不会通过扩大磁盘访问或偷偷启动应用来伪装支持。

页面列出静态依赖的缺失项，运行时加载失败会通知父查看器并提供刷新。文档和图片锚点经父查看器导航，内部图库交互继续留在隔离页面。来源中的路径不存在时，不搜索全盘、不替换成旧缓存。

### 阅读状态

Codex 与反重力在进入预览前保存会话锚点和偏移并暂停跟随最新。恢复使用即时定位，消除平滑滚动的竞态，并在延迟资源加载时维持定位，直到用户主动操作。会话历史范围和活动折叠状态保留。

各预览历史入口分别记录滚动、图片缩放、PDF 页码/缩放和 HTML 滚动。页面返回、系统返回与浏览器历史返回使用同一导航链。HTML 用受控 postMessage 桥接位置和本地链接；父界面验证消息窗口和目标资源地址。

### 验证与交付记录

本轮代码、原始备份、锁定依赖部署目录及验证结果位于 `.runtime/resource-architecture-20261115/`。测试覆盖跨目录引用、缺失/重建/修改、网关重启、HTML 子资源与类型签名、分段读取、认证和设备撤销、两类会话位置恢复、嵌套预览及缩放恢复。测试数据不是用户文件归档。

## 10. 2026-11-28 手机端 v2 视觉系统与三主题更新（现行）

- **三套人格主题**：`midnight`（黑夜：OLED 纯黑、冷光蓝、脉冲发光点）、`claude`（象牙纸、陶土橙、系统衬线阅读、12 辐放射星）、`gemini`（纯白、三色渐变、大圆角、四芒星），并支持“入夜自动切到黑夜”（默认新装 `claude` + 自动入夜开启，自动迁移旧版 `reading`/`light`/`dark`/`system` 配置）。
- **零打包系统字体**：完全使用系统无衬线、系统衬线（Android Noto Serif CJK，Claude 主题单独放开 `font-synthesis: weight`）与系统等宽字体。
- **核心架构升级**：手机端（`<901px` 及 Android 外壳）挂载 `.m2` 作用域，与宽屏三栏桌面版隔离；首页改为驾驶舱（运行主卡 + 等待叠卡 + 全部会话），底部导航改为带中央新建球的悬浮坞 `Dock`，会话页采用顶部 `StatusCapsule` + `ContextRing`、过程时间轨道 `ProcessRail`、`BottomSheet` 全高用量仪表盘（`Gauge` + `SegBar`）与提问决策面板、以及 `ResizeObserver` 自适应留白的悬浮输入框 `FloatingComposer`。
- **DSH 原生 React 前端（方案 B）**：新增 `apps/web/src/lib/dsh.ts` 与 `apps/web/src/DshPage.tsx`，通过现有 `/dsh/api/rpc`、`/dsh/api/session/stream`（SSE）和 `/api/v1/integrations/dsh/status` 直接渲染统一的 v2 驾驶舱、实时流会话、Todo 进度条、过程时间轨道、模型/Agent 预设选择、Token 用量与多题交互决策面板；悬浮坞的 DSH 入口改为同页路由 `/dsh-workspace`，单 WebView 无缝切换，同时保留 `/dsh/` 原版网页作为应急兜底入口。
- **Android 1.7.0（versionCode 40）原生主题桥**：新增 `FangcunAndroidAppearance`（`isSystemNight` / `setSystemBars`），让状态栏图标深浅与冷启动窗口底色跟随网页主题，避免黑夜主题下状态栏隐身或切页闪白。
- 详细施工规格与样稿存档于 `docs/mobile-redesign-20261128/`。
