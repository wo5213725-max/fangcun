import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeHandler, defaultDataDir } from "./bridge-core.mjs";

// Release the plugin directory handle immediately so uninstall/updates on Windows do not lock it.
try {
  process.chdir(tmpdir());
} catch {
  // Ignore cwd switch failures on restricted environments.
}

const dataDir = defaultDataDir();
const bridgeInfoPath = join(dataDir, "antigravity-bridge.json");
const bridgeTempPath = join(dataDir, `antigravity-bridge.${process.pid}.tmp`);

let server;
let activePort = 0;
let shuttingDown = false;
let watchdog = null;

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function writeBridgeRecord() {
  if (!activePort || shuttingDown) return;
  mkdirSync(dataDir, { recursive: true });
  const payload = JSON.stringify({
    version: 1,
    host: "127.0.0.1",
    port: activePort,
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  });
  writeFileSync(bridgeTempPath, `${payload}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(bridgeTempPath, bridgeInfoPath);
}

function removeOwnBridgeRecord() {
  try {
    rmSync(bridgeTempPath, { force: true });
  } catch {
    // Ignore temporary file cleanup errors.
  }
  try {
    const raw = readFileSync(bridgeInfoPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.pid === process.pid) {
      rmSync(bridgeInfoPath, { force: true });
    }
  } catch {
    // Ignore missing or concurrently replaced bridge file.
  }
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (watchdog) clearInterval(watchdog);
  removeOwnBridgeRecord();
  if (!server) {
    process.exit(exitCode);
    return;
  }
  const forceTimer = setTimeout(() => process.exit(exitCode), 1500);
  forceTimer.unref();
  try {
    server.closeAllConnections?.();
    server.close(() => process.exit(exitCode));
  } catch {
    process.exit(exitCode);
  }
}

const handler = createBridgeHandler({
  onStaleCredentials: () => shutdown(1),
});

server = http.createServer((req, res) => {
  void handler(req, res).catch(() => {
    if (!res.writableEnded) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "BRIDGE_INTERNAL_ERROR", message: "Internal bridge error" } }));
    }
  });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") {
    shutdown(1);
    return;
  }
  activePort = address.port;
  writeBridgeRecord();
});

server.on("error", () => shutdown(1));

watchdog = setInterval(() => {
  if (shuttingDown || !activePort) return;
  try {
    const raw = readFileSync(bridgeInfoPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.pid && parsed.pid !== process.pid && isPidAlive(parsed.pid)) {
      shutdown(0);
      return;
    }
    if (parsed?.pid !== process.pid || parsed?.port !== activePort) {
      writeBridgeRecord();
    }
  } catch {
    writeBridgeRecord();
  }
}, 30_000);
watchdog.unref();

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => shutdown(0));
}
process.on("exit", removeOwnBridgeRecord);
