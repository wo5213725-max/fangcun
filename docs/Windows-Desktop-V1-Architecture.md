<!-- Canonical development architecture. Generated from the reviewed V1.1 content. -->

**方寸 · FANGCUN**

# Windows 桌面端 V1 开发架构说明

- **文档版本：** V1.1
- **状态：** 可实施架构基线
- **适用项目：** Fangcun 仓库根目录
- **目标读者：** 产品设计、桌面端开发、Gateway 开发与测试
- **日期：** 2026-08-30
> **结论** Windows V1 采用 Tauri 2 + 现有 React/Vite + 现有 Node Gateway。桌面端负责窗口、托盘、自启、通知和 Gateway 生命周期；任务、历史、附件、模型与分支仍通过统一 Gateway API 完成。

这份文档定义第一版的边界、模块、进程关系、数据流、安装启动方式、测试门槛与开发顺序。它不是远期平台蓝图；未被 V1 验收标准需要的能力不进入首版。

# 目录与阅读方式

- 1. 背景与架构结论
- 2. V1 目标与非目标
- 3. 当前系统基线
- 4. 总体运行架构
- 5. 桌面端模块设计
- 6. 进程与生命周期
- 7. 前端复用与桌面信息架构
- 8. Gateway 与 API 边界
- 9. 数据、配置与兼容
- 10. 安全与权限模型
- 11. 通知与实时状态
- 12. 安装、升级与卸载
- 13. 仓库结构与工程约定
- 14. 测试与验收
- 15. 分阶段开发计划
- 16. 风险与决策记录
> **阅读建议** 先看第 1、4、6、15 节确认技术路线；开发时以第 5、8、13、14 节作为落地清单。

# 1. 背景与架构结论

Fangcun 的目的，是让用户在 Windows 电脑与 Android 手机上查看同一批 Codex 任务、继续已有操作，并保持历史、附件和实时状态一致。现有 Gateway 与响应式前端已经完成核心链路验证，因此 Windows V1 不应重新实现任务协议，而应将现有能力包装为稳定的桌面软件。

| 决策 | V1 选择 | 理由 |
| --- | --- | --- |
| 桌面框架 | Tauri 2 | 体积较小，原生托盘、自启、通知和进程管理能力足够；可直接承载现有 Web 前端。 |
| 业务界面 | 复用 apps/web | 手机与电脑共享同一任务模型、API 和交互逻辑，避免两套 UI 漂移。 |
| 后端 | 保留 apps/gateway | 已有 Fastify、WebSocket、配对、附件、SQLite 与 Codex app-server 适配，不在 V1 重写。 |
| 系统职责 | Tauri Host | 只承接 Windows 专属能力：单实例、托盘、开机启动、通知、日志、Gateway 生命周期。 |
| 安装方式 | 每用户安装包 | 个人使用不要求商店分发；默认不申请管理员权限。 |

> **架构原则** 一套 Gateway、一套任务接口、一套 React 业务界面；桌面端只增加操作系统能力，不复制任务业务。

# 2. V1 目标与非目标

## 2.1 必须实现

- 可安装的 Windows 桌面程序，双击即进入任务列表与会话。
- 启动时自动检查并拉起 Gateway，关闭窗口后可继续驻留托盘。
- 真实读取全部 Codex 任务和历史，并可续接、新建、分支、归档。
- 支持模型与推理强度切换、图片和文档附件、实时输出与中断。
- 提供连接中心：本机状态、Android 配对二维码、设备列表、外网地址、重启与诊断。
- 新建任务默认完全访问；续接任务继承电脑端权限，不显示命令批准工作流。
- 系统登录后可自动启动，无命令行窗口闪烁；异常时给出可理解的状态和恢复动作。
## 2.2 明确不进入 V1

- 不建设 OpenAI 之外的云中转或账号体系。
- 不支持多人、多租户、团队权限和审计后台。
- 不把 Gateway 重写为 Rust，也不在首版引入插件系统。
- 不做通用远程桌面、任意文件管理器或任意 Shell 控制。
- 不以 Microsoft Store 上架、代码签名证书或强制自动更新作为首版阻塞项。
# 3. 当前系统基线

V1 桌面软件建立在当前已运行的三个组件上。以下内容是实现基线，而不是未来假设。

