package com.mioda.fangcun;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.widget.Toast;

import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/** Downloads a signed Relay APK, verifies its published digest, then opens Android's installer. */
final class AppUpdateManager {
    private static final String APK_MIME = "application/vnd.android.package-archive";
    private static final Pattern SHA256 = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Pattern APK_PATH = Pattern.compile("^/downloads/[A-Za-z0-9._-]+\\.apk$");

    private final Activity activity;
    private final DownloadManager downloads;
    private final ExecutorService verifier = Executors.newSingleThreadExecutor();
    private final BroadcastReceiver receiver;
    private long pendingDownloadId = -1;
    private String pendingSha256;
    private Uri verifiedDownload;
    private boolean registered;

    AppUpdateManager(Activity activity) {
        this.activity = activity;
        downloads = (DownloadManager) activity.getSystemService(Context.DOWNLOAD_SERVICE);
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (!DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(intent.getAction())) return;
                long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
                if (id == pendingDownloadId) verifyDownloadedApk(id, pendingSha256);
            }
        };
    }

    @android.annotation.SuppressLint("UnspecifiedRegisterReceiverFlag")
    void start() {
        if (registered) return;
        IntentFilter filter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            activity.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            activity.registerReceiver(receiver, filter);
        }
        registered = true;
    }

    void downloadAndInstall(String gatewayRoot, String apkUrl, String expectedSha256,
                            String userAgent) {
        if (downloads == null || !isAllowedUpdate(gatewayRoot, apkUrl, expectedSha256)) {
            Toast.makeText(activity, R.string.update_invalid, Toast.LENGTH_LONG).show();
            return;
        }
        Uri uri = Uri.parse(apkUrl);
        String filename = uri.getLastPathSegment();
        try {
            DownloadManager.Request request = new DownloadManager.Request(uri)
                    .setTitle(filename)
                    .setDescription(activity.getString(R.string.update_downloading))
                    .setMimeType(APK_MIME)
                    .setAllowedOverMetered(true)
                    .setAllowedOverRoaming(false)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS, filename);
            String cookie = CookieManager.getInstance().getCookie(apkUrl);
            if (cookie != null && !cookie.isEmpty()) request.addRequestHeader("Cookie", cookie);
            if (userAgent != null && !userAgent.isEmpty()) request.addRequestHeader("User-Agent", userAgent);
            pendingSha256 = expectedSha256.toLowerCase(Locale.ROOT);
            pendingDownloadId = downloads.enqueue(request);
            verifiedDownload = null;
            Toast.makeText(activity, R.string.update_download_started, Toast.LENGTH_LONG).show();
        } catch (RuntimeException exception) {
            pendingDownloadId = -1;
            pendingSha256 = null;
            Toast.makeText(activity, R.string.update_download_failed, Toast.LENGTH_LONG).show();
        }
    }

    void resumeInstallIfReady() {
        if (verifiedDownload != null && canInstallPackages()) openInstaller(verifiedDownload);
    }

    void destroy() {
        if (registered) {
            try {
                activity.unregisterReceiver(receiver);
            } catch (IllegalArgumentException ignored) {
                // Activity teardown may race receiver teardown.
            }
            registered = false;
        }
        verifier.shutdownNow();
    }

    private void verifyDownloadedApk(long downloadId, String expectedSha256) {
        pendingDownloadId = -1;
        pendingSha256 = null;
        Uri uri = downloads.getUriForDownloadedFile(downloadId);
        if (uri == null || expectedSha256 == null) {
            Toast.makeText(activity, R.string.update_download_failed, Toast.LENGTH_LONG).show();
            return;
        }
        verifier.execute(() -> {
            boolean valid = false;
            try (InputStream input = activity.getContentResolver().openInputStream(uri)) {
                if (input != null) {
                    MessageDigest digest = MessageDigest.getInstance("SHA-256");
                    byte[] buffer = new byte[32 * 1024];
                    int read;
                    while ((read = input.read(buffer)) >= 0) {
                        if (read > 0) digest.update(buffer, 0, read);
                    }
                    valid = expectedSha256.equals(toHex(digest.digest()));
                }
            } catch (Exception ignored) {
                valid = false;
            }
            boolean verified = valid;
            activity.runOnUiThread(() -> {
                if (!verified) {
                    Toast.makeText(activity, R.string.update_hash_failed, Toast.LENGTH_LONG).show();
                    return;
                }
                verifiedDownload = uri;
                if (canInstallPackages()) {
                    openInstaller(uri);
                } else {
                    requestInstallPermission();
                }
            });
        });
    }

    private boolean canInstallPackages() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || activity.getPackageManager().canRequestPackageInstalls();
    }

    private void requestInstallPermission() {
        Toast.makeText(activity, R.string.update_install_permission, Toast.LENGTH_LONG).show();
        try {
            activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName())));
        } catch (ActivityNotFoundException exception) {
            Toast.makeText(activity, R.string.update_install_failed, Toast.LENGTH_LONG).show();
        }
    }

    private void openInstaller(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri)
                    .setDataAndType(uri, APK_MIME)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(intent);
            verifiedDownload = null;
        } catch (ActivityNotFoundException | SecurityException exception) {
            Toast.makeText(activity, R.string.update_install_failed, Toast.LENGTH_LONG).show();
        }
    }

    static boolean isAllowedUpdate(String gatewayRoot, String apkUrl, String expectedSha256) {
        if (gatewayRoot == null || apkUrl == null || expectedSha256 == null
                || !SHA256.matcher(expectedSha256).matches()) return false;
        try {
            URI apk = new URI(apkUrl);
            return APK_PATH.matcher(apk.getRawPath() == null ? "" : apk.getRawPath()).matches()
                    && apk.getRawQuery() == null
                    && apk.getRawFragment() == null
                    && apk.getRawUserInfo() == null
                    && MainActivity.isGatewayOrigin(gatewayRoot, apkUrl);
        } catch (URISyntaxException | RuntimeException ignored) {
            return false;
        }
    }

    private static String toHex(byte[] value) {
        StringBuilder result = new StringBuilder(value.length * 2);
        for (byte item : value) result.append(String.format(Locale.ROOT, "%02x", item & 0xff));
        return result.toString();
    }
}
