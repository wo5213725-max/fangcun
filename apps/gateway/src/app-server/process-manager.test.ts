import assert from "node:assert/strict";
import test from "node:test";
import {
  parseRegStringValue,
  parseWindowsAppxPackageKeys,
  resolveWindowsCodexExecutable,
  sanitizedChildEnvironment,
} from "./process-manager.js";
import { mkdtemp, mkdir, writeFile, utimes, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Explorer launch resolves the installed binary when PATH only has a cmd shim", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-executable-"));
  try {
    const old = join(root, "OpenAI", "Codex", "bin", "old", "codex.exe");
    const current = join(root, "OpenAI", "Codex", "bin", "current", "codex.exe");
    for (const file of [old, current]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "test fixture");
    }
    await utimes(old, 1, 1);
    assert.equal(await resolveWindowsCodexExecutable([join(root, "codex.cmd")], root), current);
    assert.equal(await resolveWindowsCodexExecutable([], root), current);
    assert.equal(await resolveWindowsCodexExecutable([old], root), old);
    await assert.rejects(resolveWindowsCodexExecutable(["codex.cmd"], join(root, "missing")), /executable was not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex child environment never inherits the gateway control token", () => {
  const environment = sanitizedChildEnvironment({
    PATH: "example",
    FANGCUN_CONTROL_TOKEN: "must-not-leak",
  });
  assert.equal(environment.PATH, "example");
  assert.equal(environment.FANGCUN_CONTROL_TOKEN, undefined);
});

test("Windows resolver falls back to newest MSIX appxPackageRoots codex.exe", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-msix-"));
  try {
    const emptyPkg = join(root, "OpenAI.Codex_empty");
    const olderPkg = join(root, "OpenAI.Codex_26.1100.100.0_x64__2p2nqsd0c76g0");
    const newerPkg = join(root, "OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0");
    const olderExe = join(olderPkg, "app", "resources", "codex.exe");
    const newerExe = join(newerPkg, "app", "resources", "codex.exe");
    await mkdir(emptyPkg, { recursive: true });
    for (const file of [olderExe, newerExe]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "test fixture");
    }
    await utimes(olderExe, 1, 1);

    const resolved = await resolveWindowsCodexExecutable(
      [join(root, "codex.cmd")],
      join(root, "missing-localappdata"),
      [emptyPkg, olderPkg, newerPkg],
    );
    assert.equal(resolved, newerExe);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseWindowsAppxPackageKeys filters OpenAI.Codex_* and excludes runtime packages", () => {
  const stdout = [
    "",
    "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.CodexPrimaryRuntime.v26-1119-907-0_26.1119.907.0_x64__3k8sg7r9htsxt",
    "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
    "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
    "End of search: 2 match(es) found.",
  ].join("\r\n");

  assert.deepEqual(parseWindowsAppxPackageKeys(stdout), [
    "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
  ]);
});

test("parseRegStringValue extracts paths containing spaces", () => {
  const stdout = [
    "",
    "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
    "    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
    "",
  ].join("\r\n");

  assert.equal(
    parseRegStringValue(stdout, "PackageRootFolder"),
    "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0",
  );
  assert.equal(parseRegStringValue(stdout, "MissingValue"), null);
});

test("Windows resolver compares numeric MSIX versions instead of lexicographical strings and beats older bin", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-msix-semver-"));
  try {
    const binOld = join(root, "OpenAI", "Codex", "bin", "26.1000.0.0", "codex.exe");
    const pkg924 = join(root, "OpenAI.Codex_26.924.100.0_x64__2p2nqsd0c76g0");
    const pkg1117 = join(root, "OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0");
    const exe924 = join(pkg924, "app", "resources", "codex.exe");
    const exe1117 = join(pkg1117, "app", "resources", "codex.exe");
    for (const file of [binOld, exe924, exe1117]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "test fixture");
      await utimes(file, 100, 100);
    }
    const resolved = await resolveWindowsCodexExecutable([], root, [pkg924, pkg1117]);
    assert.equal(resolved, exe1117);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
