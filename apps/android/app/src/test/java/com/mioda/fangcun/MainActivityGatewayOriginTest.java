package com.mioda.fangcun;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public final class MainActivityGatewayOriginTest {
    @Test
    public void acceptsHttpsRootOriginsWithoutChangingExistingRemoteSupport() {
        assertTrue(MainActivity.isValidGatewayUrl("https://relay.example/"));
        assertTrue(MainActivity.isValidGatewayUrl("https://[2001:db8::1]:8443"));
    }

    @Test
    public void acceptsOnlyCanonicalPrivateIpv4HttpGatewayRoots() {
        assertTrue(MainActivity.isValidGatewayUrl("http://10.0.0.1:43127/"));
        assertTrue(MainActivity.isValidGatewayUrl("http://172.16.0.1:43127"));
        assertTrue(MainActivity.isValidGatewayUrl("http://172.31.255.254:43127/"));
        assertTrue(MainActivity.isValidGatewayUrl("http://192.168.1.10:43127/"));
    }

    @Test
    public void rejectsUnsafeOrNonCanonicalHttpGatewayInputs() {
        String[] rejected = {
                "http://relay.local:43127/",
                "http://[fd00::1]:43127/",
                "http://127.0.0.1:43127/",
                "http://169.254.1.2:43127/",
                "http://100.64.0.1:43127/",
                "http://8.8.8.8:43127/",
                "http://192.168.001.10:43127/",
                "http://192.168.1.10/",
                "http://192.168.1.10:43127/path",
                "http://192.168.1.10:43127/?query=1",
                "http://192.168.1.10:43127/#fragment",
                "http://user@192.168.1.10:43127/"
        };
        for (String candidate : rejected) {
            assertFalse(candidate, MainActivity.isValidGatewayUrl(candidate));
        }
    }

    @Test
    public void gatewayOriginRequiresSameSchemeHostAndEffectivePort() {
        assertTrue(MainActivity.isGatewayOrigin(
                "https://relay.example/", "https://RELAY.example/threads"));
        assertTrue(MainActivity.isGatewayOrigin(
                "http://192.168.1.10:43127/", "http://192.168.1.10:43127/api/health"));
        assertFalse(MainActivity.isGatewayOrigin(
                "https://relay.example/", "http://relay.example/"));
        assertFalse(MainActivity.isGatewayOrigin(
                "https://relay.example/", "https://relay.example:8443/"));
        assertFalse(MainActivity.isGatewayOrigin(
                "http://192.168.1.10:43127/", "http://192.168.1.11:43127/"));
    }

    @Test
    public void recognizesOnlySupportedGatewayDownloadPaths() {
        assertTrue(MainActivity.isGatewayDownloadPath(
                "/downloads/Fangcun-Android-v1.4.1-debug.apk"));
        assertTrue(MainActivity.isGatewayDownloadPath(
                "/api/v1/artifacts/01a-test-artifact"));
        assertTrue(MainActivity.isGatewayDownloadPath(
                "/api/v1/threads/thread-1/media/image-1"));

        assertFalse(MainActivity.isGatewayDownloadPath("/threads/thread-1"));
        assertFalse(MainActivity.isGatewayDownloadPath("/downloads/"));
        assertFalse(MainActivity.isGatewayDownloadPath("/api/v1/artifacts/id/extra"));
        assertFalse(MainActivity.isGatewayDownloadPath("/api/v1/threads/thread-1/media/"));
        assertFalse(MainActivity.isGatewayDownloadPath(
                "/api/v1/threads/thread-1/media/html-1/preview"));
        assertTrue(MainActivity.isPublicDownloadPath(
                "/downloads/Fangcun-Android-v1.4.7-debug.apk"));
        assertFalse(MainActivity.isPublicDownloadPath(
                "/api/v1/threads/thread-1/media/image-1"));
    }

    @Test
    public void acceptsOnlySafeServerSuggestedDownloadNames() {
        assertTrue(MainActivity.isSafeDownloadName("01_导演阐述.md"));
        assertFalse(MainActivity.isSafeDownloadName("../secret.txt"));
        assertFalse(MainActivity.isSafeDownloadName("folder\\secret.txt"));
        assertFalse(MainActivity.isSafeDownloadName(""));
    }

    @Test
    public void pairingScannerAcceptsTheDesktopQrLinkForTheCurrentGateway() {
        MainActivity.PairingScanResult result = MainActivity.parseScannedPairing(
                "http://192.168.1.2:43127/pair#pair=OIZ5r3NpPXo9",
                "http://192.168.1.2:43127/");
        assertEquals("http://192.168.1.2:43127/", result.gatewayRoot);
        assertEquals("OIZ5r3NpPXo9", result.code);
    }

    @Test
    public void firstPairingScanGetsTheGatewayFromAValidLanOrPublicQr() {
        MainActivity.PairingScanResult lan = MainActivity.parseScannedPairing(
                "http://192.168.1.3:43127/pair#pair=OIZ5r3NpPXo9", null, null, null);
        assertEquals("http://192.168.1.3:43127/", lan.gatewayRoot);
        assertEquals("OIZ5r3NpPXo9", lan.code);
        MainActivity.PairingScanResult remote = MainActivity.parseScannedPairing(
                "https://relay.example/pair#pair=OIZ5r3NpPXo9", null, null, null);
        assertEquals("https://relay.example/", remote.gatewayRoot);
        assertEquals("OIZ5r3NpPXo9", remote.code);
    }

    @Test
    public void firstPairingScanStillRejectsUnsafeOrIncompleteQrContent() {
        String[] rejected = {
                "OIZ5r3NpPXo9",
                "http://8.8.8.8:43127/pair#pair=OIZ5r3NpPXo9",
                "http://192.168.1.3:8080/pair#pair=OIZ5r3NpPXo9",
                "https://user@relay.example/pair#pair=OIZ5r3NpPXo9",
                "https://relay.example/threads#pair=OIZ5r3NpPXo9",
                "https://relay.example/pair?next=evil#pair=OIZ5r3NpPXo9",
                "https://relay.example/pair#pair=bad",
                "https://relay.example/pair#pair=OIZ5r3NpPXo9&other=value"
        };
        for (String content : rejected) {
            assertNull(content, MainActivity.parseScannedPairing(content, null, null, null));
        }
    }

    @Test
    public void pairingScannerAcceptsARawCodeOnlyForAnExistingSafeGateway() {
        MainActivity.PairingScanResult result = MainActivity.parseScannedPairing(
                "OIZ5r3NpPXo9", "https://relay.example/");
        assertEquals("https://relay.example/", result.gatewayRoot);
        assertEquals("OIZ5r3NpPXo9", result.code);
        assertNull(MainActivity.parseScannedPairing("OIZ5r3NpPXo9", null));
    }

    @Test
    public void pairingScannerRejectsForeignPathsQueriesAndPublicLanHttpHosts() {
        assertNull(MainActivity.parseScannedPairing(
                "http://192.168.1.2:43127/threads#pair=OIZ5r3NpPXo9", null));
        assertNull(MainActivity.parseScannedPairing(
                "http://192.168.1.2:43127/pair?next=evil#pair=OIZ5r3NpPXo9", null));
        assertNull(MainActivity.parseScannedPairing(
                "http://8.8.8.8:43127/pair#pair=OIZ5r3NpPXo9", null));
        assertNull(MainActivity.parseScannedPairing(
                "http://192.168.1.11:43127/pair#pair=OIZ5r3NpPXo9",
                "http://192.168.1.2:43127/"));
        assertNull(MainActivity.parseScannedPairing("not a pairing code", "https://relay.example/"));
    }

    @Test
    public void migratesLegacyGatewayWithoutDiscardingEitherAddressClass() {
        GatewayConfiguration.Values lan = GatewayConfiguration.migrate(
                null, null, null, "http://192.168.1.2:43127");
        assertEquals("http://192.168.1.2:43127/", lan.lanUrl);
        assertNull(lan.publicUrl);
        assertEquals(GatewayConfiguration.MODE_AUTO, lan.mode);

        GatewayConfiguration.Values publicOrigin = GatewayConfiguration.migrate(
                null, null, "public", "https://relay.example");
        assertNull(publicOrigin.lanUrl);
        assertEquals("https://relay.example/", publicOrigin.publicUrl);
        assertEquals(GatewayConfiguration.MODE_PUBLIC, publicOrigin.mode);
    }

    @Test
    public void canonicalizesServerOriginsBeforeComparingOrPollingThem() {
        GatewayConfiguration.Values values = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127", "https://relay.example:18443",
                GatewayConfiguration.MODE_AUTO);
        assertEquals("http://192.168.1.2:43127/", values.lanUrl);
        assertEquals("https://relay.example:18443/", values.publicUrl);
        assertTrue(MainActivity.isGatewayOrigin(values.publicUrl,
                "https://relay.example:18443/threads"));
    }

    @Test
    public void selectsWifiPreferredAndAlternateWithoutChangingExplicitMode() {
        GatewayConfiguration.Values auto = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127/", "https://relay.example/",
                GatewayConfiguration.MODE_AUTO);
        assertEquals("http://192.168.1.2:43127/", GatewayConfiguration.preferred(auto, true));
        assertEquals("https://relay.example/", GatewayConfiguration.preferred(auto, false));
        assertEquals("https://relay.example/", GatewayConfiguration.alternate(auto,
                "http://192.168.1.2:43127/"));

        GatewayConfiguration.Values explicitPublic = new GatewayConfiguration.Values(
                auto.lanUrl, auto.publicUrl, GatewayConfiguration.MODE_PUBLIC);
        assertEquals("https://relay.example/", GatewayConfiguration.preferred(explicitPublic, true));
        assertNull(GatewayConfiguration.alternate(explicitPublic, explicitPublic.publicUrl));
    }

    @Test
    public void autoKeepsTheOnlySavedEndpointWhenWifiIsNotYetValidated() {
        GatewayConfiguration.Values lanOnly = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127/", null, GatewayConfiguration.MODE_AUTO);
        assertEquals(lanOnly.lanUrl, GatewayConfiguration.preferred(lanOnly, false));
        assertEquals(lanOnly.lanUrl, GatewayConfiguration.preferred(lanOnly, true));

        GatewayConfiguration.Values publicOnly = new GatewayConfiguration.Values(
                null, "https://relay.example/", GatewayConfiguration.MODE_AUTO);
        assertEquals(publicOnly.publicUrl, GatewayConfiguration.preferred(publicOnly, false));
        assertEquals(publicOnly.publicUrl, GatewayConfiguration.preferred(publicOnly, true));

        GatewayConfiguration.Values explicitPublic = new GatewayConfiguration.Values(
                lanOnly.lanUrl, null, GatewayConfiguration.MODE_PUBLIC);
        assertNull(GatewayConfiguration.preferred(explicitPublic, false));
    }

    @Test
    public void autoDoesNotLeavePublicPageForAnUnpairedOrUnreachableWifiLan() {
        GatewayConfiguration.Values auto = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127/", "https://relay.example/",
                GatewayConfiguration.MODE_AUTO);
        String target = GatewayAutoSwitchPolicy.target(auto, auto.publicUrl, true);

        assertEquals(auto.lanUrl, target);
        assertFalse(GatewayAutoSwitchPolicy.acceptsHealthResult(target, 401));
        assertFalse(GatewayAutoSwitchPolicy.acceptsHealthResult(target, -1));
    }

    @Test
    public void publicHealthUnauthorizedOffersPairingWithoutTreatingItAsAnAutomaticSwitch() {
        GatewayConfiguration.Values auto = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127/", "https://relay.example/",
                GatewayConfiguration.MODE_AUTO);
        assertTrue(MainActivity.shouldOfferPublicPairing(auto, auto.publicUrl, true, 401));
        assertFalse(MainActivity.shouldOfferPublicPairing(auto, auto.publicUrl, true, 200));
        assertFalse(MainActivity.shouldOfferPublicPairing(auto, auto.lanUrl, true, 401));
        assertFalse(MainActivity.shouldOfferPublicPairing(auto, auto.publicUrl, false, 401));
    }

    @Test
    public void autoSwitchesOnlyAfterTheTargetPairingHealthCheckSucceeds() {
        GatewayConfiguration.Values auto = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127/", "https://relay.example/",
                GatewayConfiguration.MODE_AUTO);
        String target = GatewayAutoSwitchPolicy.target(auto, auto.publicUrl, true);

        assertTrue(GatewayAutoSwitchPolicy.acceptsHealthResult(target, 200));
        assertFalse(GatewayAutoSwitchPolicy.acceptsHealthResult(target, 204));
    }

    @Test
    public void autoPrefersPublicOnMobileNetworkAndManualModeDoesNotAutoSwitch() {
        GatewayConfiguration.Values auto = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127/", "https://relay.example/",
                GatewayConfiguration.MODE_AUTO);
        assertEquals(auto.publicUrl, GatewayAutoSwitchPolicy.target(auto, auto.lanUrl, false));

        GatewayConfiguration.Values manualLan = new GatewayConfiguration.Values(
                auto.lanUrl, auto.publicUrl, GatewayConfiguration.MODE_LAN);
        assertNull(GatewayAutoSwitchPolicy.target(manualLan, manualLan.publicUrl, false));
    }

    @Test
    public void pairingScannerAcceptsOnlyEitherSavedEndpointAndKeepsRawCodeOnActiveEndpoint() {
        MainActivity.PairingScanResult publicQr = MainActivity.parseScannedPairing(
                "https://relay.example/pair#pair=OIZ5r3NpPXo9",
                "http://192.168.1.2:43127/", "https://relay.example/",
                "http://192.168.1.2:43127/");
        assertEquals("https://relay.example/", publicQr.gatewayRoot);
        assertEquals("http://192.168.1.2:43127/", MainActivity.parseScannedPairing(
                "OIZ5r3NpPXo9", "http://192.168.1.2:43127/", "https://relay.example/",
                "http://192.168.1.2:43127/").gatewayRoot);
        assertNull(MainActivity.parseScannedPairing(
                "https://foreign.example/pair#pair=OIZ5r3NpPXo9",
                "http://192.168.1.2:43127/", "https://relay.example/",
                "http://192.168.1.2:43127/"));
    }

    @Test
    public void permitsOnlyOrdinaryConnectivityErrorsForWebFallback() {
        assertTrue(MainActivity.isFallbackableNetworkError(android.webkit.WebViewClient.ERROR_CONNECT));
        assertTrue(MainActivity.isFallbackableNetworkError(android.webkit.WebViewClient.ERROR_TIMEOUT));
        assertFalse(MainActivity.isFallbackableNetworkError(
                android.webkit.WebViewClient.ERROR_FAILED_SSL_HANDSHAKE));
    }

    @Test
    public void composerStateDefersAutomaticOriginChangesForTextAttachmentsOrSubmission() {
        assertFalse(MainActivity.ComposerState.fromJavascriptValue("\"000\"").blocksOriginSwitch());
        assertTrue(MainActivity.ComposerState.fromJavascriptValue("\"100\"").blocksOriginSwitch());
        assertTrue(MainActivity.ComposerState.fromJavascriptValue("\"010\"").blocksOriginSwitch());
        assertTrue(MainActivity.ComposerState.fromJavascriptValue("\"001\"").blocksOriginSwitch());
    }

    @Test
    public void unknownComposerStateFailsClosedBeforeAutomaticOriginChange() {
        assertTrue(MainActivity.ComposerState.fromJavascriptValue(null).blocksOriginSwitch());
        assertTrue(MainActivity.ComposerState.fromJavascriptValue("\"bad\"").blocksOriginSwitch());
    }

    @Test
    public void composerInspectionUsesTheCurrentComposerDomContract() {
        assertTrue(MainActivity.COMPOSER_STATE_SCRIPT.contains("form.composer"));
        assertTrue(MainActivity.COMPOSER_STATE_SCRIPT.contains("form.ag-composer"));
        assertTrue(MainActivity.COMPOSER_STATE_SCRIPT.contains("form.ag-dialog"));
        assertTrue(MainActivity.COMPOSER_STATE_SCRIPT.contains(".attachment-strip"));
        assertTrue(MainActivity.COMPOSER_STATE_SCRIPT.contains("aria-label=\"正在发送\""));
        assertFalse(MainActivity.COMPOSER_STATE_SCRIPT.contains("正在发送消息"));
    }

    @Test
    public void carriesOnlyWhitelistedSameOriginRoutesWithoutPairingFragments() {
        String gateway = "https://relay.example/";
        assertEquals("/threads/thread-1?archived=1", MainActivity.safeRelativeGatewayRoute(
                gateway, "https://relay.example/threads/thread-1?archived=1"));
        assertEquals("/antigravity", MainActivity.safeRelativeGatewayRoute(
                gateway, "https://relay.example/antigravity"));
        assertEquals("/antigravity/87c9da99-8408-4be6-a1be-8743c426b2c2", MainActivity.safeRelativeGatewayRoute(
                gateway, "https://relay.example/antigravity/87c9da99-8408-4be6-a1be-8743c426b2c2"));
        assertEquals("/file-preview?source=%2Fapi%2Fv1%2Fthreads%2Fthread-1%2Fmedia%2Fmedia-1&name=frame.png",
                MainActivity.safeRelativeGatewayRoute(gateway,
                        "https://relay.example/file-preview?source=%2Fapi%2Fv1%2Fthreads%2Fthread-1%2Fmedia%2Fmedia-1&name=frame.png"));
        assertNull(MainActivity.safeRelativeGatewayRoute(gateway,
                "https://relay.example/pair#pair=secret"));
        assertNull(MainActivity.safeRelativeGatewayRoute(gateway,
                "https://relay.example/threads/thread-1?token=secret"));
        assertNull(MainActivity.safeRelativeGatewayRoute(gateway,
                "https://relay.example/antigravity/87c9da99-8408-4be6-a1be-8743c426b2c2?token=secret"));
        assertNull(MainActivity.safeRelativeGatewayRoute(gateway,
                "https://relay.example/file-preview?source=https%3A%2F%2Fevil.example%2Fa&name=bad"));
    }

    @Test
    public void taskNotificationsAcceptOnlyKnownEventsAndSafeIdentifiers() {
        assertTrue(MainActivity.isKnownNotificationEvent("turn_completed"));
        assertFalse(MainActivity.isKnownNotificationEvent("user_input_requested"));
        assertFalse(MainActivity.isKnownNotificationEvent("task_failed"));
        assertFalse(MainActivity.isKnownNotificationEvent("message_delta"));

        assertTrue(MainActivity.validNotificationIdentifier("01a04c0b-2647-7660-b691-39ca460c72ab"));
        assertFalse(MainActivity.validNotificationIdentifier("../thread"));
        assertFalse(MainActivity.validNotificationIdentifier(""));
        assertFalse(MainActivity.validNotificationIdentifier(new String(new char[161]).replace('\0', 'a')));

        assertEquals(
                "turn_completed:thread-1:turn-1",
                MainActivity.notificationKey("turn_completed", "thread-1", "turn-1"));
        assertNull(MainActivity.notificationKey("turn_completed", "../thread", "turn-1"));
        assertNull(MainActivity.notificationKey("unknown", "thread-1", "turn-1"));
    }
}
