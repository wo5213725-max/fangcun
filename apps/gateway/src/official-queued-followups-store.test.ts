import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OfficialQueuedFollowupsStore } from "./official-queued-followups-store.js";

test("projects every official queued follow-up for one thread without desktop-only fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-official-followups-test-"));
  try {
    await writeFile(join(directory, ".codex-global-state.json"), JSON.stringify({
      "queued-follow-ups": {
        "thread-1": Array.from({ length: 5 }, (_, index) => ({
          id: `followup-${index + 1}`,
          text: `follow-up ${index + 1}`,
          createdAt: 1_700_000_000_000 + index,
          context: { private: true },
          cwd: "C:\\private-workspace",
          mentionedBrowserFamilies: ["chrome"],
        })),
      },
    }));

    const store = new OfficialQueuedFollowupsStore(directory);
    const items = await store.list("thread-1");

    assert.equal(items.length, 5);
    assert.deepEqual(items[0], {
      id: "official:followup-1",
      text: "follow-up 1",
      createdAt: "2023-11-14T22:13:20.000Z",
      source: "official-desktop",
      readOnly: true,
    });
    assert.deepEqual(await store.list("other-thread"), []);
    const serialized = JSON.stringify(items);
    assert.equal(serialized.includes("context"), false);
    assert.equal(serialized.includes("cwd"), false);
    assert.equal(serialized.includes("mentionedBrowserFamilies"), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("returns empty for missing or malformed desktop state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-official-followups-empty-test-"));
  try {
    const store = new OfficialQueuedFollowupsStore(directory, { retryDelayMs: 0 });
    assert.deepEqual(await store.list("thread-1"), []);

    await writeFile(join(directory, ".codex-global-state.json"), "{partial");
    assert.deepEqual(await store.list("thread-1"), []);

    await writeFile(join(directory, ".codex-global-state.json"), JSON.stringify({ "queued-follow-ups": [] }));
    assert.deepEqual(await store.list("thread-1"), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("skips invalid entries and retries one transient read", async () => {
  let reads = 0;
  const store = new OfficialQueuedFollowupsStore("C:\\codex-home", {
    retryDelayMs: 0,
    async readStateFile() {
      reads += 1;
      if (reads === 1) throw new Error("desktop is replacing the state file");
      return JSON.stringify({
        "queued-follow-ups": {
          "thread-1": [
            null,
            { id: "missing-text", createdAt: 0 },
            { id: "bad-date", text: "hello", createdAt: "not-a-date" },
            { id: "valid", text: "safe text", createdAt: "2024-01-02T03:04:05.000Z", context: "hidden" },
          ],
        },
      });
    },
  });

  assert.deepEqual(await store.list("thread-1"), [{
    id: "official:valid",
    text: "safe text",
    createdAt: "2024-01-02T03:04:05.000Z",
    source: "official-desktop",
    readOnly: true,
  }]);
  assert.equal(reads, 2);
  assert.deepEqual(await store.list("   "), []);
});