| 组件 | 当前实现 | 桌面 V1 的处理 |
| --- | --- | --- |
| Web | React 19、Vite 8、React Query、React Router；包含任务、会话、模型、附件、分支、配对和移动端布局。 | 作为 Tauri 主窗口前端，保留浏览器/PWA 与 Android 复用。 |
| Gateway | Node 24、Fastify 5、WebSocket、Zod、node:sqlite；默认监听 127.0.0.1:43127。 | 继续作为唯一业务网关，由桌面 Host 管理启动与健康状态。 |
| Codex 连接 | 子进程启动 Codex app-server，通过 JSON-RPC 读取和操作任务；当前写入只对已测试的 codex-cli 0.150.0-alpha.12.2 开放。 | 保持协议与适配层不变，桌面明确展示只读/版本不兼容状态。 |
| Android | 原生壳承载同一套 Web 资源，通过 HTTPS 连接电脑 Gateway。 | 继续共享 API；桌面连接中心负责生成配对入口。 |
| Windows 脚本 | 已有启动、停止、自启、配对码、连接中心和公网配置脚本。 | 作为迁移期回退工具，Tauri 稳定后再逐步替代，不立即删除。 |

当前本地数据目录为 %LOCALAPPDATA%\Fangcun，包含 control-token.txt、host-key.bin、gateway.sqlite、uploads 与公网配置等数据。桌面端必须原地兼容，禁止制造第二套历史库。

# 4. 总体运行架构

![Fangcun Windows 桌面端 V1 运行架构](assets/windows-desktop-v1-architecture.png)

*图 1  Windows 桌面端、Gateway、Codex app-server 与 Android 的关系*

生产模式下，Tauri 在 Gateway 健康后打开由 Gateway 提供的 http://127.0.0.1:43127 页面，从而保留现有同源 /api/v1、Cookie、CSRF、CSP 与 WebSocket 设计。只有 Windows 专属动作通过受限的 Tauri bridge 调用宿主，例如设置开机自启、打开日志目录和显示系统通知。

| 通道 | 用途 | 边界 |
| --- | --- | --- |
| React → Gateway HTTP | 列表、历史、模型、附件、发送、分支、归档、设备管理 | 沿用 /api/v1；业务数据唯一入口。 |
| React ↔ Gateway WebSocket | 任务实时事件、运行状态、待处理状态 | 断线后自动重连并以 HTTP 快照校正。 |
| React → Tauri bridge | 系统托盘、自启、进程、日志、文件夹和通知 | 仅授权固定 loopback 页面；只用于 OS 特权，不复制 Gateway API。 |
| Gateway ↔ Codex app-server | 任务读取与真实执行 | JSON-RPC；由现有 adapter/process-manager 封装。 |
| Android → HTTPS → Gateway | 外出时远程使用 | 与桌面共享任务状态；公网接入仍由反向代理承担。 |

# 5. 桌面端模块设计

| 模块 | 职责 | 建议文件 |
| --- | --- | --- |
| App Shell | 创建主窗口、窗口尺寸、深浅色、关闭行为与单实例。 | src-tauri/src/main.rs、window.rs |
| Gateway Manager | 验证实例身份与版本，启动/停止/重启 Gateway，并用 Windows Job Object 监管进程树。 | gateway.rs |
| Tray | 显示在线状态，提供打开、重启、配对、退出等快捷动作。 | tray.rs |
| Autostart | 控制当前用户登录后启动；替代手工 Startup 快捷方式。 | autostart.rs |
| Notifications | 将任务完成、需要输入、失败映射为 Windows 通知并去重。 | notifications.rs |
| Settings | 读写 desktop.json，提供默认值与迁移。 | settings.rs |
| Diagnostics | 汇总版本、端口、Codex 路径、Gateway 状态与日志，导出诊断包。 | diagnostics.rs |
| Frontend Bridge | 仅向受信任的 loopback 页面暴露少量类型安全宿主命令与事件。 | apps/web/src/lib/desktop.ts |

## 5.1 宿主命令最小集合

| 命令 | 返回/作用 | 备注 |
| --- | --- | --- |
| get_host_status | 版本、Gateway 状态、地址、自启、Codex 可用性 | 主窗口和托盘共用。 |
| start_gateway | 启动结果与健康状态 | 幂等；已运行则直接返回 ready。 |
| restart_gateway | 重启并等待 health | 不修改任务和本地数据库。 |
| set_startup_enabled | 开启/关闭当前用户自启 | 管理精确、带引号的 HKCU Run 值。 |
| open_logs | 打开日志目录 | 不把任意路径传给 Shell。 |
| export_diagnostics | 生成脱敏诊断 ZIP | 不包含控制令牌和会话 Cookie。 |

> **禁止事项** 不要为 threads、turns、models、uploads 等业务接口再建一套 Tauri command；这些能力继续走 Gateway。

# 6. 进程与生命周期

## 6.1 启动顺序

