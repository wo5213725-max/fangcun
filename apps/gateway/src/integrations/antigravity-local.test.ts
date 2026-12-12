import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import Fastify from "fastify";
import { conversationHierarchy, discoverBridgeOrHub, LocalAntigravityBackend, parseChecklistMarkdown, parseDurationSeconds, preferDesktopAntigravity, projectStep, readDaemonHubDescriptors, registerAntigravityLocal, selectVerifiedHubEndpoints, stripPlanExecuteAgent, stripPlanExecuteConfig, type AntigravityBackend } from "./antigravity-local.js";
import { mkdtemp, rm, realpath, stat, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway } from "../server.js";
import { ArtifactStore } from "../files/artifact-store.js";
import { ThreadMediaStore } from "../files/thread-media-store.js";
import { GatewayDatabase } from "../state/database.js";

const id = "01a1ce49-20ed-7a40-b477-f8067c356482";
const trajectoryId = "01a1ce49-20ed-7a40-b477-f8067c356483";
const token = "local-test-token-123456789";

test("local integration uses the full Gateway authentication, Origin and CSRF hooks", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "relay-local-auth-"));
  const hostToken = "h".repeat(48), origin = "http://127.0.0.1:43128";
  const gateway = await createGateway({ host: "127.0.0.1", port: 43128, dataDir, workspaceRoot: dataDir, webRoot: dataDir,
    codexPath: "codex", allowedOrigins: new Set([origin]), lanOrigins: new Set(), clientOrigins: { lan: [], public: [] },
    controlToken: hostToken, controlTokenPath: null, requestTimeoutMs: 500 });
  try {
    const url = `/api/v1/antigravity/conversations/${id}/send`;
    assert.equal((await gateway.app.inject({ url: "/api/v1/antigravity/conversations" })).statusCode, 401);
    assert.equal((await gateway.app.inject({ method: "POST", url, payload: { commandId: "auth-check", text: "must not send" } })).statusCode, 401);
    const bootstrap = await gateway.app.inject({ method: "POST", url: "/api/v1/admin/desktop/bootstrap", headers: { authorization: `Bearer ${hostToken}` }, payload: {} });
    const completed = await gateway.app.inject({ method: "POST", url: "/api/v1/desktop/bootstrap/complete", headers: { origin }, payload: { code: bootstrap.json().data.code } });
    const cookie = String(completed.headers["set-cookie"]).split(";")[0]!;
    assert.equal((await gateway.app.inject({ method: "POST", url, headers: { cookie, origin }, payload: { commandId: "auth-check", text: "must not send" } })).statusCode, 403);
    assert.equal((await gateway.app.inject({ method: "POST", url, headers: { cookie, origin: "https://evil.invalid", "x-csrf-token": completed.json().data.csrfToken }, payload: {} })).statusCode, 403);
    assert.equal((await gateway.app.inject({ method: "POST", url, headers: { cookie, origin, "x-csrf-token": completed.json().data.csrfToken }, payload: {} })).statusCode, 400);
    assert.equal((await gateway.app.inject({ method: "POST", url, headers: { cookie, origin, "x-csrf-token": completed.json().data.csrfToken }, payload: { commandId: "empty-send-01", text: "   " } })).statusCode, 400);
  } finally { await gateway.close(); await rm(dataDir, { recursive: true, force: true }); }
});
const config = { plannerConfig: { planModel: "MODEL_TEST", autonomous: false }, executorConfig: { flag: false } };
const questions = [{ question: "Which?", isMultiSelect: false, options: [{ id: "a", text: "A" }, { id: "b", text: "B" }] }];
const rawSteps = [
  { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "hello" }], userConfig: config } },
  { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "DONE", plannerResponse: { response: "answer", thinking: "visible thought", rawThinking: "private internal" } },
  { type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_WAITING", metadata: { sourceTrajectoryStepInfo: { trajectoryId, stepIndex: 2 } },
    requestedInteraction: { askQuestion: { questions } }, generic: { args: {}, result: { payload: {
      type: "CORTEX_STEP_TYPE_ASK_QUESTION", status: "CORTEX_STEP_STATUS_WAITING",
      requestedInteraction: { askQuestion: { questions } }, askQuestion: { questions },
    } } } },
];
function frame(payload: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(payload)); const header = Buffer.alloc(5); header.writeUInt32BE(bytes.length, 1); return Buffer.concat([header, bytes]);
}

async function fixture(run: (ctx: { app: ReturnType<typeof Fastify>; calls: Array<{ method: string; payload: any }>; backend: LocalAntigravityBackend; setOffline: (value: boolean) => void; setStatus: (status: string, stepCount?: number) => void; extraSteps: any[] }) => Promise<void>, options: { projects?: any[]; metadata?: any; mismatch?: boolean; lookupFails?: boolean; startFails?: boolean; interactionForbidden?: boolean; userStep0?: Record<string, any> } = {}) {
  const calls: Array<{ method: string; payload: any }> = [];
  let offline = false;
  const extraSteps: any[] = [];
  const step0 = options.userStep0 ?? rawSteps[0]!;
  const allSteps = () => [step0, ...rawSteps.slice(1), ...extraSteps];
  const projects = options.projects ?? [{ id: "project-1", name: "Native Project", projectResources: { resources: [{ folderUri: "file:///C:/Project/Allowed" }, { folderUri: "file:///D:/Other/Allowed" }] } }];
  const memberships = new Map<string, any>([[id, options.metadata ?? { projectId: "project-1" }]]);
  let sendStatus: (status: string, stepCount?: number) => void = () => { throw new Error("stream not connected"); };
  const upstream = createServer(async (req, res) => {
    if (req.headers["x-codeium-csrf-token"] !== token) { res.writeHead(401).end(); return; }
    const method = req.url!.split("/").at(-1)!;
    if (offline) { res.writeHead(503).end(); return; }
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      sendStatus = (status, stepCount = 3) => res.write(frame({ updates: { [id]: { summary: "sample", status, stepCount, trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed", "file:///C:/Project/%41llowed"] },
        workspaces: [{ workspaceFolderAbsoluteUri: "file:///D:/Other/Allowed" }], waitingSteps: [{ stepIndex: 2, step: rawSteps[2] }, { stepIndex: 2, step: rawSteps[2] }] } } }));
      sendStatus("CASCADE_RUN_STATUS_IDLE");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); calls.push({ method, payload });
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "ListProjects") { if (options.lookupFails) return res.writeHead(503).end(); return res.end(JSON.stringify({ projectIds: projects.map(p => p.id) })); }
    if (method === "ReadProjects") return res.end(JSON.stringify({ projects }));
    if (method === "CreateProject") { projects.push(payload.project); return res.end("{}"); }
    if (method === "GetConversationMetadata") return res.end(JSON.stringify({ metadata: memberships.get(payload.conversationId) ?? {} }));
    if (method === "RetrieveUserQuotaSummary") return res.end(JSON.stringify({response:{groups:[{displayName:"Gemini Models",buckets:[{bucketId:"gemini-5h",window:"5h",remainingFraction:0.7},{bucketId:"gemini-weekly",window:"weekly",remainingFraction:0.3}]}]}}));
    if (method === "GetCascadeModelConfigData") return res.end(JSON.stringify({ clientModelConfigs: [
      { modelId: "source-model", label: "Source Model", modelOrAlias: { model: "MODEL_TEST" }, quotaInfo: {remainingFraction:0.62,resetTime:"2026-11-17T03:00:00Z"} },
      { modelId: "other-model", label: "Other Model", modelOrAlias: { model: "MODEL_OTHER" } },
      { modelId: "invalid", label: "Invalid", modelOrAlias: { model: "not-an-enum" } },
    ] }));
    if (method === "GetCascadeTrajectorySteps") return res.end(JSON.stringify({ steps: allSteps().slice(payload.stepOffset) }));
    if (method === "StartCascade") { if (options.startFails) return res.writeHead(503).end(); memberships.set(payload.cascadeId, options.mismatch ? {} : payload.projectEnvConfig); return res.end(JSON.stringify({ cascadeId: payload.cascadeId })); }
    if (method === "HandleCascadeUserInteraction" && options.interactionForbidden) return res.writeHead(403).end(JSON.stringify({ error: "forbidden" }));
    return res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const backend = new LocalAntigravityBackend(async () => [{ pid: 1, port, token }]);
  const app = Fastify(); registerAntigravityLocal(app, backend);
  try { await run({ app, calls, backend, setOffline: (value) => { offline = value; }, setStatus: (value, count) => sendStatus(value, count), extraSteps }); }
  finally { await app.close(); upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); }
}

