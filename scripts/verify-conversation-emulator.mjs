import { execFile as execFileCallback, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";

const execFile = promisify(execFileCallback);
const root = resolve(import.meta.dirname, "..");
const adb = join(root, ".tools", "android-toolchain", "sdk", "platform-tools", "adb.exe");
const serial = process.env.FANGCUN_EMULATOR_SERIAL ?? "emulator-5554";
const port = Number(process.env.FANGCUN_EMULATOR_FIXTURE_PORT ?? 9_433);
const origin = `http://127.0.0.1:${port}`;
const output = join(root, "dist");
const fixtureThreadId = "emulator-fixture-thread";
const fixtureTurnId = "emulator-fixture-turn";
const fixtureReasoningId = "emulator-fixture-reasoning";

function run(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32", ...options });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => code === 0
      ? resolveRun()
      : rejectRun(new Error(`${command} ${args.join(" ")} exited with ${String(code ?? signal)}`)));
  });
}

async function waitFor(condition, description, timeoutMs = 15_000, intervalMs = 100) {
  const end = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < end) {
    try {
      const value = await condition();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
  throw new Error(`Timed out waiting for ${description}${lastError instanceof Error ? `: ${lastError.message}` : ""}`);
}

class Cdp {
  #socket;
  #pending = new Map();
  #sequence = 0;

  static async connect() {
    const targets = await fetch("http://127.0.0.1:9222/json/list", { signal: AbortSignal.timeout(5_000) }).then((response) => response.json());
    const target = targets.find((entry) => entry.type === "page" && typeof entry.webSocketDebuggerUrl === "string");
    if (target === undefined) throw new Error("No Android WebView CDP page was available on port 9222");
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    return cdp;
  }

  constructor(url) {
    this.#socket = new WebSocket(url);
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.#socket.addEventListener("open", () => resolveReady(), { once: true });
      this.#socket.addEventListener("error", () => rejectReady(new Error("Android WebView CDP connection failed")), { once: true });
    });
    this.#socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id === undefined) return;
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  send(method, params = {}) {
    return new Promise((resolveRequest, rejectRequest) => {
      const id = ++this.#sequence;
      this.#pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const response = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails !== undefined) throw new Error(response.exceptionDetails.text ?? "CDP evaluation failed");
    return response.result.value;
  }

  async screenshot(name) {
    const response = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(join(output, name), Buffer.from(response.data, "base64"));
  }

  close() {
    this.#socket.close();
  }
}

function fixtureRpc(state, manager) {
  const fixtureThread = () => ({
    id: fixtureThreadId,
    name: "Android WebView fixture",
    title: "Android WebView fixture",
    cwd: root,
    path: state.rolloutPath,
    status: state.complete ? "completed" : "inProgress",
  });
  const turn = () => ({
    id: fixtureTurnId,
    status: state.complete ? "completed" : "inProgress",
    startedAt: Math.floor(state.startedAtMs / 1_000),
    ...(state.complete ? { durationMs: state.completedDurationMs } : {}),
    items: [{
      id: fixtureReasoningId,
      type: "reasoning",
      summary: ["Fixture reasoning is active."],
      ...(state.complete ? { durationMs: state.completedDurationMs } : {}),
    }],
  });
  return async (method) => {
    switch (method) {
      case "thread/list": return { data: [fixtureThread()], nextCursor: null };
      case "project/list": return { data: [], nextCursor: null };
      case "thread/read": return { thread: fixtureThread() };
      case "thread/turns/list": return { data: [turn()], nextCursor: null };
      case "thread/queue/list": return { data: [], nextCursor: null };
      case "model/list": return { data: [{ id: "fixture-model", displayName: "Fixture model" }], nextCursor: null };
      case "account/rateLimits/read": return { rateLimits: { limitId: "fixture", usedPercent: 0 } };
      case "collaborationMode/list": return { data: [] };
      case "permissionProfile/list": return { data: [], nextCursor: null };
      case "turn/interrupt": {
        state.complete = true;
        state.completedDurationMs = Math.max(1_000, Date.now() - state.startedAtMs);
        await appendFile(state.rolloutPath, `${JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: fixtureTurnId,
            started_at_ms: state.startedAtMs,
            completed_at_ms: state.startedAtMs + state.completedDurationMs,
            item: { id: fixtureReasoningId, type: "reasoning" },
          },
        })}\n`, "utf8");
        manager.emit("notification", { method: "item/completed", params: { threadId: fixtureThreadId, turnId: fixtureTurnId, item: { id: fixtureReasoningId, type: "reasoning", durationMs: state.completedDurationMs } } });
        manager.emit("notification", { method: "turn/completed", params: { threadId: fixtureThreadId, turnId: fixtureTurnId } });
        return { stopped: true };
      }
      default: throw new Error(`Unexpected fixture RPC method: ${method}`);
    }
  };
}

async function pairInWebView(cdp, code) {
  const paired = await cdp.evaluate(`(async () => {
    const response = await fetch('/api/v1/pairing/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: ${JSON.stringify(code)}, deviceName: 'Android WebView fixture' })
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body?.error?.message || 'Pairing failed');
    localStorage.setItem('fangcun.csrf.v1', body.data.csrfToken);
    return { paired: true, csrfLength: body.data.csrfToken.length };
  })()`);
  if (paired?.paired !== true || paired.csrfLength < 32) throw new Error("WebView pairing did not create a valid CSRF session");
}

function durationSecondsIn(text, label) {
  const match = new RegExp(`${label}\\s+(\\d+)秒`, "u").exec(text);
  return match === null ? null : Number(match[1]);
}

async function measureWebViewClock(cdp) {
  const hostBeforeMs = Date.now();
  const clientNowMs = await cdp.evaluate("Date.now()");
  const hostAfterMs = Date.now();
  const hostMidpointMs = Math.round((hostBeforeMs + hostAfterMs) / 2);
  return {
    hostBeforeMs,
    hostAfterMs,
    hostMidpointMs,
    clientNowMs,
    roundTripMs: hostAfterMs - hostBeforeMs,
    clientMinusHostMidpointMs: clientNowMs - hostMidpointMs,
  };
}

async function main() {
  await run("pnpm.cmd", ["--filter", "@fangcun/web", "build"]);
  await run("pnpm.cmd", ["--filter", "@fangcun/gateway", "build"]);
  await execFile(adb, ["-s", serial, "wait-for-device"]);
  await execFile(adb, ["-s", serial, "reverse", `tcp:${port}`, `tcp:${port}`]);

  const { createGateway } = await import("../apps/gateway/dist/server.js");
  const dataDir = await mkdtemp(join(tmpdir(), "fangcun-emulator-fixture-"));
  const codexHome = join(dataDir, "codex-home");
  const rolloutPath = join(codexHome, "sessions", "fixture.jsonl");
  await mkdir(join(codexHome, "sessions"), { recursive: true });
  await writeFile(rolloutPath, "", "utf8");
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  const controlToken = randomBytes(32).toString("base64url");
  const config = {
    host: "127.0.0.1",
    port,
    dataDir,
    workspaceRoot: root,
    webRoot: join(root, "apps", "web", "dist"),
    codexPath: join(process.env.LOCALAPPDATA ?? "", "OpenAI", "Codex", "bin", "codex.exe"),
    allowedOrigins: new Set([origin]),
    // The fixture is served through adb reverse on loopback HTTP, so its
    // paired device needs the Gateway's explicitly non-Secure LAN cookie.
    lanOrigins: new Set([origin]),
    clientOrigins: { lan: [origin], public: [] },
    controlToken,
    controlTokenPath: null,
    requestTimeoutMs: 30_000,
  };
  const gateway = await createGateway(config);
  let cdp = null;
  try {
    // Do not launch the personal Codex app-server. The isolated Gateway uses
    // its actual HTTP/auth/pending source while the RPC peer is a fixture.
    Object.defineProperties(gateway.manager, {
      status: { configurable: true, value: { state: "ready", compatible: true, codexVersion: "fixture", lastError: null } },
      canWrite: { configurable: true, value: true },
    });
    gateway.manager.start = async () => undefined;
    await gateway.start();
    gateway.manager.emit("state", gateway.manager.status);

    const state = { startedAtMs: Date.now() - 200, complete: false, completedDurationMs: 0, rolloutPath };
    const responses = [];
    gateway.manager.request = fixtureRpc(state, gateway.manager);
    gateway.manager.respond = (id, response) => { responses.push({ id, response }); };
    gateway.manager.emit("notification", { method: "item/started", params: { threadId: fixtureThreadId, turnId: fixtureTurnId, startedAtMs: state.startedAtMs, item: { id: fixtureReasoningId, type: "reasoning" } } });
    gateway.manager.emit("request", {
      id: 7001,
      method: "item/tool/requestUserInput",
      params: {
        threadId: fixtureThreadId,
        turnId: fixtureTurnId,
        reason: "Fixture choice for Android WebView verification",
        questions: [{
          id: "route",
          header: "Delivery route",
          question: "Choose the fixture route",
          options: [
            { label: "Conservative", description: "Fixture option A" },
            { label: "Direct", description: "Fixture option B" },
          ],
        }],
      },
    });

    const pairing = await fetch(`${origin}/api/v1/admin/pairing`, {
      method: "POST",
      headers: { Authorization: `Bearer ${controlToken}`, "Content-Type": "application/json" },
      body: "{}",
    }).then(async (response) => {
      if (!response.ok) throw new Error(`Fixture pairing code request failed (${response.status})`);
      return response.json();
    });
    const code = pairing.data?.code;
    if (typeof code !== "string") throw new Error("Fixture Gateway did not issue a pairing code");

    cdp = await Cdp.connect();
    // Start at the pairing route so the app does not issue unauthenticated
    // thread queries before this fixture stores its genuine Gateway session.
    await cdp.send("Page.navigate", { url: `${origin}/pair` });
    await waitFor(() => cdp.evaluate("document.readyState === 'complete'"), "WebView pairing page load");
    await pairInWebView(cdp, code);
    await cdp.send("Page.navigate", { url: `${origin}/threads/${fixtureThreadId}` });
    await waitFor(() => cdp.evaluate("Boolean(document.querySelector('.thread-page'))"), "fixture thread render");
    await waitFor(() => cdp.evaluate("document.body.innerText.includes('Conservative') && document.body.innerText.includes('Direct')"), "fixture choices render");
    const webViewClock = await measureWebViewClock(cdp);
    await waitFor(() => cdp.evaluate("(document.querySelector('.activity-group-toggle')?.innerText || '').includes('思考累计')"), "initial live reasoning duration");

    const firstClock = await cdp.evaluate("document.querySelector('.activity-group-toggle')?.innerText || ''");
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_150));
    const secondClock = await cdp.evaluate("document.querySelector('.activity-group-toggle')?.innerText || ''");
    const firstSeconds = durationSecondsIn(firstClock, "思考累计");
    const secondSeconds = durationSecondsIn(secondClock, "思考累计");
    if (firstSeconds === null || secondSeconds === null || secondSeconds <= firstSeconds) {
      throw new Error(`Reasoning clock did not increment once per second: ${JSON.stringify({ firstClock, secondClock })}`);
    }
    await cdp.screenshot("emulator-reasoning-live.png");

    const selected = await cdp.evaluate(`(() => {
      const label = [...document.querySelectorAll('.answer-options label')].find((entry) => entry.innerText.includes('Conservative'));
      if (!(label instanceof HTMLElement)) return false;
      label.click();
      return true;
    })()`);
    if (selected !== true) throw new Error("Fixture choice could not be selected in the Android WebView");
    await waitFor(() => cdp.evaluate("document.querySelector('.answer-options input[value=Conservative]')?.checked === true"), "selected fixture choice state");
    await cdp.screenshot("emulator-choice-selected.png");
    const submitted = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((entry) => entry.innerText.includes('提交回答'));
      if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
      button.click();
      return true;
    })()`);
    if (submitted !== true) throw new Error("Fixture choice submit button was unavailable after selection");
    await waitFor(() => responses.length === 1, "PendingController resolution round trip");
    const answerResponse = responses[0];
    const answer = answerResponse?.response?.answers?.route?.answers?.[0];
    if (answerResponse?.id !== 7001 || answer !== "Conservative") {
      throw new Error(`PendingController did not receive the selected answer: ${JSON.stringify(answerResponse)}`);
    }
    await waitFor(() => cdp.evaluate("!document.body.innerText.includes('Choose the fixture route')"), "resolved pending card removal");

    const stopped = await cdp.evaluate(`(() => {
      const button = document.querySelector('button.stop-button');
      if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
      button.click();
      return true;
    })()`);
    if (stopped !== true) throw new Error("Fixture stop button was unavailable while the turn was active");
    await waitFor(() => cdp.evaluate("(document.querySelector('.activity-group-toggle')?.innerText || '').includes('已完成')"), "completed reasoning activity");
    const stoppedClock = await cdp.evaluate("document.querySelector('.activity-group-toggle')?.innerText || ''");
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_150));
    const settledClock = await cdp.evaluate("document.querySelector('.activity-group-toggle')?.innerText || ''");
    if (stoppedClock !== settledClock) {
      throw new Error(`Reasoning clock kept changing after the turn stopped: ${JSON.stringify({ stoppedClock, settledClock })}`);
    }
    await cdp.screenshot("emulator-reasoning-stopped.png");
    console.log(JSON.stringify({
      status: "passed",
      fixture: "isolated real Gateway with real AuthService and PendingController; fixture app-server responses only",
      webViewClock,
      clock: { firstClock, secondClock, stoppedClock },
      choiceResolution: answerResponse,
      screenshots: [
        join(output, "emulator-reasoning-live.png"),
        join(output, "emulator-choice-selected.png"),
        join(output, "emulator-reasoning-stopped.png"),
      ],
    }, null, 2));
  } finally {
    cdp?.close();
    await gateway.close().catch(() => undefined);
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    await rm(dataDir, { recursive: true, force: true });
    await execFile(adb, ["-s", serial, "reverse", "--remove", `tcp:${port}`]).catch(() => undefined);
  }
}

await main();
