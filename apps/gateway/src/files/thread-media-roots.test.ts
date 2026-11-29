import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";
import { loadThreadMediaRoots } from "./thread-media-roots.js";

const thread = "01a1ce49-20ed-7a40-b477-f8067c356482";

test("thread-scoped grants load explicitly and reject broad, malformed or wildcard entries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "thread-roots-"));
  const file = join(directory, "thread-media-roots.json");
  const root = join(directory, "research", "gallery");
  try {
    assert.deepEqual(loadThreadMediaRoots(directory), {});
    await writeFile(file, `\uFEFF${JSON.stringify({ [thread]: [root] })}`);
    assert.deepEqual({ ...loadThreadMediaRoots(directory) }, { [thread]: [root] });
    for (const invalid of [
      [], null, { invalid: [root] }, { [thread]: [] }, { [thread]: ["relative/path"] },
      { [thread]: [parse(directory).root] }, { [thread]: [join(parse(directory).root, "broad")] },
      { [thread]: [join(directory, "research", "*")] },
    ]) {
      await writeFile(file, JSON.stringify(invalid));
      assert.throws(() => loadThreadMediaRoots(directory));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
