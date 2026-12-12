import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { GatewayConfig } from "./config.js";
import { createGateway } from "./server.js";

async function withGateway(run: (
  gateway: Awaited<ReturnType<typeof createGateway>>,
  token: string,
  directory: string,
) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "codex-gateway-http-test-"));
  const webRoot = join(directory, "web");
  await mkdir(join(webRoot, "assets"), { recursive: true });
  await mkdir(join(webRoot, "downloads"), { recursive: true });
  await Promise.all([
    writeFile(join(webRoot, "index.html"), "<main>Codex Remote</main>", "utf8"),
    writeFile(join(webRoot, "assets", "app.js"), "window.gateway = true;", "utf8"),
    writeFile(join(webRoot, "downloads", "android-update.json"), '{"versionCode":17}', "utf8"),
  ]);
  const token = "x".repeat(48);
  const config: GatewayConfig = {
    host: "127.0.0.1",
    port: 43_127,
    dataDir: directory,
    workspaceRoot: process.cwd(),
    webRoot,
    codexPath: "codex",
    allowedOrigins: new Set(["http://127.0.0.1:5173", "https://relay.example.test", "http://192.168.1.50:43127"]),
    lanOrigins: new Set(["http://192.168.1.50:43127"]),
    clientOrigins: { lan: ["http://192.168.1.50:43127"], public: ["https://relay.example.test"] },
    controlToken: token,
    controlTokenPath: null,
    requestTimeoutMs: 1_000,
  };
  const gateway = await createGateway(config);
  try {
    await run(gateway, token, directory);
  } finally {
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("serves unauthenticated static assets and falls back to the SPA without exposing API paths", async () => {
  await withGateway(async (gateway) => {
    const root = await gateway.app.inject({ method: "GET", url: "/" });
    assert.equal(root.statusCode, 200);
    assert.equal(root.body, "<main>Codex Remote</main>");
    assert.match(String(root.headers["content-security-policy"]), /script-src 'self'/u);
    assert.match(String(root.headers["content-security-policy"]), /img-src 'self' data: blob:/u);
    assert.match(String(root.headers["content-security-policy"]), /object-src 'none'/u);
    assert.notEqual(root.headers["cache-control"], "no-store");

    const asset = await gateway.app.inject({ method: "GET", url: "/assets/app.js" });
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.body, "window.gateway = true;");

    const updateManifest = await gateway.app.inject({ method: "GET", url: "/downloads/android-update.json" });
    assert.equal(updateManifest.statusCode, 200);
    assert.equal(updateManifest.headers["cache-control"], "no-store");

    const spaRoute = await gateway.app.inject({ method: "GET", url: "/threads/example" });
    assert.equal(spaRoute.statusCode, 200);
    assert.equal(spaRoute.body, "<main>Codex Remote</main>");

    const missingAsset = await gateway.app.inject({ method: "GET", url: "/assets/missing.js" });
    assert.equal(missingAsset.statusCode, 404);

    const api = await gateway.app.inject({ method: "GET", url: "/api/v1/health" });
    assert.equal(api.statusCode, 401);
    assert.equal(api.headers["cache-control"], "no-store");
  });
});

test("HTTP API requires bearer authentication and rejects untrusted origins", async () => {
  await withGateway(async (gateway, token) => {
    const missing = await gateway.app.inject({ method: "GET", url: "/api/v1/health" });
    assert.equal(missing.statusCode, 401);

    const denied = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { authorization: `Bearer ${token}`, origin: "https://evil.example" },
    });
    assert.equal(denied.statusCode, 403);

    const allowed = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { authorization: `Bearer ${token}`, origin: "http://127.0.0.1:5173" },
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.headers["access-control-allow-origin"], undefined);
    assert.equal(allowed.json().data.state, "stopped");
    assert.deepEqual(allowed.json().data.clientOrigins, {
      lan: ["http://192.168.1.50:43127"],
      public: ["https://relay.example.test"],
    });
    assert.equal(allowed.body.includes(token), false);
  });
});

