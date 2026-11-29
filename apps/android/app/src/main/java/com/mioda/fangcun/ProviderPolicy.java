package com.mioda.fangcun;

import java.util.Locale;

/** Main-frame DSH navigation stays inside the gateway's proxy namespace. */
final class ProviderPolicy {
    private ProviderPolicy() { }

    static String providerCommand(String uri) {
        if ("fangcun://provider/antigravity".equals(uri)) return "antigravity";
        if ("fangcun://provider/antigravity/settings".equals(uri)) return "antigravity-settings";
        if ("fangcun://provider/dsh".equals(uri)) return "dsh";
        if ("fangcun://provider/codex".equals(uri)) return "codex";
        return null;
    }

    static String dshExitRoute(String rawPath, boolean hasQuery, boolean hasFragment) {
        if (hasQuery || hasFragment) return null;
        if ("/threads".equals(rawPath)) return "tasks";
        if ("/settings".equals(rawPath)) return "settings";
        if ("/antigravity".equals(rawPath)) return "antigravity";
        return null;
    }

    static boolean isDshPairingRoute(String rawPath, String rawQuery, boolean hasFragment) {
        return "/pair".equals(rawPath) && "next=dsh".equals(rawQuery) && !hasFragment;
    }

    static boolean showDshPreviewNotice(boolean selected, boolean demoActive) {
        return selected && demoActive;
    }

    static boolean retryColdNetworkError(boolean recoverable, boolean hasLoadedPage) {
        return recoverable && !hasLoadedPage;
    }

    static boolean shouldRetryDsh(boolean foreground, boolean selected, boolean unavailable,
                                  boolean hasGateway) {
        return foreground && selected && unavailable && hasGateway;
    }

    static boolean isDshPath(String rawPath) {
        if (rawPath == null || !rawPath.startsWith("/dsh/")) return false;
        String lower = rawPath.toLowerCase(Locale.ROOT);
        if (lower.contains("%2f") || lower.contains("%5c") || lower.contains("%2e")
                || rawPath.indexOf('\\') >= 0) return false;
        for (String segment : rawPath.split("/", -1)) {
            if (".".equals(segment) || "..".equals(segment)) return false;
        }
        return true;
    }
}
