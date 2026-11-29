package com.mioda.fangcun;

import org.junit.Test;
import java.net.URLEncoder;
import static org.junit.Assert.*;

public class AntigravityUrlPolicyTest {
    private static final String URL = "https://antigravity.google.com/r/01234567-89ab-cdef-0123-456789abcdef-v2";
    private static String encode(String input) throws Exception { return URLEncoder.encode(input, "UTF-8"); }

    @Test public void acceptsOfficialRemoteAndAccountChooser() throws Exception {
        assertTrue(AntigravityUrlPolicy.isValid(URL));
        assertTrue(AntigravityUrlPolicy.isValid(URL.replace("google.com/", "google.com:443/")));
        assertTrue(AntigravityUrlPolicy.isValid("https://accounts.google.com/AccountChooser?Email=me%40example.com&continue=" + encode(URL)));
        assertTrue(AntigravityUrlPolicy.isValid("https://accounts.google.com/AccountChooser?continue=" + encode(URL)));
    }

    @Test public void rejectsUntrustedSchemesHostsAndMalformedTargets() throws Exception {
        for (String value : new String[] {
                null, "", " " + URL, URL + "?x=1", URL + "#fragment", URL.replace("https", "http"),
                URL.replace("google.com", "google.com.evil.example"), URL.replace("google.com", "google.com:444"), URL.replace("google.com", "google.com:"),
                URL.replace("antigravity.google.com", "me@antigravity.google.com"),
                URL.replace("01234567", "0123456A"), URL + "/", URL.replace("/r/", "/%72/"),
                "https://accounts.google.com/AccountChooser?continue=" + encode("https://evil.example/"),
                "https://accounts.google.com/AccountChooser?continue=" + encode(URL) + "&continue=" + encode(URL),
                "https://accounts.google.com/AccountChooser?continue=" + encode(URL) + "&%63ontinue=" + encode(URL),
                "https://accounts.google.com/AccountChooser?Email=a&Email=b&continue=" + encode(URL),
                "https://accounts.google.com/AccountChooser?continue=" + encode(URL) + "&next=https://evil.example",
                "https://accounts.google.com/AccountChooser?continue=" + encode(URL) + "#fragment",
                "https://accounts.google.com/AccountChooser?continue=" + encode(encode(URL)),
        }) assertFalse(String.valueOf(value), AntigravityUrlPolicy.isValid(value));
    }

    @Test public void manualChoiceSurvivesServerUpdatesAndCacheWorksOffline() {
        String updated = URL.replace("01234567", "01234568");
        assertEquals(URL, AntigravitySelection.choose(URL, true, updated));
        assertEquals(updated, AntigravitySelection.choose(URL, false, updated));
        assertEquals(URL, AntigravitySelection.choose(URL, false, null));
        assertEquals(updated, AntigravitySelection.choose("bad", true, updated));
        assertNull(AntigravitySelection.choose("bad", false, "bad"));
    }
}