test("serves registered HTML thread media through a sandboxed preview route", async () => {
  await withGateway(async (gateway, token, directory) => {
    const previewRoot = join(directory, "preview");
    await mkdir(previewRoot, { recursive: true });
    const path = join(previewRoot, "preview.html");
    const frame = join(previewRoot, "frame.png");
    const html = "<main><img src=\"frame.png\"><img src=\"data:image/png;base64,AA==\"><script>window.bad = true</script></main>";
    await writeFile(frame, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(path, html, "utf8");
    const [registration] = await gateway.threadMedia.register("thread-html", [{
      turnId: "turn-html",
      path,
      displayName: "preview.html",
      hintedKind: "file",
      allowedRoot: previewRoot,
    }]);
    const previewUrl = registration?.media.previewUrl;
    assert.equal(typeof previewUrl, "string");

    const preview = await gateway.app.inject({
      method: "GET", url: previewUrl!, headers: { authorization: `Bearer ${token}`, host: "relay.example.test" },
    });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.match(preview.body, /<img src="https:\/\/relay\.example\.test\/api\/v1\/view-resources\//u);
    assert.match(preview.body, /<img src="data:image\/png;base64,AA==">/u);
    assert.match(String(preview.headers["content-type"]), /^text\/html; charset=utf-8$/u);
    const csp = String(preview.headers["content-security-policy"]);
    assert.match(csp, /script-src 'unsafe-inline'/u);
    assert.match(csp, /form-action 'none'/u);
    assert.match(csp, /(?:^|;)\s*sandbox allow-scripts\s*(?:;|$)/u);
    assert.doesNotMatch(csp, /allow-same-origin/u);
    const previewImage = /src="(https:[^"]*\/view-resources\/[^"]+)"/u.exec(preview.body)?.[1]?.replaceAll("&amp;", "&");
    assert.ok(previewImage);
    const imageUrl = new URL(previewImage);
    const image = await gateway.app.inject({ method: "GET", url: imageUrl.pathname + imageUrl.search });
    assert.equal(image.statusCode, 200);
    assert.match(String(image.headers["content-type"]), /^image\/png$/u);
    assert.equal((await gateway.app.inject({ method: "GET", url: imageUrl.pathname })).statusCode, 404);

    const download = await gateway.app.inject({
      method: "GET",
      url: registration!.media.url,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(download.statusCode, 200);
    assert.match(String(download.headers["content-disposition"]), /^attachment;/u);
  });
});

test("image-heavy portable HTML loads originals through grants scoped to one media item", async () => {
  await withGateway(async (gateway, token, directory) => {
    const previewRoot = join(directory, "large-review");
    await mkdir(previewRoot);
    await writeFile(join(previewRoot, "frame.png"), Buffer.alloc(1024 * 1024, 1));
    const path = join(previewRoot, "review.html");
    await writeFile(path, '<html><body>' + '<a href="frame.png"><img src="frame.png"></a>'.repeat(16) + '</body></html>');
    const [registration] = await gateway.threadMedia.register("large-review", [{ turnId: "turn-review", path, displayName: "review.html", hintedKind: "file", allowedRoot: previewRoot }]);
    assert.ok(registration);
    const raw = await gateway.app.inject({ method: "GET", url: registration.media.url + "&disposition=inline", headers: { authorization: `Bearer ${token}`, host: "relay.example.test" } });
    assert.equal(raw.statusCode, 200);
    assert.ok(raw.body.includes('src="frame.png"'));
    const portable = await gateway.app.inject({ method: "GET", url: registration.media.url + "&disposition=inline&export=portable", headers: { authorization: `Bearer ${token}`, host: "relay.example.test" } });
    assert.equal(portable.statusCode, 200);
    assert.ok(portable.body.length < 10000);
    assert.ok(portable.body.includes("https://relay.example.test/api/v1/preview-resources/"));
    const resource = /src="(https:[^"]+)"/u.exec(portable.body)?.[1];
    assert.ok(resource);
    const url = new URL(resource);
    const original = await gateway.app.inject({ method: "GET", url: url.pathname + url.search });
    assert.equal(original.statusCode, 200);
    assert.equal(original.rawPayload.length, 1024 * 1024);
    assert.equal(original.headers["cache-control"], "private, no-store");
    assert.equal((await gateway.app.inject({ method: "GET", url: url.pathname })).statusCode, 404);
    assert.equal((await gateway.app.inject({ method: "GET", url: url.pathname.replace("/large-review/", "/other-thread/") + url.search })).statusCode, 404);
    assert.equal((await gateway.app.inject({ method: "GET", url: registration.media.url })).statusCode, 401);
    const access = url.searchParams.get("access")!;
    url.searchParams.set("access", access.slice(0, -1) + (access.endsWith("0") ? "1" : "0"));
    assert.equal((await gateway.app.inject({ method: "GET", url: url.pathname + url.search })).statusCode, 404);
    const clock = Date.now;
    try {
      Date.now = () => clock() + 25 * 60 * 60 * 1000;
      url.searchParams.set("access", access);
      assert.equal((await gateway.app.inject({ method: "GET", url: url.pathname + url.search })).statusCode, 404);
    } finally { Date.now = clock; }
    gateway.database.createDevice("preview-device", "Preview device", "preview-session", "preview-csrf");
    const deviceHtml = (await gateway.threadMedia.renderPortableHtml(await gateway.threadMedia.get("large-review", registration.media.id), "https://relay.example.test", "preview-device")).toString("utf8");
    const deviceUrl = new URL(/src="(https:[^"]+)"/u.exec(deviceHtml)![1]!);
    assert.equal((await gateway.app.inject({ method: "GET", url: deviceUrl.pathname + deviceUrl.search })).statusCode, 200);
    gateway.database.revokeDevice("preview-device");
    assert.equal((await gateway.app.inject({ method: "GET", url: deviceUrl.pathname + deviceUrl.search })).statusCode, 404);
  });
});

test("host identity and one-time desktop bootstrap keep the control token out of the renderer", async () => {
  await withGateway(async (gateway, token) => {
    const missingHostToken = await gateway.app.inject({ method: "GET", url: "/api/v1/host-info" });
    assert.equal(missingHostToken.statusCode, 401);

    const hostInfo = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/host-info",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(hostInfo.statusCode, 200);
    assert.deepEqual(Object.keys(hostInfo.json().data).sort(), ["buildId", "instanceId", "protocol"]);
    assert.equal(hostInfo.json().data.protocol, "gateway.v1");
    assert.equal(hostInfo.body.includes(token), false);

    const created = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/admin/desktop/bootstrap",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: {},
    });
    assert.equal(created.statusCode, 200);
    const code = created.json().data.code as string;
    assert.match(code, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(new Date(created.json().data.expiresAt as string).getTime() > Date.now(), true);
    assert.equal(new Date(created.json().data.expiresAt as string).getTime() <= Date.now() + 30_000, true);

    const noOrigin = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/desktop/bootstrap/complete",
      headers: { "content-type": "application/json" },
      payload: { code },
    });
    assert.equal(noOrigin.statusCode, 403);

    const publicOrigin = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/desktop/bootstrap/complete",
      headers: { origin: "https://relay.example.test", "content-type": "application/json" },
      payload: { code },
    });
    assert.equal(publicOrigin.statusCode, 403);

    const invalid = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/desktop/bootstrap/complete",
      headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      payload: { code: "A".repeat(43) },
    });
    assert.equal(invalid.statusCode, 401);

    const complete = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/desktop/bootstrap/complete",
      headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      payload: { code },
    });
    assert.equal(complete.statusCode, 200);
    assert.match(String(complete.headers["set-cookie"]), /^fangcun_desktop_session=/u);
    assert.match(String(complete.headers["set-cookie"]), /; HttpOnly;/u);
    assert.doesNotMatch(String(complete.headers["set-cookie"]), /; Secure;/u);
    assert.equal(complete.json().data.csrfToken.length >= 32, true);
    assert.equal(complete.body.includes(token), false);

    const desktopCookie = String(complete.headers["set-cookie"]).split(";", 1)[0]!;
    const desktopRead = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { cookie: desktopCookie },
    });
    assert.equal(desktopRead.statusCode, 200);

    const replay = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/desktop/bootstrap/complete",
      headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      payload: { code },
    });
    assert.equal(replay.statusCode, 401);
    assert.equal(replay.json().error.code, "DESKTOP_BOOTSTRAP_INVALID");
  });
});

