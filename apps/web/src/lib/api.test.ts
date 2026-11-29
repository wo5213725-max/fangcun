import assert from "node:assert/strict";
import test from "node:test";
import { commandId, GatewayApiError, gatewayApi, hasGatewayCapability, HEALTH_REQUEST_TIMEOUT_MS, READ_REQUEST_TIMEOUT_MS, readGatewayResponseBody, startThreadRequestBody, WRITE_REQUEST_TIMEOUT_MS } from "./api";

test("uses only methods advertised by the Gateway", () => {
  assert.equal(hasGatewayCapability({ methods: ["threads.read", "turns.start"] }, "threads.read"), true);
  assert.equal(hasGatewayCapability({ methods: ["threads.read"] }, "threads.fork"), false);
  assert.equal(hasGatewayCapability({}, "threads.read"), false);
});

function replaceCrypto(value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { configurable: true, value });
  return () => {
    if (original === undefined) {
      Reflect.deleteProperty(globalThis, "crypto");
    } else {
      Object.defineProperty(globalThis, "crypto", original);
    }
  };
}

function replaceFetch(value: typeof fetch): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { configurable: true, value });
  return () => {
    if (original === undefined) Reflect.deleteProperty(globalThis, "fetch");
    else Object.defineProperty(globalThis, "fetch", original);
  };
}

function replaceLocalStorage(): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null } });
  return () => {
    if (original === undefined) Reflect.deleteProperty(globalThis, "localStorage");
    else Object.defineProperty(globalThis, "localStorage", original);
  };
}

test("uses the native randomUUID when available", () => {
  const restore = replaceCrypto({ randomUUID: () => "native-command-id" });
  try {
    assert.equal(commandId(), "native-command-id");
  } finally {
    restore();
  }
});

test("creates a UUID v4 from getRandomValues when randomUUID is unavailable", () => {
  const restore = replaceCrypto({
    getRandomValues: (values: Uint8Array) => {
      values.set(Array.from({ length: 16 }, (_, index) => index));
      return values;
    },
  });
  try {
    assert.equal(commandId(), "00010203-0405-4607-8809-0a0b0c0d0e0f");
  } finally {
    restore();
  }
});

test("keeps generating distinct UUID-shaped command IDs without Web Crypto", () => {
  const restore = replaceCrypto(undefined);
  try {
    const first = commandId();
    const second = commandId();
    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(second, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(first, second);
  } finally {
    restore();
  }
});

test("bounds health reads with a five-second abort signal", async () => {
  let signal: AbortSignal | undefined;
  const restore = replaceFetch(async (_input, init) => {
    signal = init?.signal ?? undefined;
    return new Response(JSON.stringify({
      data: { state: "ready", compatible: true, writeEnabled: true },
      meta: { gatewayVersion: "test", codexVersion: null, requestId: "test" },
    }));
  });
  try {
    await gatewayApi.health();
    assert.equal(HEALTH_REQUEST_TIMEOUT_MS, 5_000);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
  } finally {
    restore();
  }
});

test("bounds reads and non-upload writes with timeouts without retrying, and maps write timeout to outcome-unknown", async () => {
  const calls: Array<{ path: string; method: string; signal: AbortSignal | undefined }> = [];
  const restore = replaceFetch(async (input, init) => {
    calls.push({ path: String(input), method: init?.method ?? "GET", signal: init?.signal ?? undefined });
    if (init?.method === "POST" && String(input).endsWith("/threads")) {
      throw new DOMException("timed out", "TimeoutError");
    }
    if (init?.method === "PATCH") {
      return new Response("<html>not json</html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(JSON.stringify({ data: { data: [] }, meta: { gatewayVersion: "test", codexVersion: null, requestId: "test" } }));
  });
  const restoreStorage = replaceLocalStorage();
  try {
    await gatewayApi.threads(false);
    await assert.rejects(
      gatewayApi.startThread("command-write"),
      (err: unknown) => err instanceof GatewayApiError && err.code === "COMMAND_OUTCOME_UNKNOWN" && err.status === 504,
    );
    await assert.rejects(
      gatewayApi.renameThread("thread-1", "x", "cmd-rename"),
      (err: unknown) => err instanceof GatewayApiError && err.code === "INVALID_GATEWAY_RESPONSE" && err.status === 502,
    );
    assert.equal(READ_REQUEST_TIMEOUT_MS, 15_000);
    assert.equal(WRITE_REQUEST_TIMEOUT_MS, 50_000);
    assert.ok(calls[0]?.signal instanceof AbortSignal);
    assert.ok(calls[1]?.signal instanceof AbortSignal);
    assert.equal(calls.length, 3);
  } finally {
    restoreStorage();
    restore();
  }
});

test("does not swallow a timeout while a response body is still loading", async () => {
  const controller = new AbortController();
  const body = readGatewayResponseBody<unknown>({ json: () => new Promise<unknown>(() => undefined) }, controller.signal);
  controller.abort(new DOMException("timed out", "TimeoutError"));
  await assert.rejects(body, (error: unknown) => error instanceof Error && error.name === "TimeoutError");
});

test("keeps malformed error bodies compatible with GatewayApiError handling", async () => {
  const body = await readGatewayResponseBody<unknown>({ json: () => Promise.reject(new SyntaxError("invalid JSON")) }, undefined);
  assert.equal(body, undefined);
});

test("creates project and other thread request bodies without exposing a host cwd", () => {
  assert.deepEqual(startThreadRequestBody("command-other"), {
    commandId: "command-other",
  });
  assert.deepEqual(startThreadRequestBody("command-project", "project-1"), {
    commandId: "command-project",
    projectId: "project-1",
  });
  assert.deepEqual(startThreadRequestBody("command-project", "project-1", "  先检查当前状态  "), {
    commandId: "command-project",
    projectId: "project-1",
    initialPrompt: "先检查当前状态",
  });
  assert.deepEqual(startThreadRequestBody("command-model", null, "创建任务", "  gpt-5.6-sol  ", "  ultra  "), {
    commandId: "command-model",
    initialPrompt: "创建任务",
    model: "gpt-5.6-sol",
    effort: "ultra",
  });
  assert.equal("model" in startThreadRequestBody("command-default", null, "创建任务", "  "), false);
  assert.equal("effort" in startThreadRequestBody("command-default", null, "创建任务", "gpt-5.6-sol", "  "), false);
  assert.equal("cwd" in startThreadRequestBody("command-project", "project-1"), false);
});
