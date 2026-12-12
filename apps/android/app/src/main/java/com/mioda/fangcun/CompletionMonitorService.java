package com.mioda.fangcun;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.webkit.CookieManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Maintains a realtime SSE notification stream to the Gateway while the app is
 * backgrounded, with automatic reconnect, network-switch recovery, cursor replay,
 * and fallback polling for older Gateways.
 */
public final class CompletionMonitorService extends Service {
    private static final String ACTION_START = "com.mioda.fangcun.action.MONITOR_START";
    private static final String ACTION_WAKE_SYNC = "com.mioda.fangcun.action.MONITOR_WAKE_SYNC";
    private static final String EXTRA_LAN_GATEWAY_URL = "completion_monitor_lan_gateway_url";
    private static final String EXTRA_PUBLIC_GATEWAY_URL = "completion_monitor_public_gateway_url";
    private static final String EXTRA_GATEWAY_MODE = "completion_monitor_gateway_mode";
    private static final String LEGACY_MONITOR_CHANNEL = "fangcun_completion_monitor";
    private static final String MONITOR_CHANNEL = "fangcun_completion_monitor_silent_v2";
    private static final int MONITOR_NOTIFICATION_ID = 4101;
    private static final int STREAM_CONNECT_TIMEOUT_MS = 10_000;
    private static final int STREAM_READ_TIMEOUT_MS = 45_000;
    private static final long HEARTBEAT_STALE_MS = 35_000L;
    private static final long POLL_ACTIVE_SECONDS = 5L;
    private static final long POLL_IDLE_SECONDS = 20L;
    private static final long UNAUTHORIZED_RETRY_MS = 20_000L;
    private static final long FALLBACK_STREAM_RETRY_MS = 120_000L;
    private static final long[] RECONNECT_BACKOFF_MS = new long[]{1_000L, 2_000L, 4_000L, 8_000L, 15_000L};
    private static final String PREF_ACTIVE_TURNS = "completion_monitor_active_turns";
    private static final String PREF_STREAM_INSTANCE = "notification_stream_instance_v1";
    private static final String PREF_STREAM_CURSOR = "notification_stream_cursor_v1";

    private static volatile boolean serviceRunning;
    private static volatile String liveState = "stopped";
    private static volatile String liveTransport = "";
    private static volatile long lastHeartbeatAt;
    private static volatile long lastEventAt;
    private static volatile String lastError = "";

    private final Object wakeLockMonitor = new Object();
    private final AtomicReference<HttpURLConnection> activeConnection = new AtomicReference<>();
    private volatile GatewayConfiguration.Values gatewayConfiguration;
    private volatile long monitorGeneration;
    private volatile boolean destroyed;
    private Thread workerThread;
    private Map<String, String> previousActiveTurns;
    private String streamInstanceId;
    private long streamCursor = -1L;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private boolean lastValidatedWifi;

    public static void start(Context context, String lanUrl, String publicUrl, String mode) {
        dispatch(context, ACTION_START, lanUrl, publicUrl, mode);
    }

    public static void ensureRunningOrSync(Context context, String lanUrl, String publicUrl, String mode) {
        dispatch(context, ACTION_WAKE_SYNC, lanUrl, publicUrl, mode);
    }

    private static void dispatch(Context context, String action, String lanUrl, String publicUrl, String mode) {
        GatewayConfiguration.Values values = GatewayConfiguration.migrate(lanUrl, publicUrl, mode, null);
        if (!GatewayConfiguration.hasEndpointForMode(values, values.mode)) return;
        Intent intent = new Intent(context, CompletionMonitorService.class)
                .setAction(action)
                .putExtra(EXTRA_LAN_GATEWAY_URL, values.lanUrl)
                .putExtra(EXTRA_PUBLIC_GATEWAY_URL, values.publicUrl)
                .putExtra(EXTRA_GATEWAY_MODE, values.mode);
        try {
            context.startForegroundService(intent);
        } catch (SecurityException | IllegalStateException ignored) {
            // Foreground-service starts are only requested from the visible activity.
        }
    }

