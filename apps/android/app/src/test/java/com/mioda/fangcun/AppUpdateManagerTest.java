package com.mioda.fangcun;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class AppUpdateManagerTest {
    private static final String HASH =
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    @Test
    public void acceptsOnlySameOriginSingleFileApkWithSha256() {
        assertTrue(AppUpdateManager.isAllowedUpdate(
                "https://relay.example/",
                "https://relay.example/downloads/Fangcun-Android-v1.4.8-debug.apk",
                HASH));
        assertTrue(AppUpdateManager.isAllowedUpdate(
                "http://192.168.1.2:43127/",
                "http://192.168.1.2:43127/downloads/Fangcun-Android-v1.4.8-debug.apk",
                HASH.toUpperCase()));
    }

    @Test
    public void rejectsForeignNestedOrAmbiguousUpdateUrlsAndBadHashes() {
        assertFalse(AppUpdateManager.isAllowedUpdate(
                "https://relay.example/", "https://evil.example/downloads/update.apk", HASH));
        assertFalse(AppUpdateManager.isAllowedUpdate(
                "https://relay.example/", "https://relay.example/downloads/nested/update.apk", HASH));
        assertFalse(AppUpdateManager.isAllowedUpdate(
                "https://relay.example/", "https://relay.example/downloads/update.apk?next=1", HASH));
        assertFalse(AppUpdateManager.isAllowedUpdate(
                "https://relay.example/", "https://relay.example/downloads/update.apk", "1234"));
    }
}
