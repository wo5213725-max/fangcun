import assert from "node:assert/strict";
import test from "node:test";
import { pairingReturnPath } from "./pairing";

test("DSH pairing returns to its local entry while ordinary pairing enters Antigravity", () => {
  assert.equal(pairingReturnPath("?next=dsh"), "/dsh/");
  assert.equal(pairingReturnPath(""), "/antigravity");
});

test("pairing rejects arbitrary or ambiguous return targets", () => {
  for (const search of ["?next=https://evil.test", "?next=//evil.test", "?next=/dsh/", "?next=dsh&next=other"]) {
    assert.equal(pairingReturnPath(search), "/antigravity");
  }
});
