import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthService } from "./auth.js";
import type { GatewayConfig } from "./config.js";
import { GatewayDatabase } from "./state/database.js";

test("WebSocket authentication accepts a LAN session cookie with its existing CSRF protocol value", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "codex-gateway-lan-auth-test-"));
  const lanOrigin = "http://10.1.2.3:43127";
  const config: GatewayConfig = {
    host: "127.0.0.1",
    port: 43_127,
    dataDir,
    workspaceRoot: process.cwd(),
    codexPath: "codex",
    allowedOrigins: new Set([lanOrigin]),
    lanOrigins: new Set([lanOrigin]),
    clientOrigins: { lan: [lanOrigin], public: [] },
    controlToken: "x".repeat(48),
    controlTokenPath: null,
    requestTimeoutMs: 1_000,
  };
  const database = new GatewayDatabase(dataDir);
  const auth = new AuthService(config, database);
  try {
    const code = auth.createPairingCode().code;
    const paired = auth.completePairing(code, "LAN WebSocket phone");
    assert.equal(
      auth.authenticateWebSocket(
        undefined,
        `fangcun_lan_session=${paired.sessionToken}`,
        `codex-gateway-v1, csrf.${paired.csrfToken}`,
        lanOrigin,
      ),
      true,
    );
    assert.equal(
      auth.authenticateWebSocket(
        undefined,
        `fangcun_lan_session=${paired.sessionToken}`,
        `codex-gateway-v1, csrf.${paired.csrfToken}`,
        "http://192.168.1.6:43127",
      ),
      false,
    );
  } finally {
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
