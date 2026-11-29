# MVP verification snapshot

验证时间：2026-08-29（Asia/Shanghai）

## 结论

Gateway、响应式 PWA 与 Android APK MVP 已完成。Gateway 在本机真实 `codex app-server` 上通过只读会话覆盖审计；前端已接入 Gateway v1 并完成手机/桌面浏览器检查。Android 包已通过编译、lint、包元数据与签名验证。原 Tailscale 入口已移除；动态公网 IPv4 + DDNS + Caddy HTTPS 入口已完成项目侧准备，但必须等公网 IPv4、路由器映射和手机蜂窝网络到位后再做最终验收。

## 自动化验证

- TypeScript 类型检查：通过。
- 生产构建：通过。
- 自动化测试：27 项，其中 26 项通过，1 项真实 smoke 默认跳过，0 项失败。
- 另行启用真实只读 smoke：1 项通过，且会话 JSONL 的大小和修改时间前后不变。
- 生产依赖审计：0 个已知漏洞；`@fastify/static` 已更新到 `10.1.2`。
- 生产前端不再生成 source map；实际服务对 `.map` 请求返回 404。
- 已覆盖：JSON-RPC 请求关联、异常帧处理、进程环境隔离、会话分页/历史回退、权限 DTO 限制、认证/Origin/CSRF、服务端设备过期、持久幂等、附件路径控制、过期/孤儿文件清理、3 MB 流式附件上传，以及前端 thread/timeline/活动 turn 容错转换。
- 生产前端构建：通过；Gateway 无认证静态应用壳、SPA 深链接、静态资源 404 与 API 认证隔离测试通过。
- Service Worker 构建检查：能够从生产 `index.html` 发现并预缓存当前哈希 JS/CSS；仍明确绕过 `/api/`。
- 响应式浏览器验收：360×800、390×844 和 1440×900 通过；配对、会话列表、会话详情、待办、设置和三栏工作台均可达，360 px 下无横向溢出且发送按钮完整可见。
- 独立只读代码复审：弱网重试已冻结 thread、操作类型、目标 turn、文本、附件上传 ID、模型和推理强度；最终未发现 P1/P2。
- Android：AGP 9.2.0、Gradle 9.4.1、JDK 17、compile/target SDK 36 构建通过，`lintDebug` 通过。
- APK：包名 `com.mioda.fangcun`、版本 `1.0.0`、最低 Android 8.0（API 26）、仅声明网络权限；APK Signature Scheme v2 验证通过。
- 历史远程入口曾验证通过；该入口现已移除，不再作为当前可用性证据。新公网入口尚未启用。
- Windows 登录自启动：计划任务 `Codex Remote Personal Gateway` 已注册；后台启动脚本会复用已运行实例。
- 项目根目录与 Android 工具链统一保存在仓库内的 `.tools\android-toolchain`，不依赖外部临时目录。
- 公网前置工具：Caddy `2.11.4` 已安装；DDNS Origin 持久化和 HTTPS 代理配置脚本已通过 Windows PowerShell 5.1 语法检查，示例 Caddy 配置验证通过。公网代理尚未启动，当前本机 80/443 均无监听。
- 当前没有连接的 Android 设备，因此未执行真机安装与首屏交互；文件选择、HTTPS 限制、同源导航和地址切换由编译、lint 与源码检查覆盖。

## 真实 Codex 验证

运行版本：`codex-cli 0.150.0-alpha.12.2`

- Gateway 状态：`ready`
- 协议兼容：`true`
- 写能力门禁：`true`
- 真实附件上传/下载：通过，6028 字节完整往返；API 响应未暴露附件主机路径。
- 设备配对码创建：通过。

全量深度审计快照：

- app-server 未归档会话：615
- app-server 已归档会话：350
- app-server 唯一会话：965
- 磁盘唯一记录：3136
- 交互会话：790
- 内部/子智能体记录：2346
- 未知来源：0
- 损坏记录：0
- 重复文件：34
- 可直接读取：3136
- 未测试：0
- 无法读取：0
- 无法解释的缺口：0

另抽查一条未被常规 `thread/list` 索引的旧内部记录：成功读取 22 个 turn、401 个 item，证明历史回退链路生效。

以上数字是验证时的本机快照；Codex 新增会话后会自然变化，应以 `/api/v1/threads/audit?deep=true` 的最新结果为准。

## 已知边界

- Gateway 可以完整列出、读取和续接已落盘会话，但不能接管另一个 Codex Desktop 进程中尚未落盘的内存态，也不能无缝继承那个进程正在执行中的实时事件流。
- 已配对设备是“完整 Codex 操作者”信任级别，会看到完整历史；历史内容本身可能包含工作区路径、终端输出和其他敏感文本。设备丢失时应立即从主机撤销。
- 设备会话服务端固定 30 天到期；Cookie、CSRF 和撤销列表均由 Gateway 校验。
- 附件单文件上限 25 MB、7 天有效；过期和崩溃遗留文件在启动及后续上传时清理。
- 为避免修改用户真实任务，本次真实验证没有向既有 Codex 会话发送消息；`turn/start` 的附件协议映射由生成 schema 和自动化测试验证。
- 写操作仅对已验证的 Codex 版本开放；升级 Codex 后应重新生成 schema、跑测试并更新兼容门禁。
- 当前 APK 为 `1.1.0`（versionCode 2），使用与首版相同的 Android 调试证书和 APK Signature Scheme v2，适合个人侧载覆盖安装，不是应用商店发布包；以后升级必须继续使用同一签名，或先卸载旧包。
- 手机 UI 1.1 已在 393×852 Chrome 视口复验任务首页、会话时间线、待办入口、底部任务操作面板和外观设置；浏览器控制台无 error/warn。
- 公网模式要求受信任的 HTTPS 证书和持久 DDNS 地址；路由器只允许把 TCP 443 转发给电脑上的 Caddy，Gateway 的 `43127` 必须继续保持仅本机可见。
- 手机蜂窝网络、公网 WebSocket、附件上传和电脑重启后的入口恢复仍待最终实机验收。
