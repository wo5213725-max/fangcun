import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import { JsonRpcPeer } from "../app-server/json-rpc-peer.js";
import { AntigravityAcpBackend } from "./antigravity-acp.js";
import { readCliQuota, resolveAntigravityProject } from "./antigravity-cli.js";
import { preferDesktopAntigravity, registerAntigravityLocal, type AntigravityBackend } from "./antigravity-local.js";
import { desktopUsage, parseAntigravityTranscript } from "./antigravity-desktop-store.js";

const id = "2a0137d0-20eb-4661-a94f-3e6c11541b46";
const childId = "9e356157-87cb-47ba-8a43-220b92d1b51e";
const createdId = "63172414-1e56-4877-88a8-d32b1dd018cb";
const projectId = "c1540b16-9b7c-4334-bd96-591d2ca454bf";
const wait = () => new Promise<void>(resolve => setImmediate(resolve));
const data = (step_index: number, type: string, content: string) => JSON.stringify({ step_index, type, content, status: "DONE" });

test("reads the last complete desktop step by native index and strips internal wrappers", () => {
  const wrappedUser = "<USER_REQUEST>\n真正的提问正文\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026\n</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>\nchanged\n</USER_SETTINGS_CHANGE>";
  const internalSys = "<SYSTEM_MESSAGE>\n[plan review due]\n</SYSTEM_MESSAGE>";
  const steps = parseAntigravityTranscript([
    data(0, "USER_INPUT", wrappedUser),
    data(1, "SYSTEM_MESSAGE", internalSys),
    data(2, "PLANNER_RESPONSE", "draft"),
    data(2, "PLANNER_RESPONSE", "final"),
    '{"step_index":3',
  ].join("\r\n"));
  assert.deepEqual(steps.flatMap(step => step.messages), [{ role: "user", text: "真正的提问正文" }, { role: "assistant", text: "final" }]);
});

test("renders the two independent CLI quota windows, including a real zero", () => {
  const groups = readCliQuota({ status: "SUCCESS", conversation_id: "", num_turns: 0, command: { name: "usage", data: {
    groups: [{ name: "Gemini Models", buckets: [
      { id: "week", name: "weekly", window: "weekly", remaining_fraction: 0.8, reset_time: "2026-11-24T03:00:00Z" },
      { id: "hour", name: "5-hour", window: "5h", remaining_fraction: 0, reset_time: "2026-11-21T09:00:00Z" },
    ] }],
  } } });
  assert.deepEqual(groups[0]?.buckets.map((b: { window: string; remainingFraction: number; resetAt: string }) => [b.window, b.remainingFraction, b.resetAt]), [
    ["5h", 0, "2026-11-21T09:00:00Z"], ["weekly", 0.8, "2026-11-24T03:00:00Z"],
  ]);
  assert.throws(() => readCliQuota({ status: "SUCCESS", conversation_id: createdId, num_turns: 1 }));
});

test("transcript usage keeps the newest copy per native step and does not invent missing counters", () => {
  const planner = (step_index: number, input_tokens: number, output_tokens: number) =>
    JSON.stringify({ step_index, type: "PLANNER_RESPONSE", status: "DONE", input_tokens, output_tokens });
  const steps = parseAntigravityTranscript([planner(1, 30, 2), planner(1, 35, 2), planner(2, 0, 9)].join("\n"));
  assert.deepEqual(desktopUsage(steps), { calls: 2, inputTokens: 35, outputTokens: 11, cacheReadTokens: null, cacheWriteTokens: null });
});