1. 获取单实例锁；第二次启动只激活现有窗口。
1. 读取 desktop.json，并迁移旧字段；读取失败时使用安全默认值。
1. Host 生成明确的 Gateway 启动环境：固定数据目录、Web 资源绝对路径、`workspaceRoot`、端口和允许来源；不得依赖安装目录或子进程当前工作目录推导业务配置。
1. 检查固定端口 127.0.0.1:43127；使用本机 control token 调用受保护的 host-info，核对 protocol、buildId 与 instanceId，而不是只看 HTTP 200。
1. 若没有兼容实例，桌面 Host 以隐藏进程启动捆绑 Node 与 Gateway，并将整个进程树加入带 KILL_ON_JOB_CLOSE 的 Windows Job Object。
1. 若发现已由当前 Host 的 Job Object 管理的兼容实例则继续使用；若只是发现外部兼容 Gateway，它只能进入 `unmanaged` 恢复状态。V1 不提供自动接管：提示用户先手动停止旧脚本 Gateway，再重启桌面端。旧版、其他用户或无法证明归属的进程一律显示明确冲突，不静默接管或误杀。
1. Gateway ready 后，Host 使用 control token 调用受保护端点，请求 Gateway 创建并保存至少 128 bit CSPRNG、30 秒且单次使用的 desktop bootstrap code；兑换端点限速，WebView 通过 URL fragment 读取该短时代码并 POST 换取 HttpOnly 会话 Cookie，随后立即清除 fragment。control token 永不进入 renderer。
1. 完成认证后再显示 Gateway loopback Web 页面；超时或身份不匹配时显示本地恢复页，不加载未知来源。
1. 建立 WebSocket，订阅任务状态与通知事件；恢复上次窗口状态。
## 6.2 关闭、托盘与退出

| 用户动作 | 默认行为 | 说明 |
| --- | --- | --- |
| 关闭主窗口 | 隐藏到托盘 | Gateway 继续运行，Android 不断线。 |
| 托盘“隐藏窗口” | 保留桌面 Host 与 Gateway | 手机继续连接；再次点击托盘可恢复窗口。 |
| 托盘“退出并停止连接” | 关闭 Job Object 中的 Gateway 进程树后退出 | 必须明确二级动作，避免误断远程会话。 |
| Windows 注销/关机 | 正常关闭子进程 | SQLite 与附件写入完成后退出。 |

## 6.3 状态机

| 状态 | 界面表现 | 可用动作 |
| --- | --- | --- |
| stopped | 电脑连接未启动 | 启动、打开日志、设置 |
| starting | 正在连接 Codex | 查看详情、取消启动 |
| ready | 电脑在线，任务实时同步 | 全部业务操作 |
| degraded | Gateway 在线但 Codex app-server 不可用 | 重试、重新登录 Codex、诊断 |
| unmanaged | 发现兼容 Gateway，但不属于当前 Host 的 Job Object | 提示手动停止旧实例后重启桌面端；不得伪称受管 ready，也不自动接管 |
| error | 显示具体错误与最近日志摘要 | 重启、打开日志、导出诊断 |

## 6.4 进程监管与重启策略

桌面 Host 是 Gateway 的唯一生命周期所有者。正常运行时保留 Job Object 句柄；Host 崩溃、被结束或正常退出时，KILL_ON_JOB_CLOSE 负责终止 Node、Gateway 及其子进程。LOCALAPPDATA 中的实例记录只保存 PID、启动时间、buildId 和可执行路径，用于下次启动诊断，不替代 Job Object。

- Gateway 进程异常退出后按 1 秒、2 秒、5 秒最多自动重启 3 次；连续失败进入 error，不无限重启。
- 退避等待、HTTP 探测和进程启动不得长期持有共享状态锁；托盘状态查询应在约 200 ms 内返回，显式退出应可立即中断重启序列。
- Codex app-server 的既有五次退避策略仍由 Gateway 管理，与 Host 对 Gateway 的三次重启分层处理。
- V1 不支持“退出 Host 但让 Gateway 脱离运行”；需要手机持续连接时，关闭窗口并保留托盘即可。
- V1 只支持同一台电脑一个活动 Windows 用户会话；检测到另一用户占用固定端口时显示专用提示。
# 7. 前端复用与桌面信息架构

桌面端不简单放大手机页面。它复用同一 React 组件与数据层，但在宽屏断点下使用桌面信息架构；移动端仍保持全屏会话和底部导航。

| 区域 | 桌面布局 | 移动端布局 |
| --- | --- | --- |
| 导航 | 左侧固定栏：任务、待办、连接、设置 | 底部导航；进入会话后隐藏。 |
| 任务列表 | 左侧任务列表或独立列表页，可保持选中状态 | 单页列表，点击进入全屏会话。 |
| 会话 | 中间主列，最大阅读宽度；输入栏固定底部 | 全屏页面；查看旧消息时输入栏隐藏。 |
| 详情 | 右侧按需抽屉：任务信息、附件、连接状态 | 底部弹层或新页面。 |
| 系统状态 | 标题栏和托盘状态点 | 设置页内显示电脑在线状态。 |

