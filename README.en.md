# Fangcun · 方寸

[简体中文](./README.md) | **English**

> Control your desktop AI sessions securely from the palm of your hand.  
> *掌中方寸屏，驭案头全局。*

A self-hosted Windows desktop host, responsive phone/desktop PWA, and lightweight Android client for securely viewing, continuing, and approving **Antigravity**, **DSH Desktop**, and **Codex** sessions running on your PC.

> Credentials, conversation history, and local filesystem access always stay on your Windows host. Your phone only holds a revocable paired session.

## Key Features

- **Unified Multi-Backend Control**: Switch seamlessly between Antigravity, DSH Desktop, and Codex in one mobile interface—preserving native streaming progress, interruption, busy-time queueing, model switching, and asynchronous approval prompts.
- **Three Signature Themes & Auto-Night**: Ships with **Midnight** (OLED pure black with cool glow), **Warm Paper** (ivory paper + serif reading typography), and **Morning** (crisp white + soft tricolor wash), with optional automatic dark-mode switching and zero bundled web-font overhead.
- **One-Handed Mobile v2 Experience**: Cockpit home screen (active waveform hero card + stacked waiting cards), floating glass dock with centered compose orb, live status capsule with context ring, collapsible process timeline showing the latest 3 steps, full-height usage dashboard, and step-by-step decision sheet.
- **Immersive Cinema Media & Safe File Viewer**: Pure-black cinema viewer for images and videos with two-finger pinch-to-zoom (1x–5x images, 1x–4x videos), pan, double-tap zoom, playback speed, and landscape fullscreen; also supports Markdown/code viewing, paginated PDF zoom, and sandboxed HTML previews without `allow-same-origin`.
- **Antigravity Swarm / Loop Board UI**: Intercepts `sidecar://swarm/...` links so you can read live cross-model discussions, filter posts by agent, inspect goals/roster, and drill directly into any worker's sub-conversation on mobile.
- **Native Android Shell (1.7.3)**: Automatic home Wi-Fi / HTTPS failover, QR-code pairing, saving original images and documents to system Gallery/Downloads, immersive video fullscreen with orientation control, background completion notifications, and theme-synced system bars with flash-free cold start.

## Repository Structure

| Path | Description |
|---|---|
| `apps/gateway` | Node.js / Fastify local gateway handling device pairing, CSRF protection, Antigravity / DSH / Codex adapters, and controlled media access |
| `apps/web` | React 19 + TypeScript + Vite responsive frontend (mobile v2 UI and desktop 3-pane workbench) |
| `apps/desktop` | Tauri Windows desktop host (system tray, launch at startup, managed Gateway, QR connection center) |
| `apps/android` | Lightweight native WebView shell for Android 8.0+ (API 26+) |
| `integrations/` | Optional desktop bridge plugin for real-time two-way sync with the Antigravity desktop window |
| `scripts/` | Local startup, LAN/public access setup, Windows installer packaging, and Android build scripts |

## Requirements

- Windows 10 / 11 (64-bit)
- Node.js `>= 24` and `pnpm` (or `corepack pnpm`)
- Optional backends: connect any subset of Antigravity, DSH Desktop, or Codex already installed on your PC—or run the frontend in zero-backend demo mode
- Optional: Rust toolchain (only required to build `apps/desktop`)
- Optional: Android SDK / JDK 17 (only required to build `apps/android`; run `scripts/setup-android-toolchain.ps1` to provision `.tools/android-toolchain` automatically)

## Download & Quick Start

### Prebuilt Installers (Recommended)

