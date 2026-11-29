import assert from "node:assert/strict";
import test from "node:test";
import { configureAndroidGateways } from "./android-gateways";

test("shares only the first validated LAN and public Gateway origins with Android", () => {
  const calls: Array<[string | null, string | null]> = [];
  configureAndroidGateways({
    clientOrigins: {
      lan: ["http://192.168.1.2:43127", "http://192.168.1.3:43127"],
      public: ["https://relay.example.test", "https://fallback.example.test"],
    },
  }, {
    FangcunAndroidGateways: { configureGateways: (lanUrl, publicUrl) => calls.push([lanUrl, publicUrl]) },
  });
  assert.deepEqual(calls, [["http://192.168.1.2:43127", "https://relay.example.test"]]);
});

test("does nothing when the narrow Android Gateway bridge is unavailable", () => {
  assert.doesNotThrow(() => configureAndroidGateways({ clientOrigins: { lan: [], public: [] } }, {}));
});

test("does nothing when an older Gateway does not return client origins", () => {
  let calls = 0;
  configureAndroidGateways({}, {
    FangcunAndroidGateways: { configureGateways: () => { calls += 1; } },
  });
  assert.equal(calls, 0);
});
