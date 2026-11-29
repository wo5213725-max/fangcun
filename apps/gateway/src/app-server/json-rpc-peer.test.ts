import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { JsonRpcPeer, RpcTransportError } from "./json-rpc-peer.js";

function harness(): {
  peer: JsonRpcPeer;
  fromServer: PassThrough;
  messages: Array<Record<string, unknown>>;
} {
  const fromServer = new PassThrough();
  const toServer = new PassThrough();
  const messages: Array<Record<string, unknown>> = [];
  let buffered = "";
  toServer.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      messages.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  return { peer: new JsonRpcPeer(fromServer, toServer, 2_000), fromServer, messages };
}

test("rpc correlates out-of-order responses by id", async () => {
  const { peer, fromServer, messages } = harness();
  const first = peer.request<{ value: string }>("first", {});
  const second = peer.request<{ value: string }>("second", {});
  assert.equal(messages.length, 2);
  fromServer.write(`${JSON.stringify({ id: messages[1]!.id, result: { value: "second" } })}\n`);
  fromServer.write(`${JSON.stringify({ id: messages[0]!.id, result: { value: "first" } })}\n`);
  assert.deepEqual(await first, { value: "first" });
  assert.deepEqual(await second, { value: "second" });
  peer.close();
});

test("rpc dispatches notification without settling request", async () => {
  const { peer, fromServer, messages } = harness();
  const notification = once(peer, "notification");
  let settled = false;
  const pending = peer.request("slow", {}).finally(() => { settled = true; });
  fromServer.write(`${JSON.stringify({ method: "turn/started", params: { threadId: "t" } })}\n`);
  const [received] = await notification;
  assert.equal((received as { method: string }).method, "turn/started");
  assert.equal(settled, false);
  fromServer.write(`${JSON.stringify({ id: messages[0]!.id, result: {} })}\n`);
  await pending;
  peer.close();
});

test("rpc rejects every pending request after malformed frame", async () => {
  const { peer, fromServer } = harness();
  const first = peer.request("first", {});
  const second = peer.request("second", {});
  fromServer.write("not-json\n");
  await assert.rejects(first, RpcTransportError);
  await assert.rejects(second, RpcTransportError);
  assert.equal(peer.closed, true);
});

