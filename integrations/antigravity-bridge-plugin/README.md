# Fangcun 桌面实时桥接 (`fangcun-bridge`)

本插件为 Antigravity 桌面端提供官方受管 Sidecar 桥接服务，用于将 **Fangcun** 网关与正在运行的 Antigravity 桌面窗口实时双向同步。

## 安全边界

- **本地回环隔离**：桥接服务仅监听 `127.0.0.1` 随机空闲回环端口，连接记录写入 `%LOCALAPPDATA%\Fangcun\antigravity-bridge.json`（仅包含端口号、PID 与时间戳，不含任何凭据或令牌）。
- **零凭据落盘**：宿主注入的 `ANTIGRAVITY_CSRF_TOKEN` 仅驻留在 Sidecar 进程内存中，绝不写入磁盘或输出日志。
- **双向身份鉴权**：除 `GET /healthz` 探活外，所有请求均校验 `Authorization: Bearer <token>`（与本机 `control-token.txt` 按 SHA-256 摘要 `timingSafeEqual` 比对）。
- **最小方法白名单**：仅允许转发 Fangcun 所需的 15 个 `LanguageServerService` 会话读取、模型与消息操作接口，拒绝其余一切方法。

## 目录结构

- 权威源码：`integrations/antigravity-bridge-plugin`
- 运行安装目录：`%USERPROFILE%\.gemini\config\plugins\fangcun-bridge`
- 核心文件：
  - `plugin.json`：插件清单
  - `sidecars/bridge/sidecar.json`：Sidecar 声明（`restart_policy: "always"`）
  - `sidecars/bridge/bridge-core.mjs`：鉴权、白名单路由、流式转发与 `agentapi` 兜底逻辑
  - `sidecars/bridge/main.mjs`：Sidecar 入口与生命周期管理

## 启用方式

在 Antigravity 客户端 `Customizations -> Plugins` 页面打开 `fangcun-bridge` 开关即可启用；首次拉起 Sidecar 如未即时上线，重启一次 Antigravity 桌面客户端即可由宿主自动注入环境并拉起。