test("desktop bootstrap exchange is rate limited", async () => {
  await withGateway(async (gateway, token) => {
    const created = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/admin/desktop/bootstrap",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: {},
    });
    const allowedHeaders = { origin: "http://127.0.0.1:5173", "content-type": "application/json" };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const invalid = await gateway.app.inject({
        method: "POST",
        url: "/api/v1/desktop/bootstrap/complete",
        headers: allowedHeaders,
        payload: { code: "A".repeat(43) },
      });
      assert.equal(invalid.statusCode, 401);
    }
    const limited = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/desktop/bootstrap/complete",
      headers: allowedHeaders,
      payload: { code: created.json().data.code },
    });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error.code, "DESKTOP_BOOTSTRAP_RATE_LIMITED");
  });
});

test("desktop bootstrap code expires after 30 seconds", async () => {
  await withGateway(async (gateway, token) => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const created = await gateway.app.inject({
        method: "POST",
        url: "/api/v1/admin/desktop/bootstrap",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: {},
      });
      assert.equal(created.statusCode, 200);

      now += 30_001;
      const expired = await gateway.app.inject({
        method: "POST",
        url: "/api/v1/desktop/bootstrap/complete",
        headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
        payload: { code: created.json().data.code },
      });
      assert.equal(expired.statusCode, 401);
      assert.equal(expired.json().error.code, "DESKTOP_BOOTSTRAP_INVALID");
    } finally {
      Date.now = realNow;
    }
  });
});

