package com.mioda.fangcun;

/** Small, pure helpers for the two origins the Android shell can use. */
final class GatewayConfiguration {
    static final String MODE_AUTO = "auto";
    static final String MODE_LAN = "lan";
    static final String MODE_PUBLIC = "public";

    private GatewayConfiguration() {
    }

    static Values migrate(String lanUrl, String publicUrl, String mode, String legacyUrl) {
        String lan = isValidLan(lanUrl) ? MainActivity.canonicalGatewayUrl(lanUrl) : null;
        String publicOrigin = isValidPublic(publicUrl)
                ? MainActivity.canonicalGatewayUrl(publicUrl) : null;
        if (lan == null && isValidLan(legacyUrl)) lan = MainActivity.canonicalGatewayUrl(legacyUrl);
        if (publicOrigin == null && isValidPublic(legacyUrl)) {
            publicOrigin = MainActivity.canonicalGatewayUrl(legacyUrl);
        }
        return new Values(lan, publicOrigin, isValidMode(mode) ? mode : MODE_AUTO);
    }

    static boolean isValidLan(String value) {
        return MainActivity.isValidLanGatewayUrl(value);
    }

    static boolean isValidPublic(String value) {
        return MainActivity.isValidPublicGatewayUrl(value);
    }

    static boolean isValidMode(String mode) {
        return MODE_AUTO.equals(mode) || MODE_LAN.equals(mode) || MODE_PUBLIC.equals(mode);
    }

    static boolean hasEndpointForMode(Values values, String mode) {
        if (MODE_LAN.equals(mode)) return values.lanUrl != null;
        if (MODE_PUBLIC.equals(mode)) return values.publicUrl != null;
        return values.lanUrl != null || values.publicUrl != null;
    }

    static String preferred(Values values, boolean validatedWifi) {
        if (MODE_LAN.equals(values.mode)) return values.lanUrl;
        if (MODE_PUBLIC.equals(values.mode)) return values.publicUrl;
        if (validatedWifi && values.lanUrl != null) return values.lanUrl;
        return values.publicUrl != null ? values.publicUrl : values.lanUrl;
    }

    static String alternate(Values values, String attempted) {
        // Manual modes are strict. Only Auto may fail over to the other
        // transport; otherwise a user who explicitly chose LAN or public
        // could be moved onto a network they deliberately avoided.
        if (!MODE_AUTO.equals(values.mode)) return null;
        if (attempted == null) return null;
        if (attempted.equals(values.lanUrl)) return values.publicUrl;
        if (attempted.equals(values.publicUrl)) return values.lanUrl;
        return null;
    }

    static String[] monitorOrder(Values values, boolean validatedWifi) {
        String preferred = preferred(values, validatedWifi);
        String alternate = alternate(values, preferred);
        return alternate == null ? new String[]{preferred} : new String[]{preferred, alternate};
    }

    static final class Values {
        final String lanUrl;
        final String publicUrl;
        final String mode;

        Values(String lanUrl, String publicUrl, String mode) {
            this.lanUrl = canonicalRoot(lanUrl, true);
            this.publicUrl = canonicalRoot(publicUrl, false);
            this.mode = mode;
        }

        boolean sameAs(Values other) {
            return other != null && same(lanUrl, other.lanUrl)
                    && same(publicUrl, other.publicUrl) && same(mode, other.mode);
        }

        private static boolean same(String first, String second) {
            return first == null ? second == null : first.equals(second);
        }

        private static String canonicalRoot(String value, boolean lan) {
            boolean valid = lan ? isValidLan(value) : isValidPublic(value);
            if (!valid) return null;
            return value.endsWith("/") ? value : value + "/";
        }
    }
}