## 7.1 桌面首版页面

- 任务页：搜索、最近/运行中/待处理/已归档筛选，显示真实任务状态。
- 会话页：完整历史、流式输出、模型选择、附件、复制为新分支、停止与继续。
- 连接中心：Gateway 状态、手机配对二维码、外网地址、设备与自启。
- 设置页：主题、关闭行为、通知、自启、端口、Codex 路径和诊断。
- 错误恢复页：Codex 未登录、端口占用、Gateway 启动失败、版本不兼容。
> **交互一致性** 任务会话的业务控件在 Windows、浏览器与 Android 保持同名、同结果；只有导航布局和系统能力入口不同。

# 8. Gateway 与 API 边界

现有 /api/v1 继续作为跨端稳定边界。桌面端不直接解析 Codex 本地会话文件，也不绕过 adapter 调用 app-server，从而保证电脑端、Android 与浏览器看到同一状态。

| 域 | 现有能力 | V1 补充 |
| --- | --- | --- |
| 任务 | list/read/inventory/audit/create/resume/fork/archive/unarchive | 桌面无需新增业务接口。 |
| 执行 | start turn、steer、interrupt | 补充桌面通知所需的稳定事件字段。 |
| 模型 | models、collaboration modes、permission profiles | 桌面隐藏权限批准 UI；默认完全访问策略由 Gateway/adapter 保证。 |
| 附件 | multipart upload、受控 artifact download、历史绑定 | 可增加“在文件夹中显示”的宿主动作，但不暴露 hostPath 给远程设备。 |
| 设备 | pairing、cookie/CSRF、list/revoke | 连接中心直接使用现有管理接口。 |
| 实时 | WebSocket 事件总线与 cursor；内存回放上限为 2,000 条 | 旧 cursor 或 Gateway 重启后强制 HTTP 全量校正；通知按 threadId + turnId + eventType 去重。 |

## 8.1 API 兼容规则

- 桌面 V1 锁定同一主版本 /api/v1；新增字段必须向后兼容。
- 所有写操作继续携带 commandId，沿用服务端去重，避免重试产生重复任务。
- WebSocket 断线恢复后先读取 HTTP 快照，再从 cursor 接收增量事件；cursor 过旧时接受服务端 resync。
- Host token 只允许本机宿主使用；renderer 通过一次性 desktop bootstrap code 换取 HttpOnly 同源会话，不读取 Host token。
- Codex app-server 发生版本差异时，由 adapter 处理降级，前端只消费统一 DTO。
# 9. 数据、配置与兼容

| 数据 | 建议位置 | 规则 |
| --- | --- | --- |
| Gateway 数据 | %LOCALAPPDATA%\Fangcun | 保留 gateway.sqlite、附件和 control-token.txt；升级不迁移历史库。 |
| 桌面设置 | %LOCALAPPDATA%\Fangcun\desktop.json | 仅存 UI 与宿主配置；带 schemaVersion。 |
| 桌面日志 | %LOCALAPPDATA%\Fangcun\logs | 按日滚动，限制总大小；诊断导出前脱敏。 |
| 捆绑资源 | 安装目录 resources | Node runtime、Gateway dist、Web dist；只读。 |
| Codex 可执行文件 | PATH 或用户指定绝对路径 | 不复制登录凭据，不修改 Codex 自身会话目录。 |

## 9.1 desktop.json 建议字段

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| schemaVersion | 1 | 配置迁移版本。 |
| gatewayPort | 43127（只读） | V1 固定端口，与 Tauri remote capability 的精确来源绑定；冲突时停止并说明。 |
| closeBehavior | hide_to_tray | V1 固定关闭到托盘；真正退出会同时停止连接。 |
| startupEnabled | true | 用户可在设置中关闭。 |
| notificationsEnabled | true | 任务完成、需输入、失败。 |
| publicOrigin | 空 | 公网地址申请完成后配置；本地功能不依赖它。 |
| workspaceRoot | 当前 Windows 用户主目录（初始化时写入绝对路径） | 新建任务的默认工作目录；用户可改为其他存在且可写的绝对目录。续接已有任务仍使用任务自身上下文。 |
| codexPath | codex | 默认通过 PATH 查找；用户配置时只接受现有 Codex 可执行文件的绝对路径。 |

## 9.2 Host → Gateway 启动配置契约

