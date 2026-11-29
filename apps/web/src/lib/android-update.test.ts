import assert from "node:assert/strict";
import test from "node:test";
import { androidVersionFromUserAgent, compareAndroidVersions, hasAndroidUpdate, parseAndroidUpdateManifest, safeAndroidApkUrl } from "./android-update";

const origin = "https://relay.example.test";
const sha256 = "a".repeat(64);

test("recognizes only the Android shell's version token", () => {
  assert.equal(androidVersionFromUserAgent("Mozilla/5.0 FangcunAndroid/1.4.7"), "1.4.7");
  assert.equal(androidVersionFromUserAgent("Mozilla/5.0 FangcunAndroid/1.4.7 extra"), "1.4.7");
  assert.equal(androidVersionFromUserAgent("Mozilla/5.0 FangcunAndroid/preview"), null);
  assert.equal(androidVersionFromUserAgent("Mozilla/5.0"), null);
});

test("compares numeric Android version names", () => {
  assert.equal(compareAndroidVersions("1.4.10", "1.4.7"), 1);
  assert.equal(compareAndroidVersions("1.4", "1.4.0"), 0);
  assert.equal(compareAndroidVersions("1.4.6", "1.4.7"), -1);
  assert.equal(hasAndroidUpdate("1.4.7", { versionName: "1.4.8" }), true);
});

test("accepts only a same-origin APK immediately below downloads", () => {
  assert.equal(safeAndroidApkUrl("/downloads/Fangcun-Android-v1.4.8-debug.apk", origin), "https://relay.example.test/downloads/Fangcun-Android-v1.4.8-debug.apk");
  assert.equal(safeAndroidApkUrl("https://other.example/downloads/update.apk", origin), null);
  assert.equal(safeAndroidApkUrl("/downloads/releases/update.apk", origin), null);
  assert.equal(safeAndroidApkUrl("/downloads/update.apk?download=1", origin), null);
  assert.equal(safeAndroidApkUrl("/downloads/update.zip", origin), null);
});

test("rejects malformed update manifests before an installer can use them", () => {
  const valid = parseAndroidUpdateManifest({ versionName: "1.4.8", versionCode: 17, apkUrl: "/downloads/Fangcun-Android-v1.4.8-debug.apk", sha256 }, origin);
  assert.deepEqual(valid, { versionName: "1.4.8", versionCode: 17, apkUrl: "https://relay.example.test/downloads/Fangcun-Android-v1.4.8-debug.apk", sha256 });
  assert.equal(parseAndroidUpdateManifest({ versionName: "1.4.8", versionCode: 17, apkUrl: "/downloads/next/update.apk", sha256 }, origin), null);
  assert.equal(parseAndroidUpdateManifest({ versionName: "1.4.8", versionCode: 17, apkUrl: "/downloads/update.apk", sha256: "short" }, origin), null);
});