test("real framed stream, bounded steps, historical config, send and stop use only local allowlisted RPCs", async () => {
  await fixture(async ({ app, calls }) => {
    const list = await app.inject({ url: "/api/v1/antigravity/conversations" });
    assert.equal(list.statusCode, 200); assert.equal(list.json().data.conversations.length, 1);
    const detail = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps?limit=2` });
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(detail.json().data.steps.map((step: any) => step.index), [1, 2]);
    assert.equal(detail.json().data.nextBefore, 1);
    assert.deepEqual(detail.json().data.messages.slice(0, 2), [
      { role: "reasoning", text: "visible thought" }, { role: "assistant", text: "answer" },
    ]);
    assert.doesNotMatch(detail.body, /private internal/u);
    assert.equal(detail.json().data.pending[0].trajectoryId, trajectoryId);
    assert.equal(detail.json().data.pending.length, 1);
    const earlier = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps?before=2&limit=1` });
    assert.deepEqual(earlier.json().data.steps.map((step: any) => step.index), [1]);
    assert.equal(earlier.json().data.pending.length, 1);
    assert.equal(earlier.json().data.pending[0].index, 2);
    assert.equal(detail.json().data.sendAvailable, true);
    assert.equal(detail.json().data.createAvailable, true);
    assert.deepEqual(detail.json().data.configuration, { modelId: "source-model", modelLabel: "Source Model", workspaces: ["C:\\Project\\Allowed", "D:\\Other\\Allowed"], modelSelectionAvailable: true });
    const listed = await app.inject({ url: "/api/v1/antigravity/models" });
    assert.deepEqual(listed.json().data.models, [{ id: "source-model", label: "Source Model" }, { id: "other-model", label: "Other Model" }]);
    const fullCalls = calls.filter((x) => x.method === "GetCascadeTrajectorySteps" && x.payload.trajectoryVerbosity === "CLIENT_TRAJECTORY_VERBOSITY_FULL").length;
    await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps?limit=1` });
    assert.equal(calls.filter((x) => x.method === "GetCascadeTrajectorySteps" && x.payload.trajectoryVerbosity === "CLIENT_TRAJECTORY_VERBOSITY_FULL").length, fullCalls);
    const body = { commandId: "command-0001", text: "test message" };
    assert.equal((await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload: body })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload: body })).statusCode, 200);
    const sends = calls.filter((x) => x.method === "SendUserCascadeMessage");
    assert.equal(sends.length, 1); assert.deepEqual(sends[0]!.payload.cascadeConfig, config);
    assert.deepEqual(sends[0]!.payload.items, [{ text: "test message" }]);
    assert.equal((await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload: { ...body, text: "different" } })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/stop`, payload: { commandId: "command-0002" } })).statusCode, 200);
    assert.deepEqual(calls.find((x) => x.method === "CancelCascadeInvocation")!.payload, { cascadeId: id, killBackgroundTasks: false, notifyParent: false });
  });
});

test("question responses require a matching real waiting step and valid options", async () => {
  await fixture(async ({ app, calls }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const route = `/api/v1/antigravity/conversations/${id}/interaction`;
    const payload = { commandId: "command-1001", kind: "askQuestion", trajectoryId, stepIndex: 2,
      responses: [{ selectedOptionIds: ["a"], writeInResponse: "", skipped: false }] };
    assert.equal((await app.inject({ method: "POST", url: route, payload })).statusCode, 200);
    const sent = calls.find((x) => x.method === "HandleCascadeUserInteraction")!;
    assert.deepEqual(sent.payload.interaction.askQuestion.responses[0], { ...questions[0], ...payload.responses[0] });
    assert.equal((await app.inject({ method: "POST", url: route, payload: { ...payload, commandId: "command-1002", responses: [{ selectedOptionIds: ["evil"], writeInResponse: "", skipped: false }] } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: route, payload: { ...payload, commandId: "command-1003", trajectoryId: id } })).statusCode, 409);
    assert.equal(calls.filter((x) => x.method === "HandleCascadeUserInteraction").length, 1);
  });
});

test("dispatched failures are outcome-unknown and an identical command is never replayed", async () => {
  await fixture(async ({ app, calls, setOffline }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const route = `/api/v1/antigravity/conversations/${id}/stop`, payload = { commandId: "command-2001" };
    setOffline(true);
    const first = await app.inject({ method: "POST", url: route, payload });
    assert.equal(first.statusCode, 503);
    setOffline(false);
    assert.equal((await app.inject({ method: "POST", url: route, payload })).statusCode, 503);
    assert.equal(calls.filter((x) => x.method === "CancelCascadeInvocation").length, 0);
  });
});


test("new conversation inherits a selected local workspace and prior config exactly once", async () => {
  await fixture(async ({ app, calls }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const payload = { commandId: "command-3001", sourceId: id, text: "first message" };
    const first = await app.inject({ method: "POST", url: "/api/v1/antigravity/conversations", payload });
    assert.equal(first.statusCode, 200);
    assert.match(first.json().data.id, /^[0-9a-f-]{36}$/u);
    const second = await app.inject({ method: "POST", url: "/api/v1/antigravity/conversations", payload });
    assert.equal(second.json().data.id, first.json().data.id);
    const starts = calls.filter((item) => item.method === "StartCascade");
    const sends = calls.filter((item) => item.method === "SendUserCascadeMessage");
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0]!.payload.workspaceUris, []);
    assert.deepEqual(starts[0]!.payload.projectEnvConfig, { projectId: "project-1", defaultProjectEnvironment: {} });
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.payload.cascadeId, first.json().data.id);
    assert.deepEqual(sends[0]!.payload.cascadeConfig, config);
    assert.equal((await app.inject({ url: `/api/v1/antigravity/conversations/${first.json().data.id}/steps` })).statusCode, 200);
  });
});

