import { copyFile, link, mkdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { GatewayConfig } from "../config.js";
import type { ArtifactStore } from "../files/artifact-store.js";

const GET_PATHS = new Set(["/", "/api/status", "/api/session/stream", "/brand-logo/light", "/brand-logo/dark", "/app-icon"]);
const DSH_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

// Match the existing Relay mobile tabs. The DSH chat keeps its original full
// height, just as Relay hides its bottom tabs inside an individual conversation.
const DSH_NAV_STYLE = `<style>
body{--relay-nav-h:calc(69px + env(safe-area-inset-bottom))}
.shell{height:calc(var(--app-height,100dvh) - var(--relay-nav-h))!important}
body.chat-open{--relay-nav-h:0px}
body.chat-open .relay-app-nav{display:none}
html[data-relay-embed="1"]{--relay-nav-h:0px}
html[data-relay-embed="1"] body{--relay-nav-h:0px}
html[data-relay-embed="1"] .relay-app-nav{display:none}
html[data-relay-embed="1"] .shell{max-width:min(100%,960px);width:100%;padding:12px 24px 16px}
.relay-app-nav{position:fixed;z-index:30;display:grid;grid-template-columns:repeat(4,1fr);left:0;right:0;bottom:0;max-width:760px;margin:auto;min-height:calc(69px + env(safe-area-inset-bottom));padding:7px 8px env(safe-area-inset-bottom);border-top:1px solid var(--line);background:rgba(248,247,243,.94);backdrop-filter:blur(20px)}
.relay-app-nav a{min-height:55px;display:grid;place-items:center;align-content:center;gap:3px;border-radius:12px;color:#777b83;text-decoration:none}
.relay-app-nav a[aria-current=page]{color:#5868eb;background:#e9ebff}
.relay-app-nav svg{display:block;width:20px;height:20px}
.relay-app-nav small{font-size:9.5px;font-weight:750;line-height:1.5}
.relay-app-nav a:focus-visible{outline:2px solid #5868eb;outline-offset:-2px}
.shell>header{gap:10px}.shell>header .brand{flex:1;min-width:0}
html[data-relay-theme="reading"]{color-scheme:dark;--paper:#1c1c1e;--sidebar:#1f1f21;--ink:#b7b7b7;--muted:#939397;--line:rgba(183,183,183,.13);--card:#242426;--hover:#29292c;--surface:#1f1f21;--brand:#a5afce}
html[data-relay-theme="reading"] .brand .light-logo{display:none}
html[data-relay-theme="reading"] .brand .dark-logo{display:block}
html[data-relay-theme="reading"] .relay-app-nav{background:#1c1c1e}
html[data-relay-theme="reading"] .relay-app-nav a{color:#939397}
html[data-relay-theme="reading"] .relay-app-nav a[aria-current=page]{color:#a5afce;background:#30343f}
html[data-relay-theme="dark"]{color-scheme:dark;--paper:#0f1013;--sidebar:#17191e;--ink:#f1f0ec;--muted:#8f939d;--line:rgba(255,255,255,.09);--card:#1d1f25;--hover:#24272e;--surface:#17191e;--brand:#7b88ff}
html[data-relay-theme="dark"] .brand .light-logo{display:none}
html[data-relay-theme="dark"] .brand .dark-logo{display:block}
html[data-relay-theme="dark"] .relay-app-nav{background:rgba(23,25,30,.95)}
html[data-relay-theme="dark"] .relay-app-nav a{color:#8f939d}
html[data-relay-theme="dark"] .relay-app-nav a[aria-current=page]{color:#7b88ff;background:rgba(88,104,235,.18)}
html[data-relay-theme="light"]{color-scheme:light;--paper:#eeece7;--sidebar:#f8f7f3;--ink:#191a1e;--muted:#777b83;--line:rgba(28,31,38,.12);--card:#fffefa;--hover:#f1f0eb;--surface:#f8f7f3;--brand:#5868eb}
html[data-relay-theme="light"] .brand .light-logo{display:block}
html[data-relay-theme="light"] .brand .dark-logo{display:none}
html[data-relay-theme="light"] .relay-app-nav{background:rgba(248,247,243,.94)}
html[data-relay-theme="light"] .relay-app-nav a{color:#777b83}
html[data-relay-theme="light"] .relay-app-nav a[aria-current=page]{color:#5868eb;background:#e9ebff}
html[data-relay-theme="system"]{color-scheme:light;--paper:#eeece7;--sidebar:#f8f7f3;--ink:#191a1e;--muted:#777b83;--line:rgba(28,31,38,.12);--card:#fffefa;--hover:#f1f0eb;--surface:#f8f7f3;--brand:#5868eb}
html[data-relay-theme="system"] .brand .light-logo{display:block}
html[data-relay-theme="system"] .brand .dark-logo{display:none}
@media(prefers-color-scheme:dark){
 html[data-relay-theme="system"]{color-scheme:dark;--paper:#0f1013;--sidebar:#17191e;--ink:#f1f0ec;--muted:#8f939d;--line:rgba(255,255,255,.09);--card:#1d1f25;--hover:#24272e;--surface:#17191e;--brand:#7b88ff}
 html[data-relay-theme="system"] .brand .light-logo{display:none}
 html[data-relay-theme="system"] .brand .dark-logo{display:block}
 html[data-relay-theme="system"] .relay-app-nav{background:rgba(23,25,30,.95)}
 html[data-relay-theme="system"] .relay-app-nav a{color:#8f939d}
 html[data-relay-theme="system"] .relay-app-nav a[aria-current=page]{color:#7b88ff;background:rgba(88,104,235,.18)}
}
</style>`;
const DSH_NAV_HTML = `<nav class="relay-app-nav" aria-label="主导航">
<a href="/antigravity"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"></rect><path d="M8 20h8m-4-4v4"></path></svg><small>反重力</small></a>
<a href="/dsh/" aria-current="page" onclick="return false"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.247 7.761a6 6 0 0 1 0 8.478"></path><path d="M19.075 4.933a10 10 0 0 1 0 14.134"></path><path d="M4.925 19.067a10 10 0 0 1 0-14.134"></path><path d="M7.753 16.239a6 6 0 0 1 0-8.478"></path><circle cx="12" cy="12" r="2"></circle></svg><small>DSH</small></a>
<a href="/threads"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"></path></svg><small>Codex</small></a>
<a href="/settings"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"></path><circle cx="12" cy="12" r="3"></circle></svg><small>设置</small></a>
</nav>`;
const DSH_CONNECT_HTML = `<a class="relay-dsh-connect" href="/pair?next=dsh" title="扫描电脑 Relay 控制中心的二维码"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="3" y="15" width="6" height="6" rx="1"/><path d="M15 15h3v3h3m0-3v-3m-6 9v-3"/></svg><span>扫码连接</span></a>`;

// The DSH UI uses its own small RPC/SSE client. Keep its requests under /dsh,
// authenticated as this Relay device; the host connector credential never leaves the PC.
const CLIENT_ADAPTER = `<script>(()=>{
const themes=new Set(['reading','dark','light','system']);
const syncTheme=()=>{try{const root=document?.documentElement;if(!root?.dataset)return;const v=localStorage?.getItem?.('fangcun.theme.v2');root.dataset.relayTheme=themes.has(v)?v:'reading';}catch{}};
syncTheme();
try{const root=document?.documentElement;if(root?.dataset){const q=new URLSearchParams(location?.search||'').get('embed')==='1';let f=false;try{f=window.self!==window.top}catch{f=true}if(q||f)root.dataset.relayEmbed='1';}}catch{}
if(typeof window?.addEventListener==='function')window.addEventListener('storage',e=>{if(!e||e.key==='fangcun.theme.v2')syncTheme();});
const originalFetch=window.fetch.bind(window);
let reconnectNeeded=false,refreshing=false,nextReadRefresh=0;
window.fetch=async function(input,init){
 const rawUrl=typeof input==='string'?input:input instanceof URL?input.href:input.url;
 const url=new URL(rawUrl,location.href);
 let options=init;
 if(url.origin===location.origin&&url.pathname.startsWith('/dsh/')){
  const reqMethod=init?.method||(typeof input==='object'&&input&&'method' in input?input.method:'')||'GET';
  const method=String(reqMethod).toUpperCase();
  if(!['GET','HEAD'].includes(method)){
   const headers=new Headers(init?.headers||(typeof input==='object'&&input&&'headers' in input?input.headers:undefined));
   const csrf=localStorage.getItem('fangcun.csrf.v1');
   if(csrf)headers.set('X-CSRF-Token',csrf);
   options={...init,headers};
  }
 }
 let response;
 try{response=await originalFetch(input,options)}catch(error){reconnectNeeded=true;throw error}
 if(url.pathname.startsWith('/dsh/')){
  let readRpc=false;
  if(url.pathname==='/dsh/api/rpc'){
   try{readRpc=['session.list','workspace.list','session.history','interaction.pending','agentPreset.list','model.list'].includes(JSON.parse(init?.body||'{}').method)}catch{}
  }
  if(response.status>=500||(response.status===400&&readRpc))reconnectNeeded=true;
  if(response.status===401){const e=document.getElementById('listError');if(e)e.textContent='请切回反重力或 Codex 完成配对后重试。';}
  if(url.pathname==='/dsh/api/status'&&response.ok&&reconnectNeeded&&!refreshing&&!document.hidden&&Date.now()>=nextReadRefresh){
   reconnectNeeded=false;refreshing=true;nextReadRefresh=Date.now()+5000;
   setTimeout(async()=>{try{
    if(typeof loadWorkspaces==='function')await loadWorkspaces();
    if(typeof loadSessions==='function')await loadSessions();
    if(typeof loadHistory==='function')await loadHistory(false);
   }catch{reconnectNeeded=true}finally{refreshing=false}},0);
  }
 }
 return response;
};
})();</script>`;

export function adaptDshHtml(html: string): string {
  const rewritten = html
    .replace(/(["'\x60])\/(api\/|brand-logo\/|app-icon(?=["'\x60?])|disconnected(?=["'\x60?])|reconnect(?=["'\x60?]))/gu, "$1/dsh/$2")
    .replace(/await loadSessions\(\);\s*await openRecentSession\(\)/gu, "await loadSessions()");
  return rewritten
    .replace("</head>", `${CLIENT_ADAPTER}${DSH_NAV_STYLE}</head>`)
    .replace("</body>", `${DSH_NAV_HTML}</body>`);
}

export function dshRecoveryHtml(): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接 DSH</title><style>body{font:16px system-ui;margin:32px;line-height:1.7;color:#f5f5f6;background:#141416;color-scheme:dark}button{font:inherit;padding:12px 20px;border-radius:12px;border:1px solid #bbb}p{max-width:32em}.relay-dsh-connect{display:inline-flex;align-items:center;gap:6px}.relay-dsh-connect svg{width:18px;height:18px}</style></head><body><h2>正在连接 DSH</h2><p>请保持电脑上的 DSH Desktop 开启。连接恢复后会自动进入，已有 Relay 配对会保留。</p><button onclick="location.reload()">重新连接</button><p>${DSH_CONNECT_HTML}</p><p>首次连接时，扫描电脑 Fangcun 控制中心的二维码，DSH 与 Codex 共用此配对。</p><p><a href="/antigravity">返回反重力</a> · <a href="/threads">打开 Codex</a></p><script>setTimeout(()=>{if(!document.hidden)location.reload();else document.addEventListener('visibilitychange',()=>location.reload(),{once:true})},4000)</script></body></html>`;
}

const dshVoicePromptSchema = z.object({
  sessionId: z.string().min(1).max(200),
  artifactId: z.string().uuid(),
  durationSec: z.number().finite().min(0).max(600).optional(),
  text: z.string().max(10_000).optional(),
  clientTimeZone: z.string().max(100).optional(),
}).strict();

const VOICE_EXT: Readonly<Record<string, string>> = {
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/aac": ".aac",
  "audio/opus": ".opus",
  "audio/webm": ".webm",
};

export function registerDshIntegration(
  app: FastifyInstance,
  settings: GatewayConfig["dsh"],
  sessionStillActive: (request: FastifyRequest) => () => boolean,
  artifacts?: ArtifactStore,
  dataDir?: string,
): void {
  const configured = settings !== undefined && (() => {
    try { const url = new URL(settings.origin); return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === ""; } catch { return false; }
  })();

  const tokenHeader = settings?.headerName ?? "x-fangcun-token";
  const credential = async (): Promise<string> => {
    if (!configured || !settings) throw new Error("DSH connector not configured");
    const token = (await readFile(settings.tokenPath, "utf8")).trim();
    if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error("DSH connector not ready");
    return token;
  };

  let activeSseCount = 0;
  let leaseTimer: ReturnType<typeof setInterval> | undefined;
  const ensureLeaseTimer = () => {
    if (leaseTimer || activeSseCount <= 0 || !configured || !settings) return;
    leaseTimer = setInterval(() => {
      if (activeSseCount <= 0) {
        clearInterval(leaseTimer);
        leaseTimer = undefined;
        return;
      }
      void credential().then((token) => fetch(`${settings.origin}/api/status`, {
        headers: { [tokenHeader]: token },
        signal: AbortSignal.timeout(3_000),
        redirect: "error",
      })).then((res) => res.body?.cancel()).catch(() => undefined);
    }, 10_000);
    leaseTimer.unref();
  };
  const stopLeaseTimerIfIdle = () => {
    if (activeSseCount <= 0 && leaseTimer) {
      clearInterval(leaseTimer);
      leaseTimer = undefined;
    }
  };
  app.addHook("onClose", async () => {
    activeSseCount = 0;
    stopLeaseTimerIfIdle();
  });

  app.get("/api/v1/integrations/dsh/status", async () => {
    try {
      const token = await credential();
      const upstream = await fetch(`${settings!.origin}/api/status`, { headers: { [tokenHeader]: token }, signal: AbortSignal.timeout(3_000), redirect: "error" });
      await upstream.body?.cancel();
      return { data: { available: upstream.ok, state: upstream.ok ? "ready" : "unavailable", path: "/dsh/" } };
    } catch { return { data: { available: false, state: "unavailable", path: "/dsh/" } }; }
  });

  app.post("/api/v1/integrations/dsh/voice-prompt", async (request, reply) => {
    const body = dshVoicePromptSchema.parse(request.body);
    if (!artifacts || !dataDir) {
      return reply.code(503).send({ error: { code: "DSH_VOICE_UNAVAILABLE", message: "当前网关未启用附件存储，无法发送语音。" } });
    }
    const record = await artifacts.get(body.artifactId);
    const baseMime = record.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (!baseMime.startsWith("audio/")) {
      return reply.code(400).send({ error: { code: "ARTIFACT_NOT_AUDIO", message: "上传的附件不是音频文件。" } });
    }
    const cleaned = basename(record.displayName).replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, "_").replace(/\.+$/u, "").trim() || "voice";
    const ext = extname(cleaned) || VOICE_EXT[baseMime] || ".m4a";
    const fileName = extname(cleaned) ? cleaned : `${cleaned}${ext}`;
    const targetDir = join(resolve(dataDir, "dsh-voice"), record.id);
    await mkdir(targetDir, { recursive: true });
    const hostPath = join(targetDir, fileName);
    if (!(await stat(hostPath).then((info) => info.isFile(), () => false))) {
      try {
        await link(record.hostPath, hostPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          await copyFile(record.hostPath, hostPath);
        }
      }
    }
    const secLabel = body.durationSec ? `（${Math.max(1, Math.round(body.durationSec))} 秒）` : "";
    const extra = body.text?.trim();
    const promptText = [
      extra || `请收听我的语音消息${secLabel}并直接回复或执行。`,
      `语音文件：${hostPath}`,
      `[语音播放 · ${fileName}](/api/v1/artifacts/${record.id}?disposition=inline)`,
    ].join("\n\n");
    const token = await credential();
    const upstream = await fetch(`${settings!.origin}/api/rpc`, {
      method: "POST",
      headers: { [tokenHeader]: token, "content-type": "application/json", origin: settings!.origin },
      body: JSON.stringify({
        method: "session.prompt",
        params: {
          sessionId: body.sessionId,
          mode: "steer",
          content: [{ type: "text", text: promptText }],
          ...(body.clientTimeZone ? { clientTimeZone: body.clientTimeZone } : {}),
        },
      }),
      signal: AbortSignal.timeout(35_000),
      redirect: "error",
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      return reply.code(503).send({ error: { code: "DSH_VOICE_FAILED", message: "发送语音到 DSH 失败，请确认 DSH Desktop 正在运行。" } });
    }
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    return { data: { ok: true, artifactId: record.id, fileName, upstream: parsed } };
  });
  app.get("/dsh", async (_request, reply) => reply.redirect("/dsh/"));
  app.route({ method: ["GET", "POST"], url: "/dsh/*", handler: async (request, reply) => {
    reply.header("Content-Security-Policy", DSH_CSP);
    const incoming = new URL(request.raw.url ?? request.url, "http://relay.invalid");
    const path = incoming.pathname.slice(4);
    if (path === "/disconnected" || path === "/reconnect") return reply.type("text/html; charset=utf-8").send(dshRecoveryHtml());
    if (!(request.method === "GET" ? GET_PATHS.has(path) : path === "/api/rpc")) return reply.code(404).send({ error: { code: "DSH_ROUTE_DENIED", message: "Unknown DSH mobile route" } });
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let validity: ReturnType<typeof setInterval> | undefined;
    let stream: Readable | undefined;
    let sseReleased = false;
    const releaseSse = () => {
      if (sseReleased) return;
      sseReleased = true;
      activeSseCount = Math.max(0, activeSseCount - 1);
      stopLeaseTimerIfIdle();
    };
    const cleanup = () => {
      clearTimeout(timeout);
      clearInterval(validity);
      controller.abort();
      if (stream && !stream.destroyed) stream.destroy();
      releaseSse();
    };
    try {
      const token = await credential();
      timeout = setTimeout(() => controller.abort(), path === "/api/rpc" ? 35_000 : 5_000);
      const upstream = await fetch(`${settings!.origin}${path}${incoming.search}`, {
        method: request.method,
        headers: { [tokenHeader]: token, "content-type": "application/json", origin: settings!.origin },
        ...(request.method === "POST" ? { body: JSON.stringify(request.body) } : {}),
        signal: controller.signal, redirect: "error",
      });
      if (upstream.status === 401 || upstream.status === 403 || upstream.status >= 500) { await upstream.body?.cancel(); throw new Error("DSH host connector unavailable"); }
      if (path === "/app-icon" && upstream.status === 404) {
        await upstream.body?.cancel();
        clearTimeout(timeout);
        return reply.redirect("/icon.svg");
      }
      const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
      const lowerType = contentType.toLowerCase();
      if (lowerType.includes("text/event-stream") && upstream.body) {
        clearTimeout(timeout);
        activeSseCount += 1;
        ensureLeaseTimer();
        const active = sessionStillActive(request);
        validity = setInterval(() => { if (!active()) cleanup(); }, 5_000);
        validity.unref();
        reply.code(upstream.status).type(contentType);
        reply.header("X-Accel-Buffering", "no");
        reply.raw.once("close", cleanup);
        reply.raw.once("error", cleanup);
        stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream<Uint8Array>);
        stream.once("close", cleanup);
        stream.once("error", cleanup);
        return reply.send(stream);
      }
      const maxBytes = 32 * 1024 * 1024;
      const chunks: Buffer[] = [];
      let total = 0;
      if (upstream.body) {
        const reader = upstream.body.getReader();
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.length;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error("DSH response exceeded maximum allowed size");
          }
          chunks.push(Buffer.from(part.value));
        }
      }
      const bytes = Buffer.concat(chunks, total);
      clearTimeout(timeout);
      reply.code(upstream.status).type(contentType);
      return reply.send(lowerType.includes("text/html") ? adaptDshHtml(bytes.toString("utf8")) : bytes);
    } catch {
      cleanup();
      return path === "/" ? reply.code(503).type("text/html; charset=utf-8").send(dshRecoveryHtml())
        : reply.code(503).send({ ok: false, code: "DSH_UNAVAILABLE", error: "DSH Desktop 暂未连接，恢复后会自动重连。" });
    }
  } });
}
