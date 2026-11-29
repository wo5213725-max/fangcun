package com.mioda.fangcun;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;

import androidx.core.content.FileProvider;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/** Opens original gateway documents through an installed Android document viewer. */
public final class DocumentOpenManager {
    public static final String STATUS_OPENED = "opened";
    public static final String STATUS_NO_VIEWER = "no_viewer";
    public static final String STATUS_ERROR = "error";

    static final long MAX_DOCUMENT_BYTES = 100L * 1024L * 1024L;
    private static final long CACHE_MAX_AGE_MILLIS = 24L * 60L * 60L * 1000L;
    private static final int NETWORK_TIMEOUT_MILLIS = 30_000;
    private static final String CACHE_DIRECTORY = "document-previews";
    private static final String PROVIDER_SUFFIX = ".documentprovider";

    private final Activity activity;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean destroyed = new AtomicBoolean();
    private final ConcurrentHashMap<String, Callback> inFlightCallbacks = new ConcurrentHashMap<>();

    public interface Callback {
        void onResult(String status, String message);
    }

    public DocumentOpenManager(Activity activity) {
        if (activity == null) {
            throw new IllegalArgumentException("activity is required");
        }
        this.activity = activity;
    }

    /**
     * Fetches one source-bound original document to the app cache, then asks an installed app to
     * open it. This method must be called from the UI thread so its CookieManager snapshot belongs
     * to the authenticated WebView session.
     */
    public void open(String gatewayRoot, String absoluteGatewayUrl, String fileName,
                     String userAgent, Callback callback) {
        String safeName = sanitizeDocumentFileName(fileName);
        String mimeType = mimeTypeForFileName(safeName);
        if (!isAllowedGatewayDocumentUrl(gatewayRoot, absoluteGatewayUrl)) {
            deliver(callback, STATUS_ERROR, "此文档链接不受支持。");
            return;
        }
        if (mimeType == null) {
            deliver(callback, STATUS_ERROR, "此文件类型无法在本机预览。");
            return;
        }
        if (destroyed.get()) {
            return;
        }
        if (inFlightCallbacks.put(absoluteGatewayUrl, callback) != null) {
            return;
        }

        String cookie = CookieManager.getInstance().getCookie(absoluteGatewayUrl);
        executor.execute(() -> {
            boolean viewerLaunchPosted = false;
            try {
                cleanupExpiredCache();
                File preview = download(gatewayRoot, absoluteGatewayUrl, safeName, userAgent, cookie, mimeType);
                Callback latest = inFlightCallbacks.getOrDefault(absoluteGatewayUrl, callback);
                launchViewer(preview, mimeType, absoluteGatewayUrl, latest);
                viewerLaunchPosted = true;
            } catch (IOException | RuntimeException exception) {
                Callback latest = inFlightCallbacks.remove(absoluteGatewayUrl);
                deliver(latest != null ? latest : callback, STATUS_ERROR, documentErrorMessage(exception));
            } finally {
                if (!viewerLaunchPosted) {
                    inFlightCallbacks.remove(absoluteGatewayUrl);
                }
            }
        });
    }

    /** Cancels pending work and prevents callbacks into a destroyed Activity. */
    public void destroy() {
        if (destroyed.compareAndSet(false, true)) {
            executor.shutdownNow();
            inFlightCallbacks.clear();
        }
    }

    static boolean isAllowedGatewayDocumentUrl(String gatewayRoot, String candidate) {
        if (!MainActivity.isGatewayOrigin(gatewayRoot, candidate)) {
            return false;
        }
        try {
            URI uri = new URI(candidate);
            String path = uri.getRawPath();
            return !uri.isOpaque()
                    && uri.getRawUserInfo() == null
                    && uri.getRawFragment() == null
                    && hasOnlyAllowedPreviewQuery(uri.getRawQuery())
                    && isDocumentSourcePath(path);
        } catch (URISyntaxException | RuntimeException ignored) {
            return false;
        }
    }

    static boolean isDocumentSourcePath(String path) {
        if (path == null) {
            return false;
        }
        return path.matches("^/api/v1/artifacts/[^/]+/?$")
                || path.matches("^/api/v1/threads/[^/]+/media/[^/]+/?$");
    }

    static boolean hasOnlyAllowedPreviewQuery(String rawQuery) {
        if (rawQuery == null || rawQuery.isEmpty()) {
            return true;
        }
        boolean hasFilename = false;
        boolean hasDisposition = false;
        String[] fields = rawQuery.split("&", -1);
        for (String field : fields) {
            int separator = field.indexOf('=');
            if (separator <= 0) {
                return false;
            }
            String key = field.substring(0, separator);
            String value = field.substring(separator + 1);
            if ("filename".equals(key) && !hasFilename) {
                try {
                    if (mimeTypeForFileName(URLDecoder.decode(value, StandardCharsets.UTF_8.name())) == null) {
                        return false;
                    }
                } catch (IllegalArgumentException | IOException ignored) {
                    return false;
                }
                hasFilename = true;
            } else if ("disposition".equals(key) && !hasDisposition
                    && ("inline".equals(value) || "attachment".equals(value))) {
                hasDisposition = true;
            } else {
                return false;
            }
        }
        return true;
    }