    public static String getStatusJson(Context context) {
        JSONObject status = new JSONObject();
        try {
            status.put("serviceRunning", serviceRunning);
            status.put("state", serviceRunning ? liveState : "stopped");
            status.put("transport", liveTransport);
            status.put("lastHeartbeatAt", lastHeartbeatAt);
            status.put("lastEventAt", lastEventAt);
            status.put("lastError", lastError);
            status.put("notificationPermission", TaskNotificationHelper.hasNotificationPermission(context));
            status.put("ignoringBatteryOptimizations",
                    TaskNotificationHelper.isIgnoringBatteryOptimizations(context));
            status.put("manufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER);
            status.put("sdkInt", Build.VERSION.SDK_INT);
        } catch (JSONException ignored) {
            return "{}";
        }
        return status.toString();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        destroyed = false;
        serviceRunning = true;
        createMonitorChannel();
        TaskNotificationHelper.createTaskNotificationChannel(this);
        previousActiveTurns = readPreviousActiveTurns();
        loadStreamCursor();
        lastValidatedWifi = hasValidatedWifi();
        try {
            startAsForeground(getString(R.string.notification_monitor_body));
        } catch (SecurityException | IllegalStateException ignored) {
            serviceRunning = false;
            liveState = "stopped";
            stopSelf();
            return;
        }
        registerNetworkWatcher();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        GatewayConfiguration.Values candidate = intent == null ? savedGatewayConfiguration()
                : GatewayConfiguration.migrate(
                        intent.getStringExtra(EXTRA_LAN_GATEWAY_URL),
                        intent.getStringExtra(EXTRA_PUBLIC_GATEWAY_URL),
                        intent.getStringExtra(EXTRA_GATEWAY_MODE), null);
        if (!GatewayConfiguration.hasEndpointForMode(candidate, candidate.mode)) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        try {
            startAsForeground(monitorBodyForCurrentState());
        } catch (SecurityException | IllegalStateException ignored) {
            serviceRunning = false;
            liveState = "stopped";
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        serviceRunning = true;
        boolean configChanged = !candidate.sameAs(gatewayConfiguration);
        boolean wakeSync = intent != null && ACTION_WAKE_SYNC.equals(intent.getAction());
        if (configChanged || workerThread == null || !workerThread.isAlive()) {
            gatewayConfiguration = candidate;
            restartWorker();
        } else if (wakeSync) {
            boolean stale = !"connected".equals(liveState)
                    || (System.currentTimeMillis() - lastHeartbeatAt) > HEARTBEAT_STALE_MS;
            if (stale) {
                interruptActiveConnectionAndWake();
            } else {
                triggerQuickRecentSync();
            }
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        serviceRunning = false;
        liveState = "stopped";
        liveTransport = "";
        monitorGeneration++;
        unregisterNetworkWatcher();
        interruptActiveConnectionAndWake();
        Thread worker = workerThread;
        workerThread = null;
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    private void restartWorker() {
        monitorGeneration++;
        long generation = monitorGeneration;
        interruptActiveConnectionAndWake();
        Thread previous = workerThread;
        if (previous != null) previous.interrupt();
        Thread next = new Thread(() -> runMonitorLoop(generation), "fangcun-push-monitor");
        next.setDaemon(true);
        workerThread = next;
        next.start();
    }

    private void runMonitorLoop(long generation) {
        int backoffIndex = 0;
        long fallbackUntil = 0L;
        while (!destroyed && generation == monitorGeneration && !Thread.currentThread().isInterrupted()) {
            GatewayConfiguration.Values values = gatewayConfiguration;
            if (values == null) {
                sleepInterruptibly(5_000L, generation);
                continue;
            }
            if (System.currentTimeMillis() < fallbackUntil) {
                updateLiveState("fallback_polling", liveTransport, "",
                        getString(R.string.notification_monitor_fallback));
                long delaySec = pollLegacySafely(generation);
                sleepInterruptibly(delaySec * 1_000L, generation);
                continue;
            }

            boolean validatedWifi = hasValidatedWifi();
            String[] roots = GatewayConfiguration.monitorOrder(values, validatedWifi);
            if (roots.length == 0 || roots[0] == null) {
                updateLiveState("reconnecting", "", "未配置网关地址",
                        getString(R.string.notification_monitor_reconnecting));
                sleepInterruptibly(5_000L, generation);
                continue;
            }

            boolean sawUnauthorized = false;
            boolean sawNotFound = false;
            boolean connectedOnce = false;
            String lastFailureMessage = "";

            for (String root : roots) {
                if (root == null || destroyed || generation != monitorGeneration) continue;
                String transport = root.equals(values.lanUrl) ? "lan" : "public";
                try {
                    updateLiveState("connecting", transport, "",
                            getString(R.string.notification_monitor_body));
                    boolean receivedData = openAndConsumeStream(root, transport, generation);
                    if (receivedData) {
                        connectedOnce = true;
                        backoffIndex = 0;
                    }
                    break;
                } catch (StreamNotSupportedException ignored) {
                    sawNotFound = true;
                } catch (UnauthorizedException ignored) {
                    sawUnauthorized = true;
                    lastFailureMessage = "设备未在该线路配对";
                } catch (IOException exception) {
                    lastFailureMessage = exception.getMessage() == null ? "网络连接中断" : exception.getMessage();
                } catch (RuntimeException exception) {
                    lastFailureMessage = exception.getMessage() == null ? "推送流异常" : exception.getMessage();
                }
            }

            if (destroyed || generation != monitorGeneration) break;

            if (sawNotFound && !connectedOnce) {
                fallbackUntil = System.currentTimeMillis() + FALLBACK_STREAM_RETRY_MS;
                updateLiveState("fallback_polling", "", "",
                        getString(R.string.notification_monitor_fallback));
                continue;
            }
            if (sawUnauthorized && !connectedOnce) {
                updateLiveState("unauthorized", "", lastFailureMessage,
                        getString(R.string.notification_monitor_unauthorized));
                sleepInterruptibly(UNAUTHORIZED_RETRY_MS, generation);
                continue;
            }

            long waitMs = connectedOnce
                    ? RECONNECT_BACKOFF_MS[0]
                    : RECONNECT_BACKOFF_MS[Math.min(backoffIndex, RECONNECT_BACKOFF_MS.length - 1)];
            if (!connectedOnce && backoffIndex < RECONNECT_BACKOFF_MS.length - 1) {
                backoffIndex++;
            }
            updateLiveState("reconnecting", "", lastFailureMessage,
                    getString(R.string.notification_monitor_reconnecting));
            sleepInterruptibly(waitMs, generation);
        }
    }

    private boolean openAndConsumeStream(String root, String transport, long generation)
            throws IOException {
        if (!MainActivity.isValidGatewayUrl(root)) throw new IOException("Invalid gateway");
        StringBuilder urlBuilder = new StringBuilder(root).append("api/v1/notifications/stream");
        if (streamCursor >= 0L && streamInstanceId != null && !streamInstanceId.isEmpty()) {
            urlBuilder.append("?after=").append(streamCursor)
                    .append("&instance=")
                    .append(URLEncoder.encode(streamInstanceId, StandardCharsets.UTF_8.name()));
        }
        URL endpoint = new URL(urlBuilder.toString());
        HttpURLConnection connection = (HttpURLConnection) endpoint.openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(STREAM_CONNECT_TIMEOUT_MS);
        connection.setReadTimeout(STREAM_READ_TIMEOUT_MS);
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Accept", "text/event-stream");
        connection.setRequestProperty("Cache-Control", "no-cache");
        connection.setRequestProperty("User-Agent", "FangcunAndroid/" + BuildConfig.VERSION_NAME);
        String cookie = CookieManager.getInstance().getCookie(endpoint.toString());
        if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);

        activeConnection.set(connection);
        boolean receivedAnyFrame = false;
        try {
            int status = connection.getResponseCode();
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED) throw new UnauthorizedException();
            if (status == HttpURLConnection.HTTP_NOT_FOUND) throw new StreamNotSupportedException();
            if (status < 200 || status >= 300) throw new HttpResponseException();

            lastHeartbeatAt = System.currentTimeMillis();
            updateLiveState("connected", transport, "",
                    "lan".equals(transport)
                            ? getString(R.string.notification_monitor_connected_lan)
                            : getString(R.string.notification_monitor_connected_public));

            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String eventType = null;
                StringBuilder dataBuffer = new StringBuilder();
                String line;
                while (!destroyed && generation == monitorGeneration && (line = reader.readLine()) != null) {
                    lastHeartbeatAt = System.currentTimeMillis();
                    receivedAnyFrame = true;
                    if (line.isEmpty()) {
                        if (dataBuffer.length() > 0) {
                            dispatchSseEvent(eventType, dataBuffer.toString());
                            dataBuffer.setLength(0);
                        }
                        eventType = null;
                        continue;
                    }
                    if (line.startsWith(":")) {
                        // Heartbeat comment keeps NAT and proxy connections alive.
                        continue;
                    }
                    if (line.startsWith("event:")) {
                        eventType = line.substring(6).trim();
                    } else if (line.startsWith("data:")) {
                        if (dataBuffer.length() > 0) dataBuffer.append('\n');
                        String part = line.substring(5);
                        if (part.startsWith(" ")) part = part.substring(1);
                        dataBuffer.append(part);
                    }
                }
            }
            return receivedAnyFrame;
        } finally {
            activeConnection.compareAndSet(connection, null);
            connection.disconnect();
        }
    }

    private void dispatchSseEvent(String eventType, String rawData) {
        if ("hello".equals(eventType)) {
            StreamHello hello = parseStreamHello(rawData);
            if (hello == null) return;
            boolean changedInstance = streamInstanceId == null
                    || !streamInstanceId.equals(hello.instanceId);
            if (changedInstance || hello.reset || streamCursor < 0L) {
                streamInstanceId = hello.instanceId;
                streamCursor = hello.head;
                persistStreamCursor();
            }
            return;
        }
        if ("notification".equals(eventType) || eventType == null || eventType.isEmpty()) {
            deliverWithShortWakeLock(() -> {
                StreamNotification item = parseStreamNotification(rawData);
                if (item == null) return;
                handleIncomingNotification(item);
            });
        }
    }

    private void handleIncomingNotification(StreamNotification item) {
        lastEventAt = System.currentTimeMillis();
        if (item.instanceId != null && !item.instanceId.isEmpty()) {
            streamInstanceId = item.instanceId;
        }
        if (item.seq > streamCursor) {
            streamCursor = item.seq;
            persistStreamCursor();
        }
        String legacyThread = "codex".equals(item.source) ? item.sessionId : null;
        boolean allowForeground = "test".equals(item.kind);
        if (!allowForeground
                && !"completed".equals(item.kind)
                && !"action_required".equals(item.kind)
                && !"failed".equals(item.kind)) {
            return;
        }
        TaskNotificationHelper.showNotification(
                this,
                item.id,
                item.title,
                item.body,
                item.route,
                legacyThread,
                allowForeground);
    }

    private void triggerQuickRecentSync() {
        Thread syncThread = new Thread(() -> {
            GatewayConfiguration.Values values = gatewayConfiguration;
            if (values == null || destroyed) return;
            String[] roots = GatewayConfiguration.monitorOrder(values, hasValidatedWifi());
            for (String root : roots) {
                if (root == null) continue;
                try {
                    fetchRecentMissedNotifications(root);
                    return;
                } catch (IOException | JSONException ignored) {
                    // Best-effort sync; SSE loop owns authoritative reconnect.
                }
            }
        }, "fangcun-push-sync");
        syncThread.setDaemon(true);
        syncThread.start();
    }

    private void fetchRecentMissedNotifications(String root) throws IOException, JSONException {
        if (!MainActivity.isValidGatewayUrl(root) || streamCursor < 0L || streamInstanceId == null) return;
        String url = root + "api/v1/notifications/recent?after=" + streamCursor
                + "&instance=" + URLEncoder.encode(streamInstanceId, StandardCharsets.UTF_8.name());
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(6_000);
        connection.setReadTimeout(6_000);
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("User-Agent", "FangcunAndroid/" + BuildConfig.VERSION_NAME);
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
        try {
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) return;
            try (InputStream input = connection.getInputStream()) {
                JSONObject envelope = new JSONObject(readUtf8(input));
                JSONObject data = envelope.optJSONObject("data");
                if (data == null) return;
                String instanceId = optionalString(data, "instanceId");
                long head = data.optLong("head", -1L);
                boolean reset = data.optBoolean("reset", false);
                if (reset && !instanceId.isEmpty() && head >= 0L) {
                    streamInstanceId = instanceId;
                    streamCursor = head;
                    persistStreamCursor();
                    return;
                }
                JSONArray items = data.optJSONArray("items");
                if (items == null) return;
                for (int i = 0; i < items.length(); i++) {
                    JSONObject obj = items.optJSONObject(i);
                    if (obj == null) continue;
                    StreamNotification item = parseStreamNotificationObject(obj);
                    if (item != null) handleIncomingNotification(item);
                }
            }
        } finally {
            connection.disconnect();
        }
    }