test("the ACP fallback keeps the desktop project, reads old pages, and sends each approved continuation once", async () => {
  const root = await mkdtemp(join(tmpdir(), "ag-acp-"));
  const db = new DatabaseSync(join(root, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,status TEXT,project_id TEXT,step_count INTEGER,
    last_modified_time TEXT,workspace_uris TEXT,parent_conversation_id TEXT,not_fully_idle INTEGER,killed INTEGER,app_data_dir TEXT);
    CREATE TABLE conversations_fts(conversation_id TEXT,project TEXT);`);
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  for (const [key, parent] of [[id, ""], [childId, id]]) insert.run(key!, "桌面测试", "", projectId, 3, "2026-11-21 08:21:32.52+00:00",
    JSON.stringify([pathToFileURL(root).href]), parent!, 0, 0, "antigravity");
  db.prepare("INSERT INTO conversations_fts VALUES(?,?)").run(id, "原生项目");
  db.close();
  const logs = join(root, "brain", id, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  await writeFile(join(logs, "transcript.jsonl"), [data(0, "USER_INPUT", "old question"), data(1, "GENERIC", ""), data(2, "PLANNER_RESPONSE", "old reply")].join("\n"));

  const calls: Array<{ method: string; params: any }> = [];
  const answers: any[] = [];
  const peers: JsonRpcPeer[] = [];
  let quotaReads = 0;
  let launches = 0;
  let oldClosed = false;
  const legacy = {
    summaries: async () => ({ conversations: [], streamState: "reconnecting" }),
    close: () => { oldClosed = true; },
  } as unknown as AntigravityBackend;
  const backend = new AntigravityAcpBackend(undefined, undefined, root, "fake", (onNotification, onRequest) => {
    const toClient = new PassThrough(), fromClient = new PassThrough();
    const peer = new JsonRpcPeer(toClient, fromClient, 2000, "2.0");
    peers.push(peer);
    peer.on("notification", onNotification);
    peer.on("request", onRequest);
    const send = (obj: object) => toClient.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
    let promptId: number | undefined;
    fromClient.on("data", buffer => {
      const request = JSON.parse(buffer.toString());
      assert.equal(request.jsonrpc, "2.0");
      if (request.result) { answers.push(request.result); return; }
      calls.push(request);
      if (request.method === "initialize") send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (request.method === "session/load") {
        send({ method: "session/update", params: { sessionId: request.params.sessionId, update: { sessionUpdate: "usage_update", used: 27000, size: 100000 } } });
        send({ id: request.id, result: { configOptions: [{ id: "model", type: "select", currentValue: "original", options: [{ value: "new", name: "Test" }] }] } });
      }
      if (request.method === "session/set_config_option") send({ id: request.id, result: {} });
      if (request.method === "session/prompt") {
        promptId = request.id;
        if (request.params.sessionId === createdId) {
          send({ id: request.id, result: { stopReason: "end_turn" } });
          return;
        }
        send({ method: "session/update", params: { sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live answer" } } } });
        send({ id: 9000, method: "session/request_permission", params: { sessionId: id, toolCall: { title: "Ask once" },
          options: [{ optionId: "once", kind: "allow_once", name: "允许一次" }, { optionId: "always", kind: "allow_always", name: "总是允许" }] } });
      }
      if (request.method === "session/cancel") send({ id: promptId, result: { stopReason: "cancelled" } });
    });
    return { peer, close: () => { peer.close(); toClient.end(); fromClient.end(); } };
  }, {
    async quota() { quotaReads++; return [{ label: "Gemini Models", buckets: [] }]; },
    async createEmpty(target) {
      assert.equal(target.projectId, projectId);
      launches++;
      const database = new DatabaseSync(join(root, "conversation_summaries.db"));
      try {
        database.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .run(createdId, "", "", projectId, 0, "2026-11-21 08:21:32.52+00:00", JSON.stringify([pathToFileURL(target.cwd).href]), "", 0, 0, "antigravity");
      } finally { database.close(); }
      return createdId;
    },
  });
  const app = Fastify();
  registerAntigravityLocal(app, preferDesktopAntigravity(legacy, backend));
  const base = "/api/v1/antigravity/conversations";
  try {
    const summary = (await app.inject({ url: base })).json().data;
    assert.equal(oldClosed, false);
    assert.deepEqual(summary.projects, [{ id: projectId, name: "原生项目" }]);
    assert.equal(summary.conversations.find((row: { id: string }) => row.id === childId).isSubagent, true);
    assert.equal((await app.inject({ url: `${base}/${id}/steps?limit=1` })).json().data.nextBefore, 2);
    assert.equal((await app.inject({ url: `${base}/${id}/steps?before=2&limit=1` })).json().data.steps[0].index, 1);
    assert.deepEqual((await app.inject({ url: `${base}/${id}/usage?quota=0` })).json().data.context, { used: 27000, limit: 100000, step: null });
    assert.equal(quotaReads, 0);
    const quotaResponses = await Promise.all([app.inject({ url: `${base}/${id}/usage` }), app.inject({ url: `${base}/${id}/usage` })]);
    assert.ok(quotaResponses.every(r => r.json().data.quotaAvailable));
    assert.equal(quotaReads, 1);
    const send = { commandId: "acp-test-command", text: "continue once", modelId: "new" };
    for (let i = 0; i < 2; i++) assert.equal((await app.inject({ method: "POST", url: `${base}/${id}/send`, payload: send })).statusCode, 200);
    await wait();
    assert.equal(calls.filter(x => x.method === "session/prompt").length, 1);
    const live = (await app.inject({ url: `${base}/${id}/steps` })).json().data;
    assert.equal(live.sendAvailable, false);
    assert.deepEqual(live.pending[0].questions[0].options, [{ id: "once", text: "允许一次" }]);
    assert.equal(live.messages.at(-1).text, "live answer");
    const confirm = { commandId: "acp-permission", kind: "askQuestion", trajectoryId: id, stepIndex: live.pending[0].index,
      responses: [{ selectedOptionIds: ["once"], writeInResponse: "", skipped: false }] };
    assert.equal((await app.inject({ method: "POST", url: `${base}/${id}/interaction`, payload: confirm })).statusCode, 200);
    assert.deepEqual(answers, [{ outcome: { outcome: "selected", optionId: "once" } }]);
    assert.equal((await app.inject({ method: "POST", url: `${base}/${id}/stop`, payload: { commandId: "acp-cancel" } })).statusCode, 200);
    await wait();
    assert.equal((await app.inject({ url: `${base}/${id}/steps` })).json().data.sendAvailable, true);
    const source = backend.store.rows().find(row => row.id === id)!;
    assert.equal(resolveAntigravityProject(backend.store.rows(), source, [root]).projectId, projectId);
    assert.equal(resolveAntigravityProject(backend.store.rows(), source, [join(root, "new-location")]).projectId, null);
    const create = { sourceId: id, text: "first message", workspacePaths: [root], commandId: "acp-create-test" };
    const receipts = await Promise.all([app.inject({ method: "POST", url: base, payload: create }), app.inject({ method: "POST", url: base, payload: create })]);
    assert.ok(receipts.every(r => r.statusCode === 200));
    assert.deepEqual(receipts[0]!.json().data, { accepted: true, id: createdId, initialAccepted: true });
    assert.equal(launches, 1);
    assert.equal(calls.filter(x => x.method === "session/prompt" && x.params.sessionId === createdId).length, 1);
    await wait();
    assert.ok(peers.every(peer => peer.closed));
  } finally { await app.close(); assert.equal(oldClosed, true); await rm(root, { recursive: true, force: true }); }
});

test("settled IDLE summary with residual not_fully_idle=1 remains sendable, and transport uncertainty unlocks via acknowledge", async () => {
  const root = await mkdtemp(join(tmpdir(), "ag-acp-idle-"));
  const db = new DatabaseSync(join(root, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,status TEXT,project_id TEXT,step_count INTEGER,
    last_modified_time TEXT,workspace_uris TEXT,parent_conversation_id TEXT,not_fully_idle INTEGER,killed INTEGER,app_data_dir TEXT);
    CREATE TABLE conversations_fts(conversation_id TEXT,project TEXT);`);
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const idleRowId = "11111111-1111-4111-8111-111111111111";
  const blankRunningId = "22222222-2222-4222-8222-222222222222";
  insert.run(idleRowId, "残留空闲会话", "CASCADE_RUN_STATUS_IDLE", projectId, 4, "2026-11-23 01:00:00+00:00",
    JSON.stringify([pathToFileURL(root).href]), "", 1, 0, "antigravity");
  insert.run(blankRunningId, "无状态但活跃会话", "", projectId, 2, "2026-11-23 01:00:00+00:00",
    JSON.stringify([pathToFileURL(root).href]), "", 1, 0, "antigravity");
  db.close();

  const logs = join(root, "brain", idleRowId, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  await writeFile(join(logs, "transcript.jsonl"), [data(0, "USER_INPUT", "hi"), data(1, "PLANNER_RESPONSE", "ok")].join("\n"));

  let dropOnce = true;
  let promptCalls = 0;
  let promptReqId: number | string | undefined;
  const backend = new AntigravityAcpBackend(undefined, undefined, root, "fake", (onNotification, onRequest) => {
    const toClient = new PassThrough(), fromClient = new PassThrough();
    const peer = new JsonRpcPeer(toClient, fromClient, 2000, "2.0");
    peer.on("notification", onNotification);
    peer.on("request", onRequest);
    const send = (obj: object) => toClient.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
    fromClient.on("data", buffer => {
      const req = JSON.parse(buffer.toString());
      if (req.method === "initialize") send({ id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (req.method === "session/load") send({ id: req.id, result: { configOptions: [{ id: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }] } });
      if (req.method === "session/prompt") {
        promptCalls++;
        if (dropOnce) {
          dropOnce = false;
          setImmediate(() => peer.close());
          return;
        }
        promptReqId = req.id;
        send({ method: "session/update", params: { sessionId: idleRowId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } } } });
        send({ id: 9001, method: "session/request_permission", params: { sessionId: idleRowId, toolCall: { title: "x".repeat(320) },
          options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Deny" }] } });
      }
      if (req.id === 9001 && req.result && promptReqId !== undefined) {
        send({ id: promptReqId, result: { stopReason: "end_turn" } });
      }
    });
    return { peer, close: () => { peer.close(); toClient.end(); fromClient.end(); } };
  });
  const app = Fastify();
  registerAntigravityLocal(app, backend);
  const base = "/api/v1/antigravity/conversations";
  try {
    const list = (await app.inject({ url: base })).json().data.conversations;
    assert.equal(list.find((r: any) => r.id === idleRowId).status, "CASCADE_RUN_STATUS_IDLE");
    assert.equal(list.find((r: any) => r.id === blankRunningId).status, "CASCADE_RUN_STATUS_RUNNING");
    const detail = (await app.inject({ url: `${base}/${idleRowId}/steps` })).json().data;
    assert.equal(detail.sendAvailable, true);
    const blockedDetail = (await app.inject({ url: `${base}/${blankRunningId}/steps` })).json().data;
    assert.equal(blockedDetail.sendAvailable, false);

    assert.equal((await app.inject({ method: "POST", url: `${base}/${idleRowId}/send`, payload: { commandId: "cmd-drop-01", text: "first" } })).statusCode, 200);
    let uncertainDetail: any;
    for (let i = 0; i < 40; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      uncertainDetail = (await app.inject({ url: `${base}/${idleRowId}/steps` })).json().data;
      if (uncertainDetail.operationError === "发送结果未确认，请在反重力电脑端核对。") break;
    }
    assert.equal(uncertainDetail.operationError, "发送结果未确认，请在反重力电脑端核对。");
    assert.equal(uncertainDetail.sendAvailable, false);
    assert.equal((await app.inject({ method: "POST", url: `${base}/${idleRowId}/send`, payload: { commandId: "cmd-blocked-01", text: "second" } })).statusCode, 409);

    assert.equal((await app.inject({ method: "POST", url: `${base}/${idleRowId}/acknowledge`, payload: { commandId: "cmd-ack-01" } })).statusCode, 200);
    const unlockedDetail = (await app.inject({ url: `${base}/${idleRowId}/steps` })).json().data;
    assert.equal(unlockedDetail.sendAvailable, true);
    assert.equal((await app.inject({ method: "POST", url: `${base}/${idleRowId}/send`, payload: { commandId: "cmd-retry-01", text: "second" } })).statusCode, 200);
    await wait();
    const permDetail = (await app.inject({ url: `${base}/${idleRowId}/steps` })).json().data;
    assert.equal(permDetail.pending[0].questions[0].question.length, 301);
    assert.equal(permDetail.pending[0].questions[0].question.endsWith("…"), true);
    assert.deepEqual(permDetail.pending[0].questions[0].options, [{ id: "allow", text: "允许执行" }, { id: "deny", text: "拒绝" }]);
    assert.equal((await app.inject({ method: "POST", url: `${base}/${idleRowId}/interaction`, payload: {
      commandId: "cmd-perm-01", kind: "askQuestion", trajectoryId: idleRowId, stepIndex: permDetail.pending[0].index,
      responses: [{ selectedOptionIds: ["allow"], writeInResponse: "", skipped: false }],
    } })).statusCode, 200);
    await wait();
    assert.equal(promptCalls, 2);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test("ACP backend forwards image attachments as image content blocks and document attachments as file links", async () => {
  const root = await mkdtemp(join(tmpdir(), "ag-acp-attach-"));
  const db = new DatabaseSync(join(root, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,status TEXT,project_id TEXT,step_count INTEGER,
    last_modified_time TEXT,workspace_uris TEXT,parent_conversation_id TEXT,not_fully_idle INTEGER,killed INTEGER,app_data_dir TEXT);
    CREATE TABLE conversations_fts(conversation_id TEXT,project TEXT);`);
  db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, "ACP附件测试", "CASCADE_RUN_STATUS_IDLE", projectId, 1, "2026-11-27 01:00:00+00:00", JSON.stringify([pathToFileURL(root).href]), "", 0, 0, "antigravity");
  db.close();
  const imgPath = join(root, "photo.png");
  const docPath = join(root, "notes.txt");
  const imgBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  await writeFile(imgPath, imgBytes);
  await writeFile(docPath, "hello doc", "utf8");

  let capturedPrompt: any[] = [];
  const backend = new AntigravityAcpBackend(undefined, undefined, root, "fake", (onNotification, onRequest) => {
    const toClient = new PassThrough(), fromClient = new PassThrough();
    const peer = new JsonRpcPeer(toClient, fromClient, 2000, "2.0");
    peer.on("notification", onNotification);
    peer.on("request", onRequest);
    const send = (obj: object) => toClient.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
    fromClient.on("data", buffer => {
      const req = JSON.parse(buffer.toString());
      if (req.method === "initialize") send({ id: req.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (req.method === "session/load") send({ id: req.id, result: { configOptions: [] } });
      if (req.method === "session/prompt") {
        capturedPrompt = req.params.prompt;
        send({ id: req.id, result: { stopReason: "end_turn" } });
      }
    });
    return { peer, close: () => { peer.close(); toClient.end(); fromClient.end(); } };
  });
  try {
    await backend.send(id, "看下附件", "acp-attach-1", undefined, [
      { artifactId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", kind: "image", name: "photo.png", mimeType: "image/png", sizeBytes: imgBytes.length, hostPath: imgPath, posixPath: imgPath.replace(/\\/gu, "/"), nativeMedia: true },
      { artifactId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", kind: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 9, hostPath: docPath, posixPath: docPath.replace(/\\/gu, "/"), nativeMedia: false },
    ]);
    await wait();
    assert.equal(capturedPrompt.length, 2);
    assert.equal(capturedPrompt[0].type, "text");
    assert.match(capturedPrompt[0].text, /看下附件/u);
    assert.match(capturedPrompt[0].text, /notes\.txt/u);
    assert.deepEqual(capturedPrompt[1], { type: "image", mimeType: "image/png", data: imgBytes.toString("base64") });
  } finally {
    backend.close();
    await rm(root, { recursive: true, force: true });
  }
});
