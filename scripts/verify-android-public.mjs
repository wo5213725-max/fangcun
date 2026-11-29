const endpoint = process.env.FANGCUN_CDP ?? "http://127.0.0.1:9222/json";
const observeMs = Number(process.env.FANGCUN_OBSERVE_MS ?? 30_000);
const apkPath = process.env.FANGCUN_APK_PATH ?? null;
const expectedApkSha256 = process.env.FANGCUN_APK_SHA256?.toLowerCase() ?? null;

const targets = await fetch(endpoint).then((response) => {
  if (!response.ok) throw new Error(`CDP target list failed (${response.status})`);
  return response.json();
});
const expectedHost = process.env.FANGCUN_EXPECTED_HOST ?? "relay.example.com";
const page = targets.find((target) => target.type === "page" && target.url.includes(expectedHost));
if (page === undefined) throw new Error("Android Fangcun WebView target not found");

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let sequence = 0;
const pending = new Map();
const events = [];
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  if (message.id !== undefined) {
    const request = pending.get(message.id);
    if (request === undefined) return;
    pending.delete(message.id);
    if (message.error !== undefined) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
    return;
  }
  if (message.method !== undefined) events.push({ ...message, receivedAt: Date.now() });
});

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

await send("Page.enable");
await send("Network.enable");
await send("Runtime.enable");
events.length = 0;
const observationStartedAt = Date.now();
await send("Page.reload", { ignoreCache: true });
await new Promise((resolve) => setTimeout(resolve, observeMs));

const evaluated = await send("Runtime.evaluate", {
  expression: `(async () => ({
    href: location.href,
    title: document.title,
    visibleText: document.body.innerText.slice(0, 600),
    health: await fetch('/api/v1/health', { credentials: 'include' })
      .then((response) => ({ status: response.status, contentType: response.headers.get('content-type') }))
      .catch((error) => ({ error: String(error) })),
    navigation: performance.getEntriesByType('navigation').map((entry) => ({
      type: entry.type,
      duration: Math.round(entry.duration),
      responseStatus: entry.responseStatus,
    })),
    apiResources: performance.getEntriesByType('resource')
      .filter((entry) => entry.name.includes('/api/'))
      .slice(-30)
      .map((entry) => ({
        pathname: new URL(entry.name).pathname,
        initiatorType: entry.initiatorType,
        duration: Math.round(entry.duration),
        transferSize: entry.transferSize,
      })),
  }))()`,
  awaitPromise: true,
  returnByValue: true,
});
const apkEvaluation = apkPath === null ? null : await send("Runtime.evaluate", {
  expression: `(async () => {
    const response = await fetch(${JSON.stringify(apkPath)}, { cache: 'no-store' });
    const bytes = await response.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return {
      status: response.status,
      bytes: bytes.byteLength,
      sha256: [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
    };
  })()`,
  awaitPromise: true,
  returnByValue: true,
});

const createdSockets = events.filter((event) => event.method === "Network.webSocketCreated");
const socketTimeline = events
  .filter((event) => [
    "Network.webSocketCreated",
    "Network.webSocketHandshakeResponseReceived",
    "Network.webSocketClosed",
    "Network.webSocketFrameError",
  ].includes(event.method))
  .map((event) => ({
    afterMs: event.receivedAt - observationStartedAt,
    method: event.method,
    requestId: event.params.requestId,
    url: event.params.url,
    status: event.params.response?.status,
    error: event.params.errorMessage,
  }));
const result = {
  observedMs: observeMs,
  pageNavigations: events
    .filter((event) => event.method === "Page.frameNavigated")
    .map((event) => event.params.frame.url),
  documentResponses: events
    .filter((event) => event.method === "Network.responseReceived" && event.params.type === "Document")
    .map((event) => ({
      url: event.params.response.url,
      status: event.params.response.status,
      protocol: event.params.response.protocol,
      fromCache: Boolean(event.params.response.fromDiskCache || event.params.response.fromServiceWorker),
    })),
  webSocketsCreated: createdSockets.map((event) => event.params.url),
  webSocketHandshakes: events
    .filter((event) => event.method === "Network.webSocketHandshakeResponseReceived")
    .map((event) => ({
      url: createdSockets.find((created) => created.params.requestId === event.params.requestId)?.params.url,
      status: event.params.response.status,
      protocol: event.params.response.headers?.["Sec-WebSocket-Protocol"]
        ?? event.params.response.headers?.["sec-websocket-protocol"],
    })),
  webSocketClosed: events.filter((event) =>
    event.method === "Network.webSocketClosed"
      && createdSockets.some((created) => created.params.requestId === event.params.requestId),
  ).length,
  socketTimeline,
  loadingFailures: events
    .filter((event) => event.method === "Network.loadingFailed")
    .map((event) => ({
      type: event.params.type,
      error: event.params.errorText,
      canceled: event.params.canceled,
    })),
  page: evaluated.result.value,
  apk: apkEvaluation?.result.value ?? null,
};

socket.close();
console.log(JSON.stringify(result, null, 2));

if (result.pageNavigations.length !== 1) process.exitCode = 2;
if (result.documentResponses.some((response) => response.status !== 200)) process.exitCode = 3;
if (result.webSocketHandshakes.length !== 1 || result.webSocketHandshakes[0].status !== 101) process.exitCode = 4;
if (result.webSocketClosed !== 0) process.exitCode = 5;
if (result.loadingFailures.some((failure) => failure.type === "Document")) process.exitCode = 6;
if (result.page.health.status !== 200) process.exitCode = 7;
if (expectedApkSha256 !== null && (result.apk?.status !== 200 || result.apk.sha256 !== expectedApkSha256)) {
  process.exitCode = 8;
}