| Gateway 环境变量 | Host 规则 |
| --- | --- |
| FANGCUN_DATA_DIR | 始终设置为 `%LOCALAPPDATA%\Fangcun` 的已展开绝对路径。 |
| FANGCUN_WEB_ROOT | 始终设置为安装资源中 Web dist 的绝对路径。 |
| FANGCUN_WORKSPACE_ROOT | 始终设置为 desktop.json 中已验证为存在且可写的 `workspaceRoot` 绝对路径；无效时回退当前用户主目录并提示，不得回退安装目录或进程 cwd。 |
| FANGCUN_PORT | 始终设置为固定值 43127。 |
| FANGCUN_ALLOWED_ORIGINS | 包含固定 `http://127.0.0.1:43127`；当 `publicOrigin` 非空且通过 HTTPS 根来源校验时，同时加入该精确来源。 |
| FANGCUN_CODEX_PATH | 当 `codexPath` 为默认裸命令 `codex` 时不设置，由 Gateway 走 PATH；仅当用户配置并验证绝对路径后才设置。 |

control token 由 Gateway 在固定数据目录的 `control-token.txt` 中创建或复用，Host 只在当前 Windows 用户边界内读取它：复用实例时先读已有文件完成 host-info 认证；首次启动时等待 Gateway 原子创建文件后再读取。Host 不通过 renderer、命令行参数或 URL 传递该令牌。

> **兼容要求** 桌面安装与卸载默认不得删除 gateway.sqlite、附件和 Codex 会话；只有用户明确选择“同时删除本地数据”时才执行清理。

# 10. 安全与权限模型

本项目为个人自用，但仍需防止最容易发生的本机令牌泄漏、网页越权和公网误暴露。安全措施保持轻量，不引入账号服务器。

| 边界 | V1 规则 | 实现位置 |
| --- | --- | --- |
| 监听地址 | Gateway 固定 127.0.0.1；不得直接监听 0.0.0.0。 | gateway config |
| 公网访问 | 仅通过 HTTPS 反向代理；allowedOrigins 只做浏览器来源/CSRF 加固，不作为公网身份边界。 | 外部代理 + Gateway auth |
| 本机控制 | Host token 只留在 Host；一次性启动码经 fragment 传递、30 秒失效、使用后销毁，只换 HttpOnly Cookie。 | Tauri Host / Gateway auth |
| Tauri bridge | 只授权 main 窗口与精确 http://127.0.0.1:43127 来源；恢复页使用独立 `recovery` 窗口标签且不在 capability 列表中；阻止离开各自固定来源的导航，不使用通配端口。 | capabilities + navigation guard |
| 手机会话 | 一次性配对码换取设备 Cookie，写操作需 CSRF，授权永久有效并可撤销，登录 Cookie 随访问续存。 | 现有 auth + database |
| 附件 | 外部设备只拿 artifactId，不暴露电脑绝对路径。 | artifact-store |
| Codex 权限 | 续接继承原任务；新建固定 approvalPolicy=never 与 danger-full-access；命令/文件请求自动接受，权限请求不作为远程批准入口。 | adapter + pending + UI |

> **注意** “完全访问”是用户明确选择的产品行为，不等于把 Gateway 或控制令牌暴露到公网。

## 10.1 反向代理最低要求