test("state-changing routes reject non-JSON requests before downstream work", async () => {
  await withGateway(async (gateway, token) => {
    const response = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/threads",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      payload: "commandId=00000000-0000-4000-8000-000000000000",
    });
    assert.equal(response.statusCode, 415);
    assert.equal(response.json().error.code, "JSON_REQUIRED");
  });
});

test("pairing creates a secure device cookie and requires CSRF for device mutations", async () => {
  await withGateway(async (gateway, token) => {
    const create = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/admin/pairing",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: {},
    });
    assert.equal(create.statusCode, 200);
    const code = create.json().data.code as string;

    const pair = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      payload: { code, deviceName: "test phone" },
    });
    assert.equal(pair.statusCode, 200);
    const setCookie = pair.headers["set-cookie"] as string;
    assert.match(setCookie, /^__Host-fangcun_session=/u);
    assert.match(setCookie, /; Secure;/u);
    assert.match(setCookie, /; HttpOnly;/u);
    assert.match(setCookie, /; SameSite=Strict;/u);
    assert.match(setCookie, /Max-Age=34560000$/u);
    assert.equal(pair.json().data.device.expiresAt, "");
    const cookie = setCookie.split(";", 1)[0]!;
    const csrf = pair.json().data.csrfToken as string;

    const read = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { cookie },
    });
    assert.equal(read.statusCode, 200);
    assert.equal(read.headers["set-cookie"], setCookie);

    const missingCsrf = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { cookie, origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      payload: {},
    });
    assert.equal(missingCsrf.statusCode, 403);
    assert.equal(missingCsrf.json().error.code, "CSRF_DENIED");

    const logout = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: {
        cookie,
        origin: "http://127.0.0.1:5173",
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      payload: {},
    });
    assert.equal(logout.statusCode, 200);
    assert.match(String(logout.headers["set-cookie"]), /Max-Age=0/u);

    const revoked = await gateway.app.inject({ method: "GET", url: "/api/v1/health", headers: { cookie } });
    assert.equal(revoked.statusCode, 401);
  });
});

