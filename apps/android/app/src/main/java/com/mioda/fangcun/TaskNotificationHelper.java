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

import org.json.JSONArray;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Shared, validated task-completion notifications for the WebView and native monitor. */
final class TaskNotificationHelper {
    // Activity.getPreferences() used this file name in earlier releases. Keep
    // it so an in-place upgrade retains the paired Gateway address and dedupe
    // history.
    static final String PREFS = "MainActivity";
    private static final String PREF_SEEN_NOTIFICATIONS = "seen_task_notifications";
    private static final String PREF_SEEN_NOTIFICATIONS_ORDERED = "seen_task_notifications_ordered_v2";
    private static final String TASK_NOTIFICATION_CHANNEL = "fangcun_task_updates";
    private static final String EXTRA_THREAD_ID = "notification_thread_id";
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
        manager.createNotificationChannel(channel);
    }

    static void showCompleted(Context context, String threadId, String turnId) {
        String key = MainActivity.notificationKey("turn_completed", threadId, turnId);
        if (key == null) return;
        showTaskNotification(context, key, threadId,
                R.string.notification_completed_title, R.string.notification_completed_body);
    }

    static void showActionRequired(Context context, String threadId, String requestId) {
        if (!MainActivity.validNotificationIdentifier(threadId)
                || !validPendingRequestId(requestId)) return;
        showTaskNotification(context, "action_required:" + threadId + ":" + requestId, threadId,
                R.string.notification_action_required_title, R.string.notification_action_required_body);
    }

    /** Pending request IDs are opaque Gateway values and may contain colons. */
    static boolean validPendingRequestId(String requestId) {
        if (requestId == null || requestId.isEmpty() || requestId.length() > 1_024) return false;
        for (int index = 0; index < requestId.length(); index++) {
            if (Character.isISOControl(requestId.charAt(index))) return false;
        }
        return true;
    }

    private static void showTaskNotification(Context context, String key, String threadId,
                                             int title, int body) {
        if (!hasNotificationPermission(context) || !rememberNotification(context, key)) return;
        int notificationId = stableNotificationId(key);
        Intent openThread = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(EXTRA_THREAD_ID, threadId);
        PendingIntent contentIntent = PendingIntent.getActivity(
                context, notificationId, openThread,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(context, TASK_NOTIFICATION_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(context.getString(title))
                .setContentText(context.getString(body))
                .setCategory(Notification.CATEGORY_STATUS)
                .setAutoCancel(true)
                .setContentIntent(contentIntent)
                .build();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.notify(notificationId, notification);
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

    private static boolean hasNotificationPermission(Context context) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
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