    private void deliverWithShortWakeLock(Runnable action) {
        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager powerManager = getSystemService(PowerManager.class);
            if (powerManager != null) {
                wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "fangcun:push_deliver");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(4_000L);
            }
            action.run();
        } catch (RuntimeException ignored) {
            // WakeLock failure must never prevent notification delivery.
        } finally {
            if (wakeLock != null && wakeLock.isHeld()) {
                try { wakeLock.release(); } catch (RuntimeException ignored) { /* ignore */ }
            }
        }
    }

    private void registerNetworkWatcher() {
        connectivityManager = getSystemService(ConnectivityManager.class);
        if (connectivityManager == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                onNetworkStateChanged();
            }

            @Override
            public void onLost(Network network) {
                onNetworkStateChanged();
            }

            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
                boolean nowWifi = MainActivity.isValidatedWifi(capabilities);
                if (nowWifi != lastValidatedWifi) {
                    lastValidatedWifi = nowWifi;
                    onNetworkStateChanged();
                }
            }
        };
        try {
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (RuntimeException ignored) {
            networkCallback = null;
        }
    }

    private void unregisterNetworkWatcher() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (RuntimeException ignored) {
                // Ignore if already unregistered.
            }
            networkCallback = null;
        }
    }

    private void onNetworkStateChanged() {
        lastValidatedWifi = hasValidatedWifi();
        interruptActiveConnectionAndWake();
    }

    private void interruptActiveConnectionAndWake() {
        HttpURLConnection conn = activeConnection.getAndSet(null);
        if (conn != null) {
            // Disconnecting from a helper thread avoids blocking the main thread on NetworkCallback.
            Thread closer = new Thread(() -> {
                try { conn.disconnect(); } catch (RuntimeException ignored) { /* ignore */ }
            }, "fangcun-close-conn");
            closer.setDaemon(true);
            closer.start();
        }
        synchronized (wakeLockMonitor) {
            wakeLockMonitor.notifyAll();
        }
    }

    private void sleepInterruptibly(long millis, long generation) {
        if (millis <= 0L) return;
        long deadline = System.currentTimeMillis() + millis;
        synchronized (wakeLockMonitor) {
            while (!destroyed && generation == monitorGeneration) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0L) break;
                try {
                    wakeLockMonitor.wait(remaining);
                    break;
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
    }

    private void updateLiveState(String state, String transport, String error, String notificationBody) {
        liveState = state;
        liveTransport = transport;
        lastError = error == null ? "" : error;
        // Keep connection telemetry for the Settings UI only; never re-notify
        // the ongoing foreground notification on connect/reconnect/network switch.
    }

    private String monitorBodyForCurrentState() {
        if ("connected".equals(liveState)) {
            return "lan".equals(liveTransport)
                    ? getString(R.string.notification_monitor_connected_lan)
                    : getString(R.string.notification_monitor_connected_public);
        }
        if ("reconnecting".equals(liveState)) return getString(R.string.notification_monitor_reconnecting);
        if ("unauthorized".equals(liveState)) return getString(R.string.notification_monitor_unauthorized);
        if ("fallback_polling".equals(liveState)) return getString(R.string.notification_monitor_fallback);
        return getString(R.string.notification_monitor_body);
    }

    private void loadStreamCursor() {
        SharedPreferences prefs = getSharedPreferences(TaskNotificationHelper.PREFS, MODE_PRIVATE);
        streamInstanceId = prefs.getString(PREF_STREAM_INSTANCE, null);
        streamCursor = prefs.getLong(PREF_STREAM_CURSOR, -1L);
    }

    private void persistStreamCursor() {
        getSharedPreferences(TaskNotificationHelper.PREFS, MODE_PRIVATE).edit()
                .putString(PREF_STREAM_INSTANCE, streamInstanceId)
                .putLong(PREF_STREAM_CURSOR, streamCursor)
                .apply();
    }

    static StreamHello parseStreamHello(String rawJson) {
        if (rawJson == null || rawJson.isEmpty()) return null;
        try {
            JSONObject obj = new JSONObject(rawJson);
            String instanceId = optionalString(obj, "instanceId");
            if (instanceId.isEmpty()) return null;
            long head = obj.optLong("head", 0L);
            boolean reset = obj.optBoolean("reset", false);
            return new StreamHello(instanceId, Math.max(0L, head), reset);
        } catch (JSONException ignored) {
            return null;
        }
    }

    static StreamNotification parseStreamNotification(String rawJson) {
        if (rawJson == null || rawJson.isEmpty()) return null;
        try {
            return parseStreamNotificationObject(new JSONObject(rawJson));
        } catch (JSONException ignored) {
            return null;
        }
    }

    private static StreamNotification parseStreamNotificationObject(JSONObject obj) {
        String id = optionalString(obj, "id");
        String source = optionalString(obj, "source");
        String kind = optionalString(obj, "kind");
        String sessionId = optionalString(obj, "sessionId");
        String title = optionalString(obj, "title");
        String body = optionalString(obj, "body");
        String route = optionalString(obj, "route");
        String instanceId = optionalString(obj, "instanceId");
        long seq = obj.optLong("seq", -1L);
        if (id.isEmpty() || title.isEmpty()) return null;
        return new StreamNotification(seq, instanceId, id, source, kind, sessionId, title, body, route);
    }

    private GatewayConfiguration.Values savedGatewayConfiguration() {
        SharedPreferences preferences = getSharedPreferences(TaskNotificationHelper.PREFS, MODE_PRIVATE);
        return GatewayConfiguration.migrate(
                preferences.getString(MainActivity.PREF_LAN_GATEWAY_URL, null),
                preferences.getString(MainActivity.PREF_PUBLIC_GATEWAY_URL, null),
                preferences.getString(MainActivity.PREF_GATEWAY_MODE, null),
                preferences.getString("gateway_url", null));
    }

    // ---- Legacy polling fallback for older Gateways without /api/v1/notifications/stream ----

    private long pollLegacySafely(long generation) {
        try {
            GatewaySnapshot current = fetchPreferredOrAlternate();
            if (current == null || generation != monitorGeneration) return POLL_IDLE_SECONDS;
            lastHeartbeatAt = System.currentTimeMillis();
            if (previousActiveTurns != null) {
                for (Completion completion : completionTransitions(previousActiveTurns, current.snapshot)) {
                    TaskNotificationHelper.showCompleted(this, completion.threadId, completion.turnId);
                }
            }
            previousActiveTurns = mergedActiveTurns(previousActiveTurns, current.snapshot);
            writePreviousActiveTurns(previousActiveTurns);
            for (ActionablePending pending : fetchActionablePending(current.root, current.snapshot)) {
                TaskNotificationHelper.showActionRequired(this, pending.threadId, pending.requestId);
            }
            boolean hasActive = !current.snapshot.activeTurns.isEmpty() || !previousActiveTurns.isEmpty();
            return hasActive ? POLL_ACTIVE_SECONDS : POLL_IDLE_SECONDS;
        } catch (IOException | JSONException | RuntimeException ignored) {
            return POLL_IDLE_SECONDS;
        }
    }

    private GatewaySnapshot fetchPreferredOrAlternate() throws IOException, JSONException {
        GatewayConfiguration.Values values = gatewayConfiguration;
        if (values == null) throw new IOException("No gateway configuration");
        String[] roots = GatewayConfiguration.monitorOrder(values, hasValidatedWifi());
        if (roots.length == 0 || roots[0] == null) throw new IOException("No gateway endpoint");
        IOException failure = null;
        boolean unauthorized = false;
        for (String root : roots) {
            if (root == null) continue;
            try {
                return new GatewaySnapshot(root, fetchSnapshot(root));
            } catch (UnauthorizedException exception) {
                unauthorized = true;
                failure = exception;
            } catch (IOException exception) {
                failure = exception;
            }
        }
        if (unauthorized && failure instanceof UnauthorizedException) throw failure;
        if (failure != null) throw failure;
        throw new IOException("No gateway endpoint");
    }

    private boolean hasValidatedWifi() {
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        if (manager == null) return false;
        Network network = manager.getActiveNetwork();
        return network != null && MainActivity.isValidatedWifi(manager.getNetworkCapabilities(network));
    }

    private MonitorSnapshot fetchSnapshot(String root) throws IOException, JSONException {
        if (!MainActivity.isValidGatewayUrl(root)) throw new IOException("Invalid gateway");
        URL endpoint = new URL(root + "api/v1/threads?archived=false&limit=100");
        HttpURLConnection connection = (HttpURLConnection) endpoint.openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(6000);
        connection.setReadTimeout(6000);
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("User-Agent", "FangcunAndroid/" + BuildConfig.VERSION_NAME);
        String cookie = CookieManager.getInstance().getCookie(endpoint.toString());
        if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
        try {
            int status = connection.getResponseCode();
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED) throw new UnauthorizedException();
            if (status < 200 || status >= 300) throw new HttpResponseException();
            try (InputStream input = connection.getInputStream()) {
                return parseSnapshot(readUtf8(input));
            }
        } finally {
            connection.disconnect();
        }
    }

    static MonitorSnapshot parseSnapshot(String response) throws JSONException {
        JSONObject envelope = new JSONObject(response);
        JSONObject page = envelope.getJSONObject("data");
        JSONArray threads = page.getJSONArray("data");
        Map<String, String> active = new HashMap<>();
        Map<String, Terminal> terminals = new HashMap<>();
        Set<String> observedActivity = new HashSet<>();
        for (int index = 0; index < threads.length(); index++) {
            JSONObject thread = threads.optJSONObject(index);
            if (thread == null) continue;
            String threadId = optionalString(thread, "id");
            if (!MainActivity.validNotificationIdentifier(threadId)) continue;
            JSONObject activity = thread.optJSONObject("relayActivity");
            if (activity == null) continue;
            observedActivity.add(threadId);
            String activeTurnId = optionalString(activity, "activeTurnId");
            if (MainActivity.validNotificationIdentifier(activeTurnId)) active.put(threadId, activeTurnId);
            String terminalTurnId = optionalString(activity, "terminalTurnId");
            String terminalStatus = optionalString(activity, "terminalStatus");
            if (MainActivity.validNotificationIdentifier(terminalTurnId)) {
                terminals.put(threadId, new Terminal(terminalTurnId, terminalStatus));
            }
        }
        return new MonitorSnapshot(active, terminals, observedActivity);
    }

    private static String optionalString(JSONObject value, String key) {
        Object candidate = value.opt(key);
        return candidate instanceof String ? (String) candidate : "";
    }

    static List<Completion> completionTransitions(Map<String, String> previousActive,
                                                   MonitorSnapshot current) {
        List<Completion> completed = new ArrayList<>();
        for (Map.Entry<String, String> previous : previousActive.entrySet()) {
            String threadId = previous.getKey();
            if (current.activeTurns.containsKey(threadId)) continue;
            Terminal terminal = current.terminals.get(threadId);
            if (terminal != null && "completed".equals(terminal.status)
                    && previous.getValue().equals(terminal.turnId)) {
                completed.add(new Completion(threadId, terminal.turnId));
            }
        }
        return completed;
    }

    static Map<String, String> mergedActiveTurns(Map<String, String> previousActive,
                                                  MonitorSnapshot current) {
        Map<String, String> merged = new HashMap<>(previousActive);
        for (Map.Entry<String, Terminal> entry : current.terminals.entrySet()) {
            if (entry.getValue().turnId.equals(merged.get(entry.getKey()))) {
                merged.remove(entry.getKey());
            }
        }
        merged.putAll(current.activeTurns);
        return merged;
    }

    private List<ActionablePending> fetchActionablePending(String root, MonitorSnapshot snapshot) {
        Map<String, ActionablePending> actionable = new HashMap<>();
        try {
            addActionablePending(actionable, snapshot, fetchPending(root, null));
        } catch (IOException | JSONException ignored) {
            // Completion state remains useful even when a pending query fails.
        }
        Set<String> candidateThreads = new HashSet<>(snapshot.activeTurns.keySet());
        candidateThreads.addAll(snapshot.terminals.keySet());
        for (String threadId : candidateThreads) {
            try {
                addActionablePending(actionable, snapshot, fetchPending(root, threadId));
            } catch (IOException | JSONException ignored) {
                // Best effort for other threads.
            }
        }
        return new ArrayList<>(actionable.values());
    }

    private List<ActionablePending> fetchPending(String root, String threadId)
            throws IOException, JSONException {
        String suffix = threadId == null ? "" : "?threadId=" + URLEncoder.encode(
                threadId, StandardCharsets.UTF_8.name());
        URL endpoint = new URL(root + "api/v1/pending" + suffix);
        HttpURLConnection connection = (HttpURLConnection) endpoint.openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(6000);
        connection.setReadTimeout(6000);
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Accept", "application/json");
        connection.setRequestProperty("User-Agent", "FangcunAndroid/" + BuildConfig.VERSION_NAME);
        String cookie = CookieManager.getInstance().getCookie(endpoint.toString());
        if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
        try {
            int status = connection.getResponseCode();
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED) throw new UnauthorizedException();
            if (status < 200 || status >= 300) throw new HttpResponseException();
            try (InputStream input = connection.getInputStream()) {
                return parsePending(readUtf8(input));
            }
        } finally {
            connection.disconnect();
        }
    }

    static List<ActionablePending> parsePending(String response) throws JSONException {
        JSONObject envelope = new JSONObject(response);
        JSONArray records = envelope.optJSONArray("data");
        if (records == null) throw new JSONException("Pending response has no data array");
        List<ActionablePending> pending = new ArrayList<>();
        for (int index = 0; index < records.length(); index++) {
            JSONObject record = records.optJSONObject(index);
            if (record == null) continue;
            String requestId = optionalString(record, "requestId");
            String threadId = optionalString(record, "threadId");
            String turnId = optionalString(record, "turnId");
            String kind = optionalString(record, "kind");
            if (!TaskNotificationHelper.validPendingRequestId(requestId)
                    || !MainActivity.validNotificationIdentifier(threadId)
                    || !MainActivity.validNotificationIdentifier(turnId)
                    || !("userInput".equals(kind) || "mcpElicitation".equals(kind))
                    || !"pending".equals(optionalString(record, "status"))) continue;
            pending.add(new ActionablePending(requestId, threadId, turnId));
        }
        return pending;
    }

    static List<ActionablePending> actionablePendingForActiveTurns(MonitorSnapshot snapshot,
                                                                     List<ActionablePending> pending) {
        List<ActionablePending> actionable = new ArrayList<>();
        Set<String> seenRequestIds = new HashSet<>();
        for (ActionablePending candidate : pending) {
            String activeTurnId = snapshot.activeTurns.get(candidate.threadId);
            boolean matchesOrNoActiveTurn = activeTurnId == null || candidate.turnId.equals(activeTurnId);
            if (matchesOrNoActiveTurn && seenRequestIds.add(candidate.requestId)) {
                actionable.add(candidate);
            }
        }
        return actionable;
    }

    private static void addActionablePending(Map<String, ActionablePending> target,
                                             MonitorSnapshot snapshot,
                                             List<ActionablePending> pending) {
        for (ActionablePending candidate : actionablePendingForActiveTurns(snapshot, pending)) {
            target.put(candidate.requestId, candidate);
        }
    }

    private Map<String, String> readPreviousActiveTurns() {
        String raw = getSharedPreferences(TaskNotificationHelper.PREFS, MODE_PRIVATE)
                .getString(PREF_ACTIVE_TURNS, null);
        Map<String, String> active = new HashMap<>();
        if (raw == null) return active;
        try {
            JSONObject stored = new JSONObject(raw);
            java.util.Iterator<String> keys = stored.keys();
            while (keys.hasNext()) {
                String threadId = keys.next();
                String turnId = optionalString(stored, threadId);
                if (MainActivity.validNotificationIdentifier(threadId)
                        && MainActivity.validNotificationIdentifier(turnId)) active.put(threadId, turnId);
            }
        } catch (JSONException ignored) {
            // A corrupt local baseline must not be interpreted as completion.
        }
        return active;
    }

    private void writePreviousActiveTurns(Map<String, String> active) {
        JSONObject stored = new JSONObject();
        for (Map.Entry<String, String> entry : active.entrySet()) {
            try {
                stored.put(entry.getKey(), entry.getValue());
            } catch (JSONException ignored) {
                // Both identifiers were validated from the Gateway response.
            }
        }
        getSharedPreferences(TaskNotificationHelper.PREFS, MODE_PRIVATE).edit()
                .putString(PREF_ACTIVE_TURNS, stored.toString()).apply();
    }

    private static String readUtf8(InputStream input) throws IOException {
        StringBuilder response = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
            char[] buffer = new char[4096];
            int read;
            while ((read = reader.read(buffer)) != -1) response.append(buffer, 0, read);
        }
        return response.toString();
    }

    private void createMonitorChannel() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        manager.deleteNotificationChannel(LEGACY_MONITOR_CHANNEL);
        NotificationChannel channel = new NotificationChannel(
                MONITOR_CHANNEL,
                getString(R.string.notification_channel_monitor),
                NotificationManager.IMPORTANCE_MIN);
        channel.setDescription(getString(R.string.notification_channel_monitor_description));
        channel.setShowBadge(false);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.enableLights(false);
        manager.createNotificationChannel(channel);
    }

    private Notification buildMonitorNotification(String body) {
        Intent openApp = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this,
                MONITOR_NOTIFICATION_ID,
                openApp,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, MONITOR_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle(getString(R.string.notification_monitor_title))
                .setContentText(getString(R.string.notification_monitor_body))
                .setCategory(Notification.CATEGORY_SERVICE)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setContentIntent(contentIntent);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_DEFERRED);
        }
        return builder.build();
    }

    private void startAsForeground(String body) {
        Notification notification = buildMonitorNotification(body);
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(MONITOR_NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
        } else {
            startForeground(MONITOR_NOTIFICATION_ID, notification);
        }
    }

    static final class StreamHello {
        final String instanceId;
        final long head;
        final boolean reset;

        StreamHello(String instanceId, long head, boolean reset) {
            this.instanceId = instanceId;
            this.head = head;
            this.reset = reset;
        }
    }

    static final class StreamNotification {
        final long seq;
        final String instanceId;
        final String id;
        final String source;
        final String kind;
        final String sessionId;
        final String title;
        final String body;
        final String route;

        StreamNotification(long seq, String instanceId, String id, String source, String kind,
                           String sessionId, String title, String body, String route) {
            this.seq = seq;
            this.instanceId = instanceId;
            this.id = id;
            this.source = source;
            this.kind = kind;
            this.sessionId = sessionId;
            this.title = title;
            this.body = body;
            this.route = route;
        }
    }

    static final class MonitorSnapshot {
        final Map<String, String> activeTurns;
        final Map<String, Terminal> terminals;
        final Set<String> observedActivityThreads;

        MonitorSnapshot(Map<String, String> activeTurns, Map<String, Terminal> terminals) {
            this(activeTurns, terminals, observedThreads(activeTurns, terminals));
        }

        MonitorSnapshot(Map<String, String> activeTurns, Map<String, Terminal> terminals,
                        Set<String> observedActivityThreads) {
            this.activeTurns = activeTurns;
            this.terminals = terminals;
            this.observedActivityThreads = observedActivityThreads;
        }

        private static Set<String> observedThreads(Map<String, String> activeTurns,
                                                   Map<String, Terminal> terminals) {
            Set<String> observed = new HashSet<>(activeTurns.keySet());
            observed.addAll(terminals.keySet());
            return observed;
        }
    }

    static final class Terminal {
        final String turnId;
        final String status;

        Terminal(String turnId, String status) {
            this.turnId = turnId;
            this.status = status;
        }
    }

    static final class Completion {
        final String threadId;
        final String turnId;

        Completion(String threadId, String turnId) {
            this.threadId = threadId;
            this.turnId = turnId;
        }
    }

    static final class ActionablePending {
        final String requestId;
        final String threadId;
        final String turnId;

        ActionablePending(String requestId, String threadId, String turnId) {
            this.requestId = requestId;
            this.threadId = threadId;
            this.turnId = turnId;
        }
    }

    private static final class GatewaySnapshot {
        final String root;
        final MonitorSnapshot snapshot;

        GatewaySnapshot(String root, MonitorSnapshot snapshot) {
            this.root = root;
            this.snapshot = snapshot;
        }
    }

    private static final class UnauthorizedException extends IOException {
    }

    private static final class StreamNotSupportedException extends IOException {
    }

    private static final class HttpResponseException extends IOException {
    }
}
