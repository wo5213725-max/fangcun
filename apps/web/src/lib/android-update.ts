export type AndroidUpdateManifest = {
  versionName: string;
  versionCode: number;
  apkUrl: string;
  sha256: string;
};

type AndroidUpdateManifestInput = {
  versionName?: unknown;
  versionCode?: unknown;
  apkUrl?: unknown;
  sha256?: unknown;
};

/** Reads the version deliberately appended by the Android WebView shell. */
export function androidVersionFromUserAgent(userAgent: string): string | null {
  const match = /(?:^|\s)FangcunAndroid\/(\d+(?:\.\d+){1,3})(?:\s|$)/u.exec(userAgent);
  return match?.[1] ?? null;
}

/** Resolves only a single APK file directly below this site's downloads folder. */
export function safeAndroidApkUrl(value: unknown, origin: string): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || url.search !== "" || url.hash !== "" || !/^\/downloads\/[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/u.test(url.pathname)) return null;
  return url.toString();
}

/** Validates untrusted manifest data before it can be handed to Android's installer bridge. */
export function parseAndroidUpdateManifest(value: unknown, origin: string): AndroidUpdateManifest | null {
  if (value === null || typeof value !== "object") return null;
  const manifest = value as AndroidUpdateManifestInput;
  const versionCode = manifest.versionCode;
  const apkUrl = safeAndroidApkUrl(manifest.apkUrl, origin);
  if (
    typeof manifest.versionName !== "string"
    || !isComparableVersion(manifest.versionName)
    || typeof versionCode !== "number"
    || !Number.isSafeInteger(versionCode)
    || versionCode < 1
    || typeof manifest.sha256 !== "string"
    || !/^[a-fA-F0-9]{64}$/u.test(manifest.sha256)
    || apkUrl === null
  ) return null;
  return { versionName: manifest.versionName, versionCode, apkUrl, sha256: manifest.sha256.toLowerCase() };
}

/** Returns whether a manifest release is newer than the installed Android version name. */
export function hasAndroidUpdate(currentVersion: string, manifest: Pick<AndroidUpdateManifest, "versionName">): boolean {
  return compareAndroidVersions(manifest.versionName, currentVersion) > 0;
}

export function compareAndroidVersions(left: string, right: string): number {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  if (leftParts === null || rightParts === null) return 0;
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference > 0 ? 1 : -1;
  }
  return 0;
}

function isComparableVersion(value: string): boolean {
  return versionParts(value) !== null;
}

function versionParts(value: string): number[] | null {
  if (!/^\d+(?:\.\d+){1,3}$/u.test(value)) return null;
  const parts = value.split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}
