package com.mioda.fangcun;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.webkit.CookieManager;
import android.widget.Toast;

import androidx.annotation.RequiresApi;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Saves original gateway files into public device media and download folders. */
public final class MediaSaveManager {
    public static final String STATUS_SAVED = "saved";
    public static final String STATUS_ERROR = "error";

    static final String SUBFOLDER = "Fangcun";
    static final String DIR_DCIM = "DCIM";
    static final String DIR_MUSIC = "Music";
    static final String DIR_DOWNLOAD = "Download";
    static final long MAX_SAVE_BYTES = 2L * 1024L * 1024L * 1024L;

    private static final int CONNECT_TIMEOUT_MILLIS = 30_000;
    private static final int READ_TIMEOUT_MILLIS = 120_000;
    private static final int MAX_SAVED_ITEMS = 64;
    private static final String DOWNLOAD_NOTIFICATION_CHANNEL = "fangcun_file_downloads";

    private static final Pattern DISPOSITION_UTF8 = Pattern.compile(
            "filename\\*\\s*=\\s*UTF-8''([^;\\s]+)", Pattern.CASE_INSENSITIVE);
    private static final Pattern DISPOSITION_PLAIN = Pattern.compile(
            "filename\\s*=\\s*(?:\"([^\"]+)\"|([^;\\s]+))", Pattern.CASE_INSENSITIVE);

    private static final Map<String, String> MIME_BY_EXTENSION = createMimeMap();

    public enum Category {
        IMAGE(DIR_DCIM, "手机相册"),
        VIDEO(DIR_DCIM, "手机相册"),
        AUDIO(DIR_MUSIC, "手机音乐文件夹"),
        DOWNLOAD(DIR_DOWNLOAD, "手机下载文件夹");

        final String topDirectory;
        final String locationLabel;

        Category(String topDirectory, String locationLabel) {
            this.topDirectory = topDirectory;
            this.locationLabel = locationLabel;
        }
    }

    public static final class TargetSpec {
        final String fileName;
        final String mimeType;
        final Category category;

        TargetSpec(String fileName, String mimeType, Category category) {
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.category = category;
        }

        String relativeDirectory() {
            return category.topDirectory + "/" + SUBFOLDER;
        }
    }

    private static final class SavedItem {
        final Uri uri;
        final String mimeType;
        final String displayPath;
        final String locationLabel;

        SavedItem(Uri uri, String mimeType, String displayPath, String locationLabel) {
            this.uri = uri;
            this.mimeType = mimeType;
            this.displayPath = displayPath;
            this.locationLabel = locationLabel;
        }
    }

    public interface Callback {
        void onResult(String status, String message, String displayPath,
                      String locationLabel, String downloadId);
    }

