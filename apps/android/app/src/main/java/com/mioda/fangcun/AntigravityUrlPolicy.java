package com.mioda.fangcun;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

/** Only the official remote entry and its Google account chooser are accepted. */
final class AntigravityUrlPolicy {
    private static final Pattern REMOTE_PATH = Pattern.compile("^/r/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-v2$");
    private AntigravityUrlPolicy() { }

    static boolean isValid(String value) {
        if (value == null || value.length() > 4096 || !value.equals(value.trim())) return false;
        try {
            URI uri = new URI(value);
            if (!secureAuthority(uri) || uri.getRawFragment() != null) return false;
            if ("antigravity.google.com".equalsIgnoreCase(uri.getHost())) return isRemote(uri);
            if (!"accounts.google.com".equalsIgnoreCase(uri.getHost())
                    || !"/AccountChooser".equals(uri.getRawPath()) || uri.getRawQuery() == null) return false;
            String continued = null;
            boolean emailSeen = false;
            for (String part : uri.getRawQuery().split("&", -1)) {
                int equals = part.indexOf('=');
                if (equals <= 0) return false;
                String key = URLDecoder.decode(part.substring(0, equals), StandardCharsets.UTF_8.name());
                String item = URLDecoder.decode(part.substring(equals + 1), StandardCharsets.UTF_8.name());
                if ("continue".equals(key)) {
                    if (continued != null || item.isEmpty()) return false;
                    continued = item;
                } else if ("Email".equals(key)) {
                    if (emailSeen || item.isEmpty()) return false;
                    emailSeen = true;
                } else return false;
            }
            if (continued == null) return false;
            URI target = new URI(continued);
            return secureAuthority(target) && isRemote(target);
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean secureAuthority(URI uri) {
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null
                || uri.getRawUserInfo() != null || (uri.getPort() != -1 && uri.getPort() != 443)) return false;
        String authority = uri.getRawAuthority();
        return authority != null && (authority.equalsIgnoreCase(uri.getHost())
                || authority.equalsIgnoreCase(uri.getHost() + ":443"));
    }

    private static boolean isRemote(URI uri) {
        return "antigravity.google.com".equalsIgnoreCase(uri.getHost())
                && uri.getRawQuery() == null && uri.getRawFragment() == null
                && REMOTE_PATH.matcher(uri.getRawPath() == null ? "" : uri.getRawPath()).matches();
    }
}
