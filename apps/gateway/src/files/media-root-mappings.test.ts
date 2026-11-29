import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";
import { expandMediaRootAliases, loadMediaRootMappings, relocateMediaPath } from "./media-root-mappings.js";

test("project relocation preserves children and does not map sibling projects", () => {
  const from = join(tmpdir(), "old-root", "film");
  const to = join(tmpdir(), "new-root", "film");
  const mappings = [{ from, to }, { from: join(from, "special"), to: join(to, "override") }];
  assert.equal(relocateMediaPath(join(from, "review.html"), mappings), join(to, "review.html"));
  assert.equal(relocateMediaPath(join(from, "special", "review.html"), mappings), join(to, "override", "review.html"));
  const sibling = join(tmpdir(), "old-root", "film-other", "private.html");
  assert.equal(relocateMediaPath(sibling, mappings), sibling);
});

test("mapping configuration is optional and rejects overly broad or relative roots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-media-mapping-"));
  try {
    assert.deepEqual(loadMediaRootMappings(directory), []);
    const mapping = { from: join(directory, "old", "film"), to: join(directory, "new", "film") };
    const config = join(directory, "media-root-mappings.json");
    await writeFile(config, "\uFEFF" + JSON.stringify([mapping]));
    assert.deepEqual(loadMediaRootMappings(directory), [mapping]);
    await writeFile(config, JSON.stringify([{ ...mapping, mode: "alias" }]));
    assert.deepEqual(loadMediaRootMappings(directory), [{ ...mapping, mode: "alias" }]);
    await writeFile(config, JSON.stringify([{ ...mapping, mode: "invalid" }]));
    assert.throws(() => loadMediaRootMappings(directory), /mode/);
    for (const from of ["relative/path", parse(directory).root, join(parse(directory).root, "all-projects")]) {
      await writeFile(config, JSON.stringify([{ ...mapping, from }]));
      assert.throws(() => loadMediaRootMappings(directory));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("alias expands only existing grants and leaves both project paths intact", () => {
  const from = join(tmpdir(), "old", "film");
  const to = join(tmpdir(), "sync", "film");
  const alias = { from, to, mode: "alias" as const };
  assert.equal(relocateMediaPath(join(from, "a.png"), [alias]), join(from, "a.png"));
  assert.deepEqual(expandMediaRootAliases([from], [alias]), [from, to]);
  assert.deepEqual(expandMediaRootAliases([join(from, "sub")], [alias]), [join(from, "sub"), join(to, "sub")]);
  assert.deepEqual(expandMediaRootAliases([join(tmpdir(), "old", "film-other")], [alias]), [join(tmpdir(), "old", "film-other")]);
  assert.deepEqual(expandMediaRootAliases([], [alias]), []);
});