- 只允许 HTTPS；正确转发 WebSocket；不得记录 Cookie、Authorization、Sec-WebSocket-Protocol 或 URL 中的敏感参数。
- `publicOrigin` 必须规范化为单个 HTTPS 根来源，并由 Host 与固定 loopback 来源一起写入 Gateway allowedOrigins；清空后重启 Gateway 即撤销该浏览器来源。
- 公网代理阻止 /api/v1/pairing/complete 与 /api/v1/admin/*；新设备首次配对在本机或家庭局域网完成。
- 对登录失败、配对和高频请求设置速率限制；Gateway 的配对码最多尝试 10 次且按有效期失效。
- 桌面端发现 publicOrigin 未启用 HTTPS 或代理健康检查不通过时，只提示配置错误，不自动扩大监听地址。
# 11. 通知与实时状态

| 事件 | Windows 通知 |
| --- | --- |
| 任务完成 | 显示任务已完成。 |
| 需要用户输入 | 提示有任务需要补充信息。 |
| 明确的任务失败 | 提示任务失败，需要查看详情。 |

- 通知按 threadId + turnId + eventType 去重，重连不得重复弹出。
- V1 通知不实现点击路由；打开应用后从任务列表进入对应会话。
- WebSocket 是实时信号；最终状态以 Gateway HTTP 快照为准。
- 托盘图标至少区分离线、启动中、在线、需要处理和错误五种状态。
# 12. 安装、升级与卸载

## 12.1 首版安装包

推荐输出 Tauri NSIS 每用户安装包。安装目录包含 Tauri 主程序、Web dist、Gateway 的生产部署目录（编译后 JS、package.json 与 pnpm 展开的生产 `node_modules`）、构建清单，以及锁定到具体补丁号的便携 Node 24 Runtime；不能只复制 Gateway `dist`。Web dist 继续由 Gateway 静态服务。Codex CLI 从系统 PATH 或用户指定位置发现。这样既保留同源安全模型，也避免要求用户手工安装 Node。

| 环节 | V1 行为 | 验收点 |
| --- | --- | --- |
| 安装 | 每用户、默认无管理员权限、创建开始菜单入口 | 干净安装后可首次启动。 |
| 首次启动 | 检查 Codex、生成/复用 Gateway 数据、开启自启 | 不弹命令行窗口。 |
| 升级 | 覆盖程序资源，保留 LOCALAPPDATA 数据 | 已有任务与设备不丢失。 |
| 修复/重装 | 重装程序资源，保留数据并幂等修复自启 | 不重复注册自启，不破坏实例记录。 |
| 卸载 | 移除程序和自启，保留数据 | V1 不提供删除数据选项，避免误删历史。 |
| 回退 | 保留 PowerShell 连接中心脚本一段时间 | 桌面故障时仍可启动 Gateway。 |

## 12.2 运行时捆绑策略

> **V1 推荐** 捆绑便携 Node Runtime + 已编译 Gateway，而不是立即制作 Node SEA 或把 Gateway 重写为 Rust。等首版稳定后，再评估单文件 sidecar 是否值得。

- 安装包内的 Node 只运行 Gateway，不修改系统 PATH。
- Gateway 从安装资源目录启动，工作数据始终写入 LOCALAPPDATA。
- 开发模式可继续使用仓库 Node/pnpm；发布模式必须使用捆绑 Runtime 做验证。
- release 安装版缺少任何捆绑资源时必须进入明确恢复状态；禁止静默回退到编译机仓库路径或系统 PATH 中的 Node。
- 仓库/PATH 资源回退仅在 debug 构建或明确设置 `FANGCUN_DESKTOP_ALLOW_DEV_OVERRIDES=1` 的开发进程中允许；安装版默认环境必须关闭该开关。
- 每次发布把 Node 的完整版本、Gateway buildId、Gateway 生产依赖锁摘要与 Web buildId 写入构建清单并显示在诊断页；暂存后必须用捆绑 Node 从暂存目录真实启动 Gateway，证明生产依赖闭包完整。
- 首次成功启动桌面托管 Gateway 后执行一次可逆旧自启迁移，并在 `desktop.json` 记录完成：若精确计划任务 `Codex Remote Personal Gateway` 存在则禁用但不删除；若当前用户启动目录中的精确快捷方式 `Fangcun Gateway.lnk` 存在则原地改名为 `Fangcun Gateway.lnk.disabled`，不覆盖同名目标。任一目标不存在均视为成功；异常则不写完成标记，以便下次重试。升级与卸载不重新启用这些旧入口，也不删除旧脚本或 LOCALAPPDATA 数据。
- Tauri 只停止经 Job Object 或 PID + 启动时间 + 路径证明归属的 Gateway，避免误杀无关进程。
- Codex CLI 写入仍只开放给明确测试通过的版本集合；未知版本保持可理解的只读降级，不以宽泛范围或功能探针自动放行。
# 13. 仓库结构与工程约定

保持现有 pnpm workspace，不预先拆出大型共享框架。只有当桌面专用桥接和通用 UI 出现真实重复时再抽 package。

| 路径 | 用途 |
| --- | --- |
| apps/desktop/ | 新增 Tauri 桌面应用。 |
| apps/desktop/src-tauri/src/main.rs | 入口、插件注册、单实例、窗口。 |
| apps/desktop/src-tauri/src/gateway.rs | Gateway 检测、启动、重启、停止和日志。 |
| apps/desktop/src-tauri/src/tray.rs | 托盘菜单与状态。 |
| apps/desktop/src-tauri/src/settings.rs | desktop.json 的读写与迁移。 |
| apps/desktop/src-tauri/src/notifications.rs | 三类系统通知与有界去重。 |
| apps/desktop/src-tauri/tauri.conf.json | 窗口、loopback 导航、资源、安装包和权限配置。 |
| apps/desktop/src-tauri/capabilities/default.json | 只授权 main 窗口、必要宿主能力与精确 127.0.0.1:43127 来源；禁止通配端口。 |
| apps/web/src/lib/desktop.ts | 浏览器/Tauri 环境检测与类型安全 bridge。 |
| apps/gateway/ | 保留现有 Gateway，按需要增加状态/事件字段。 |
| scripts/ | 保留现有 Windows 脚本作为迁移回退与诊断。 |

## 13.1 构建脚本建议

| 命令 | 用途 |
| --- | --- |
| pnpm desktop:dev | 启动 Gateway 与 Tauri；开发时可附加 Vite 热更新入口。 |
| pnpm desktop:check | TypeScript、Rust fmt/clippy 与配置检查。 |
| pnpm desktop:test | Web/Gateway 单测 + Rust 单测。 |
| pnpm desktop:build | 构建 Web、Gateway、资源目录和安装包。 |
| pnpm desktop:smoke | 安装包冷启动、健康、任务读取与托盘冒烟。 |

> **KISS 约束** 第一波不创建 packages/ui、packages/protocol 或复杂代码生成层。现有 contracts.ts 足够时直接复用；出现明确重复再抽取。

# 14. 测试与验收

## 14.1 测试层次

| 层次 | 范围 | 最低门槛 |
| --- | --- | --- |
| 单元 | Gateway、数据转换、Host 状态和设置迁移 | 现有测试全绿；新增关键分支有覆盖。 |
| 组件 | 桌面布局、连接中心、模型与附件交互 | 深浅色与宽屏/窄屏无明显缺陷。 |
| 集成 | Tauri Host ↔ Gateway ↔ React | 启动、重启、自启、托盘、通知真实可用。 |
| 真实 E2E | Gateway ↔ Codex app-server | 能读取真实任务并完成一次真实写入/读取。 |
| 安装冒烟 | NSIS 安装/升级/卸载 | 无终端闪烁，数据保留符合策略。 |

## 14.2 必测场景

| 场景 | 条件 | 预期 |
| --- | --- | --- |
| 冷启动 | Gateway 未运行 | 桌面自动拉起并进入 ready |
| 受管复用 | 当前 Host 已持有同 buildId Gateway 的 Job Object | 身份校验后连接，不重复启动 |
| 外部兼容实例 | 同 buildId Gateway 已由脚本或其他进程启动 | 显示 unmanaged；V1 要求用户手动停止旧实例后重启桌面端，不自动接管或终止外部进程 |
| 旧实例 | 升级后旧 Gateway 仍占端口 | 识别版本；仅在证明归属后回收，不静默复用 |
| Host 异常退出 | 任务管理器结束桌面进程 | Job Object 回收 Gateway 进程树；重开后正常启动 |
| Gateway 崩溃 | 模拟 Node/Fastify 异常退出 | 按 1/2/5 秒重试，三次失败进入 error |
| 桌面认证 | 首次打开真实页面 | 一次性启动码换 Cookie；renderer 中不存在 control token |
| 启动配置契约 | 默认 PATH、自定义 Codex 绝对路径、默认/自定义工作目录、空/有效 publicOrigin | Gateway 均能启动；新任务 cwd 正确；loopback 始终允许；公网来源仅按配置允许 |
| Codex 未登录 | app-server 不可用 | 显示登录/恢复指引，不白屏 |
| 端口冲突 | 43127 被非兼容进程占用 | 停止启动并说明冲突 |
| 另一 Windows 用户 | 固定端口由另一登录会话占用 | 显示专用提示，不尝试接管 |
| 真实会话 | 历史任务含长记录 | 列表、滚动、继续操作正确 |
| 附件 | 图片与文档 | 上传、历史查看、下载均成功 |
| 分支 | 对某条助手回复复制 | 生成新任务且从正确 turn 分支 |
| 重连 | Gateway 重启或网络短断 | 自动恢复且不重复发送 |
| CSP | 生产 Web 在 Tauri WebView2 中运行 | 无 CSP violation，bridge 不能从其他来源调用 |
| 公网代理 | 模拟远程 HTTPS 与 WebSocket | 敏感头不落日志；公网配对/admin 路径被阻止 |
| 托盘 | 关闭窗口后手机继续连接 | Gateway 保持运行 |
| 修复安装 | 覆盖重装已有版本 | 数据保留、自启不重复、实例记录可用 |
| 保留数据重装 | 卸载保留数据后再安装 | 已有历史、设备与本机认证继续可用 |
| 重启电脑 | 已开启自启 | 登录后自动上线，无需重新配置 |

## 14.3 V1 完成定义

- 从安装包完成安装后，无需手工命令即可打开桌面任务界面。
- 所有现有 Web/Gateway 测试及项目 check/test/build 继续通过。
- 真实 Codex 会话可读取、发送、切换模型、上传附件、分支与中断。
- 关闭窗口后托盘常驻，Android 连接不被意外断开。
- 配对二维码、设备撤销、自启、重启 Gateway 与打开日志真实有效。
- Windows 重启后不需要重新配对或重新设置端口。
- 安装、升级、修复、保留数据卸载和重装不会静默删除用户历史与附件。
- Host 被异常结束后不遗留 Gateway 进程树；旧版或外来端口占用不会被静默复用。
- 生产 WebView2 下 CSP 零违规，control token 不进入 renderer，Tauri bridge 只接受固定 loopback 来源。
# 15. 分阶段开发计划

| 阶段 | 范围 | 主要产物 | 完成标准 |
| --- | --- | --- | --- |
| P0 壳与认证 | Tauri、固定来源 capability、身份握手、一次性启动码、单实例、Host→Gateway 启动配置契约 | desktop dev + host-info/bootstrap | 默认 PATH 和明确工作目录下，主窗口显示已认证真实任务页 |
| P1 监管生命周期 | Job Object、实例记录、受管复用、外部实例隔离、三次重启与冲突诊断 | gateway.rs + 生命周期测试 | 冷启动、外部实例不误杀、强杀、崩溃恢复与及时退出均通过 |
| P2 桌面体验 | 宽屏布局、托盘、关闭行为、自启 | 桌面导航与托盘 | 关闭窗口后手机不断线 |
| P3 连接中心 | 配对二维码、设备、外网地址、设置 | 桌面连接页 | 不再依赖 PowerShell UI |
| P4 通知诊断 | 系统通知、日志、诊断导出、恢复页 | 可观测性闭环 | 常见故障可自助恢复 |
| P5 安装发布 | 捆绑 Node/Gateway/Web、NSIS、升级/卸载 | Windows V1 安装包 | 干净机与升级冒烟通过 |

> **当前状态** P0–P5 均已实现。发布验收以 `docs/Windows-Desktop-V1-Verification.md` 和最新安装冒烟收据为准。

## 15.1 粗略工期

加入启动认证、实例身份握手与 Windows 进程树监管后，单人集中开发约 10–14 个有效开发日：P0–P2 约 6–8 日，P3–P4 约 2–3 日，P5 与回归约 2–3 日。该估算不包含公网 IPv4 开通、证书或外部网络环境等待时间。

# 16. 风险与决策记录

| 风险 | 影响 | V1 对策 |
| --- | --- | --- |
| Codex app-server 协议变化 | 任务字段或方法变动 | 继续隔离在 adapter，保留兼容测试和可理解降级。 |
| Gateway 被重复或错误复用 | 端口冲突、旧代码运行、数据写入争用 | 受保护 host-info + buildId/instanceId + 进程归属证明。 |
| Host 异常结束遗留进程 | 后台失控、升级仍连接旧实例 | Windows Job Object KILL_ON_JOB_CLOSE + 有界重启。 |
| 桌面页面拿到 Host token | renderer 泄漏后获得本机控制权 | 单次 bootstrap code 换 HttpOnly Cookie；token 只在 Host。 |
| Tauri bridge 来源过宽 | 其他本机网页调用系统能力 | 固定端口、精确 remote capability、导航来源守卫。 |
| 捆绑 Node 增大体积 | 安装包变大 | 首版接受体积换可靠性；后续再评估 SEA。 |
| 关闭桌面导致手机掉线 | 远程任务中断 | 默认隐藏到托盘，停止连接必须显式选择。 |
| 公网误配置 | 无法连接或暴露风险 | Gateway 保持 loopback；连接中心检测 HTTPS 与来源配置。 |
| 桌面与手机 UI 漂移 | 同一功能行为不同 | 共享 React 数据层和会话组件，只分布局。 |
| 安装升级破坏本地数据 | 历史或附件丢失 | 程序资源与 LOCALAPPDATA 分离，升级/卸载回归。 |

## 16.1 已确定的架构决策

- 采用 Tauri 2，不采用 Electron；首版优先体积和 Windows 原生能力。
- 保留 Node Gateway，不在 V1 重写为 Rust。
- 桌面与 Android 共享 Gateway/API 和 React 业务组件。
- 桌面 Host 只负责 OS 特权与进程生命周期。
- Gateway 固定使用 127.0.0.1:43127；V1 不向用户开放端口修改，以保持 Tauri capability 精确绑定。
- 主窗口使用一次性启动码换取 HttpOnly 会话；control token 永不进入 renderer。
- 桌面 Host 与 Gateway 同生共死；关闭窗口隐藏到托盘，真正退出同时停止连接。
- Gateway 进程树由 Windows Job Object 监管；身份与版本握手只能证明兼容，不能证明生命周期所有权。外部兼容实例必须显式重启后才能由桌面接管。
- 本地数据继续使用现有 LOCALAPPDATA 目录，不另建历史库。
- 新建任务默认完全访问；续接任务继承权限；不提供命令批准入口。
- 默认关闭到托盘；退出与停止连接拆成两个明确动作。
- V1 使用每用户 NSIS 安装包，暂不以商店和自动更新为阻塞项。
## 16.2 已完成实现清单

1. 已创建 apps/desktop 与 Tauri 2 Host。
1. Web 继续由 Gateway 同源提供；已实现 host-info、一次性 bootstrap 与精确来源 bridge。
1. 已实现 Gateway 生命周期、Job Object、托盘、单实例、自启、连接中心、通知和诊断。
1. 已完成 Node/Gateway/Web 自包含 NSIS 打包，以及带空格路径的安装、卸载、数据保留与重装冒烟。
