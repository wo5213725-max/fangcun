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
import android.os.Build;
import android.os.IBinder;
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
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/** Keeps a small, device-local completion watch alive while the WebView is backgrounded. */
public final class CompletionMonitorService extends Service {
    private static final String EXTRA_LAN_GATEWAY_URL = "completion_monitor_lan_gateway_url";
    private static final String EXTRA_PUBLIC_GATEWAY_URL = "completion_monitor_public_gateway_url";
    private static final String EXTRA_GATEWAY_MODE = "completion_monitor_gateway_mode";
    private static final String MONITOR_CHANNEL = "fangcun_completion_monitor";
    private static final int MONITOR_NOTIFICATION_ID = 4101;
    private static final long POLL_ACTIVE_SECONDS = 5L;
    private static final long POLL_IDLE_SECONDS = 25L;
    private static final long UNAUTHORIZED_RETRY_MILLIS = 30000L;
    private static final String PREF_ACTIVE_TURNS = "completion_monitor_active_turns";

    private ScheduledExecutorService executor;
    private volatile GatewayConfiguration.Values gatewayConfiguration;
    private Map<String, String> previousActiveTurns;
    private volatile long monitorGeneration;
    private long nextAuthorizedRetryAt;

    public static void start(Context context, String lanUrl, String publicUrl, String mode) {
        GatewayConfiguration.Values values = GatewayConfiguration.migrate(lanUrl, publicUrl, mode, null);
        if (!GatewayConfiguration.hasEndpointForMode(values, values.mode)) return;
        Intent intent = new Intent(context, CompletionMonitorService.class)
                .putExtra(EXTRA_LAN_GATEWAY_URL, values.lanUrl)
                .putExtra(EXTRA_PUBLIC_GATEWAY_URL, values.publicUrl)
                .putExtra(EXTRA_GATEWAY_MODE, values.mode);
        try {
            context.startForegroundService(intent);
        } catch (SecurityException | IllegalStateException ignored) {
            // Foreground-service starts are only requested from the visible activity.
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createMonitorChannel();
        TaskNotificationHelper.createTaskNotificationChannel(this);
        previousActiveTurns = readPreviousActiveTurns();
        try {
            startAsForeground();
        } catch (SecurityException | IllegalStateException ignored) {
            stopSelf();
        }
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
            startAsForeground();
        } catch (SecurityException | IllegalStateException ignored) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (!candidate.sameAs(gatewayConfiguration)) {
            gatewayConfiguration = candidate;
            monitorGeneration++;
            restartPolling();
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
        super.onDestroy();
    }

    private GatewayConfiguration.Values savedGatewayConfiguration() {
        SharedPreferences preferences = getSharedPreferences(TaskNotificationHelper.PREFS, MODE_PRIVATE);
        return GatewayConfiguration.migrate(
                preferences.getString(MainActivity.PREF_LAN_GATEWAY_URL, null),
                preferences.getString(MainActivity.PREF_PUBLIC_GATEWAY_URL, null),
                preferences.getString(MainActivity.PREF_GATEWAY_MODE, null),
                preferences.getString("gateway_url", null));
    }

    private void restartPolling() {
        if (executor != null) executor.shutdownNow();
        ScheduledExecutorService next = Executors.newSingleThreadScheduledExecutor();
        executor = next;
        long generation = monitorGeneration;
        scheduleNextPoll(next, generation, 0L);
    }

    private void scheduleNextPoll(ScheduledExecutorService target, long generation, long delaySeconds) {
        if (target.isShutdown() || generation != monitorGeneration) return;
        target.schedule(() -> {
            long nextDelay = POLL_IDLE_SECONDS;
            try {
                nextDelay = pollSafely(generation);
            } finally {
                if (executor == target && !target.isShutdown() && generation == monitorGeneration) {
                    scheduleNextPoll(target, generation, nextDelay);
                }
            }
        }, delaySeconds, TimeUnit.SECONDS);
    }

    private long pollSafely(long generation) {
        if (System.currentTimeMillis() < nextAuthorizedRetryAt) return POLL_IDLE_SECONDS;
        try {
            GatewaySnapshot current = fetchPreferredOrAlternate();
            if (current == null || generation != monitorGeneration) return POLL_IDLE_SECONDS;
            nextAuthorizedRetryAt = 0L;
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
        } catch (UnauthorizedException exception) {
            if (generation == monitorGeneration) {
                nextAuthorizedRetryAt = System.currentTimeMillis() + UNAUTHORIZED_RETRY_MILLIS;
            }
            return POLL_IDLE_SECONDS;
        } catch (IOException | JSONException | RuntimeException ignored) {
            // Network, malformed payload, and transient cookie failures are safe idle states.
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
                // Pairing cookies belong to an origin. A LAN cookie must not
                // prevent a separately paired public gateway from being tried.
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

    /**
     * A missing relayActivity is an unknown Gateway observation, not evidence
     * that the turn ended. Preserve the last known active turn until the
     * Gateway reports a replacement active turn or a terminal record.
     */
    static Map<String, String> mergedActiveTurns(Map<String, String> previousActive,
                                                  MonitorSnapshot current) {
        Map<String, String> merged = new HashMap<>(previousActive);
        for (Map.Entry<String, Terminal> entry : current.terminals.entrySet()) {
            // An unknown owner can still carry an older terminal turn. Only
            // that exact watched turn ending is evidence to clear its baseline.
            if (entry.getValue().turnId.equals(merged.get(entry.getKey()))) {
                merged.remove(entry.getKey());
            }
        }
        merged.putAll(current.activeTurns);
        return merged;
    }

    /**
     * The unfiltered pending route includes native RPC requests only. Desktop
     * async questions are projected only by the per-thread route, so both are
     * read for active threads. When a thread currently reports an active turn,
     * only choices matching that live turn are actionable; when no active turn is
     * reported for the thread, pending choices still surface so missed prompts
     * remain visible.
     */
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
                // Try the other current threads during this poll and retry this
                // one next time. A failure never clears a known pending choice.
            }
        }
        return new ArrayList<>(actionable.values());
    }

    private List<ActionablePending> fetchPending(String root, String threadId)
            throws IOException, JSONException {
        String suffix = threadId == null ? "" : "?threadId=" + java.net.URLEncoder.encode(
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
        NotificationChannel channel = new NotificationChannel(
                MONITOR_CHANNEL,
                getString(R.string.notification_channel_monitor),
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription(getString(R.string.notification_channel_monitor_description));
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private void startAsForeground() {
        Intent openApp = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this,
                MONITOR_NOTIFICATION_ID,
                openApp,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification notification = new Notification.Builder(this, MONITOR_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle(getString(R.string.notification_monitor_title))
                .setContentText(getString(R.string.notification_monitor_body))
                .setCategory(Notification.CATEGORY_SERVICE)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setContentIntent(contentIntent)
                .build();
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(MONITOR_NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
        } else {
            startForeground(MONITOR_NOTIFICATION_ID, notification);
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

    private static final class HttpResponseException extends IOException {
    }
}
