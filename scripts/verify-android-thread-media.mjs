const endpoint = process.env.FANGCUN_CDP ?? "http://127.0.0.1:9222/json";
const threadId = process.env.FANGCUN_TEST_THREAD_ID;
const pairingCode = process.env.FANGCUN_PAIR_CODE ?? null;
const expectedOrigin = process.env.FANGCUN_EXPECTED_ORIGIN ?? null;
const clickDocument = process.env.FANGCUN_CLICK_DOCUMENT === "1";
const requireImage = process.env.FANGCUN_REQUIRE_IMAGE !== "0";
if (!threadId) throw new Error("FANGCUN_TEST_THREAD_ID is required");

const targets = await fetch(endpoint).then((response) => response.json());
const expectedHost = process.env.FANGCUN_EXPECTED_HOST ?? "relay.example.com";
const page = targets.find((target) => target.type === "page"
  && (expectedOrigin === null ? target.url.includes(expectedHost) : target.url.startsWith(expectedOrigin)));
if (!page) throw new Error("Android Fangcun WebView target not found");
const gatewayOrigin = new URL(page.url).origin;

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let sequence = 0;
const pending = new Map();
const mediaResponses = [];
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
  if (message.method === "Network.responseReceived" && message.params.response.url.includes("/media/")) {
    mediaResponses.push({ url: message.params.response.url, status: message.params.response.status, mimeType: message.params.response.mimeType });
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
await send("Runtime.enable");
if (pairingCode !== null) {
  const pairing = await send("Runtime.evaluate", {
    expression: `(async () => {
      const response = await fetch('/api/v1/pairing/complete', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: ${JSON.stringify(pairingCode)}, deviceName: 'Android public media test' }),
      });
      const body = await response.json();
      if (!response.ok) return { status: response.status, error: body?.error?.code || 'PAIRING_FAILED' };
      localStorage.setItem('fangcun.csrf.v1', body.data.csrfToken);
      return { status: response.status };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (pairing.exceptionDetails) throw new Error(`Android pairing script failed: ${pairing.exceptionDetails.text}: ${pairing.exceptionDetails.exception?.description ?? "unknown error"}`);
  if (pairing.result.value.status !== 200) throw new Error(`Android pairing failed: ${JSON.stringify(pairing.result.value)}`);
}
await send("Page.navigate", { url: `${gatewayOrigin}/threads/${encodeURIComponent(threadId)}` });
await new Promise((resolve) => setTimeout(resolve, 3_000));

const evaluation = await send("Runtime.evaluate", {
  expression: `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (let attempt = 0; attempt < 120 && !document.querySelector('.timeline'); attempt += 1) await wait(100);
    let loads = 0;
    for (; loads < 20; loads += 1) {
      const image = document.querySelector('.message-assistant img[src*="/media/"]');
      const liveLabels = [...document.querySelectorAll('.activity-group-title')].map((element) => element.textContent || '');
      if (!${JSON.stringify(requireImage)} && liveLabels.some((label) => /思考 \d/.test(label))) {
        return { href: location.href, loads, image: null, document: null, thinkingLabel: liveLabels.find((label) => /思考 \d/.test(label)), localPathVisible: false };
      }
      if (image) {
        if (!image.complete) await new Promise((resolve) => { image.addEventListener('load', resolve, { once: true }); image.addEventListener('error', resolve, { once: true }); setTimeout(resolve, 10000); });
        image.scrollIntoView({ block: 'center' });
        await wait(500);
        const labels = [...document.querySelectorAll('.activity-group-title')].map((element) => element.textContent || '');
        const assistant = image.closest('.message-assistant');
        let previous = assistant?.previousElementSibling || null;
        while (previous && !previous.classList.contains('activity-group')) previous = previous.previousElementSibling;
        const documentLink = document.querySelector('.message-assistant a[href^="/markdown-preview"], .message-assistant a[href*="/media/"]');
        const documentInfo = documentLink ? { href: documentLink.getAttribute('href'), text: documentLink.textContent } : null;
        return {
          href: location.href,
          loads,
          image: { src: image.getAttribute('src'), complete: image.complete, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight },
          document: documentInfo,
          thinkingLabel: labels.find((label) => /思考 \\d/.test(label)) || null,
          imageThinkingLabel: previous?.querySelector('.activity-group-title')?.textContent || null,
          localPathVisible: document.body.innerText.includes('\\\\.runtime\\\\pairing\\\\public-pairing.png'),
        };
      }
      const button = [...document.querySelectorAll('button')].find((element) => element.textContent?.includes('加载更早消息'));
      if (!button) break;
      button.click();
      await wait(1_000);
      for (let tick = 0; tick < 120 && [...document.querySelectorAll('button')].some((element) => element.textContent?.includes('正在加载')); tick += 1) await wait(100);
      await wait(250);
    }
    const labels = [...document.querySelectorAll('.activity-group-title')].map((element) => element.textContent || '');
    return { href: location.href, loads, image: null, thinkingLabel: labels.find((label) => /思考 \\d/.test(label)) || null, localPathVisible: document.body.innerText.includes('\\\\.runtime\\\\pairing') };
  })()`,
  awaitPromise: true,
  returnByValue: true,
});

let preview = null;
if (clickDocument && evaluation.result.value.document?.href) {
  const previewUrl = new URL(evaluation.result.value.document.href, gatewayOrigin).toString();
  await send("Page.navigate", { url: previewUrl });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const previewEvaluation = await send("Runtime.evaluate", {
    expression: `({
      href: location.href,
      title: document.querySelector('.markdown-preview-header strong')?.textContent || null,
      modes: [...document.querySelectorAll('.markdown-preview-toolbar button')].map((button) => button.textContent),
      renderedHeading: document.querySelector('.markdown-preview-document h1, .markdown-preview-document h2')?.textContent || null,
      sourceVisible: Boolean(document.querySelector('.markdown-preview-source')),
    })`,
    returnByValue: true,
  });
  preview = previewEvaluation.result.value;
  const sourceEvaluation = await send("Runtime.evaluate", {
    expression: `(async () => {
      document.querySelectorAll('.markdown-preview-toolbar button')[1]?.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
      return {
        sourceVisible: Boolean(document.querySelector('.markdown-preview-source')),
        sourceStart: document.querySelector('.markdown-preview-source')?.textContent?.slice(0, 80) || null,
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  preview = { ...preview, ...sourceEvaluation.result.value };
}
const result = { page: { ...evaluation.result.value, preview }, mediaResponses };
socket.close();
console.log(JSON.stringify(result, null, 2));
if (requireImage && (!result.page.image || !result.page.image.complete || result.page.image.naturalWidth <= 0 || result.page.image.naturalHeight <= 0)) process.exitCode = 2;
if (!result.page.thinkingLabel) process.exitCode = 3;
if (result.page.localPathVisible) process.exitCode = 4;
if (!result.mediaResponses.some((response) => response.status === 200 && response.mimeType.startsWith("image/"))) process.exitCode = 5;
