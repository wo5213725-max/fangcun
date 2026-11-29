# 方寸 Android

This is an Android WebView shell for the Fangcun PWA. It contains no bundled gateway. The packaged Web assets provide the first-launch and recovery UI; normal operation points the shell at the Windows Gateway.

## Build

Open `apps/android` in Android Studio, or use a Gradle installation with Java 17:

```text
gradle assembleDebug
```

The project uses Android Gradle Plugin 9.2.0, compile/target SDK 36, and min SDK 26. Android Studio will download the matching Android SDK and Gradle plugin if they are not already present.

## Runtime behavior

Current release: **1.6.9 / versionCode 38**. Downloaded original source files are saved directly into public device storage (`DCIM/Fangcun` for images and videos, `Music/Fangcun` for audio, and `Download/Fangcun` for documents and other files) via Android MediaStore so they appear immediately in the system Gallery and File Manager. Normal pages use the web bottom navigation: Tasks / DSH / Settings. Pending requests are a compact Settings entry, with their count retained on the Settings tab. There is no native top switcher. DSH uses the existing Relay LAN/public origin and its durable device authorization. The desktop Gateway and DSH connector must both be updated. No separate DSH QR pairing or temporary internet tunnel is needed inside this App. An unavailable DSH shows recovery actions and read-only foreground retries; TLS, authorization and permanent-route errors do not trigger automatic retries. Preview mode displays an explicit DSH setup message.

- The web bottom navigation switches between separate Codex and DSH WebViews during normal operation, preserving their page state and unsent text. Native recovery screens provide a compact fallback bottom navigation. DSH loads only from the selected Gateway origin under `/dsh/` and has no Codex native JavaScript bridges. Both use Android's same-origin cookies. The selected provider is remembered across Activity recreation; Android process death or a renderer crash may discard unsent page state.
- DSH has an explicit Scan to connect action in its session header and native connection screen. It explains that the QR comes from the Relay desktop control center. The existing QR validation and draft protection remain in use; the internal pairing page carries only the local `next=dsh` marker and returns to DSH after successful pairing. Cold DSH loading shows its connection actions immediately, and an authorization failure keeps the user in this DSH connection screen.
- Codex restores its original edge-to-edge top layout. Native status-bar padding is retained for DSH and recovery screens; Codex instead supplies its top inset to the web page. Mobile headers, sheets and image controls use the greater of that inset and the browser safe area, so the page background reaches the status bar while titles and controls remain below it. Bottom navigation and DSH pairing behavior are unchanged.
- An automatic LAN/public origin change waits while either the Codex composer or DSH `#prompt` contains unsent work. An explicit address change asks before discarding it. DSH requires the Gateway's authenticated `/dsh/` integration; if Relay pairing expires the native recovery view offers QR pairing.
- The app stores a same-Wi-Fi `http://<private IPv4>:43127` address, an HTTPS public address, and an Auto / Wi-Fi / public selection. Auto selects validated Wi-Fi first and retries the other saved origin once for ordinary connection failures. Credentials, subpaths, queries, and fragments are rejected.
- First setup offers a native QR scanner. Version 1.5.7 accepts a valid `/pair#pair=...` QR link before any address has been saved and persists its validated LAN or HTTPS origin. Auto reuses the only saved endpoint even before Wi-Fi validation completes, so reopening does not return to setup. Later scans still accept only saved endpoints; a raw code still requires an existing address.
- The WebView allows only its exact active Gateway origin; other HTTP(S) links are handed to the system browser. The two origins have separate first-party cookies, so each needs its own pairing.
- Paired-device authorization is permanent on the Gateway until logout or manual revocation, including existing devices. Authenticated HTTP access renews the same browser cookie for up to 400 days of retention; clearing app login data or staying disconnected beyond browser retention still requires pairing again.
- `fangcun://settings/gateway` opens the native address dialog. A narrow native bridge accepts only validated task-completion events from the configured Gateway origin and turns them into Android notifications.
- JavaScript, DOM storage, and first-party cookies are enabled for the PWA. File/content access, mixed content, and third-party cookies are disabled.
- Main-frame loading failures show native **Retry** and **Change Address** actions. HTML file inputs use the platform file picker.
- Android 13+ asks for notification permission. Version 1.4.8 starts a low-importance native foreground monitor and verifies an Auto-mode target with that origin's own paired health cookie before changing the visible WebView. Unreachable or unpaired LAN/public targets therefore cannot trigger reload loops. Stored origins are canonicalized before navigation and polling. The monitor keeps one completion-transition baseline across origin changes, shares only each origin's own first-party cookies, and posts only validated completed-turn transitions. A small ongoing “monitoring” notification remains visible while it is active. Completion alerts are deduplicated and open the validated matching thread. Force-stopping the app, losing Gateway connectivity, or OEM process termination still prevents delivery; this build does not use FCM or another cloud push provider.
- The hosted settings page checks a no-cache update manifest. Version 1.4.8 can download a same-origin APK, verify its published SHA-256, request per-app unknown-source permission when needed, and open Android's system installer. Package name and signing-certificate checks remain enforced by Android.

The app intentionally leaves Android's normal certificate-error handling in place: invalid HTTPS certificates are not bypassed.