test("fragmented multiple snapshot frames and deletes update the full list", async () => {
  const other = "01a1ce49-20ed-7a40-b477-f8067c356484";
  const upstream = createServer(async (req, res) => {
    if (req.url!.endsWith("/GetServerConfiguration")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/connect+json" });
    const first = frame({ updates: { [id]: { summary: "first" } } });
    res.write(first.subarray(0, 3));
    res.write(first.subarray(3));
    setTimeout(() => {
      res.write(frame({ updates: { [other]: { summary: "second" } } }));
      res.write(frame({ deletes: [id] }));
    }, 20);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const backend = new LocalAntigravityBackend(async () => [{ pid: 1, port, token }]);
  try {
    await backend.summaries();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const list = await backend.summaries();
    assert.deepEqual(list.conversations.map((row) => row.id), [other]);
  } finally {
    backend.close(); upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});


test("model selection changes only the server-verified planner model on creation", async () => {
  await fixture(async ({ app, calls }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const route = "/api/v1/antigravity/conversations";
    const body = { commandId: "command-model-1", sourceId: id, text: "first", modelId: "other-model" };
    assert.equal((await app.inject({ method: "POST", url: route, payload: body })).statusCode, 200);
    const sent = calls.find((item) => item.method === "SendUserCascadeMessage")!;
    assert.deepEqual(sent.payload.cascadeConfig, { ...config, plannerConfig: { ...config.plannerConfig, planModel: "MODEL_OTHER" } });
    const rejected = await app.inject({ method: "POST", url: route, payload: { ...body, commandId: "command-model-2", modelId: "MODEL_OTHER" } });
    assert.equal(rejected.statusCode, 400);
    assert.equal(calls.filter((item) => item.method === "StartCascade").length, 1);
  });
});

test("standalone source resolves native project by all folder URIs including encoded drive letters", async () => {
  await fixture(async ({ backend, calls }) => {
    await backend.create(id, "hello", "project-match");
    assert.deepEqual(calls.find(c => c.method === "StartCascade")!.payload.projectEnvConfig, { projectId: "matched", defaultProjectEnvironment: {} });
    assert.equal(calls.some(c => c.method === "CreateProject"), false);
  }, { metadata: {}, projects: [{ id: "matched", projectResources: { resources: [
    { gitFolder: { folderUri: "file:///D:/Other/Allowed/" } }, { folderUri: "file:///C%3A/Project/%41llowed" },
  ] } }] });
});

test("inherit keeps the native environment while an explicitly different folder selects its own project", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-project-choice-"));
  try {
    await fixture(async ({ backend, calls }) => {
      await backend.create(id, "inherit", "inherit-env");
      await backend.create(id, "different", "different-folder", undefined, [directory]);
      assert.deepEqual(calls.filter(c => c.method === "StartCascade").map(c => c.payload.projectEnvConfig), [
        { projectId: "source", environmentId: "source-env" }, { projectId: "destination", defaultProjectEnvironment: {} },
      ]);
      assert.equal(calls.some(c => c.method === "CreateProject"), false);
    }, { metadata: { projectId: "source", environmentId: "source-env" }, projects: [
      { id: "source" }, { id: "destination", projectResources: { resources: [{ folderUri: pathToFileURL(await realpath(directory)).href }] } },
    ] });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("concurrent first use of a folder creates a single native project", async () => {
  await fixture(async ({ backend, calls }) => {
    await Promise.all([backend.create(id, "one", "new-project-one"), backend.create(id, "two", "new-project-two")]);
    const projects = calls.filter(c => c.method === "CreateProject");
    assert.equal(projects.length, 1);
    assert.equal(calls.filter(c => c.method === "StartCascade").every(c => c.payload.projectEnvConfig.projectId === projects[0]!.payload.project.id), true);
  }, { metadata: {}, projects: [] });
});

test("creating in an archived project restores its visibility before starting", async () => {
  await fixture(async ({ backend, calls }) => {
    await backend.create(id, "hello", "archived-project");
    const update = calls.findIndex(c => c.method === "UpdateProject");
    assert.ok(update >= 0 && update < calls.findIndex(c => c.method === "StartCascade"));
    assert.equal(calls[update]!.payload.project.archived, false);
    assert.equal(calls[update]!.payload.project.name, "Existing Project");
    assert.equal(calls.some(c => c.method === "CreateProject"), false);
  }, { projects: [{ id: "project-1", name: "Existing Project", archived: true }] });
});

test("ambiguous projects and unavailable lookup never create a standalone conversation", async () => {
  for (const options of [{ lookupFails: true }, { metadata: {}, projects: ["a", "b"].map(id => ({ id, projectResources: { resources: [
    { folderUri: "file:///C:/Project/Allowed" }, { folderUri: "file:///D:/Other/Allowed" },
  ] } })) }]) {
    await fixture(async ({ backend, calls }) => {
      await assert.rejects(backend.create(id, "hello", "no-standalone"));
      assert.equal(calls.some(c => ["StartCascade", "CreateProject", "SendUserCascadeMessage"].includes(c.method)), false);
    }, options);
  }
});

test("unconfirmed creation or project membership never sends or retries the first message", async () => {
  for (const options of [{ mismatch: true }, { startFails: true }]) await fixture(async ({ app, calls }) => {
    const payload = { commandId: "membership-check", sourceId: id, text: "hello" };
    for (let i = 0; i < 2; i++) {
      const result = await app.inject({ method: "POST", url: "/api/v1/antigravity/conversations", payload });
      assert.equal(result.statusCode, 503);
    }
    assert.equal(calls.filter(c => c.method === "StartCascade").length, 1);
    assert.equal(calls.some(c => c.method === "SendUserCascadeMessage"), false);
  }, options);
});

test("follow-up sends can change model without changing other settings or replaying a command", async () => {
  await fixture(async ({ app, calls }) => {
    const route = `/api/v1/antigravity/conversations/${id}/send`;
    const payload = { commandId: "followup-model-1", text: "next message", modelId: "other-model" };
    assert.equal((await app.inject({ method: "POST", url: route, payload })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: route, payload })).statusCode, 200);
    assert.equal(calls.filter(call => call.method === "SendUserCascadeMessage").length, 1);
    assert.deepEqual(calls.find(call => call.method === "SendUserCascadeMessage")!.payload.cascadeConfig, { ...config, plannerConfig: { ...config.plannerConfig, planModel: "MODEL_OTHER" } });
    assert.equal((await app.inject({ method: "POST", url: route, payload: { ...payload, modelId: "source-model" } })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: route, payload: { ...payload, commandId: "followup-model-2", modelId: "missing-model" } })).statusCode, 400);
    assert.equal(calls.filter(call => call.method === "SendUserCascadeMessage").length, 1);
  });
});

test("new conversations use the selected actual directory and reject invalid workspaces before creating", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-workspace-"));
  const file = join(directory, "not-a-directory.txt");
  await writeFile(file, "not a directory");
  try {
    await fixture(async ({ app, calls }) => {
      const listed = (await app.inject({ url: "/api/v1/antigravity/workspaces" })).json().data.workspaces;
      assert.equal(listed.length, 2);
      const payload = { commandId: "workspace-new-1", sourceId: id, text: "new workspace", modelId: "other-model", workspacePaths: [directory] };
      const response = await app.inject({ method: "POST", url: "/api/v1/antigravity/conversations", payload });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(calls.find(call => call.method === "CreateProject")!.payload.project.projectResources.resources, [{ folderUri: pathToFileURL(await realpath(directory)).href }]);
      assert.equal(calls.find(call => call.method === "StartCascade")!.payload.projectEnvConfig.projectId, calls.find(call => call.method === "CreateProject")!.payload.project.id);
      for (const [index, path] of [file, join(directory, "missing"), "relative", "\\\\server\\share", "C:\\"].entries()) {
        const invalid = await app.inject({ method: "POST", url: "/api/v1/antigravity/conversations", payload: { ...payload, commandId: `workspace-invalid-${index}`, workspacePaths: [path] } });
        assert.equal(invalid.statusCode, 400, path);
      }
      assert.equal(calls.filter(call => call.method === "StartCascade").length, 1);
      assert.equal(calls.filter(call => call.method === "SendUserCascadeMessage").length, 1);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("running source can create a new conversation without enabling follow-up sends", async () => {
  await fixture(async ({ app, setStatus }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    setStatus("CASCADE_RUN_STATUS_RUNNING");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const detail = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps` });
    assert.equal(detail.json().data.sendAvailable, false);
    assert.equal(detail.json().data.createAvailable, true);
    assert.equal(detail.json().data.createUnavailableReason, null);
  });
});

test("ambiguous historical model configuration cannot be silently overwritten", async () => {
  const planner = config.plannerConfig as Record<string, unknown>;
  planner.requestedModel = { alias: "MODEL_ALIAS_TEST" };
  try {
    await fixture(async ({ app, calls }) => {
      await app.inject({ url: "/api/v1/antigravity/conversations" });
      const detail = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps` });
      assert.equal(detail.json().data.configuration.modelSelectionAvailable, false);
      const response = await app.inject({ method: "POST", url: "/api/v1/antigravity/conversations",
        payload: { commandId: "command-ambiguous", sourceId: id, text: "first", modelId: "other-model" } });
      assert.equal(response.statusCode, 409);
      assert.equal(calls.filter((item) => item.method === "StartCascade").length, 0);
    });
  } finally {
    delete planner.requestedModel;
  }
});


test("native project metadata loads asynchronously and is cached across polling", async () => {
  await fixture(async ({ backend, calls }) => {
    const first = await backend.summaries();
    assert.equal(first.projectState, "loading");
    let ready = first;
    for (let i = 0; i < 100 && ready.projectState === "loading"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      ready = await backend.summaries();
    }
    assert.equal(ready.projectState, "ready");
    assert.deepEqual(ready.projects, [{ id: "project-1", name: "Native Project" }]);
    assert.deepEqual(ready.conversations[0]!.project, { id: "project-1", name: "Native Project" });
    await backend.summaries();
    assert.equal(calls.filter((call) => call.method === "GetConversationMetadata").length, 1);
    assert.equal(calls.filter((call) => call.method === "ListProjects").length, 1);
    assert.deepEqual(calls.find((call) => call.method === "ReadProjects")!.payload, { ids: ["project-1"] });
  });
});

test("project membership refreshes after its cache age without clearing the visible project list", async (context) => {
  let now = Date.now();
  context.mock.method(Date, "now", () => now);
  await fixture(async ({ backend, calls }) => {
    let snapshot = await backend.summaries();
    for (let i = 0; i < 100 && snapshot.projectState !== "ready"; i++) { await new Promise(resolve => setTimeout(resolve, 5)); snapshot = await backend.summaries(); }
    assert.equal(snapshot.projectState, "ready");
    assert.equal(calls.filter(call => call.method === "GetConversationMetadata").length, 1);
    now += 61_000;
    const refreshing = await backend.summaries();
    assert.equal(refreshing.projectState, "ready");
    assert.equal(refreshing.projects.length, 1);
    for (let i = 0; i < 100 && calls.filter(call => call.method === "GetConversationMetadata").length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(calls.filter(call => call.method === "GetConversationMetadata").length, 2);
  });
});

test("usage reads native quota summary rather than treating model config quota as the full allowance",async()=>{
 await fixture(async({app,calls})=>{
  await app.inject({url:"/api/v1/antigravity/conversations"});
  const first=await app.inject({url:`/api/v1/antigravity/conversations/${id}/usage`});assert.equal(first.statusCode,200);
  assert.equal(first.json().data.quotas.find((q:any)=>q.id==="source-model").remainingFraction,0.62);
  assert.deepEqual(first.json().data.quotaGroups[0].buckets.map((b:any)=>[b.window,b.remainingFraction]),[["5h",0.7],["weekly",0.3]]);
  await app.inject({url:`/api/v1/antigravity/conversations/${id}/usage`});
  assert.equal(calls.filter(c=>c.method==="RetrieveUserQuotaSummary").length,1);
  assert.equal(calls.find(c=>c.method==="RetrieveUserQuotaSummary")?.payload.forceRefresh,true);
 });
});

test("discoverBridgeOrHub uses authenticated sidecar bridge descriptor and reports desktop transport", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "relay-bridge-discover-"));
  const bridgeToken = "b".repeat(48);
  await writeFile(join(dataDir, "control-token.txt"), `${bridgeToken}\n`, "utf8");
  const authHeaders: string[] = [];
  const bridge = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    authHeaders.push(String(req.headers.authorization ?? ""));
    if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/readyz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true,"state":"ready"}');
      return;
    }
    const method = req.url?.split("/").at(-1);
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({ updates: { [id]: { summary: "桥接桌面会话", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 } } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (method === "GetServerConfiguration") {
      res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
      return;
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const port = (bridge.address() as import("node:net").AddressInfo).port;
  await writeFile(
    join(dataDir, "antigravity-bridge.json"),
    JSON.stringify({ version: 1, host: "127.0.0.1", port, pid: process.pid, updatedAt: new Date().toISOString() }),
    "utf8",
  );
  const backend = new LocalAntigravityBackend(() => discoverBridgeOrHub(dataDir), undefined, dataDir);
  try {
    const summary = await backend.summaries();
    assert.equal(summary.streamState, "ready");
    assert.equal(summary.transport, "desktop");
    assert.equal(summary.conversations[0]?.id, id);
    assert.equal(authHeaders.every((header) => header === `Bearer ${bridgeToken}`), true);
  } finally {
    backend.close();
    bridge.closeAllConnections();
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("preferDesktopAntigravity uses session claims stickiness and requires two ready probes 5s apart before returning to desktop", async (context) => {
  let now = 10_000;
  context.mock.method(Date, "now", () => now);
  let legacyReady = false;
  let legacyClosed = false;
  let acpClosed = false;
  let claimed = true;
  const stepDestinations: string[] = [];
  const legacy = {
    async summaries() {
      return { conversations: [], streamState: legacyReady ? "ready" : "reconnecting", transport: "desktop" as const };
    },
    async steps() {
      stepDestinations.push("desktop");
      return {};
    },
    close() { legacyClosed = true; },
  } as unknown as AntigravityBackend;
  const acp = {
    available: true,
    claims(convId: string) { return claimed && convId === id; },
    async summaries() {
      return { conversations: [], streamState: "ready", transport: "acp" as const };
    },
    async steps() {
      stepDestinations.push("acp");
      return {};
    },
    close() { acpClosed = true; },
  } as unknown as AntigravityBackend & { available: boolean };

  const selected = preferDesktopAntigravity(legacy, acp);
  assert.equal((await selected.summaries()).transport, "acp");
  assert.equal(legacyClosed, false);

  legacyReady = true;
  assert.equal((await selected.summaries()).transport, "acp");
  now += 5_100;
  // First ready observation starts hysteresis window without flipping prematurely.
  assert.equal((await selected.summaries()).transport, "acp");
  now += 5_100;
  // Second ready observation >=5s later restores desktop transport.
  assert.equal((await selected.summaries()).transport, "desktop");

  // Session claimed by ACP remains pinned to ACP even after desktop recovers.
  await selected.steps(id, undefined, 10);
  claimed = false;
  await selected.steps(id, undefined, 10);
  assert.deepEqual(stepDestinations, ["acp", "desktop"]);

  legacyReady = false;
  now += 3_100;
  assert.equal((await selected.summaries()).transport, "acp");

  selected.close();
  assert.equal(legacyClosed, true);
  assert.equal(acpClosed, true);
});

test("HandleCascadeUserInteraction returning 403 maps cleanly to 409 ANTIGRAVITY_INTERACTION_UNAVAILABLE", async () => {
  await fixture(async ({ app }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/interaction`,
      payload: {
        commandId: "interaction-403-check",
        kind: "askQuestion",
        trajectoryId,
        stepIndex: 2,
        responses: [{ selectedOptionIds: ["a"], writeInResponse: "", skipped: false }],
      },
    });
    assert.equal(response.statusCode, 409);
  }, { interactionForbidden: true });
});

test("create strips Plan-Execute hooks and agent flags inherited from a planning source without breaking follow-ups", async () => {
  const planConfig = {
    plannerConfig: {
      planModel: "MODEL_TEST",
      useAiCredits: false,
      planExecuteConfig: { executionModel: "MODEL_OTHER" },
      declarativeMixinConfig: {
        promptSections: [{ builtinName: "identity" }, { builtinName: "plan_execute_protocol" }, { builtinName: "guidelines" }],
        tools: [{ name: "read_file", builtin: true }, { name: "enter_plan_mode", builtin: true }, { name: "exit_plan_mode", builtin: true }],
        preInvocationHooks: [{ name: "message_delivery", builtin: true }, { name: "plan_mode_review", builtin: true }],
        preToolHooks: [{ name: "command_assessor", builtin: true }, { name: "plan_mode_gate", builtin: true }],
      },
    },
    executorConfig: { useCoreDirect: true },
  };
  const planAgent = {
    builtinAgent: {
      defaultAgent: { isGoogle: false, isInteractive: true, surface: "AGENT_SURFACE_HUB", planExecute: true },
    },
  };
  const userStep0 = {
    type: "CORTEX_STEP_TYPE_USER_INPUT",
    status: "DONE",
    userInput: { items: [{ text: "plan source" }], userConfig: planConfig, userAgentSpec: planAgent },
  };

  assert.equal("planExecuteConfig" in stripPlanExecuteConfig(planConfig).plannerConfig, false);
  assert.equal("planExecute" in stripPlanExecuteAgent(planAgent)!.builtinAgent.defaultAgent, false);
  assert.equal(planAgent.builtinAgent.defaultAgent.planExecute, true);

  await fixture(async ({ app, calls }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/antigravity/conversations",
      payload: { commandId: "create-strip-plan", sourceId: id, text: "hello clean", modelId: "other-model" },
    });
    assert.equal(created.statusCode, 200);
    const createdSend = calls.find((c) => c.method === "SendUserCascadeMessage")!;
    assert.equal(createdSend.payload.cascadeConfig.plannerConfig.planModel, "MODEL_OTHER");
    assert.equal("planExecuteConfig" in createdSend.payload.cascadeConfig.plannerConfig, false);
    assert.deepEqual(
      createdSend.payload.cascadeConfig.plannerConfig.declarativeMixinConfig.promptSections.map((x: any) => x.builtinName),
      ["identity", "guidelines"],
    );
    assert.deepEqual(
      createdSend.payload.cascadeConfig.plannerConfig.declarativeMixinConfig.tools.map((x: any) => x.name),
      ["read_file"],
    );
    assert.deepEqual(
      createdSend.payload.cascadeConfig.plannerConfig.declarativeMixinConfig.preInvocationHooks.map((x: any) => x.name),
      ["message_delivery"],
    );
    assert.deepEqual(
      createdSend.payload.cascadeConfig.plannerConfig.declarativeMixinConfig.preToolHooks.map((x: any) => x.name),
      ["command_assessor"],
    );
    assert.deepEqual(createdSend.payload.customAgentSpec, {
      builtinAgent: { defaultAgent: { isGoogle: false, isInteractive: true, surface: "AGENT_SURFACE_HUB" } },
    });

    const followUp = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: { commandId: "followup-keep-plan", text: "keep plan mode" },
    });
    assert.equal(followUp.statusCode, 200);
    const followUpSend = calls.filter((c) => c.method === "SendUserCascadeMessage").at(-1)!;
    assert.equal(followUpSend.payload.customAgentSpec.builtinAgent.defaultAgent.planExecute, true);
    assert.deepEqual(followUpSend.payload.cascadeConfig.plannerConfig.planExecuteConfig, { executionModel: "MODEL_OTHER" });
  }, { userStep0 });
});

test("pending send guards against rapid double-sends and surfaces newer steps even before summary stream catches up", async () => {
  await fixture(async ({ app, setStatus, extraSteps }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const first = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: { commandId: "rapid-send-1", text: "first prompt" },
    });
    assert.equal(first.statusCode, 200);

    const second = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: { commandId: "rapid-send-2", text: "duplicate prompt" },
    });
    assert.equal(second.statusCode, 409);

    extraSteps.push({
      type: "CORTEX_STEP_TYPE_USER_INPUT",
      status: "DONE",
      userInput: { items: [{ text: "first prompt" }], userConfig: config },
    });
    const detail = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps?limit=2` });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().data.status, "CASCADE_RUN_STATUS_RUNNING");
    assert.equal(detail.json().data.sendAvailable, false);
    assert.equal(detail.json().data.totalSteps, 4);
    assert.deepEqual(detail.json().data.steps.map((step: any) => step.index), [2, 3]);
    assert.equal(detail.json().data.steps.at(-1).messages[0].text, "first prompt");

    setStatus("CASCADE_RUN_STATUS_IDLE", 4);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const readyAgain = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps?limit=2` });
    assert.equal(readyAgain.json().data.status, "CASCADE_RUN_STATUS_IDLE");
    assert.equal(readyAgain.json().data.sendAvailable, true);
  });
});

test("bridge pre-dispatch rejections (x-bridge-dispatched: false / 403) do not permanently lock commandId and usage skips quota when quota=0", async () => {
  await fixture(async ({ app, calls }) => {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const quotaOff = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/usage?quota=0` });
    assert.equal(quotaOff.statusCode, 200);
    assert.equal(calls.some((c) => c.method === "RetrieveUserQuotaSummary"), false);
  });

  const dataDir = await mkdtemp(join(tmpdir(), "relay-bridge-predispatch-"));
  const bridgeToken = "c".repeat(48);
  await writeFile(join(dataDir, "control-token.txt"), `${bridgeToken}\n`, "utf8");
  let rejectNext = true;
  const server = createServer(async (req, res) => {
    const method = req.url?.split("/").at(-1);
    if (req.url === "/readyz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true,"state":"ready"}');
      return;
    }
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({ updates: { [id]: { summary: "桥接会话", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 1, trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] } } } }));
      return;
    }
    if (method === "GetServerConfiguration") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
      return;
    }
    if (method === "GetCascadeTrajectorySteps") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "hi" }], userConfig: config } }] }));
      return;
    }
    if (method === "SendUserCascadeMessage" && rejectNext) {
      rejectNext = false;
      res.writeHead(409, { "content-type": "application/json", "x-bridge-dispatched": "false" });
      res.end(JSON.stringify({ error: { code: "BRIDGE_SEND_SCOPE_FORBIDDEN", message: "blocked before dispatch" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  await writeFile(join(dataDir, "antigravity-bridge.json"), JSON.stringify({ version: 1, host: "127.0.0.1", port, pid: process.pid }), "utf8");
  const app = Fastify();
  const backend = new LocalAntigravityBackend(() => discoverBridgeOrHub(dataDir), undefined, dataDir);
  registerAntigravityLocal(app, backend, undefined, dataDir, bridgeToken);
  try {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const payload = { commandId: "bridge-retryable-cmd", text: "test message" };
    const first = await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload });
    assert.equal(first.statusCode, 409);
    const second = await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload });
    assert.equal(second.statusCode, 200);
  } finally {
    await app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("long conversations (>512 steps since last user input) locate historical config via PROD_UI without failing", async () => {
  const longSteps: any[] = Array.from({ length: 650 }, (_, index) =>
    index === 40
      ? { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "early prompt" }], userConfig: config } }
      : { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "DONE", plannerResponse: { response: `step ${index}` } },
  );
  const calls: Array<{ method: string; payload: any }> = [];
  const upstream = createServer(async (req, res) => {
    const method = req.url!.split("/").at(-1)!;
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({ updates: { [id]: { summary: "超长会话", status: "CASCADE_RUN_STATUS_IDLE", stepCount: longSteps.length, trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] } } } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({ method, payload });
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "GetCascadeModelConfigData") return res.end(JSON.stringify({ clientModelConfigs: [{ modelId: "source-model", label: "Source Model", modelOrAlias: { model: "MODEL_TEST" } }] }));
    if (method === "GetCascadeTrajectorySteps") {
      const sliced = longSteps.slice(payload.stepOffset);
      // Strip userConfig in PROD_UI just like real Hub does, keeping only userInput marker.
      const out = payload.trajectoryVerbosity === "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI"
        ? sliced.map((s) => (s.userInput ? { ...s, userInput: { items: s.userInput.items } } : s))
        : sliced;
      return res.end(JSON.stringify({ steps: out }));
    }
    return res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const app = Fastify();
  const backend = new LocalAntigravityBackend(async () => [{ pid: 1, port, token }]);
  registerAntigravityLocal(app, backend);
  try {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const detail = await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps?limit=10` });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().data.sendAvailable, true);
    assert.equal(detail.json().data.configuration.modelId, "source-model");
    const sent = await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload: { commandId: "long-conv-send-1", text: "follow up" } });
    assert.equal(sent.statusCode, 200);
    assert.deepEqual(calls.find((c) => c.method === "SendUserCascadeMessage")!.payload.cascadeConfig, config);
  } finally {
    await app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("sessions without userConfig or with oversized FULL payload fall back cleanly to desktop template + staticConfig model", async () => {
  const noCfgId = "11111111-1111-4111-8111-111111111111";
  const hugeId = "22222222-2222-4222-8222-222222222222";
  const siblingId = "33333333-3333-4333-8333-333333333333";
  const siblingPlanConfig = {
    plannerConfig: {
      planModel: "MODEL_TEST",
      planExecuteConfig: { executionModel: "MODEL_OTHER" },
      useAiCredits: false,
    },
    executorConfig: { useCoreDirect: true },
  };
  const siblingPlanAgent = {
    builtinAgent: { defaultAgent: { isInteractive: true, planExecute: true } },
  };
  const calls: Array<{ method: string; payload: any }> = [];
  const upstream = createServer(async (req, res) => {
    const method = req.url!.split("/").at(-1)!;
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({
        updates: {
          [noCfgId]: { summary: "agentapi会话", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 2, lastModifiedTime: "2026-11-27T01:00:00Z", trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] } },
          [hugeId]: { summary: "大视频会话", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 2, lastModifiedTime: "2026-11-27T01:01:00Z", trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] } },
          [siblingId]: { summary: "健康桌面会话", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 2, lastModifiedTime: "2026-11-27T02:00:00Z", trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] } },
        },
      }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({ method, payload });
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "GetCascadeModelConfigData") return res.end(JSON.stringify({
      clientModelConfigs: [
        { modelId: "source-model", label: "Source Model", modelOrAlias: { model: "MODEL_TEST" } },
        { modelId: "other-model", label: "Other Model", modelOrAlias: { model: "MODEL_OTHER" } },
      ],
    }));
    if (method === "GetConversationMetadata") {
      if (payload.conversationId === noCfgId) {
        return res.end(JSON.stringify({ metadata: { staticConfig: { cascadeConfig: { plannerConfig: { planModel: "MODEL_OTHER" } } } } }));
      }
      return res.end(JSON.stringify({ metadata: {} }));
    }
    if (method === "GetCascadeTrajectorySteps") {
      if (payload.cascadeId === noCfgId) {
        return res.end(JSON.stringify({ steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "via agentapi" }] } }] }));
      }
      if (payload.cascadeId === hugeId) {
        if (payload.trajectoryVerbosity === "CLIENT_TRAJECTORY_VERBOSITY_FULL") {
          res.writeHead(200, { "content-type": "application/json", "content-length": String(50 * 1024 * 1024) });
          res.end();
          return;
        }
        return res.end(JSON.stringify({ steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "video prompt" }] } }] }));
      }
      if (payload.cascadeId === siblingId) {
        return res.end(JSON.stringify({ steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "healthy" }], userConfig: siblingPlanConfig, userAgentSpec: siblingPlanAgent } }] }));
      }
    }
    return res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const app = Fastify();
  const backend = new LocalAntigravityBackend(async () => [{ pid: 1, port, token }]);
  registerAntigravityLocal(app, backend);
  try {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const noCfgDetail = (await app.inject({ url: `/api/v1/antigravity/conversations/${noCfgId}/steps` })).json().data;
    assert.equal(noCfgDetail.sendAvailable, true);
    assert.equal(noCfgDetail.configuration.modelId, "other-model");

    const hugeDetail = (await app.inject({ url: `/api/v1/antigravity/conversations/${hugeId}/steps` })).json().data;
    assert.equal(hugeDetail.sendAvailable, true);
    assert.equal(hugeDetail.configuration.modelId, "source-model");

    assert.equal((await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${noCfgId}/send`, payload: { commandId: "fallback-send-1", text: "resume agentapi" } })).statusCode, 200);
    const send1 = calls.find((c) => c.method === "SendUserCascadeMessage" && c.payload.cascadeId === noCfgId)!.payload;
    assert.equal(send1.cascadeConfig.plannerConfig.planModel, "MODEL_OTHER");
    assert.equal("planExecuteConfig" in send1.cascadeConfig.plannerConfig, false);
    assert.equal("planExecute" in send1.customAgentSpec.builtinAgent.defaultAgent, false);
  } finally {
    await app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("antigravity send materializes image, PDF and document attachments with real extensions and exposes them cleanly", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "relay-ag-attach-"));
  const database = new GatewayDatabase(dataDir);
  const artifacts = new ArtifactStore(dataDir, database);
  const mediaStore = new ThreadMediaStore([], database, [], dataDir);
  await artifacts.initialize();

  const stageAndCommit = async (filename: string, mimetype: string, content: Buffer) => {
    const staged = await artifacts.stage({
      filename,
      mimetype,
      file: (async function* () { yield content; })() as any,
    } as any);
    return artifacts.commit(staged);
  };
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const pngArt = await stageAndCommit("参考图.png", "image/png", pngBytes);
  const pdfArt = await stageAndCommit("剧本.pdf", "application/pdf", Buffer.from("%PDF-1.4\n"));
  const mdArt = await stageAndCommit("说明.md", "text/markdown", Buffer.from("# 标题\n", "utf8"));

  const calls: Array<{ method: string; payload: any; headers: Record<string, string | string[] | undefined> }> = [];
  const upstream = createServer(async (req, res) => {
    const method = req.url!.split("/").at(-1)!;
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({ updates: { [id]: { summary: "附件测试", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 1, trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] } } } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({ method, payload, headers: req.headers });
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "GetCascadeModelConfigData") return res.end(JSON.stringify({ clientModelConfigs: [{ modelId: "source-model", label: "Source Model", modelOrAlias: { model: "MODEL_TEST" } }] }));
    if (method === "GetCascadeTrajectorySteps") {
      return res.end(JSON.stringify({ steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "init" }], userConfig: config } }] }));
    }
    return res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const app = Fastify();
  const backend = new LocalAntigravityBackend(async () => [{ pid: 1, port, token }], mediaStore, dataDir);
  registerAntigravityLocal(app, backend, mediaStore, dataDir, undefined, database, undefined, artifacts);
  try {
    await app.inject({ url: "/api/v1/antigravity/conversations" });

    // Attachment-only send with image + PDF + Markdown file.
    const sent = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: {
        commandId: "attach-send-01",
        text: "",
        attachments: [
          { artifactId: pngArt.id, kind: "image" },
          { artifactId: pdfArt.id, kind: "file" },
          { artifactId: mdArt.id, kind: "file" },
        ],
      },
    });
    assert.equal(sent.statusCode, 200, sent.body);
    const rpc = calls.find((c) => c.method === "SendUserCascadeMessage")!;
    assert.equal(rpc.headers["x-relay-allow-agentapi"], "0");
    assert.equal(rpc.payload.media.length, 2);
    assert.equal(rpc.payload.media[0].mimeType, "image/png");
    assert.match(rpc.payload.media[0].uri, /ag-uploads\/.+\/参考图\.png$/u);
    assert.equal(rpc.payload.media[1].mimeType, "application/pdf");
    assert.match(rpc.payload.media[1].uri, /ag-uploads\/.+\/剧本\.pdf$/u);
    assert.match(rpc.payload.items[0].text, /说明\.md/u);
    assert.match(rpc.payload.items[0].text, /file:\/\//u);

    // Materialized file exists on disk and is registerable by ThreadMediaStore (not blocked by uploads blacklist).
    const materializedPng = rpc.payload.media[0].uri.replace(/\//gu, process.platform === "win32" ? "\\" : "/");
    assert.equal((await stat(materializedPng)).size, pngBytes.length);
    const registered = await mediaStore.register(`ag-${id}`, [{
      turnId: "1",
      path: materializedPng,
      displayName: "参考图.png",
      hintedKind: "image",
      allowedRoot: join(dataDir, "ag-uploads", pngArt.id),
    }]);
    assert.equal(registered.length, 1);
  } finally {
    await app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("busy Antigravity sessions queue follow-ups with attachments and model selection, support cancel, and deliver FIFO on IDLE", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "relay-ag-queue-"));
  const database = new GatewayDatabase(dataDir);
  const artifacts = new ArtifactStore(dataDir, database);
  const mediaStore = new ThreadMediaStore([], database, [], dataDir);
  await artifacts.initialize();

  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const staged = await artifacts.stage({
    filename: "排队截图.png",
    mimetype: "image/png",
    file: (async function* () { yield pngBytes; })() as any,
  } as any);
  const pngArt = await artifacts.commit(staged);

  let currentStatus = "CASCADE_RUN_STATUS_RUNNING";
  let waitingSteps: any[] = [];
  let pushSummary: () => void = () => {};
  const calls: Array<{ method: string; payload: any }> = [];

  const upstream = createServer(async (req, res) => {
    const method = req.url!.split("/").at(-1)!;
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      pushSummary = () => res.write(frame({
        updates: {
          [id]: {
            summary: "排队测试会话",
            status: currentStatus,
            stepCount: 2,
            waitingSteps,
            trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] },
          },
        },
      }));
      pushSummary();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({ method, payload });
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "GetCascadeModelConfigData") {
      return res.end(JSON.stringify({
        clientModelConfigs: [
          { modelId: "source-model", label: "Source Model", modelOrAlias: { model: "MODEL_TEST" } },
          { modelId: "other-model", label: "Other Model", modelOrAlias: { model: "MODEL_OTHER" } },
        ],
      }));
    }
    if (method === "GetCascadeTrajectorySteps") {
      return res.end(JSON.stringify({ steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "DONE", userInput: { items: [{ text: "init" }], userConfig: config } }] }));
    }
    return res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const app = Fastify();
  const backend = new LocalAntigravityBackend(async () => [{ pid: 1, port, token }], mediaStore, dataDir);
  registerAntigravityLocal(app, backend, mediaStore, dataDir, undefined, database, undefined, artifacts);
  try {
    await app.inject({ url: "/api/v1/antigravity/conversations" });
    const busyDetail = (await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps` })).json().data;
    assert.equal(busyDetail.sendAvailable, false);
    assert.equal(busyDetail.queueAvailable, true);

    // Enqueue two messages while running; first has image attachment + model override.
    const q1 = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: {
        commandId: "ag-queue-msg-1",
        text: "第一条排队消息",
        modelId: "other-model",
        attachments: [{ artifactId: pngArt.id, kind: "image" }],
        queueWhenBusy: true,
      },
    });
    assert.equal(q1.statusCode, 200, q1.body);
    assert.deepEqual(q1.json().data, { accepted: true, queued: true, queueId: "ag-queue-msg-1" });

    const q2 = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: {
        commandId: "ag-queue-msg-2",
        text: "第二条排队消息",
        queueWhenBusy: true,
      },
    });
    assert.equal(q2.statusCode, 200);
    assert.equal(q2.json().data.queued, true);

    const withQueue = (await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps` })).json().data;
    assert.equal(withQueue.queuedSends.length, 2);
    assert.equal(withQueue.queuedSends[0].attachments[0].name, "排队截图.png");

    // Cancel the second queued item before delivery.
    const cancel = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/queue/ag-queue-msg-2/cancel`,
      payload: { commandId: "ag-queue-cancel-2" },
    });
    assert.equal(cancel.statusCode, 200);
    assert.equal(cancel.json().data.cancelled, true);
    assert.equal((await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps` })).json().data.queuedSends.length, 1);

    // While waiting for user interaction, queued message must NOT fire prematurely.
    currentStatus = "CASCADE_RUN_STATUS_IDLE";
    waitingSteps = [{ stepIndex: 1, step: rawSteps[2] }];
    pushSummary();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(calls.filter((c) => c.method === "SendUserCascadeMessage").length, 0);

    // Once truly IDLE with no waiting interaction, queued item #1 delivers automatically with image & chosen model.
    waitingSteps = [];
    pushSummary();
    let delivered = false;
    for (let i = 0; i < 40; i++) {
      if (calls.some((c) => c.method === "SendUserCascadeMessage")) {
        delivered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(delivered, true);
    const sent = calls.find((c) => c.method === "SendUserCascadeMessage")!.payload;
    assert.equal(sent.items[0].text, "第一条排队消息");
    assert.equal(sent.cascadeConfig.plannerConfig.planModel, "MODEL_OTHER");
    assert.equal(sent.media.length, 1);
    assert.match(sent.media[0].uri, /排队截图\.png$/u);

    const after = (await app.inject({ url: `/api/v1/antigravity/conversations/${id}/steps` })).json().data;
    assert.equal(after.queuedSends.length, 0);
  } finally {
    await app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("extractDesktopQueuedSends projects queued desktop summary items and pending user steps as read-only", async () => {
  const { extractDesktopQueuedSends } = await import("./antigravity-local.js");
  const projected = extractDesktopQueuedSends(
    {
      lastModifiedTime: "2026-11-29T05:00:00.000Z",
      queuedMessages: [{ id: "desk-1", text: "桌面摘要排队" }],
    },
    [
      { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", userInput: { items: [{ text: "已完成消息" }] } },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_QUEUED", userInput: { items: [{ text: "桌面步骤排队" }] } },
    ],
    10,
  );
  assert.equal(projected.length, 2);
  assert.equal(projected[0]!.text, "桌面摘要排队");
  assert.equal(projected[0]!.source, "official-desktop");
  assert.equal(projected[0]!.readOnly, true);
  assert.equal(projected[1]!.text, "桌面步骤排队");
  assert.equal(projected[1]!.stepIndex, 11);
  assert.equal(projected[1]!.source, "official-desktop");
});

test("summaries waitingCount excludes non-askQuestion permission prompts and deduplicates waiting steps", async () => {
  const permissionOnlyId = "77777777-7777-4777-8777-777777777777";
  const upstream = createServer(async (req, res) => {
    const method = req.url?.split("/").pop();
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({
        updates: {
          [id]: {
            summary: "有效问答会话",
            status: "CASCADE_RUN_STATUS_IDLE",
            stepCount: 3,
            waitingSteps: [{ stepIndex: 2, step: rawSteps[2] }, { stepIndex: 2, step: rawSteps[2] }],
          },
          [permissionOnlyId]: {
            summary: "旧 CLI 权限会话",
            status: "CASCADE_RUN_STATUS_IDLE",
            stepCount: 9,
            waitingSteps: [{
              stepIndex: 2,
              step: {
                type: "CORTEX_STEP_TYPE_GENERIC",
                status: "CORTEX_STEP_STATUS_WAITING",
                requestedInteraction: { permission: { resource: { action: "read_file", target: "AGENTS.md" } } },
              },
            }],
          },
        },
      }));
      return;
    }
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") {
      return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  const backend = new LocalAntigravityBackend(async () => [{ port, token: "t", pid: 1 }]);
  try {
    const result = await backend.summaries();
    const valid = result.conversations.find((c) => c.id === id);
    const stalePermission = result.conversations.find((c) => c.id === permissionOnlyId);
    assert.equal(valid?.waitingCount, 1);
    assert.equal(stalePermission?.waitingCount, 0);
  } finally {
    backend.close();
    upstream.close();
  }
});

test("Antigravity queue supports prioritize to front and direct front-priority enqueue", async () => {
  const calls: Array<{ method: string; payload: any }> = [];
  let currentStatus = "CASCADE_RUN_STATUS_RUNNING";
  let pushSummary: () => void = () => {};
  const upstream = createServer(async (req, res) => {
    const method = req.url?.split("/").pop();
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      pushSummary = () => res.write(frame({
        updates: {
          [id]: {
            summary: "插队测试会话",
            status: currentStatus,
            stepCount: 2,
            waitingSteps: [],
            trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] },
          },
        },
      }));
      pushSummary();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({ method: String(method), payload });
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "GetCascadeModelConfigData") return res.end(JSON.stringify({ clientModelConfigs: [{ label: "Default", modelOrAlias: { model: "MODEL_A" } }] }));
    if (method === "GetCascadeTrajectorySteps") return res.end(JSON.stringify({ steps: rawSteps.slice(0, 2) }));
    if (method === "SendUserCascadeMessage") {
      currentStatus = "CASCADE_RUN_STATUS_RUNNING";
      pushSummary();
      return res.end("{}");
    }
    res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  const dir = await mkdtemp(join(tmpdir(), "ag-priority-"));
  const db = new GatewayDatabase(dir);
  const app = Fastify();
  registerAntigravityLocal(app, new LocalAntigravityBackend(async () => [{ port, token: "t", pid: 1 }]), undefined, dir, undefined, db);
  try {
    const q1Id = "11111111-1111-4111-8111-111111111111";
    const q2Id = "22222222-2222-4222-8222-222222222222";
    const q3Id = "33333333-3333-4333-8333-333333333333";

    await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload: { commandId: q1Id, text: "第一条普通排队", queueWhenBusy: true } });
    await new Promise((r) => setTimeout(r, 15));
    await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload: { commandId: q2Id, text: "第二条普通排队", queueWhenBusy: true } });
    await new Promise((r) => setTimeout(r, 15));
    // Direct front-priority enqueue jumps ahead of q1 & q2.
    await app.inject({ method: "POST", url: `/api/v1/antigravity/conversations/${id}/send`, payload: { commandId: q3Id, text: "直接插队消息", queueWhenBusy: true, priority: "front" } });

    const steps1 = (await app.inject({ method: "GET", url: `/api/v1/antigravity/conversations/${id}/steps?limit=10` })).json();
    assert.deepEqual(steps1.data.queuedSends.map((q: any) => q.id), [q3Id, q1Id, q2Id]);

    // Prioritize q2 to front -> jumps ahead of q3.
    const prioRes = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/queue/${q2Id}/prioritize`,
      payload: { commandId: "44444444-4444-4444-8444-444444444444" },
    });
    assert.equal(prioRes.statusCode, 200);
    assert.equal(prioRes.json().data.prioritized, true);

    const steps2 = (await app.inject({ method: "GET", url: `/api/v1/antigravity/conversations/${id}/steps?limit=10` })).json();
    assert.deepEqual(steps2.data.queuedSends.map((q: any) => q.id), [q2Id, q3Id, q1Id]);

    // Once conversation becomes IDLE, q2 must be delivered first!
    currentStatus = "CASCADE_RUN_STATUS_IDLE";
    pushSummary();
    let deliveredText: string | null = null;
    for (let i = 0; i < 40; i++) {
      const sent = calls.find((c) => c.method === "SendUserCascadeMessage");
      if (sent) {
        deliveredText = sent.payload.items[0].text;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(deliveredText, "第二条普通排队");
  } finally {
    await app.close();
    db.close();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Antigravity supports direct mid-turn injection and injecting a queued item without stopping", async () => {
  const calls: Array<{ method: string; payload: any }> = [];
  const upstream = createServer(async (req, res) => {
    const method = req.url?.split("/").pop();
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({
        updates: {
          [id]: {
            summary: "运行中直接注入测试",
            status: "CASCADE_RUN_STATUS_RUNNING",
            stepCount: 4,
            waitingSteps: [],
            trajectoryMetadata: { workspaceUris: ["file:///C:/Project/Allowed"] },
          },
        },
      }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push({ method: String(method), payload });
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "GetCascadeModelConfigData") return res.end(JSON.stringify({ clientModelConfigs: [{ label: "Default", modelOrAlias: { model: "MODEL_A" } }] }));
    if (method === "GetCascadeTrajectorySteps") return res.end(JSON.stringify({ steps: rawSteps.slice(0, 2) }));
    if (method === "SendUserCascadeMessage") return res.end("{}");
    res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  const dir = await mkdtemp(join(tmpdir(), "ag-inject-"));
  const db = new GatewayDatabase(dir);
  const app = Fastify();
  registerAntigravityLocal(app, new LocalAntigravityBackend(async () => [{ port, token: "t", pid: 1 }]), undefined, dir, undefined, db);
  try {
    // 1. Direct send with delivery: "inject" delivers immediately while RUNNING without stopping.
    const directRes = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: { commandId: "55555555-5555-4555-8555-555555555555", text: "不停止直接按这条做", delivery: "inject" },
    });
    assert.equal(directRes.statusCode, 200);
    assert.equal(directRes.json().data.injected, true);
    assert.equal(directRes.json().data.queued, false);
    const directCall = calls.find((c) => c.method === "SendUserCascadeMessage");
    assert.ok(directCall);
    assert.equal(directCall.payload.deliveryStrategy, "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION");
    assert.equal(directCall.payload.items[0].text, "不停止直接按这条做");

    // 2. Queue a message while RUNNING, then inject it via /queue/:id/inject.
    const qId = "66666666-6666-4666-8666-666666666666";
    const queuedRes = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/send`,
      payload: { commandId: qId, text: "先把这条直接送进去", queueWhenBusy: true },
    });
    assert.equal(queuedRes.statusCode, 200);
    assert.equal(queuedRes.json().data.queued, true);

    const injectRes = await app.inject({
      method: "POST",
      url: `/api/v1/antigravity/conversations/${id}/queue/${qId}/inject`,
      payload: { commandId: "77777777-7777-4777-8777-777777777777" },
    });
    assert.equal(injectRes.statusCode, 200);
    assert.equal(injectRes.json().data.injected, true);

    const sends = calls.filter((c) => c.method === "SendUserCascadeMessage");
    assert.equal(sends.length, 2);
    assert.equal(sends[1]!.payload.deliveryStrategy, "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION");
    assert.equal(sends[1]!.payload.items[0].text, "先把这条直接送进去");
    assert.equal(calls.some((c) => c.method === "CancelCascadeInvocation"), false);

    // Queue is now empty after injection.
    const stepsAfter = (await app.inject({ method: "GET", url: `/api/v1/antigravity/conversations/${id}/steps?limit=10` })).json();
    assert.equal(stepsAfter.data.queuedSends.length, 0);
  } finally {
    await app.close();
    db.close();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readDaemonHubDescriptors and selectVerifiedHubEndpoints prefer trusted 2.39+ daemon hub files", async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), "ag-local-daemon-"));
  try {
    await writeFile(join(daemonDir, "hub_55001.json"), JSON.stringify({ pid: 1001, httpPort: 55001, csrfToken: "token-dead-pid-1234567890" }), "utf8");
    await writeFile(join(daemonDir, "hub_55002.json"), JSON.stringify({ pid: 2002, httpPort: 55002, csrfToken: "token-live-pid-1234567890" }), "utf8");
    await writeFile(join(daemonDir, "hub_55003.json"), "{not-valid-json", "utf8");
    await writeFile(join(daemonDir, "ignored.json"), JSON.stringify({ pid: 2002, httpPort: 55004, csrfToken: "token-ignored-1234567890" }), "utf8");

    const descriptors = await readDaemonHubDescriptors(daemonDir);
    assert.equal(descriptors.length, 2);

    const verified = selectVerifiedHubEndpoints(
      new Set([2002, 3003]),
      descriptors,
      [
        { pid: 2002, port: 55002, token: "duplicate-legacy-token-123456" },
        { pid: 3003, port: 55005, token: "legacy-only-token-1234567890" },
        { pid: 4004, port: 55006, token: "untrusted-pid-token-12345678" },
      ],
    );
    assert.deepEqual(verified, [
      { pid: 2002, port: 55002, token: "token-live-pid-1234567890" },
      { pid: 3003, port: 55005, token: "legacy-only-token-1234567890" },
    ]);
  } finally {
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test("LocalAntigravityBackend coalesces chunked initial summary frames as one baseline and excludes sidecar projects", async () => {
  const chunk1: Record<string, any> = {};
  for (let i = 0; i < 100; i++) {
    const cid = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    chunk1[cid] = { summary: `会话 ${i}`, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 1, lastModifiedTime: "2026-12-09T01:00:00Z" };
  }
  const tailId = "11111111-1111-4111-8111-111111111111";
  const chunk2: Record<string, any> = {
    [tailId]: {
      summary: "分片尾帧里的待回答会话",
      status: "CASCADE_RUN_STATUS_IDLE",
      stepCount: 5,
      lastModifiedTime: "2026-12-08T19:00:00Z",
      waitingSteps: [{
        stepIndex: 4,
        step: {
          status: "CORTEX_STEP_STATUS_WAITING",
          metadata: { sourceTrajectoryStepInfo: { trajectoryId, stepIndex: 4 } },
          requestedInteraction: { askQuestion: { questions: [{ id: "q1", question: "是否继续？", options: [{ id: "yes", text: "继续" }] }] } },
        },
      }],
    },
  };

  const upstream = createServer(async (req, res) => {
    const method = req.url?.split("/").pop();
    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      res.write(frame({ updates: chunk1 }));
      setTimeout(() => {
        if (!res.writableEnded) res.write(frame({ updates: chunk2 }));
      }, 15);
      return;
    }
    res.setHeader("content-type", "application/json");
    if (method === "GetServerConfiguration") return res.end(JSON.stringify({ config: { standalone: true, antigravityHub: true, subclientType: "hub" } }));
    if (method === "ListProjects") return res.end(JSON.stringify({ projectIds: ["proj-local", "proj-sidecar"] }));
    if (method === "ReadProjects") {
      return res.end(JSON.stringify({
        projects: [
          { id: "proj-local", name: "CodexRelay", projectResources: { resources: [{ folderUri: "file:///g:/Codex/CodexRelay" }] } },
          { id: "proj-sidecar", name: "swarm/swarm_board", sidecar: { sidecarId: "swarm/swarm_board" } },
        ],
      }));
    }
    if (method === "GetConversationMetadata") return res.end(JSON.stringify({ metadata: { projectId: "proj-local" } }));
    res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = (upstream.address() as { port: number }).port;
  const backend = new LocalAntigravityBackend(async () => [{ port, token: "test-token-1234567890", pid: 1 }]);
  const events: Array<{ count: number; isBaseline: boolean; hasTailWaiting: boolean }> = [];
  const unsub = backend.subscribeSummaryUpdates((items, isBaseline) => {
    events.push({
      count: items.length,
      isBaseline,
      hasTailWaiting: items.some((item) => item.id === tailId && item.waitingCount === 1),
    });
  });

  try {
    const summaries = await backend.summaries();
    assert.equal(summaries.streamState, "ready");
    assert.equal(summaries.conversations.length, 101);
    assert.equal(summaries.conversations.some((c: any) => c.id === tailId), true);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.isBaseline, true);
    assert.equal(events[0]?.count, 101);
    assert.equal(events[0]?.hasTailWaiting, true);

    // Wait for async project refresh to finish and confirm sidecar virtual projects are filtered out.
    let projectState = summaries.projectState;
    let projects = summaries.projects;
    for (let i = 0; i < 20 && projectState !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const next = await backend.summaries();
      projectState = next.projectState;
      projects = next.projects;
    }
    assert.equal(projectState, "ready");
    assert.deepEqual(projects, [{ id: "proj-local", name: "CodexRelay" }]);
  } finally {
    unsub();
    backend.close();
    upstream.close();
  }
});

test("projectStep extracts Chinese focus, checklist, localized tool summaries, subagent links, and thinking duration", () => {
  assert.equal(parseDurationSeconds("20.386715900s"), 20.4);
  assert.equal(parseDurationSeconds("invalid"), null);

  const checklist = parseChecklistMarkdown(
    "- [x] 检查测试结构\n- [>] 升级前端过程轨\n- [ ] 同步运行文件\n- [-] 跳过旧项\n- [!] 失败边界\n",
  );
  assert.deepEqual(checklist, [
    { title: "检查测试结构", status: "done" },
    { title: "升级前端过程轨", status: "in_progress" },
    { title: "同步运行文件", status: "pending" },
    { title: "跳过旧项", status: "skipped" },
    { title: "失败边界", status: "failed" },
  ]);

  const focusStep = projectStep({
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { toolCall: { name: "update_focus" } },
    generic: { result: { stepRenderInfo: { title: "探测最新反重力中文步骤与思考字段", hidden: true } } },
  }, 10);
  assert.equal(focusStep.kind, "focus");
  assert.equal(focusStep.focus, "探测最新反重力中文步骤与思考字段");
  assert.equal(focusStep.label, "探测最新反重力中文步骤与思考字段");

  const checklistStep = projectStep({
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { toolCall: { name: "update_steps" } },
    generic: {
      result: {
        stepRenderInfo: {
          title: "升级前端过程轨",
          markdown: "- [x] 检查测试结构\n- [>] 升级前端过程轨\n- [ ] 同步运行文件\n",
          hidden: true,
        },
      },
    },
  }, 11);
  assert.equal(checklistStep.kind, "steps");
  assert.equal(checklistStep.checklist.length, 3);
  assert.equal(checklistStep.label, "升级前端过程轨（1/3）");

  const cmdStep = projectStep({
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { toolCall: { name: "run_command" } },
    generic: {
      result: {
        stepRenderInfo: { titlePrefix: "Ran", titleParts: [{ text: "备份并同步方寸网关与桥接插件运行文件" }] },
      },
    },
  }, 12);
  assert.equal(cmdStep.label, "运行 · 备份并同步方寸网关与桥接插件运行文件");

  const readStep = projectStep({
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { toolCall: { name: "read_file" } },
    generic: {
      result: {
        stepRenderInfo: {
          titlePrefix: "Analyzed",
          titleParts: [{ file: { uri: "file:///g:/Codex/CodexRelay/apps/web/src/ui/ProcessRail.tsx", startLine: 1, endLine: 45 } }],
        },
      },
    },
  }, 13);
  assert.equal(readStep.label, "查看 · ProcessRail.tsx L1-45");

  const editStep = projectStep({
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { toolCall: { name: "edit_file" } },
    generic: {
      result: {
        stepRenderInfo: {
          titlePrefix: "Edited",
          titleParts: [
            { file: { uri: "file:///g:/Codex/CodexRelay/AGENTS.md" } },
            { fileDiff: { uri: "file:///g:/Codex/CodexRelay/AGENTS.md", diffStats: { additions: 3, deletions: 1 } } },
          ],
        },
      },
    },
  }, 14);
  assert.equal(editStep.label, "修改 · AGENTS.md (+3/-1)");

  const subId = "bd24bdc1-6641-4c61-8427-98e782247536";
  const agentStep = projectStep({
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { toolCall: { name: "invoke_subagent" } },
    generic: {
      result: {
        stepRenderInfo: {
          titlePrefix: "Started",
          titleParts: [{ agent: { conversationId: subId, title: "代码审查子代理" } }],
        },
      },
    },
  }, 15);
  assert.equal(agentStep.label, "启动子代理 · 代码审查子代理");
  assert.equal(agentStep.subagentId, subId);

  const thinkingStep = projectStep({
    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    status: "CORTEX_STEP_STATUS_DONE",
    plannerResponse: { thinking: "Checking step rendering fields.", thinkingDuration: "12.6s" },
  }, 16);
  assert.equal(thinkingStep.thinkingDurationSec, 12.6);
});

test("conversationHierarchy classifies hidden/non-interactive run_workflow children as subagents without hiding agentapi sessions", () => {
  const parentCid = "899f94b4-6894-4463-afb7-a4b343e78d32";
  const workflowChild = "00eada6a-45b9-4198-9da6-6d3a55853412";
  const agentApiMain = "809221b9-1d77-45ec-b6ff-675bb6f6759d";

  // 1. run_workflow child: no parentConversationId, but hideFromConversationList + NON_INTERACTIVE
  assert.deepEqual(
    conversationHierarchy(workflowChild, {
      trajectoryMetadata: {
        rootConversationId: parentCid,
        interactionMode: "INTERACTION_MODE_NON_INTERACTIVE",
        sourceMetadata: {
          hideFromConversationList: true,
          tool: { conversationId: parentCid, toolCall: { name: "run_workflow" }, title: "批量工作流子代理" },
        },
      },
    }),
    { parentId: parentCid, isSubagent: true },
  );

  // 2. Normal agentapi new-conversation top-level session: must stay visible main conversation!
  assert.deepEqual(
    conversationHierarchy(agentApiMain, {
      trajectoryMetadata: {
        rootConversationId: agentApiMain,
        interactionMode: "INTERACTION_MODE_INTERACTIVE",
        sourceMetadata: {
          tool: { conversationId: parentCid, toolCall: { name: "run_command" } },
        },
      },
    }),
    { parentId: null, isSubagent: false },
  );

  // 3. Regular interactive subagent with parentConversationId
  assert.deepEqual(
    conversationHierarchy(workflowChild, {
      trajectoryMetadata: {
        parentConversationId: parentCid,
        rootConversationId: parentCid,
        nestingDepth: 1,
      },
    }),
    { parentId: parentCid, isSubagent: true },
  );
});
