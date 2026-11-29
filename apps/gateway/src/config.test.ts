import assert from "node:assert/strict";
import test from "node:test";
import { parseLanOrigin } from "./config.js";

test("accepts one canonical RFC1918 HTTP origin on the configured port", () => {
  for (const origin of [
    "http://10.0.0.1:43127",
    "http://172.16.0.1:43127",
    "http://172.31.255.255:43127",
    "http://192.168.255.254:43127",
  ]) {
    assert.deepEqual(parseLanOrigin(origin, 43_127), new Set([origin]));
  }
});

test("rejects non-canonical, non-private, and malformed LAN origins", () => {
  for (const origin of [
    "http://9.255.255.255:43127",
    "http://11.0.0.1:43127",
    "http://172.15.255.255:43127",
    "http://172.32.0.0:43127",
    "http://192.167.255.255:43127",
    "http://192.169.0.0:43127",
    "http://8.8.8.8:43127",
    "http://127.0.0.1:43127",
    "http://localhost:43127",
    "https://192.168.1.5:43127",
    "http://192.168.1.5",
    "http://192.168.1.5:43126",
    "http://192.168.1.5:43127/path",
    "http://192.168.1.5:43127?query=1",
    "http://192.168.1.5:43127#fragment",
    "http://user@192.168.1.5:43127",
    "http://192.168.001.5:43127",
    "http://192.168.1.5:043127",
  ]) {
    assert.throws(() => parseLanOrigin(origin, 43_127), /FANGCUN_LAN_ORIGIN/u, origin);
  }
});

test("allows an unset LAN origin", () => {
  assert.deepEqual(parseLanOrigin(undefined, 43_127), new Set());
  assert.throws(() => parseLanOrigin("", 43_127), /FANGCUN_LAN_ORIGIN/u);
});