    static String mimeTypeForFileName(String fileName) {
        if (!isSafeDocumentFileName(fileName)) {
            return null;
        }
        String lower = fileName.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".doc")) return "application/msword";
        if (lower.endsWith(".docx")) {
            return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        }
        if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
        if (lower.endsWith(".xlsx")) {
            return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        }
        if (lower.endsWith(".ppt")) return "application/vnd.ms-powerpoint";
        if (lower.endsWith(".pptx")) {
            return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
        }
        if (lower.endsWith(".odt")) return "application/vnd.oasis.opendocument.text";
        if (lower.endsWith(".ods")) return "application/vnd.oasis.opendocument.spreadsheet";
        if (lower.endsWith(".odp")) return "application/vnd.oasis.opendocument.presentation";
        if (lower.endsWith(".rtf")) return "text/rtf";
        if (lower.endsWith(".pdf")) return "application/pdf";
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        return null;
    }

    static boolean isSafeDocumentFileName(String fileName) {
        if (fileName == null || fileName.isBlank()
                || fileName.getBytes(StandardCharsets.UTF_8).length > 255) {
            return false;
        }
        return fileName.indexOf('/') < 0
                && fileName.indexOf('\\') < 0
                && fileName.indexOf('\u0000') < 0
                && !fileName.equals(".")
                && !fileName.equals("..");
    }

    static String sanitizeDocumentFileName(String rawName) {
        if (rawName == null) return "document";
        String candidate = rawName.trim();
        int lastSlash = Math.max(candidate.lastIndexOf('/'), candidate.lastIndexOf('\\'));
        if (lastSlash >= 0) {
            candidate = candidate.substring(lastSlash + 1);
        }
        StringBuilder clean = new StringBuilder(candidate.length());
        for (int index = 0; index < candidate.length(); index++) {
            char ch = candidate.charAt(index);
            if (ch < 32 || ch == 127 || "/\\:*?\"<>|".indexOf(ch) >= 0) {
                clean.append('_');
            } else {
                clean.append(ch);
            }
        }
        String normalized = clean.toString().trim();
        while (normalized.startsWith(".")) {
            normalized = normalized.substring(1).trim();
        }
        if (normalized.isEmpty() || ".".equals(normalized) || "..".equals(normalized)) {
            return "document";
        }
        if (normalized.getBytes(StandardCharsets.UTF_8).length > 200) {
            int dot = normalized.lastIndexOf('.');
            if (dot > 0) {
                String ext = normalized.substring(dot);
                int extBytes = ext.getBytes(StandardCharsets.UTF_8).length;
                if (extBytes <= 32 && extBytes < 200) {
                    String stem = MediaSaveManager.truncateUtf8(normalized.substring(0, dot), 200 - extBytes);
                    if (!stem.isEmpty()) {
                        return stem + ext;
                    }
                }
            }
            String truncated = MediaSaveManager.truncateUtf8(normalized, 200);
            return truncated.isEmpty() ? "document" : truncated;
        }
        return normalized;
    }

    private File download(String gatewayRoot, String absoluteGatewayUrl, String fileName,
                          String userAgent, String cookie, String mimeType) throws IOException {
        if (destroyed.get() || !isAllowedGatewayDocumentUrl(gatewayRoot, absoluteGatewayUrl)) {
            throw new IOException("文档预览已取消。");
        }
        File cacheRoot = cacheRoot();
        File requestDirectory = new File(cacheRoot, UUID.randomUUID().toString());
        if (!requestDirectory.mkdir()) {
            throw new IOException("无法创建临时文档预览。");
        }
        File destination = new File(requestDirectory, fileName);
        HttpURLConnection connection = (HttpURLConnection) new URL(absoluteGatewayUrl).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(NETWORK_TIMEOUT_MILLIS);
        connection.setReadTimeout(NETWORK_TIMEOUT_MILLIS);
        connection.setRequestMethod("GET");
        connection.setUseCaches(false);
        if (cookie != null && !cookie.isEmpty()) {
            connection.setRequestProperty("Cookie", cookie);
        }
        if (userAgent != null && !userAgent.isEmpty()) {
            connection.setRequestProperty("User-Agent", userAgent);
        }

        try {
            int code = connection.getResponseCode();
            if (code >= 300 && code < 400) {
                throw new IOException("文档预览不能跟随重定向。");
            }
            if (code < 200 || code >= 300) {
                throw new IOException("网关未能提供此文档。");
            }
            long maxBytes = MAX_DOCUMENT_BYTES;
            long contentLength = connection.getContentLengthLong();
            if (contentLength > maxBytes) {
                throw new IOException("文档超过 100 MB，无法预览。");
            }
            copyBounded(connection.getInputStream(), destination, maxBytes);
            return destination;
        } catch (IOException exception) {
            deleteRecursively(requestDirectory);
            throw exception;
        } finally {
            connection.disconnect();
        }
    }

    private void copyBounded(InputStream source, File destination, long maxBytes) throws IOException {
        long total = 0;
        byte[] buffer = new byte[16 * 1024];
        try (InputStream input = new BufferedInputStream(source);
             FileOutputStream output = new FileOutputStream(destination)) {
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (destroyed.get()) {
                    throw new IOException("文档预览已取消。");
                }
                total += count;
                if (total > maxBytes) {
                    throw new IOException("文档超过 100 MB，无法预览。");
                }
                output.write(buffer, 0, count);
            }
        }
    }

    private void launchViewer(File document, String mimeType, String sourceUrl, Callback callback) {
        mainHandler.post(() -> {
            try {
                if (!canUseActivity()) {
                    return;
                }
                Uri uri = FileProvider.getUriForFile(activity,
                        activity.getPackageName() + PROVIDER_SUFFIX, document);
                Intent view = new Intent(Intent.ACTION_VIEW)
                        .setDataAndType(uri, mimeType);
                view.setClipData(ClipData.newRawUri("document", uri));
                view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                if ("text/html".equals(mimeType)) {
                    Intent browserLookup = new Intent(Intent.ACTION_VIEW,
                            Uri.parse("https://example.invalid"));
                    browserLookup.addCategory(Intent.CATEGORY_BROWSABLE);
                    ResolveInfo browser = activity.getPackageManager().resolveActivity(
                            browserLookup, PackageManager.MATCH_DEFAULT_ONLY);
                    if (browser != null && browser.activityInfo != null
                            && !"android".equals(browser.activityInfo.packageName)) {
                        view.setPackage(browser.activityInfo.packageName);
                        if (activity.getPackageManager().resolveActivity(view,
                                PackageManager.MATCH_DEFAULT_ONLY) == null) {
                            view.setPackage(null);
                        }
                    }
                }
                List<ResolveInfo> viewers = activity.getPackageManager().queryIntentActivities(
                        view, PackageManager.MATCH_DEFAULT_ONLY);
                if (viewers == null || viewers.isEmpty()) {
                    callback.onResult(STATUS_NO_VIEWER, "text/html".equals(mimeType)
                            ? "手机没有可打开 HTML 的浏览器。" : "没有已安装的应用可以打开此文档。");
                    return;
                }
                activity.startActivity(view);
                callback.onResult(STATUS_OPENED, "text/html".equals(mimeType)
                        ? "已交给手机浏览器打开。" : "已交给文档查看器打开。");
            } catch (ActivityNotFoundException exception) {
                callback.onResult(STATUS_NO_VIEWER, "没有已安装的应用可以打开此文档。");
            } catch (RuntimeException exception) {
                callback.onResult(STATUS_ERROR, "暂时无法打开此文档。");
            } finally {
                inFlightCallbacks.remove(sourceUrl);
            }
        });
    }

    private File cacheRoot() throws IOException {
        File root = new File(activity.getCacheDir(), CACHE_DIRECTORY);
        if (!root.exists() && !root.mkdirs()) {
            throw new IOException("无法创建临时文档预览。");
        }
        if (!root.isDirectory()) {
            throw new IOException("文档预览缓存不可用。");
        }
        return root;
    }

    private void cleanupExpiredCache() {
        try {
            File root = cacheRoot();
            long cutoff = System.currentTimeMillis() - CACHE_MAX_AGE_MILLIS;
            File[] entries = root.listFiles();
            if (entries == null) return;
            for (File entry : entries) {
                if (entry.lastModified() < cutoff) {
                    deleteRecursively(entry);
                }
            }
        } catch (IOException ignored) {
            // A cache cleanup failure must not prevent a new preview.
        }
    }

    private static void deleteRecursively(File target) {
        File[] children = target.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursively(child);
            }
        }
        target.delete();
    }

    private void deliver(Callback callback, String status, String message) {
        mainHandler.post(() -> {
            if (canUseActivity()) {
                callback.onResult(status, message);
            }
        });
    }

    private boolean canUseActivity() {
        return !destroyed.get() && !activity.isFinishing() && !activity.isDestroyed();
    }

    private static String documentErrorMessage(Exception exception) {
        String message = exception.getMessage();
        if ("此文档链接不受支持。".equals(message)
                || "文档预览已取消。".equals(message)
                || "无法创建临时文档预览。".equals(message)
                || "文档预览不能跟随重定向。".equals(message)
                || "网关未能提供此文档。".equals(message)
                || "文档超过 100 MB，无法预览。".equals(message)
                || "文档预览缓存不可用。".equals(message)) {
            return message;
        }
        return "暂时无法准备此文档预览。";
    }
}