test("LAN pairing uses the dedicated HTTP cookie and permits authenticated API access", async () => {
  await withGateway(async (gateway, token) => {
    const lanOrigin = "http://192.168.1.50:43127";
    const create = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/admin/pairing",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: {},
    });
    const pair = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      headers: { origin: lanOrigin, "content-type": "application/json" },
      payload: { code: create.json().data.code, deviceName: "LAN phone" },
    });
    assert.equal(pair.statusCode, 200);
    const setCookie = String(pair.headers["set-cookie"]);
    assert.match(setCookie, /^fangcun_lan_session=/u);
    assert.match(setCookie, /; HttpOnly;/u);
    assert.match(setCookie, /; SameSite=Strict;/u);
    assert.doesNotMatch(setCookie, /; Secure;/u);
    const cookie = setCookie.split(";", 1)[0]!;
    const csrf = pair.json().data.csrfToken as string;

    const read = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { cookie, origin: lanOrigin },
    });
    assert.equal(read.statusCode, 200);

    const logout = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: {
        cookie,
        origin: lanOrigin,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      payload: {},
    });
    assert.equal(logout.statusCode, 200);
    const cleared = logout.headers["set-cookie"] as string[];
    assert.equal(cleared.some((value) => value.startsWith("__Host-fangcun_session=") && value.includes("Max-Age=0")), true);
    assert.equal(cleared.some((value) => value.startsWith("fangcun_desktop_session=") && value.includes("Max-Age=0")), true);
    assert.equal(cleared.some((value) => value.startsWith("fangcun_lan_session=") && value.includes("Max-Age=0")), true);
  });
});

test("pairing rejects missing or untrusted browser origins", async () => {
  await withGateway(async (gateway) => {
    for (const origin of [undefined, "https://evil.example", "null"]) {
      const response = await gateway.app.inject({
        method: "POST",
        url: "/api/v1/pairing/complete",
        headers: {
          ...(origin === undefined ? {} : { origin }),
          "content-type": "application/json",
        },
        payload: { code: "not-a-real-code", deviceName: "phone" },
      });
      assert.equal(response.statusCode, 403);
    }
  });
});

test("permanent device access survives old deadlines and remains manually revocable", async (t) => {
  await withGateway(async (gateway, token, directory) => {
    const create = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/admin/pairing",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: {},
    });
    const pair = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      payload: { code: create.json().data.code, deviceName: "permanent phone" },
    });
    const cookie = String(pair.headers["set-cookie"]).split(";", 1)[0]!;
    const database = new DatabaseSync(join(directory, "gateway.sqlite"));
    database.prepare("UPDATE devices SET expires_at = ? WHERE id = ?")
      .run(new Date(0).toISOString(), pair.json().data.device.id);
    database.close();

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 50 * 365 * 24 * 60 * 60 * 1_000 });

    const response = await gateway.app.inject({ method: "GET", url: "/api/v1/health", headers: { cookie } });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["set-cookie"]), /Max-Age=34560000$/u);

    const revoke = await gateway.app.inject({
      method: "DELETE",
      url: `/api/v1/devices/${pair.json().data.device.id}`,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { commandId: "10000000-0000-4000-8000-000000000001" },
    });
    assert.equal(revoke.statusCode, 200);
    assert.equal(revoke.json().data.revoked, true);
    const rejected = await gateway.app.inject({ method: "GET", url: "/api/v1/health", headers: { cookie } });
    assert.equal(rejected.statusCode, 401);
    assert.equal(rejected.headers["set-cookie"], undefined);
  });
});