    private final Activity activity;
    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean destroyed = new AtomicBoolean();
    private final Set<String> inFlightUrls = Collections.synchronizedSet(new HashSet<>());
    private final Map<String, SavedItem> savedItems = Collections.synchronizedMap(
            new LinkedHashMap<String, SavedItem>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, SavedItem> eldest) {
                    return size() > MAX_SAVED_ITEMS;
                }
            });

    public MediaSaveManager(Activity activity) {
        if (activity == null) {
            throw new IllegalArgumentException("activity is required");
        }
        this.activity = activity;
    }

    public void createNotificationChannel() {
        NotificationManager manager = activity.getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                DOWNLOAD_NOTIFICATION_CHANNEL,
                activity.getString(R.string.notification_channel_downloads),
                NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription(activity.getString(R.string.notification_channel_downloads_description));
        manager.createNotificationChannel(channel);
    }

    /**
     * Downloads a gateway-owned file to public storage (`DCIM/Fangcun`, `Music/Fangcun`,
     * or `Download/Fangcun`). Must be invoked on the UI thread so CookieManager reads the active
     * authenticated session.
     */
    public void save(String gatewayRoot, String absoluteGatewayUrl, String suggestedFileName,
                     String hintedMimeType, String userAgent, boolean showToast, Callback callback) {
        if (!isAllowedGatewaySaveUrl(gatewayRoot, absoluteGatewayUrl)) {
            deliver(callback, STATUS_ERROR, "此下载链接不受支持。", "", "", "");
            return;
        }
        if (destroyed.get()) {
            return;
        }
        if (!inFlightUrls.add(absoluteGatewayUrl)) {
            if (showToast) {
                Toast.makeText(activity, "此文件正在保存，请稍候。", Toast.LENGTH_SHORT).show();
            }
            deliver(callback, STATUS_ERROR, "此文件正在保存，请稍候。", "", "", "");
            return;
        }
        if (showToast) {
            Toast.makeText(activity, R.string.file_download_started, Toast.LENGTH_SHORT).show();
        }
        String cookie = CookieManager.getInstance().getCookie(absoluteGatewayUrl);
        executor.execute(() -> {
            try {
                SavedItem saved = downloadAndStore(
                        gatewayRoot, absoluteGatewayUrl, suggestedFileName,
                        hintedMimeType, userAgent, cookie);
                String downloadId = UUID.randomUUID().toString();
                savedItems.put(downloadId, saved);
                String message = "已保存到" + saved.locationLabel + "：" + saved.displayPath;
                postSaveUiEffects(saved, message, showToast);
                deliver(callback, STATUS_SAVED, message, saved.displayPath,
                        saved.locationLabel, downloadId);
            } catch (IOException | RuntimeException exception) {
                String message = saveErrorMessage(exception);
                if (showToast) {
                    mainHandler.post(() -> {
                        if (canUseActivity()) {
                            Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
                        }
                    });
                }
                deliver(callback, STATUS_ERROR, message, "", "", "");
            } finally {
                inFlightUrls.remove(absoluteGatewayUrl);
            }
        });
    }

    public boolean openSaved(String downloadId) {
        if (downloadId == null || downloadId.isEmpty()) return false;
        SavedItem item = savedItems.get(downloadId);
        if (item == null || item.uri == null || !canUseActivity()) return false;
        return launchSavedViewer(item);
    }

    public void destroy() {
        if (destroyed.compareAndSet(false, true)) {
            executor.shutdownNow();
            inFlightUrls.clear();
            savedItems.clear();
        }
    }

    private SavedItem downloadAndStore(String gatewayRoot, String absoluteGatewayUrl,
                                       String suggestedFileName, String hintedMimeType,
                                       String userAgent, String cookie) throws IOException {
        if (destroyed.get() || !isAllowedGatewaySaveUrl(gatewayRoot, absoluteGatewayUrl)) {
            throw new IOException("文件保存已取消。");
        }
        HttpURLConnection connection = (HttpURLConnection) new URL(absoluteGatewayUrl).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(CONNECT_TIMEOUT_MILLIS);
        connection.setReadTimeout(READ_TIMEOUT_MILLIS);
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
                throw new IOException("文件下载不能跟随重定向。");
            }
            if (code < 200 || code >= 300) {
                throw new IOException("网关未能提供此文件（HTTP " + code + "）。");
            }
            long contentLength = connection.getContentLengthLong();
            if (contentLength > MAX_SAVE_BYTES) {
                throw new IOException("文件超过 2 GB，无法直接保存到手机。");
            }

            String headerName = extractDispositionFileName(connection.getHeaderField("Content-Disposition"));
            String effectiveName = chooseBestFileName(suggestedFileName, headerName);
            String responseMime = stripMimeParameters(connection.getContentType());
            String effectiveMime = responseMime != null && !"application/octet-stream".equals(responseMime)
                    ? responseMime
                    : stripMimeParameters(hintedMimeType);
            TargetSpec target = resolveTarget(effectiveName, effectiveMime);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                return saveViaMediaStore(connection.getInputStream(), target);
            }
            return saveViaLegacyPublicDir(connection.getInputStream(), target);
        } finally {
            connection.disconnect();
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private SavedItem saveViaMediaStore(InputStream input, TargetSpec primaryTarget) throws IOException {
        ContentResolver resolver = activity.getContentResolver();
        TargetSpec activeTarget = primaryTarget;
        Uri itemUri = insertMediaStoreEntry(resolver, activeTarget);
        OutputStream output = null;

        if (itemUri == null || (output = openMediaStoreOutput(resolver, itemUri)) == null) {
            if (itemUri != null) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (RuntimeException ignored) {
                    // Best-effort cleanup for a rejected row.
                }
            }
            if (activeTarget.category == Category.DOWNLOAD) {
                throw new IOException("手机系统拒绝写入公开下载文件夹。");
            }
            activeTarget = new TargetSpec(primaryTarget.fileName, primaryTarget.mimeType, Category.DOWNLOAD);
            itemUri = insertMediaStoreEntry(resolver, activeTarget);
            if (itemUri == null) {
                throw new IOException("无法在手机下载文件夹创建文件。");
            }
            output = openMediaStoreOutput(resolver, itemUri);
            if (output == null) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (RuntimeException ignored) {
                    // Best-effort cleanup.
                }
                throw new IOException("无法打开手机下载文件进行写入。");
            }
        }

        boolean completed = false;
        try (InputStream buffered = new BufferedInputStream(input);
             OutputStream stream = output) {
            copyBounded(buffered, stream);
            stream.flush();
            ContentValues finalizeValues = new ContentValues();
            finalizeValues.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(itemUri, finalizeValues, null, null);
            completed = true;
            String displayPath = querySavedDisplayPath(resolver, itemUri, activeTarget);
            return new SavedItem(itemUri, activeTarget.mimeType, displayPath, activeTarget.category.locationLabel);
        } finally {
            if (!completed) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (RuntimeException ignored) {
                    // Remove partial media entries on write errors.
                }
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private Uri insertMediaStoreEntry(ContentResolver resolver, TargetSpec target) {
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, target.fileName);
        values.put(MediaStore.MediaColumns.MIME_TYPE, target.mimeType);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, target.relativeDirectory());
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri collection = collectionUriForCategory(target.category);
        try {
            return resolver.insert(collection, values);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private OutputStream openMediaStoreOutput(ContentResolver resolver, Uri uri) {
        try {
            return resolver.openOutputStream(uri, "w");
        } catch (IOException | RuntimeException ignored) {
            return null;
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private static Uri collectionUriForCategory(Category category) {
        switch (category) {
            case IMAGE:
                return MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            case VIDEO:
                return MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            case AUDIO:
                return MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            case DOWNLOAD:
            default:
                return MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private static String querySavedDisplayPath(ContentResolver resolver, Uri itemUri, TargetSpec fallback) {
        String[] projection = {
                MediaStore.MediaColumns.DISPLAY_NAME,
                MediaStore.MediaColumns.RELATIVE_PATH
        };
        try (Cursor cursor = resolver.query(itemUri, projection, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIndex = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME);
                int relIndex = cursor.getColumnIndex(MediaStore.MediaColumns.RELATIVE_PATH);
                String name = nameIndex >= 0 ? cursor.getString(nameIndex) : null;
                String rel = relIndex >= 0 ? cursor.getString(relIndex) : null;
                String cleanRel = rel == null || rel.isBlank()
                        ? fallback.relativeDirectory()
                        : rel.replaceAll("[/\\\\]+$", "");
                String cleanName = name == null || name.isBlank() ? fallback.fileName : name;
                return cleanRel + "/" + cleanName;
            }
        } catch (RuntimeException ignored) {
            // Fall back to requested target path when cursor metadata cannot be read.
        }
        return fallback.relativeDirectory() + "/" + fallback.fileName;
    }

    @SuppressWarnings("deprecation")
    private SavedItem saveViaLegacyPublicDir(InputStream input, TargetSpec target) throws IOException {
        if (activity.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
            throw new IOException("Android 9 及以下系统保存文件需要存储权限，请在系统设置中开启后重试。");
        }
        File topDir = Environment.getExternalStoragePublicDirectory(legacyDirectoryType(target.category));
        File folder = new File(topDir, SUBFOLDER);
        if (!folder.exists() && !folder.mkdirs()) {
            throw new IOException("无法创建手机公开文件夹：" + target.relativeDirectory());
        }
        File destination = uniqueLegacyFile(folder, target.fileName);
        boolean completed = false;
        try (InputStream buffered = new BufferedInputStream(input);
             FileOutputStream output = new FileOutputStream(destination)) {
            copyBounded(buffered, output);
            output.flush();
            completed = true;
        } finally {
            if (!completed && destination.exists()) {
                //noinspection ResultOfMethodCallIgnored
                destination.delete();
            }
        }

        Uri scanned = scanLegacyMedia(destination.getAbsolutePath(), target.mimeType);
        String displayPath = target.relativeDirectory() + "/" + destination.getName();
        return new SavedItem(scanned, target.mimeType, displayPath, target.category.locationLabel);
    }

    private Uri scanLegacyMedia(String filePath, String mimeType) {
        AtomicReference<Uri> result = new AtomicReference<>();
        CountDownLatch latch = new CountDownLatch(1);
        MediaScannerConnection.scanFile(
                activity.getApplicationContext(),
                new String[]{filePath},
                new String[]{mimeType},
                (path, uri) -> {
                    result.set(uri);
                    latch.countDown();
                });
        try {
            latch.await(2, TimeUnit.SECONDS);
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
        }
        return result.get();
    }

    private static String legacyDirectoryType(Category category) {
        switch (category) {
            case IMAGE:
            case VIDEO:
                return Environment.DIRECTORY_DCIM;
            case AUDIO:
                return Environment.DIRECTORY_MUSIC;
            case DOWNLOAD:
            default:
                return Environment.DIRECTORY_DOWNLOADS;
        }
    }

    private static File uniqueLegacyFile(File folder, String fileName) {
        File candidate = new File(folder, fileName);
        if (!candidate.exists()) return candidate;
        int dot = fileName.lastIndexOf('.');
        String stem = dot > 0 ? fileName.substring(0, dot) : fileName;
        String ext = dot > 0 ? fileName.substring(dot) : "";
        for (int index = 1; index < 1000; index++) {
            File next = new File(folder, stem + " (" + index + ")" + ext);
            if (!next.exists()) return next;
        }
        return new File(folder, stem + "-" + System.currentTimeMillis() + ext);
    }

    private void copyBounded(InputStream input, OutputStream output) throws IOException {
        long total = 0;
        byte[] buffer = new byte[32 * 1024];
        int count;
        while ((count = input.read(buffer)) != -1) {
            if (destroyed.get()) {
                throw new IOException("文件保存已取消。");
            }
            total += count;
            if (total > MAX_SAVE_BYTES) {
                throw new IOException("文件超过 2 GB，无法保存。");
            }
            output.write(buffer, 0, count);
        }
    }

    private void postSaveUiEffects(SavedItem saved, String message, boolean showToast) {
        mainHandler.post(() -> {
            if (!canUseActivity()) return;
            if (showToast) {
                Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
            }
            showSavedNotification(saved, message);
        });
    }

    private void showSavedNotification(SavedItem saved, String message) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        NotificationManager manager = activity.getSystemService(NotificationManager.class);
        if (manager == null) return;
        Intent tapIntent = saved.uri != null
                ? new Intent(Intent.ACTION_VIEW)
                        .setDataAndType(saved.uri, saved.mimeType)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK)
                : null;
        if (tapIntent == null || activity.getPackageManager()
                .queryIntentActivities(tapIntent, PackageManager.MATCH_DEFAULT_ONLY).isEmpty()) {
            tapIntent = new Intent(activity, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        }
        int requestCode = nextNotificationId();
        PendingIntent contentIntent = PendingIntent.getActivity(
                activity,
                requestCode,
                tapIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(activity, DOWNLOAD_NOTIFICATION_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("原文件已保存")
                .setContentText(saved.displayPath)
                .setStyle(new Notification.BigTextStyle().bigText(message))
                .setAutoCancel(true)
                .setContentIntent(contentIntent)
                .build();
        manager.notify(requestCode, notification);
    }

    private static final java.util.concurrent.atomic.AtomicInteger NEXT_NOTIFICATION_ID =
            new java.util.concurrent.atomic.AtomicInteger(9000);

    private static int nextNotificationId() {
        int next = NEXT_NOTIFICATION_ID.incrementAndGet();
        if (next <= 0) {
            NEXT_NOTIFICATION_ID.compareAndSet(next, 9000);
            return 9000;
        }
        return next;
    }

    private boolean launchSavedViewer(SavedItem item) {
        try {
            Intent view = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(item.uri, item.mimeType)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(view);
            return true;
        } catch (ActivityNotFoundException | SecurityException exception) {
            Toast.makeText(activity, "文件已保存至 " + item.displayPath + "，请用手机相册或文件管理查看。", Toast.LENGTH_LONG).show();
            return false;
        }
    }

    private void deliver(Callback callback, String status, String message, String displayPath,
                         String locationLabel, String downloadId) {
        if (callback == null) return;
        mainHandler.post(() -> {
            if (!canUseActivity()) return;
            callback.onResult(status, message, displayPath, locationLabel, downloadId);
        });
    }

    private boolean canUseActivity() {
        return !destroyed.get() && !activity.isFinishing() && !activity.isDestroyed();
    }

    static boolean isAllowedGatewaySaveUrl(String gatewayRoot, String candidate) {
        if (!MainActivity.isGatewayOrigin(gatewayRoot, candidate)) {
            return false;
        }
        try {
            URI uri = new URI(candidate);
            return !uri.isOpaque()
                    && uri.getRawUserInfo() == null
                    && uri.getRawFragment() == null
                    && MainActivity.isGatewayDownloadPath(uri.getRawPath());
        } catch (URISyntaxException | RuntimeException ignored) {
            return false;
        }
    }

    static String sanitizeFileName(String rawName) {
        if (rawName == null) return "relay-file";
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
            return "relay-file";
        }
        if (normalized.getBytes(StandardCharsets.UTF_8).length > 200) {
            int dot = normalized.lastIndexOf('.');
            if (dot > 0) {
                String ext = normalized.substring(dot);
                int extBytes = ext.getBytes(StandardCharsets.UTF_8).length;
                if (extBytes <= 32 && extBytes < 200) {
                    String stem = truncateUtf8(normalized.substring(0, dot), 200 - extBytes);
                    if (!stem.isEmpty()) {
                        return stem + ext;
                    }
                }
            }
            String truncated = truncateUtf8(normalized, 200);
            return truncated.isEmpty() ? "relay-file" : truncated;
        }
        return normalized;
    }

    static String truncateUtf8(String input, int maxBytes) {
        if (input == null || maxBytes <= 0) {
            return "";
        }
        int byteCount = 0;
        int endIndex = 0;
        while (endIndex < input.length()) {
            int codePoint = input.codePointAt(endIndex);
            int charCount = Character.charCount(codePoint);
            int utf8Bytes = codePoint <= 0x7F ? 1 : (codePoint <= 0x7FF ? 2 : (codePoint <= 0xFFFF ? 3 : 4));
            if (byteCount + utf8Bytes > maxBytes) {
                break;
            }
            byteCount += utf8Bytes;
            endIndex += charCount;
        }
        return input.substring(0, endIndex);
    }

    static String chooseBestFileName(String suggested, String headerFileName) {
        String cleanSuggested = sanitizeFileName(suggested);
        String cleanHeader = headerFileName == null ? null : sanitizeFileName(headerFileName);
        if (cleanHeader != null && !"relay-file".equals(cleanHeader)) {
            if ("relay-file".equals(cleanSuggested) || extensionOf(cleanSuggested).isEmpty()) {
                return cleanHeader;
            }
        }
        return cleanSuggested;
    }

    static String extractDispositionFileName(String contentDisposition) {
        if (contentDisposition == null || contentDisposition.isEmpty()) return null;
        Matcher utf8 = DISPOSITION_UTF8.matcher(contentDisposition);
        if (utf8.find()) {
            try {
                return URLDecoder.decode(utf8.group(1), StandardCharsets.UTF_8.name());
            } catch (IllegalArgumentException | java.io.UnsupportedEncodingException ignored) {
                // Fall through to plain filename.
            }
        }
        Matcher plain = DISPOSITION_PLAIN.matcher(contentDisposition);
        if (plain.find()) {
            return plain.group(1) != null ? plain.group(1) : plain.group(2);
        }
        return null;
    }

    static TargetSpec resolveTarget(String rawFileName, String responseMimeType) {
        String fileName = sanitizeFileName(rawFileName);
        String ext = extensionOf(fileName);
        String cleanResponseMime = stripMimeParameters(responseMimeType);

        if (ext.isEmpty() && cleanResponseMime != null) {
            String guessedExt = extensionForMime(cleanResponseMime);
            if (guessedExt != null) {
                fileName = fileName + guessedExt;
                ext = guessedExt.substring(1);
            }
        }

        String mimeType = MIME_BY_EXTENSION.get(ext);
        if (mimeType == null) {
            mimeType = cleanResponseMime != null ? cleanResponseMime : "application/octet-stream";
        }

        Category category = categoryFor(ext, mimeType);
        return new TargetSpec(fileName, mimeType, category);
    }

    private static Category categoryFor(String ext, String mimeType) {
        if ("png".equals(ext) || "jpg".equals(ext) || "jpeg".equals(ext)
                || "webp".equals(ext) || "gif".equals(ext) || "bmp".equals(ext)
                || "avif".equals(ext) || "heic".equals(ext) || "heif".equals(ext)) {
            return Category.IMAGE;
        }
        if ("mp4".equals(ext) || "mov".equals(ext) || "webm".equals(ext)
                || "m4v".equals(ext) || "mkv".equals(ext) || "avi".equals(ext)
                || "3gp".equals(ext) || "ogv".equals(ext)) {
            return Category.VIDEO;
        }
        if ("mp3".equals(ext) || "wav".equals(ext) || "m4a".equals(ext)
                || "flac".equals(ext) || "ogg".equals(ext) || "aac".equals(ext)
                || "opus".equals(ext)) {
            return Category.AUDIO;
        }
        if (ext.isEmpty() && mimeType != null) {
            if (mimeType.startsWith("image/") && !"image/svg+xml".equals(mimeType)
                    && !"image/x-icon".equals(mimeType)) {
                return Category.IMAGE;
            }
            if (mimeType.startsWith("video/")) {
                return Category.VIDEO;
            }
            if (mimeType.startsWith("audio/")) {
                return Category.AUDIO;
            }
        }
        return Category.DOWNLOAD;
    }

    private static String extensionOf(String fileName) {
        int dot = fileName.lastIndexOf('.');
        if (dot <= 0 || dot == fileName.length() - 1) return "";
        return fileName.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    private static String stripMimeParameters(String mime) {
        if (mime == null) return null;
        int semicolon = mime.indexOf(';');
        String base = (semicolon >= 0 ? mime.substring(0, semicolon) : mime)
                .trim()
                .toLowerCase(Locale.ROOT);
        return base.isEmpty() ? null : base;
    }

    private static String extensionForMime(String mime) {
        switch (mime) {
            case "image/png": return ".png";
            case "image/jpeg": return ".jpg";
            case "image/webp": return ".webp";
            case "image/gif": return ".gif";
            case "video/mp4": return ".mp4";
            case "video/quicktime": return ".mov";
            case "video/webm": return ".webm";
            case "audio/mpeg": return ".mp3";
            case "audio/wav": return ".wav";
            case "audio/mp4": return ".m4a";
            case "application/pdf": return ".pdf";
            case "text/html": return ".html";
            default: return null;
        }
    }

    private static String saveErrorMessage(Exception exception) {
        String message = exception.getMessage();
        if (message != null && !message.isBlank()) {
            for (int index = 0; index < message.length(); index++) {
                if (message.charAt(index) > 0x7f) {
                    return message;
                }
            }
        }
        return "保存原文件失败，请检查网络连接后重试。";
    }

    private static Map<String, String> createMimeMap() {
        Map<String, String> map = new HashMap<>();
        map.put("png", "image/png");
        map.put("jpg", "image/jpeg");
        map.put("jpeg", "image/jpeg");
        map.put("webp", "image/webp");
        map.put("gif", "image/gif");
        map.put("bmp", "image/bmp");
        map.put("avif", "image/avif");
        map.put("heic", "image/heic");
        map.put("heif", "image/heif");
        map.put("svg", "image/svg+xml");
        map.put("ico", "image/x-icon");
        map.put("mp4", "video/mp4");
        map.put("mov", "video/quicktime");
        map.put("webm", "video/webm");
        map.put("m4v", "video/x-m4v");
        map.put("mkv", "video/x-matroska");
        map.put("avi", "video/x-msvideo");
        map.put("3gp", "video/3gpp");
        map.put("ogv", "video/ogg");
        map.put("mp3", "audio/mpeg");
        map.put("wav", "audio/wav");
        map.put("m4a", "audio/mp4");
        map.put("flac", "audio/flac");
        map.put("ogg", "audio/ogg");
        map.put("aac", "audio/aac");
        map.put("opus", "audio/opus");
        map.put("pdf", "application/pdf");
        map.put("doc", "application/msword");
        map.put("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        map.put("xls", "application/vnd.ms-excel");
        map.put("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        map.put("ppt", "application/vnd.ms-powerpoint");
        map.put("pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation");
        map.put("odt", "application/vnd.oasis.opendocument.text");
        map.put("ods", "application/vnd.oasis.opendocument.spreadsheet");
        map.put("odp", "application/vnd.oasis.opendocument.presentation");
        map.put("rtf", "text/rtf");
        map.put("txt", "text/plain");
        map.put("md", "text/plain");
        map.put("markdown", "text/plain");
        map.put("mdown", "text/plain");
        map.put("csv", "text/csv");
        map.put("tsv", "text/tab-separated-values");
        map.put("json", "application/json");
        map.put("jsonl", "application/json");
        map.put("html", "text/html");
        map.put("htm", "text/html");
        map.put("xml", "application/xml");
        map.put("zip", "application/zip");
        map.put("apk", "application/vnd.android.package-archive");
        return Collections.unmodifiableMap(map);
    }
}
