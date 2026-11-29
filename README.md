# 方寸 · Fangcun

**简体中文** | [English](./README.en.md)

> 掌中方寸屏，驭案头全局。  
> *Control your desktop AI sessions securely from the palm of your hand.*

一套面向自托管场景的 Windows 桌面端、手机/电脑自适应 PWA 与 Android 客户端，让你在手机上安全地查看、继续并审批电脑上运行的 **Antigravity（反重力）**、**DSH Desktop** 与 **Codex** 会话。

> 凭据、历史记录与本地文件系统访问始终留在你的 Windows 主机上；手机端只持有可随时撤销的配对会话。

## 核心特性

- **多后端统一控制**：同一套手机界面无缝切换 Antigravity、DSH 与 Codex，全部保留原生的流式进度、中断、忙时自动排队、模型切换与异步交互审批。
- **三套人格主题与自动入夜**：内置 **黑夜（OLED 纯黑冷光）**、**暖纸（象牙纸 + 衬线阅读）**、**晨光（纯白 + 柔和三色渐变）** 三套主题，支持跟随系统深色自动入夜；纯系统字体零额外体积。
- **为单手操作设计的移动端 v2**：驾驶舱首页（运行中波形主卡 + 等待处理叠卡）、带中央新建球的悬浮玻璃坞、会话状态胶囊 + 上下文圆环、折叠可见最近 3 步的过程时间轨道、全高仪表盘用量面板与步进决策面板。
- **内置沉浸式媒体与安全文件查看器**：图片与视频统一采用暗场影院查看器，支持双指捏合缩放（图片 1x–5x、视频 1x–4x）、单指平移、双击缩放、视频倍速与横竖屏全屏播放；同时支持 Markdown / 代码预览、PDF 翻页缩放与无 `allow-same-origin` 的沙盒 HTML 在线预览。
- **反重力集群讨论板（Swarm / Loop UI）**：直接接管 `sidecar://swarm/...` 链接，在手机端完整查看跨模型讨论板、讨论目标、按成员筛选发言、一键复制与钻入子成员的独立思考会话。
- **Android 原生外壳（1.7.3）**：支持家庭 Wi-Fi / 公网 HTTPS 自动选路、二维码扫码配对、原图与文档保存到系统相册/下载目录、视频原生沉浸全屏与横竖屏切换、后台任务完成通知、以及与网页主题同步的状态栏反色和防冷启动闪白。

## 仓库结构

| 目录 | 说明 |
|---|---|
| `apps/gateway` | Node.js / Fastify 本地网关，处理设备配对、CSRF、Antigravity / DSH / Codex 适配与受控媒体访问 |
| `apps/web` | React 19 + TypeScript + Vite 响应式前端（手机端 v2 界面与桌面端三栏工作台） |
| `apps/desktop` | Tauri Windows 桌面端（托盘常驻、开机自启、受管 Gateway、二维码连接中心） |
| `apps/android` | Android 8.0+（API 26+）轻量原生 WebView 外壳 |
| `integrations/` | 可选桌面桥接插件（用于 Antigravity 桌面窗口实时双向同步） |
| `scripts/` | 本地启动、局域网/公网配置、桌面打包与 Android 构建脚本 |

## 环境要求

- Windows 10 / 11（64 位）
- Node.js `>= 24` 与 `pnpm`（或 `corepack pnpm`）
- 后端按需接入：可只连接本机已安装的 Antigravity、DSH Desktop 或 Codex 中任意一个，也支持零后端直接启动前端演示模式
- 可选：Rust 工具链（仅构建 `apps/desktop` 需要）
- 可选：Android SDK / JDK 17（仅构建 `apps/android` 需要，可运行 `scripts/setup-android-toolchain.ps1` 自动准备到 `.tools/android-toolchain`）

## 下载与快速开始

### 直接安装（推荐普通用户）

