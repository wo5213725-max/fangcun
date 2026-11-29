package com.mioda.fangcun;

import org.junit.Test;
import static org.junit.Assert.*;

public class ProviderPolicyTest {
    @Test public void providerCommandsRequireExactUri() {
        assertEquals("dsh", ProviderPolicy.providerCommand("fangcun://provider/dsh"));
        assertEquals("antigravity", ProviderPolicy.providerCommand("fangcun://provider/antigravity"));
        assertEquals("antigravity-settings", ProviderPolicy.providerCommand("fangcun://provider/antigravity/settings"));
        assertNull(ProviderPolicy.providerCommand("fangcun://provider/antigravity?url=https://evil.example"));
        assertEquals("codex", ProviderPolicy.providerCommand("fangcun://provider/codex"));
        assertNull(ProviderPolicy.providerCommand("fangcun://provider/dsh?x=1"));
        assertNull(ProviderPolicy.providerCommand("fangcun://provider/codex#x"));
        assertNull(ProviderPolicy.providerCommand("fangcun://provider/dsh/"));
        assertNull(ProviderPolicy.providerCommand("fangcun://provider@other/dsh"));
    }
    @Test public void dshExitRoutesAreExactAndCarryNoParameters() {
        assertEquals("tasks", ProviderPolicy.dshExitRoute("/threads", false, false));
        assertEquals("settings", ProviderPolicy.dshExitRoute("/settings", false, false));
        assertEquals("antigravity", ProviderPolicy.dshExitRoute("/antigravity", false, false));
        assertNull(ProviderPolicy.dshExitRoute("/antigravity", true, false));
        assertNull(ProviderPolicy.dshExitRoute("/threads/", false, false));
        assertNull(ProviderPolicy.dshExitRoute("/settings", true, false));
        assertNull(ProviderPolicy.dshExitRoute("/settings", false, true));
        assertNull(ProviderPolicy.dshExitRoute("/dsh/settings", false, false));
    }
    @Test public void previewNoticeOnlyAppearsForDshInDemo() {
        assertTrue(ProviderPolicy.showDshPreviewNotice(true, true));
        assertFalse(ProviderPolicy.showDshPreviewNotice(false, true));
        assertFalse(ProviderPolicy.showDshPreviewNotice(true, false));
    }
    @Test public void dshPairingEntryAcceptsOnlyTheLocalReturnMarker() {
        assertTrue(ProviderPolicy.isDshPairingRoute("/pair", "next=dsh", false));
        assertFalse(ProviderPolicy.isDshPairingRoute("/pair", null, false));
        assertFalse(ProviderPolicy.isDshPairingRoute("/pair", "next=dsh&url=https://other", false));
        assertFalse(ProviderPolicy.isDshPairingRoute("/pair", "next=dsh", true));
        assertFalse(ProviderPolicy.isDshPairingRoute("/pair/", "next=dsh", false));
    }
    @Test public void onlyRecoverableColdNetworkErrorsAutoRetry() {
        assertTrue(ProviderPolicy.retryColdNetworkError(true, false));
        assertFalse(ProviderPolicy.retryColdNetworkError(false, false));
        assertFalse(ProviderPolicy.retryColdNetworkError(true, true));
        assertFalse(ProviderPolicy.retryColdNetworkError(false, true));
    }
    @Test public void retryRequiresForegroundSelectedUnavailableAndConfiguredGateway() {
        assertTrue(ProviderPolicy.shouldRetryDsh(true, true, true, true));
        assertFalse(ProviderPolicy.shouldRetryDsh(false, true, true, true));
        assertFalse(ProviderPolicy.shouldRetryDsh(true, false, true, true));
        assertFalse(ProviderPolicy.shouldRetryDsh(true, true, false, true));
        assertFalse(ProviderPolicy.shouldRetryDsh(true, true, true, false));
    }
    @Test public void dshPathsStayWithinProxyNamespace() {
        assertTrue(ProviderPolicy.isDshPath("/dsh/"));
        assertTrue(ProviderPolicy.isDshPath("/dsh/conversation/123"));
        assertFalse(ProviderPolicy.isDshPath("/dsh"));
        assertFalse(ProviderPolicy.isDshPath("/dsh-other/"));
        assertFalse(ProviderPolicy.isDshPath("/api/v1/"));
        assertFalse(ProviderPolicy.isDshPath("/dsh/../pair"));
        assertFalse(ProviderPolicy.isDshPath("/dsh/%2e%2e/pair"));
        assertFalse(ProviderPolicy.isDshPath("/dsh/%2Fpair"));
        assertFalse(ProviderPolicy.isDshPath(null));
    }
}
