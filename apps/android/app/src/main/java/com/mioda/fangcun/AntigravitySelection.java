package com.mioda.fangcun;

/** A manually saved URL remains the user's choice when Gateway configuration changes. */
final class AntigravitySelection {
    private AntigravitySelection() { }
    static String choose(String local, boolean manual, String remote) {
        if (manual && AntigravityUrlPolicy.isValid(local)) return local;
        if (AntigravityUrlPolicy.isValid(remote)) return remote;
        return AntigravityUrlPolicy.isValid(local) ? local : null;
    }
}
