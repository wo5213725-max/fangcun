import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GatewayDatabase, type ArtifactRecord } from "../state/database.js";
import { ArtifactStore } from "./artifact-store.js";

test("artifact initialization removes stale staging, expired files, and orphan uploads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-artifact-cleanup-test-"));
  const uploads = join(directory, "uploads");
  const staging = join(uploads, ".staging");
  await mkdir(staging, { recursive: true });
  const expiredPath = join(uploads, "10000000-0000-4000-8000-000000000000.upload");
  const currentPath = join(uploads, "20000000-0000-4000-8000-000000000000.upload");
  const orphanPath = join(uploads, "30000000-0000-4000-8000-000000000000.upload");
  const stalePart = join(staging, "stale.part");
  await Promise.all([
    writeFile(expiredPath, "expired"),
    writeFile(currentPath, "current"),
    writeFile(orphanPath, "orphan"),
    writeFile(stalePart, "partial"),
  ]);
  const database = new GatewayDatabase(directory);
  const base: Omit<ArtifactRecord, "id" | "hostPath" | "expiresAt"> = {
    threadId: null,
    displayName: "test.txt",
    mimeType: "text/plain",
    sizeBytes: 7,
    createdAt: new Date(0).toISOString(),
  };
  database.createArtifact({
    ...base,
    id: "10000000-0000-4000-8000-000000000000",
    hostPath: expiredPath,
    expiresAt: new Date(0).toISOString(),
  });
  database.createArtifact({
    ...base,
    id: "20000000-0000-4000-8000-000000000000",
    hostPath: currentPath,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  try {
    await new ArtifactStore(directory, database).initialize();
    assert.equal(await exists(expiredPath), false);
    assert.equal(await exists(orphanPath), false);
    assert.equal(await exists(stalePart), false);
    assert.equal(await exists(currentPath), true);
    assert.equal(database.getArtifact("10000000-0000-4000-8000-000000000000"), null);
    assert.notEqual(database.getArtifact("20000000-0000-4000-8000-000000000000"), null);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
