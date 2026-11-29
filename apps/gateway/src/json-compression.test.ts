import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import Fastify from "fastify";
import test from "node:test";
import { acceptsGzip, registerJsonCompression } from "./json-compression.js";

const data = { message: "中文画面细节".repeat(1_000), events: [{ type: "test", value: 42 }] };

async function fixture() {
  const app = Fastify();
  registerJsonCompression(app);
  app.get("/json", async (_request, reply) => reply.header("Vary", "Origin").send(data));
  app.get("/error", async (_request, reply) => reply.code(403).send(data));
  app.get("/tiny", async () => ({ ok: true }));
  app.get("/binary", async (_request, reply) => reply.type("image/png").send(Buffer.alloc(3000)));
  app.get("/stream", async (_request, reply) => reply.type("application/json").send(Readable.from([JSON.stringify(data)])));
  app.get("/encoded", async (_request, reply) => reply.type("application/json").header("Content-Encoding", "br").send(Buffer.alloc(3000)));
  return app;
}

test("gzip negotiation honors explicit q values and wildcard precedence", () => {
  for (const header of ["gzip", "br, gzip;q=0.5", "br, *;q=0.3", "GZIP;Q=1.000"]) assert.equal(acceptsGzip(header), true, header);
  for (const header of [undefined, "br", "gzip;q=0", "*;q=0", "gzip;q=0, *;q=1", "gzip;q=bad", "gzip;q=1.1", "gzip;q=0.0001"]) assert.equal(acceptsGzip(header), false, String(header));
});

test("large JSON is compressed only when negotiated, preserves content and varies correctly", async () => {
  const app = await fixture();
  try {
    const zipped = await app.inject({ url: "/json", headers: { "accept-encoding": "br, gzip" } });
    assert.equal(zipped.statusCode, 200);
    assert.equal(zipped.headers["content-encoding"], "gzip");
    assert.equal(Number(zipped.headers["content-length"]), zipped.rawPayload.length);
    assert.match(String(zipped.headers.vary), /Origin, Accept-Encoding/);
    assert.deepEqual(JSON.parse(gunzipSync(zipped.rawPayload).toString("utf8")), data);
    for (const header of [undefined, "gzip;q=0, *;q=1"]) {
      const headers = header === undefined ? {} : { "accept-encoding": header };
      const plain = await app.inject({ url: "/json", headers });
      assert.equal(plain.headers["content-encoding"], undefined);
      assert.match(String(plain.headers.vary), /Accept-Encoding/);
      assert.deepEqual(plain.json(), data);
    }
    const error = await app.inject({ url: "/error", headers: { "accept-encoding": "gzip" } });
    assert.equal(error.statusCode, 403);
    assert.deepEqual(JSON.parse(gunzipSync(error.rawPayload).toString("utf8")), data);
  } finally {
    await app.close();
  }
});

test("small JSON, binary, streams and already encoded payloads pass through", async () => {
  const app = await fixture();
  try {
    for (const url of ["/tiny", "/binary", "/stream"]) {
      const response = await app.inject({ url, headers: { "accept-encoding": "gzip" } });
      assert.equal(response.headers["content-encoding"], undefined, url);
    }
    const encoded = await app.inject({ url: "/encoded", headers: { "accept-encoding": "gzip" } });
    assert.equal(encoded.headers["content-encoding"], "br");
    assert.equal(encoded.rawPayload.length, 3000);
  } finally {
    await app.close();
  }
});