test("authenticated clients can upload and download a controlled artifact without exposing its host path", async () => {
  await withGateway(async (gateway, token, directory) => {
    const boundary = "codex-remote-test-boundary";
    const payload = Buffer.from([
      `--${boundary}\r\n`,
      'Content-Disposition: form-data; name="file"; filename="../../notes.txt"\r\n',
      "Content-Type: text/plain\r\n\r\n",
      "hello from phone\r\n",
      `--${boundary}--\r\n`,
    ].join(""), "utf8");
    const commandId = "10000000-0000-4000-8000-000000000000";
    const upload = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/uploads",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "x-command-id": commandId,
      },
      payload,
    });
    assert.equal(upload.statusCode, 200, upload.body);
    const artifact = upload.json().data as Record<string, unknown>;
    assert.equal(artifact.displayName, "notes.txt");
    assert.equal(artifact.mimeType, "text/plain");
    assert.equal(artifact.sizeBytes, 16);
    assert.equal("hostPath" in artifact, false);

    const download = await gateway.app.inject({
      method: "GET",
      url: `/api/v1/artifacts/${String(artifact.id)}`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(download.statusCode, 200);
    assert.equal(download.headers["content-type"], "text/plain");
    assert.equal(download.rawPayload.toString("utf8"), "hello from phone");

    const replay = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/uploads",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "x-command-id": commandId,
      },
      payload,
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().data.id, artifact.id);
    assert.deepEqual(await readdir(join(directory, "uploads", ".staging")), []);
  });
});

test("multipart uploads can exceed the JSON body limit while staying below the artifact limit", async () => {
  await withGateway(async (gateway, token) => {
    const boundary = "codex-remote-large-upload";
    const header = Buffer.from([
      `--${boundary}\r\n`,
      'Content-Disposition: form-data; name="file"; filename="large.bin"\r\n',
      "Content-Type: application/octet-stream\r\n\r\n",
    ].join(""), "utf8");
    const content = Buffer.alloc(3 * 1024 * 1024, 0x61);
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const upload = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/uploads",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "x-command-id": "20000000-0000-4000-8000-000000000000",
      },
      payload: Buffer.concat([header, content, footer]),
    });
    assert.equal(upload.statusCode, 200, upload.body);
    assert.equal(upload.json().data.sizeBytes, content.length);
  });
});

test("same-origin device session can refresh a missing CSRF token while cross-site refresh is denied", async () => {
  await withGateway(async (gateway, token) => {
    const pairing = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/admin/pairing",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: {},
    });
    const pair = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/pairing/complete",
      headers: { origin: "https://relay.example.test", "content-type": "application/json" },
      payload: { code: pairing.json().data.code, deviceName: "Phone CSRF Test" },
    });
    assert.equal(pair.statusCode, 200);
    const cookie = pair.headers["set-cookie"]!.toString().split(";")[0]!;
    const oldCsrf = pair.json().data.csrfToken as string;

    const crossSite = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/auth/csrf",
      headers: { cookie, "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.statusCode, 403);
    assert.equal(crossSite.json().error.code, "CSRF_DENIED");

    const refreshed = await gateway.app.inject({
      method: "GET",
      url: "/api/v1/auth/csrf",
      headers: { cookie, "sec-fetch-site": "same-origin" },
    });
    assert.equal(refreshed.statusCode, 200);
    const nextCsrf = refreshed.json().data.csrfToken as string;
    assert.ok(nextCsrf.length >= 32);
    assert.notEqual(nextCsrf, oldCsrf);

    const logoutWithNewCsrf = await gateway.app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: {
        cookie,
        origin: "https://relay.example.test",
        "x-csrf-token": nextCsrf,
        "content-type": "application/json",
      },
      payload: {},
    });
    assert.equal(logoutWithNewCsrf.statusCode, 200);
  });
});
