const endpoint = process.env.FANGCUN_CDP ?? "http://127.0.0.1:9222/json";
const expectedOrigin = process.env.FANGCUN_EXPECTED_ORIGIN;
const previewPath = process.env.FANGCUN_HTML_PREVIEW_PATH;
const expectedImages = Number.parseInt(process.env.FANGCUN_EXPECTED_IMAGES ?? "1", 10);

if (!expectedOrigin || !previewPath) {
  throw new Error("FANGCUN_EXPECTED_ORIGIN and FANGCUN_HTML_PREVIEW_PATH are required");
}

const targets = await fetch(endpoint).then((response) => response.json());
const page = targets.find((target) => target.type === "page" && target.url.startsWith(expectedOrigin));
if (!page) throw new Error("Android Fangcun WebView target not found");

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let sequence = 0;
const pending = new Map();
const responses = [];
const failures = [];
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  if (message.id !== undefined) {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
    return;
  }
  if (message.method === "Network.responseReceived") {
    const { response, type } = message.params;
    if (response.url.includes("/media/")) {
      responses.push({ url: response.url, status: response.status, mimeType: response.mimeType, type, fromDiskCache: response.fromDiskCache });
    }
  }
  if (message.method === "Network.loadingFailed") {
    failures.push({ requestId: message.params.requestId, type: message.params.type, errorText: message.params.errorText, blockedReason: message.params.blockedReason ?? null });
  }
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
await send("Network.setCacheDisabled", { cacheDisabled: true });
await send("Runtime.enable");
const previewUrl = new URL(previewPath, expectedOrigin).toString();
await send("Page.navigate", { url: previewUrl });
await new Promise((resolve) => setTimeout(resolve, 2_000));
const verifiedImages = [];
for (let index = 0; index < expectedImages; index += 1) {
  await send("Runtime.evaluate", { expression: `document.images[${index}]?.scrollIntoView({ block: 'center' })` });
  let dimensions = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const inspected = await send("Runtime.evaluate", {
      expression: `(() => { const image = document.images[${index}]; return image ? { complete: image.complete, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight } : null; })()`,
      returnByValue: true,
    });
    dimensions = inspected.result.value;
    if (dimensions?.complete && dimensions.naturalWidth > 0 && dimensions.naturalHeight > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  verifiedImages.push({ index, ...dimensions });
}

const evaluation = await send("Runtime.evaluate", {
  expression: `(() => {
    const images = [...document.images];
    return {
      href: location.href,
      title: document.title,
      readyState: document.readyState,
      imageCount: images.length,
      loadedCount: images.filter((image) => image.complete && image.naturalWidth > 0 && image.naturalHeight > 0).length,
      failedCount: images.filter((image) => image.complete && (image.naturalWidth <= 0 || image.naturalHeight <= 0)).length,
      allProtectedMedia: images.every((image) => /^\\/api\\/v1\\/threads\\/[^/]+\\/media\\/[0-9a-f]{40}(?:\\?|$)/.test(image.getAttribute('src') || '')),
      firstImages: images.slice(0, 5).map((image) => ({ src: image.getAttribute('src'), complete: image.complete, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight })),
      bodyTextStart: document.body?.innerText?.slice(0, 120) || null,
    };
  })()`,
  returnByValue: true,
});

if (evaluation.exceptionDetails) throw new Error(evaluation.exceptionDetails.text);
const pageResult = evaluation.result.value;
const result = {
  page: pageResult,
  sequentiallyVerifiedImages: verifiedImages.filter((image) => image.complete && image.naturalWidth > 0 && image.naturalHeight > 0).length,
  previewResponse: responses.find((response) => response.url === previewUrl) ?? null,
  imageResponses: responses.filter((response) => response.type === "Image"),
  failures,
};
socket.close();
console.log(JSON.stringify(result, null, 2));

if (pageResult.href !== previewUrl) process.exitCode = 2;
if (pageResult.imageCount !== expectedImages || result.sequentiallyVerifiedImages !== expectedImages || pageResult.failedCount !== 0) process.exitCode = 3;
if (!pageResult.allProtectedMedia) process.exitCode = 4;
if (result.previewResponse?.status !== 200) process.exitCode = 5;
const uniqueSuccessfulImages = new Set(result.imageResponses.filter((response) => response.status === 200 && response.mimeType.startsWith("image/")).map((response) => response.url));
if (uniqueSuccessfulImages.size !== expectedImages) process.exitCode = 6;
if (failures.some((failure) => failure.type === "Image")) process.exitCode = 7;