Grab ready-to-run installers from [Releases](https://github.com/wo5213725-max/fangcun/releases/latest)—no toolchain setup required:

- **Windows Desktop**: Download and run `Fangcun_*_x64-setup.exe` *(unsigned personal open-source build; if Windows SmartScreen prompts, click **More info → Run anyway**)*.
- **Android Client**: Sideload `Fangcun-Android-v*-release.apk` on Android 8.0+ and scan the QR code shown by the Windows desktop host.

### Build from Source

```powershell
# 1. Install dependencies
corepack pnpm install

# 2. Type-check and run unit tests
corepack pnpm --filter @fangcun/web check
corepack pnpm --filter @fangcun/web test
corepack pnpm --filter @fangcun/gateway check
corepack pnpm --filter @fangcun/gateway test

# 3. Build web frontend and gateway
corepack pnpm --filter @fangcun/web build
corepack pnpm --filter @fangcun/gateway build

# 4. Run frontend demo mode locally (no backend required)
corepack pnpm --filter @fangcun/web dev
# Open http://127.0.0.1:5173/antigravity?demo=1&preview=phone
```

### Environment & Runtime Data

See [.env.example](./.env.example). All runtime state (SQLite tables, paired devices, logs, temporary uploads) is stored under `%LOCALAPPDATA%\Fangcun` by default and never written into the repository.

### Remote Access Without a Public IP

The local Gateway always binds to `127.0.0.1:43127`. You do **not** need a residential public IP to use Fangcun away from home—any valid-certificate `https://` root origin forwarding to local port `43127` works:

- **Tailscale Serve (Recommended — Free, No Domain Needed)**: Install Tailscale on both PC and phone, enable MagicDNS and HTTPS Certificates in the Tailscale admin console, then run on your PC:
  ```powershell
  tailscale serve --bg http://127.0.0.1:43127
  ```
  Tailscale issues a private, trusted HTTPS endpoint `https://<machine>.<tailnet>.ts.net` reachable only by your own devices. *(Do not enter raw `http://100.x.x.x:43127`—to prevent plaintext exposure, Fangcun restricts plain HTTP strictly to RFC1918 LAN ranges `192.168.x`, `10.x`, and `172.16-31.x`.)*
- **Cloudflare Tunnel (No Phone VPN, Requires Your Own Domain)**: Run `cloudflared` on your PC to map a custom HTTPS domain directly to `http://127.0.0.1:43127`, optionally layered with Cloudflare Access.
- **VPS + FRP / Reverse Proxy (Low Latency on Cellular Networks)**: Tunnel `127.0.0.1:43127` to your VPS via `frpc` and terminate TLS with Caddy or Nginx. On public reverse proxies, block `/api/v1/admin/*` and `/api/v1/desktop/bootstrap/complete` with `403`.
- **Home Wi-Fi Only**: Enable LAN access (`http://<LAN-IP>:43127`) inside the desktop host and scan the QR code—no tunnel or TLS setup required.

Once you have an `https://...` root origin, enter it in Fangcun's Windows desktop settings (or set `FANGCUN_ALLOWED_ORIGINS`), restart, and pair via QR code—no need to run the local-Caddy `scripts/configure-public-access.ps1` script.

### Building Windows Desktop Installer & Android APK

```powershell
# Build Windows desktop installer (NSIS)
corepack pnpm desktop:build

# Provision Android toolchain and build Debug APK
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup-android-toolchain.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-android.ps1 -Configuration Debug
```

## Security Model

- **Loopback by Default**: Unless LAN access is explicitly enabled, the Gateway only listens on `127.0.0.1:43127`.
- **One-Time Pairing & Revocable Devices**: Phones authorize via QR code or one-time pairing code, receive `HttpOnly` session cookies, and enforce `X-CSRF-Token` plus idempotent `commandId` on every mutation.
- **Controlled Resource Access**: Previews and downloads only serve opaque resource IDs registered to a session, rejecting arbitrary path traversal; isolated HTML previews run inside sandboxed `iframe`s without `allow-same-origin`.
- **Strict Origin Validation**: The Android shell only accepts RFC1918 `http://<LAN-IP>:43127` or certificate-verified `https://` root URLs and never bypasses TLS checks.

## Architecture & Design Docs

- [FRONTEND_ARCHITECTURE.md](./FRONTEND_ARCHITECTURE.md) — Frontend architecture, resource viewer, and mobile v2 specification
- [docs/Windows-Desktop-V1-Architecture.md](./docs/Windows-Desktop-V1-Architecture.md) — Windows desktop host architecture
- [docs/mobile-redesign-20261128/IMPLEMENTATION.md](./docs/mobile-redesign-20261128/IMPLEMENTATION.md) — Mobile v2 visual system and component specs

## License

[MIT](./LICENSE)
