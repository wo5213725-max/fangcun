import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatSwarmModelLabel, readAntigravitySwarm } from "./antigravity-swarm.js";

test("readAntigravitySwarm parses members, plan, and board posts with mentions", async () => {
  const root = await mkdtemp(join(tmpdir(), "ag-swarm-test-"));
  const convId = "03712b14-d51d-4cd7-ac46-619f20af8643";
  const workerId = "b6fdcb85-f4fa-41ed-a491-80a962fc288c";
  const swarmDir = join(root, "brain", convId, ".system_generated", "swarm");
  try {
    await mkdir(swarmDir, { recursive: true });
    await writeFile(
      join(swarmDir, "swarm.json"),
      JSON.stringify({ version: 1, backend: "local", swarm_id: convId, created_at: "2026-11-29T18:10:56Z" }),
    );
    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "四套预告片骨架推演",
        members: {
          opus: {
            conversation_id: workerId,
            role: "worker",
            desired_state: "RUNNING",
            applied_model: "claude-opus-5-5-high",
            workspace_mode: "inherit",
            phase: "WAITING",
            killed: false,
            last_read_seq: 2,
          },
          coordinator: {
            conversation_id: convId,
            role: "coordinator",
            desired_state: "RUNNING",
            applied_model: "gemini-4-carbon-high",
            workspace_mode: "inherit",
            phase: "RUNNING",
            killed: false,
            last_read_seq: 2,
          },
        },
      }),
    );
    await writeFile(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "推演预告片骨架", line: "四套差异化闭环方案" },
        tasks: { opus: "审读原剧本并压力测试骨架" },
        threads: [{ id: "t-1", title: "骨架交锋", goal: "立得住不碎切", tasks: ["opus"] }],
      }),
    );
    await writeFile(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 1, agent: "coordinator", time: "2026-11-30 02:10:58", kind: "brief", text: "@opus 请开展首轮审查" }),
        JSON.stringify({ seq: 2, agent: "opus", time: "2026-11-30 02:15:08", text: "@coordinator 发现两处结构问题" }),
        "{broken trailing partial line",
      ].join("\n"),
    );

    const snap = await readAntigravitySwarm(convId, root);
    assert.equal(snap.available, true);
    assert.equal(snap.title, "四套预告片骨架推演");
    assert.equal(snap.active, true);
    assert.equal(snap.members.length, 2);
    assert.equal(snap.members[0]?.name, "coordinator");
    assert.equal(snap.members[0]?.modelLabel, "Gemini 4 Carbon (High)");
    assert.equal(snap.members[1]?.name, "opus");
    assert.equal(snap.members[1]?.task, "审读原剧本并压力测试骨架");
    assert.equal(snap.plan?.goal?.title, "推演预告片骨架");
    assert.equal(snap.posts.length, 2);
    assert.deepEqual(snap.posts[0]?.mentions, ["opus"]);
    assert.deepEqual(snap.posts[1]?.mentions, ["coordinator"]);
    assert.equal(formatSwarmModelLabel("claude-opus-5-5-high"), "Claude Opus 5.5 (High)");
    assert.equal(formatSwarmModelLabel("claude-sonnet-5-5-high"), "Claude Sonnet 5.5 (High)");
    assert.equal(formatSwarmModelLabel("gemini-4-hydrogen-low"), "Gemini 4 Hydrogen (Low)");
    assert.equal(formatSwarmModelLabel("gemini-pro-orchestrator-neon"), "Orchestrator (Neon)");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readAntigravitySwarm returns unavailable snapshot when swarm directory is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "ag-swarm-empty-"));
  try {
    const snap = await readAntigravitySwarm("11111111-1111-4111-8111-111111111111", root);
    assert.equal(snap.available, false);
    assert.deepEqual(snap.members, []);
    assert.deepEqual(snap.posts, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