前往 [Releases](https://github.com/wo5213725-max/fangcun/releases/latest) 直接下载现成安装包，无需配置开发环境：

- **Windows 桌面端**：下载 `Fangcun_*_x64-setup.exe` 双击安装（个人开源项目未购买商业代码签名证书，若 Windows SmartScreen 弹出提示，点击“更多信息 → 仍要运行”即可）。
- **Android 客户端**：下载 `Fangcun-Android-v*-release.apk` 侧载安装，打开后扫描电脑端二维码完成配对。

### 从源码构建与开发

```powershell
# 1. 安装依赖
corepack pnpm install

# 2. 类型检查与单元测试
corepack pnpm --filter @fangcun/web check
corepack pnpm --filter @fangcun/web test
corepack pnpm --filter @fangcun/gateway check
corepack pnpm --filter @fangcun/gateway test

# 3. 构建前端与网关
corepack pnpm --filter @fangcun/web build
corepack pnpm --filter @fangcun/gateway build

# 4. 本地前端演示模式（无需连接后端）
corepack pnpm --filter @fangcun/web dev
# 浏览器打开 http://127.0.0.1:5173/antigravity?demo=1&preview=phone
```

### 环境变量与配置

参考 [.env.example](./.env.example)。所有运行时数据（SQLite 会话表、配对记录、日志、临时上传）默认保存在 `%LOCALAPPDATA%\Fangcun`，不会写入仓库目录。

### 无公网 IP 远程访问指南

方寸本地网关固定监听 `127.0.0.1:43127`，外出使用并不需要家庭宽带公网 IP——只要有一个带正规证书的 `https://` 根地址转发到本机 `43127` 端口即可：

- **Tailscale Serve（推荐，免费且无需域名）**：电脑和手机安装 Tailscale，在 Tailscale 后台开启 MagicDNS 与 HTTPS Certificates，电脑端运行：
  ```powershell
  tailscale serve --bg http://127.0.0.1:43127
  ```
  随后会得到一个仅自己设备可见的私有地址 `https://<机器名>.<tailnet>.ts.net`。（请勿直接填 `http://100.x.x.x:43127`——为防止明文泄露，方寸的 HTTP 入口仅允许局域网私有段 `192.168.x` / `10.x` / `172.16-31.x`。）
- **Cloudflare Tunnel（手机免开 VPN，需自有域名）**：电脑端运行 `cloudflared` 将自定义 HTTPS 域名指向 `http://127.0.0.1:43127`，可选叠加 Cloudflare Access 认证。
- **云服务器 + FRP / Caddy（国内移动网络低延迟）**：本机通过 `frpc` 穿透到云端，再由 Caddy / Nginx 自动签发 HTTPS 证书反代；公网反代建议将 `/api/v1/admin/*` 与 `/api/v1/desktop/bootstrap/complete` 两条本地管理路由拦截返回 `403`。
- **仅在家同一 Wi-Fi 使用**：直接在桌面端开启局域网访问（`http://<电脑局域网IP>:43127`）扫码配对即可，无需任何隧道。

拿到 `https://...` 根地址后，在方寸 Windows 桌面端设置中填写该公网地址（或设置 `FANGCUN_ALLOWED_ORIGINS`），重启后扫码配对即可，无需执行依赖本机 Caddy 的 `scripts/configure-public-access.ps1`。

### 构建 Windows 桌面端与 Android APK

```powershell
# 构建 Windows 桌面端安装包
corepack pnpm desktop:build

# 准备 Android 工具链并构建 Debug APK
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup-android-toolchain.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-android.ps1 -Configuration Debug
```

## 安全模型

- **默认仅回环监听**：未显式配置局域网来源时，Gateway 只监听 `127.0.0.1:43127`。
- **一次性配对与可撤销设备**：手机扫码或输入一次性配对码完成授权，设备 Cookie 为 `HttpOnly`，所有写操作均校验 `X-CSRF-Token` 与幂等 `commandId`。
- **受控资源读取**：文件预览与下载仅允许访问已在会话中登记的不透明资源 ID，严禁任意路径遍历；隔离 HTML 预览运行在无 `allow-same-origin` 的沙盒 `iframe` 中。
- **严格来源限制**：Android 外壳仅允许私有 IPv4 的 `http://<LAN-IP>:43127` 或有效证书的 `https://` 根地址，不绕过 TLS 证书校验。

## 架构与设计文档

- [FRONTEND_ARCHITECTURE.md](./FRONTEND_ARCHITECTURE.md) — 前端架构、资源查看器与手机端 v2 视觉规范
- [docs/Windows-Desktop-V1-Architecture.md](./docs/Windows-Desktop-V1-Architecture.md) — Windows 桌面端架构说明
- [docs/mobile-redesign-20261128/IMPLEMENTATION.md](./docs/mobile-redesign-20261128/IMPLEMENTATION.md) — 手机端 v2 视觉系统与组件规格

## License

[MIT](./LICENSE)
