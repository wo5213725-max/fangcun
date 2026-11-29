import assert from "node:assert/strict";
import test from "node:test";
import { parseSourceStatus, sourceStatusMessage, versionChanged } from "./source-status";

test("source status distinguishes missing and unavailable from malformed responses", () => {
  assert.equal(parseSourceStatus({ data: { status: "missing", version: null } })?.status, "missing");
  assert.match(sourceStatusMessage({ status: "unreadable", version: null }), /无法读取/u);
  assert.equal(parseSourceStatus({ data: { status: "ready" } }), null);
  assert.equal(parseSourceStatus({ data: { status: "invented", version: "v" } }), null);
});

test("only comparable source versions trigger an explicit update", () => {
  assert.equal(versionChanged("old", "new"), true);
  assert.equal(versionChanged("same", "same"), false);
  assert.equal(versionChanged("old", null), false);
  assert.equal(versionChanged(null, "new"), false);
});
