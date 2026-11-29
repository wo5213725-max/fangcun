import assert from "node:assert/strict";
import test from "node:test";
import { CodexDesktopControl } from "./codex-desktop-control.js";

interface IpcResponse {
  resultType?: unknown;
  method?: unknown;
  handledByClientId?: unknown;
  result?: unknown;
  error?: unknown;
}

class FakeSession {
  readonly requests: Array<Record<string, unknown>> = [];
  closed = false;

  constructor(private readonly respond: (message: Record<string, unknown>) => IpcResponse | Promise<IpcResponse>) {}

  async request(message: Record<string, unknown>, _timeoutMs: number): Promise<IpcResponse> {
    this.requests.push(message);
    return this.respond(message);
  }

  close(): void {
    this.closed = true;
  }
}

class FakeTransport {
  constructor(private readonly session: FakeSession) {}
  async connect(): Promise<FakeSession> {
    return this.session;
  }
}

test("interrupts the exact Desktop-owned turn through the owner coordination route", async () => {
  const session = new FakeSession((message) => {
    switch (message.method) {
      case "initialize": return { resultType: "success", method: "initialize", result: { clientId: "relay-client" } };
      case "thread-owner-discovery": return { resultType: "success", method: "thread-owner-discovery", handledByClientId: "desktop-owner", result: { supportsUntrustedAppInput: true } };
      case "thread-follower-interrupt-turn": return { resultType: "success", method: "thread-follower-interrupt-turn", handledByClientId: "desktop-owner", result: { ok: true, interruptedTurnId: "turn-1" } };
      default: throw new Error(`unexpected method ${String(message.method)}`);
    }
  });

  await new CodexDesktopControl(new FakeTransport(session)).interruptThread("thread-1", "turn-1");

  assert.equal(session.closed, true);
  assert.equal(session.requests.length, 3);
  assert.deepEqual(withoutRequestId(session.requests[0]!), {
    type: "request", sourceClientId: "initializing-client", version: 0,
    method: "initialize", params: { clientType: "relay" },
  });
  assert.deepEqual(withoutRequestId(session.requests[1]!), {
    type: "request", sourceClientId: "relay-client", version: 1,
    method: "thread-owner-discovery", params: { hostId: "local", conversationId: "thread-1" }, timeoutMs: 5_000,
  });
  assert.deepEqual(withoutRequestId(session.requests[2]!), {
    type: "request", sourceClientId: "relay-client", version: 4,
    method: "thread-follower-interrupt-turn", params: { conversationId: "thread-1", mode: "user-stop", expectedTurnId: "turn-1" },
    targetClientId: "desktop-owner", timeoutMs: 5_000,
  });
});

test("does not send an interrupt when no Desktop owner is found", async () => {
  const session = new FakeSession((message) => message.method === "initialize"
    ? { resultType: "success", method: "initialize", result: { clientId: "relay-client" } }
    : { resultType: "error", error: "no-client-found" });

  await assert.rejects(
    new CodexDesktopControl(new FakeTransport(session)).interruptThread("thread-1", "turn-1"),
    (error: unknown) => (error as { code?: string }).code === "DESKTOP_CONTROL_UNAVAILABLE",
  );
  assert.equal(session.requests.length, 2);
  assert.equal(session.requests.some((request) => request.method === "thread-follower-interrupt-turn"), false);
});

test("reports a lost owner response as unknown without retrying the interrupt", async () => {
  const session = new FakeSession((message) => {
    if (message.method === "initialize") return { resultType: "success", method: "initialize", result: { clientId: "relay-client" } };
    if (message.method === "thread-owner-discovery") return { resultType: "success", method: "thread-owner-discovery", handledByClientId: "desktop-owner" };
    return { resultType: "error", error: "request-timeout" };
  });

  await assert.rejects(
    new CodexDesktopControl(new FakeTransport(session)).interruptThread("thread-1", "turn-1"),
    (error: unknown) => (error as { code?: string }).code === "COMMAND_OUTCOME_UNKNOWN",
  );
  assert.equal(session.requests.length, 3);
});

test("rejects an acknowledgement for a different turn", async () => {
  const session = new FakeSession((message) => {
    if (message.method === "initialize") return { resultType: "success", method: "initialize", result: { clientId: "relay-client" } };
    if (message.method === "thread-owner-discovery") return { resultType: "success", method: "thread-owner-discovery", handledByClientId: "desktop-owner" };
    return { resultType: "success", method: "thread-follower-interrupt-turn", result: { ok: true, interruptedTurnId: "different-turn" } };
  });

  await assert.rejects(
    new CodexDesktopControl(new FakeTransport(session)).interruptThread("thread-1", "turn-1"),
    (error: unknown) => (error as { code?: string }).code === "DESKTOP_INTERRUPT_REJECTED",
  );
});

function withoutRequestId(message: Record<string, unknown>): Record<string, unknown> {
  const { requestId: _requestId, ...rest } = message;
  return rest;
}
