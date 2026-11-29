import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGateway } from "../server.js";
import { validateAntigravityUrl } from "./antigravity.js";

const remote = "https://antigravity.google.com/r/00000000-0000-0000-0000-000000000001-v2";
const chooser = `https://accounts.google.com/AccountChooser?Email=test%40example.com&continue=${encodeURIComponent(remote)}`;

test("Antigravity links retain only official remote destinations", () => {
  assert.equal(validateAntigravityUrl(remote), remote);
  assert.equal(validateAntigravityUrl(chooser), chooser);
  for (const value of [
    null, "javascript:alert(1)", remote.replace("https:", "http:"),
    remote.replace("google.com", "google.com.evil.test"), remote + "?next=https://evil.test",
    remote.replace("https://", "https://user@"), remote + "#fragment",
    remote.replace(".com/", ".com:8443/"),
    remote.replace(".com/", ".com:/"), " " + remote, remote.replace("google", "goo\ngle"),
    chooser + "&continue=" + encodeURIComponent(remote), chooser + "&Email=other",
    chooser + "&next=https://evil.test", chooser.replace(encodeURIComponent(remote), encodeURIComponent("https://evil.test/")),
  ]) assert.equal(validateAntigravityUrl(value), null, String(value));
});

test("private Antigravity config requires Relay authentication and supports replacement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-antigravity-"));
  const token = "h".repeat(48);
  const gateway = await createGateway({
    host: "127.0.0.1", port: 43127, dataDir: directory, workspaceRoot: directory,
    codexPath: "codex", webRoot: directory, allowedOrigins: new Set(["https://relay.test"]),
    lanOrigins: new Set(), clientOrigins: { lan: [], public: ["https://relay.test"] },
    controlToken: token, controlTokenPath: null, requestTimeoutMs: 500,
  });
  const url = "/api/v1/integrations/antigravity";
  const headers = { authorization: `Bearer ${token}` };
  try {
    assert.equal((await gateway.app.inject({ url })).statusCode, 401);
    assert.deepEqual((await gateway.app.inject({ url, headers })).json().data, { url: null });
    await writeFile(join(directory, "antigravity.json"), JSON.stringify({ url: chooser }));
    const configured = await gateway.app.inject({ url, headers });
    assert.equal(configured.headers["cache-control"], "no-store");
    assert.equal(configured.json().data.url, chooser);
    assert.equal((await gateway.app.inject({ url, headers: { ...headers, origin: "https://evil.test" } })).statusCode, 403);
    await writeFile(join(directory, "antigravity.json"), JSON.stringify({ url: remote }));
    assert.equal((await gateway.app.inject({ url, headers })).json().data.url, remote);
    await writeFile(join(directory, "antigravity.json"), JSON.stringify({ url: "https://evil.test" }));
    assert.equal((await gateway.app.inject({ url, headers })).statusCode, 503);
  } finally {
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  }
});
