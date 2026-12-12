package com.mioda.fangcun;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.PowerManager;

import org.json.JSONArray;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Shared, validated task notifications for the WebView and native realtime monitor. */
final class TaskNotificationHelper {
    // Activity.getPreferences() used this file name in earlier releases. Keep
    // it so an in-place upgrade retains the paired Gateway address and dedupe
    // history.
    static final String PREFS = "MainActivity";
    static final String EXTRA_THREAD_ID = "notification_thread_id";
    static final String EXTRA_NOTIFICATION_ROUTE = "notification_route";
    private static final String PREF_SEEN_NOTIFICATIONS = "seen_task_notifications";
    private static final String PREF_SEEN_NOTIFICATIONS_ORDERED = "seen_task_notifications_ordered_v2";
    static final String TASK_NOTIFICATION_CHANNEL = "fangcun_task_updates";
    private static final int MAX_SEEN_NOTIFICATIONS = 256;

    private TaskNotificationHelper() {
    }

    static void createTaskNotificationChannel(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                TASK_NOTIFICATION_CHANNEL,
                context.getString(R.string.notification_channel_tasks),
                NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(context.getString(R.string.notification_channel_tasks_description));
        channel.enableVibration(true);
        channel.enableLights(true);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    static void showCompleted(Context context, String threadId, String turnId) {
        String key = MainActivity.notificationKey("turn_completed", threadId, turnId);
        if (key == null) return;
        showNotification(
                context,
                key,
                context.getString(R.string.notification_completed_title),
                context.getString(R.string.notification_completed_body),
                "/threads/" + threadId,
                threadId);
    }

    static void showActionRequired(Context context, String threadId, String requestId) {
        if (!MainActivity.validNotificationIdentifier(threadId)
                || !validPendingRequestId(requestId)) return;
        showNotification(
                context,
                "action_required:" + threadId + ":" + requestId,
                context.getString(R.string.notification_action_required_title),
                context.getString(R.string.notification_action_required_body),
                "/threads/" + threadId,
                threadId);
    }

    static void showFailed(Context context, String threadId, String turnId) {
        String key = MainActivity.notificationKey("task_failed", threadId, turnId);
        if (key == null) return;
        showNotification(
                context,
                key,
                context.getString(R.string.notification_failed_title),
                context.getString(R.string.notification_failed_body),
                "/threads/" + threadId,
                threadId);
    }

    static boolean showLocalTest(Context context) {
        if (!hasNotificationPermission(context)) return false;
        String key = "local_test:" + System.currentTimeMillis();
        return postNotification(
                context,
                key,
                context.getString(R.string.notification_test_title),
                context.getString(R.string.notification_test_body),
                "/settings",
                null,
                false);
    }

    static boolean showNotification(Context context, String key, String title, String body,
                                    String route, String legacyThreadId) {
        return showNotification(context, key, title, body, route, legacyThreadId, false);
    }

    static boolean showNotification(Context context, String key, String title, String body,
                                    String route, String legacyThreadId, boolean allowInForeground) {
        if (key == null || key.isEmpty() || key.length() > 1_024) return false;
        if (!allowInForeground && MainActivity.isAppInForeground()) {
            rememberNotification(context, key);
            return false;
        }
        String safeTitle = sanitizeText(title, context.getString(R.string.app_name), 120);
        String safeBody = sanitizeText(body, context.getString(R.string.notification_completed_body), 400);
        String safeRoute = isSafeNotificationRoute(route) ? route : null;
        String safeThread = MainActivity.validNotificationIdentifier(legacyThreadId) ? legacyThreadId : null;
        return postNotification(context, key, safeTitle, safeBody, safeRoute, safeThread, true);
    }

    private static boolean postNotification(Context context, String key, String title, String body,
                                            String route, String legacyThreadId, boolean dedupe) {
        if (!hasNotificationPermission(context)) return false;
        if (dedupe && !rememberNotification(context, key)) return false;
        createTaskNotificationChannel(context);
        int notificationId = stableNotificationId(key);
        Intent openTarget = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (route != null) openTarget.putExtra(EXTRA_NOTIFICATION_ROUTE, route);
        if (legacyThreadId != null) openTarget.putExtra(EXTRA_THREAD_ID, legacyThreadId);
        PendingIntent contentIntent = PendingIntent.getActivity(
                context, notificationId, openTarget,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(context, TASK_NOTIFICATION_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setShowWhen(true)
                .setAutoCancel(true)
                .setContentIntent(contentIntent);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return false;
        manager.notify(notificationId, builder.build());
        return true;
    }

    static boolean isSafeNotificationRoute(String route) {
        if (route == null || route.isEmpty() || route.length() > 320) return false;
        if (!route.startsWith("/") || route.contains("..") || route.contains("//") || route.contains("\\")) {
            return false;
        }
        for (int index = 0; index < route.length(); index++) {
            char ch = route.charAt(index);
            if (Character.isISOControl(ch) || Character.isWhitespace(ch)) return false;
        }
        return route.equals("/antigravity")
                || route.startsWith("/antigravity/")
                || route.equals("/threads")
                || route.startsWith("/threads/")
                || route.equals("/dsh-workspace")
                || route.startsWith("/dsh-workspace/")
                || route.equals("/pending")
                || route.equals("/settings");
    }

    /** Pending request IDs are opaque Gateway values and may contain colons. */
    static boolean validPendingRequestId(String requestId) {
        if (requestId == null || requestId.isEmpty() || requestId.length() > 1_024) return false;
        for (int index = 0; index < requestId.length(); index++) {
            if (Character.isISOControl(requestId.charAt(index))) return false;
        }
        return true;
    }

    private static String sanitizeText(String value, String fallback, int maxLen) {
        if (value == null) return fallback;
        String trimmed = value.replace('\r', ' ').replace('\n', ' ').trim();
        if (trimmed.isEmpty()) return fallback;
        return trimmed.length() > maxLen ? trimmed.substring(0, maxLen - 1) + "…" : trimmed;
    }

    static int stableNotificationId(String key) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(key.getBytes(StandardCharsets.UTF_8));
            int value = ((digest[0] & 0x7F) << 24)
                    | ((digest[1] & 0xFF) << 16)
                    | ((digest[2] & 0xFF) << 8)
                    | (digest[3] & 0xFF);
            return value == 0 ? 1 : value;
        } catch (NoSuchAlgorithmException ignored) {
            int fallback = key.hashCode() & Integer.MAX_VALUE;
            return fallback == 0 ? 1 : fallback;
        }
    }

    static boolean hasNotificationPermission(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        return manager == null || manager.areNotificationsEnabled();
    }

    static boolean isIgnoringBatteryOptimizations(Context context) {
        PowerManager powerManager = context.getSystemService(PowerManager.class);
        return powerManager != null && powerManager.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    private static synchronized boolean rememberNotification(Context context, String key) {
        SharedPreferences preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        List<String> ordered = new ArrayList<>();
        String rawJson = preferences.getString(PREF_SEEN_NOTIFICATIONS_ORDERED, null);
        if (rawJson != null && !rawJson.isEmpty()) {
            try {
                JSONArray array = new JSONArray(rawJson);
                for (int i = 0; i < array.length(); i++) {
                    String item = array.optString(i, null);
                    if (item != null && !item.isEmpty()) ordered.add(item);
                }
            } catch (Exception ignored) {
                ordered.clear();
            }
        } else {
            Set<String> legacy = preferences.getStringSet(PREF_SEEN_NOTIFICATIONS, null);
            if (legacy != null) ordered.addAll(legacy);
        }
        LinkedHashSet<String> dedupe = new LinkedHashSet<>(ordered);
        if (!dedupe.add(key)) return false;
        while (dedupe.size() > MAX_SEEN_NOTIFICATIONS) dedupe.remove(dedupe.iterator().next());
        JSONArray out = new JSONArray();
        for (String entry : dedupe) out.put(entry);
        preferences.edit().putString(PREF_SEEN_NOTIFICATIONS_ORDERED, out.toString()).apply();
        return true;
    }
}
