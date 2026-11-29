# Fangcun Desktop V1

This directory contains the completed Windows Tauri 2 V1 host. It creates a
single-instance window pointed only at `http://127.0.0.1:43127`, manages the
bundled Gateway process tree, and exposes a minimal typed Host bridge to that
exact remote origin.

## Commands

After the root dependency install has added the desktop package:

```powershell
pnpm --filter @fangcun/desktop dev
pnpm --filter @fangcun/desktop test
pnpm --filter @fangcun/desktop check
pnpm --filter @fangcun/desktop build
pnpm desktop:stage
pnpm desktop:stage:smoke
pnpm desktop:build
pnpm desktop:smoke
```

## V1 boundary

- Implemented: exact loopback capability and navigation guard, authenticated
  Gateway startup with Job Object ownership, single-instance focus, a Windows
  tray menu, close-to-tray behavior, explicit exit-and-stop semantics, and a
  Host-only `set_startup_enabled` command backed by an exact quoted HKCU Run value.
- A compatible Gateway discovered outside this Host is deliberately treated as
  unmanaged: the desktop app neither adopts it nor stops it. Stop it explicitly
  before restarting Fangcun.
- P5 packaging stages the exact resolved `node.exe`, the built Web dist, and a
  production-only Gateway deployment into `src-tauri/resources/staged`. The staged
  `build-manifest.json` records versions and digests. `desktop:stage:smoke`
  starts that staged Gateway with the bundled Node runtime and stops only its
  exact spawned process.
- `desktop:smoke` uses an isolated path containing spaces and an isolated
  LOCALAPPDATA/APPDATA to verify install, managed startup, quoted autostart,
  legacy migration, uninstall cleanup, data preservation, and reinstall.
- The NSIS bundle is per-user. It preserves `%LOCALAPPDATA%\Fangcun`
  on upgrade and uninstall. After the first successful managed Gateway start,
  the Host disables only `\Codex Remote Personal Gateway` and reversibly renames
  only `Fangcun Gateway.lnk` in the current user's Startup directory; it
  records completion in `desktop.json` only when both operations succeed.

The shell never widens the accepted WebView origin or substitutes a wildcard port.
