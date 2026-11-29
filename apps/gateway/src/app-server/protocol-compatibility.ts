import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CLIENT_METHODS = [
  "project/read", "thread/start", "thread/resume", "thread/fork", "thread/name/set",
  "thread/archive", "thread/unarchive", "turn/start", "turn/steer", "turn/interrupt",
  "thread/queue/add", "thread/queue/list", "thread/queue/start", "thread/queue/delete",
] as const;

const SERVER_METHODS = [
  "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
  "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request",
] as const;

const PARAM_CONTRACTS: Record<string, readonly string[]> = {
  "ProjectReadParams.json": ["projectId"],
  "ThreadStartParams.json": ["cwd", "approvalPolicy", "sandbox", "threadSource", "projectId", "model", "personality", "serviceTier"],
  "ThreadResumeParams.json": ["threadId"],
  "ThreadForkParams.json": ["threadId", "lastTurnId"],
  "ThreadSetNameParams.json": ["threadId", "name"],
  "ThreadArchiveParams.json": ["threadId"],
  "ThreadUnarchiveParams.json": ["threadId"],
  "TurnStartParams.json": ["threadId", "input", "model", "effort", "personality", "serviceTierForTurn"],
  "TurnSteerParams.json": ["threadId", "expectedTurnId", "input"],
  "TurnInterruptParams.json": ["threadId", "turnId"],
  "ThreadQueueAddParams.json": ["threadId", "input", "clientUserMessageId"],
  "ThreadQueueListParams.json": ["threadId", "cursor", "limit"],
  "ThreadQueueStartParams.json": ["threadId", "queuedSubmissionId"],
  "ThreadQueueDeleteParams.json": ["threadId", "queuedSubmissionId"],
};

type Schema = { properties?: Record<string, unknown>; required?: string[]; definitions?: Record<string, { enum?: unknown[]; oneOf?: Array<{ title?: string }> }> };

export async function probeCodexProtocolCompatibility(executable: string, version: string, dataDir: string): Promise<boolean> {
  const cachePath = join(dataDir, "codex-protocol-compatibility.json");
  const cached = await readFile(cachePath, "utf8").then((value) => JSON.parse(value) as { version?: string; compatible?: boolean }, () => null).catch(() => null);
  if (cached?.version === version && cached.compatible === true) return true;
  const root = await mkdtemp(join(tmpdir(), "fangcun-schema-"));
  try {
    await execFileAsync(executable, ["app-server", "generate-json-schema", "--experimental", "--out", root], {
      windowsHide: true,
      timeout: 120_000,
    });
    const compatible = await validateCodexProtocolSchema(root);
    if (compatible) await writeFile(cachePath, `${JSON.stringify({ version, compatible: true })}\n`, "utf8");
    return compatible;
  } catch {
    return false;
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function validateCodexProtocolSchema(root: string): Promise<boolean> {
  try {
    const client = await readFile(join(root, "ClientRequest.json"), "utf8");
    const server = await readFile(join(root, "ServerRequest.json"), "utf8");
    if (CLIENT_METHODS.some((method) => !client.includes(`\"${method}\"`))) return false;
    if (SERVER_METHODS.some((method) => !server.includes(`\"${method}\"`))) return false;

    for (const [file, supportedKeys] of Object.entries(PARAM_CONTRACTS)) {
      const schema = JSON.parse(await readFile(join(root, "v2", file), "utf8")) as Schema;
      const properties = schema.properties ?? {};
      if (supportedKeys.some((key) => !(key in properties))) return false;
      if ((schema.required ?? []).some((key) => !supportedKeys.includes(key))) return false;
    }

    const threadStart = JSON.parse(await readFile(join(root, "v2", "ThreadStartParams.json"), "utf8")) as Schema;
    const turnStart = JSON.parse(await readFile(join(root, "v2", "TurnStartParams.json"), "utf8")) as Schema;
    if (!threadStart.definitions?.AskForApproval?.oneOf?.some((entry) => (entry as { enum?: unknown[] }).enum?.includes("never"))) return false;
    if (!threadStart.definitions?.SandboxMode?.enum?.includes("danger-full-access")) return false;
    const inputTitles = new Set(turnStart.definitions?.UserInput?.oneOf?.map((entry) => entry.title));
    if (["TextUserInput", "LocalImageUserInput", "MentionUserInput"].some((title) => !inputTitles.has(title))) return false;
    return true;
  } catch {
    return false;
  }
}
