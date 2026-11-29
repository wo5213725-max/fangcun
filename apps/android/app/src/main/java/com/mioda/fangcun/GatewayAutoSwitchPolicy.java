package com.mioda.fangcun;

/** Pure decision rules for automatic (never manual) gateway changes. */
final class GatewayAutoSwitchPolicy {
    private GatewayAutoSwitchPolicy() {
    }

    /** Returns a different preferred endpoint only when Auto mode needs a change. */
    static String target(GatewayConfiguration.Values values, String currentGateway,
                         boolean validatedWifi) {
        if (values == null || !GatewayConfiguration.MODE_AUTO.equals(values.mode)) {
            return null;
        }
        String preferred = GatewayConfiguration.preferred(values, validatedWifi);
        return preferred != null && !MainActivity.isGatewayOrigin(preferred, currentGateway)
                ? preferred : null;
    }

    static boolean acceptsHealthResult(String target, int responseCode) {
        return target != null && responseCode == 200;
    }
}
