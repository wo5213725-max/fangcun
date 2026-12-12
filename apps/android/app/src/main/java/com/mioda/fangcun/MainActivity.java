package com.mioda.fangcun;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebBackForwardList;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.URLUtil;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;
import org.json.JSONObject;
import org.json.JSONException;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.net.HttpURLConnection;
import java.net.URL;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.IOException;
import java.io.UnsupportedEncodingException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.Locale;
import java.util.LinkedHashSet;
import java.util.regex.Pattern;

/** A small native shell around a separately hosted Fangcun gateway/PWA. */
public final class MainActivity extends Activity {
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int NOTIFICATION_PERMISSION_REQUEST = 1002;
    private static final int AUDIO_PERMISSION_REQUEST = 1003;
    private static final String PREFS = TaskNotificationHelper.PREFS;
    private static final String PREF_GATEWAY_URL = "gateway_url";
    static final String PREF_LAN_GATEWAY_URL = "gateway_lan_url";
    static final String PREF_PUBLIC_GATEWAY_URL = "gateway_public_url";
    static final String PREF_GATEWAY_MODE = "gateway_mode";
    private static final String EXTRA_THREAD_ID = "notification_thread_id";
    private static final String DEMO_URL = "file:///android_asset/web/index.html?demo=1#/antigravity";
    private static final long DEFERRED_GATEWAY_RECHECK_MS = 2_000L;
    private static final Pattern PAIRING_CODE = Pattern.compile("^[A-Za-z0-9_-]{8,100}$");
    private static final Pattern ARTIFACT_DOWNLOAD_PATH = Pattern.compile(
            "^/api/v1/artifacts/[^/]+/?$");
    private static final Pattern THREAD_MEDIA_DOWNLOAD_PATH = Pattern.compile(
            "^/api/v1/threads/[^/]+/media/[^/]+/?$");
    private static final Pattern PUBLIC_DOWNLOAD_PATH = Pattern.compile(
            "^/downloads/[^/]+/?$");

    private WebView webView;
    private WebView dshView;
    private LinearLayout rootView;
    private FrameLayout fullscreenContainer;
    private View customFullscreenView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private boolean webImmersiveFullscreen;
    private LinearLayout fallbackNavigation;
    private TextView fallbackTasks;
    private TextView fallbackDsh;
    private TextView fallbackSettings;
    private TextView fallbackAntigravity;
    private String fallbackTab = "antigravity";
    private boolean dshSelected;
    private boolean dshNeedsLoad = true;
    private boolean dshHasLoadedPage;
    private boolean dshUnavailable;
    private boolean dshRequestFailed;
    private static final long DSH_RETRY_DELAY_MS = 4_000L;
    private final Handler dshRetryHandler = new Handler(Looper.getMainLooper());
    private final Runnable dshRetry = this::retryUnavailableDsh;
    private String dshError;
    private String codexError;
    private static final String PREF_PROVIDER = "selected_provider";
    private static final String PREF_WEB_BG = "web_bg";
    private static final String PREF_WEB_DARK_ICONS = "web_dark_icons";
    private Boolean webDarkIcons;
    private static final String DSH_DRAFT_SCRIPT = "(() => {const p=document.querySelector('#prompt'); return p && (p.value || p.textContent || '').trim() ? '100' : '000';})()";
    private LinearLayout errorView;
    private TextView errorTitle;
    private Button pairingButton;
    private TextView errorMessage;
    private boolean pairingReturnsToDsh;
    private String gatewayUrl;
    private GatewayConfiguration.Values gatewayConfiguration;
    private String pendingThreadId;
    private String pendingNotificationRoute;
    private boolean demoActive;
    private boolean fallbackAttempted;
    private ValueCallback<Uri[]> fileChooserCallback;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private AppUpdateManager appUpdateManager;
    private DocumentOpenManager documentOpenManager;
    private MediaSaveManager mediaSaveManager;
    private int nativeSafeTop;
    private int nativeSafeBottom;
    private static final long NETWORK_DEBOUNCE_MS = 400L;
    private static final int LAN_FAST_PROBE_TIMEOUT_MS = 1_500;
    private static final int DEFAULT_PROBE_TIMEOUT_MS = 3_000;
    private final ExecutorService gatewayProbeExecutor = Executors.newSingleThreadExecutor();
    private long gatewayProbeGeneration;
    private static volatile boolean appInForeground;
    private boolean activityDestroyed;
    private boolean activityForeground;

    static boolean isAppInForeground() {
        return appInForeground;
    }
    private VoiceRecorderManager voiceRecorderManager;
    private boolean mainFrameFailed;
    private GatewaySwitchRequest deferredGatewaySwitch;
    private String promptedPublicPairingOrigin;
    private final Handler deferredGatewayHandler = new Handler(Looper.getMainLooper());
    private final Runnable deferredGatewayRecheck = this::retryDeferredGatewaySwitch;
    private final Handler networkDebounceHandler = new Handler(Looper.getMainLooper());
    private final Runnable networkReevaluateRunnable = this::reevaluateAutoGateway;
    private String historyClearTargetOrigin;

    static final String COMPOSER_STATE_SCRIPT = "(() => {"
            + "const forms=Array.from(document.querySelectorAll('form.composer,form.ag-composer,form.ag-dialog'));"
            + "if(!forms.length)return '000';"
            + "const text=forms.some(f=>(f.querySelector('textarea')?.value||'').trim().length>0);"
            + "const attachments=forms.some(f=>!!f.querySelector('.attachment-strip,.composer-attachment'));"
            + "const submitting=forms.some(f=>!!f.querySelector('.send-button[aria-label=\"正在发送\"]')||/^(提交中|正在创建)/.test((f.querySelector('button.ag-send')?.textContent||'').trim()));"
            + "return (text?'1':'0')+(attachments?'1':'0')+(submitting?'1':'0');"
            + "})()";

    @Override
    @SuppressLint("SetJavaScriptEnabled")
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        pairingReturnsToDsh = savedInstanceState != null
                && savedInstanceState.getBoolean("pairing_returns_to_dsh", false);
        SharedPreferences prefs = getPreferences();
        if (prefs.contains(PREF_WEB_DARK_ICONS)) {
            webDarkIcons = prefs.getBoolean(PREF_WEB_DARK_ICONS, true);
        }
        configureEdgeToEdge();
        createViews();
        configureWebView();
        configureDshView();
        documentOpenManager = new DocumentOpenManager(this);
        mediaSaveManager = new MediaSaveManager(this);
        mediaSaveManager.createNotificationChannel();
        appUpdateManager = new AppUpdateManager(this);
        appUpdateManager.start();
        voiceRecorderManager = new VoiceRecorderManager(this, new VoiceRecorderManager.Listener() {
            @Override
            public void onStarted() {
                dispatchVoiceEvent("{\"type\":\"started\"}");
            }

            @Override
            public void onLevel(float level) {
                dispatchVoiceEvent(String.format(Locale.US, "{\"type\":\"level\",\"level\":%.3f}", level));
            }

            @Override
            public void onResult(String base64, String mimeType, String fileName, long durationMs) {
                try {
                    JSONObject payload = new JSONObject();
                    payload.put("type", "result");
                    payload.put("base64", base64);
                    payload.put("mimeType", mimeType);
                    payload.put("fileName", fileName);
                    payload.put("durationMs", durationMs);
                    dispatchVoiceEvent(payload.toString());
                } catch (JSONException ignored) {
                    dispatchVoiceEvent("{\"type\":\"error\",\"message\":\"录音结果编码失败。\"}");
                }
            }

            @Override
            public void onCancelled() {
                dispatchVoiceEvent("{\"type\":\"cancelled\"}");
            }

            @Override
            public void onError(String message) {
                try {
                    JSONObject payload = new JSONObject();
                    payload.put("type", "error");
                    payload.put("message", message == null ? "录音失败。" : message);
                    dispatchVoiceEvent(payload.toString());
                } catch (JSONException ignored) {
                    dispatchVoiceEvent("{\"type\":\"error\",\"message\":\"录音失败。\"}");
                }
            }
        });
        TaskNotificationHelper.createTaskNotificationChannel(this);
        requestNotificationPermission();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    this::handleBackNavigation);
        }

        String launchRoute = getIntent().getStringExtra(TaskNotificationHelper.EXTRA_NOTIFICATION_ROUTE);
        pendingNotificationRoute = TaskNotificationHelper.isSafeNotificationRoute(launchRoute)
                ? launchRoute
                : null;
        pendingThreadId = validNotificationIdentifier(getIntent().getStringExtra(EXTRA_THREAD_ID))
                ? getIntent().getStringExtra(EXTRA_THREAD_ID)
                : null;
        if (pendingNotificationRoute != null) {
            fallbackTab = fallbackTabForNotificationRoute(pendingNotificationRoute);
        } else if (pendingThreadId != null) {
            fallbackTab = "tasks";
        }
        gatewayConfiguration = loadAndMigrateGatewayConfiguration();
        dshSelected = pendingNotificationRoute == null && pendingThreadId == null
                && "dsh".equals(getPreferences().getString(PREF_PROVIDER, "antigravity"));
        if (GatewayConfiguration.hasEndpointForMode(gatewayConfiguration, gatewayConfiguration.mode)) {
            loadGateway();
        } else {
            showGatewayDialog(true);
        }
        selectProvider(dshSelected);
        registerNetworkCallback();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        state.putBoolean("pairing_returns_to_dsh", pairingReturnsToDsh);
        super.onSaveInstanceState(state);
    }

    private void createViews() {
        LinearLayout root = new LinearLayout(this);
        rootView = root;
        root.setOrientation(LinearLayout.VERTICAL);
        int savedBg = getPreferences().getInt(PREF_WEB_BG, Color.WHITE);
        root.setBackgroundColor(savedBg);
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            nativeSafeTop = insets.getInsets(WindowInsetsCompat.Type.statusBars()
                    | WindowInsetsCompat.Type.displayCutout()).top;
            // Edge-to-edge WebViews can remain full height when the IME appears.
            // Keep every provider's input area above the actual keyboard, not
            // merely above the system navigation bar.
            nativeSafeBottom = Math.max(
                    insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom,
                    insets.getInsets(WindowInsetsCompat.Type.ime()).bottom);
            updateWebViewInsets();
            return insets;
        });

        webView = new WebView(this);
        webView.setBackgroundColor(savedBg);
        root.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        dshView = new WebView(this);
        dshView.setVisibility(View.GONE);
        root.addView(dshView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        errorView = new LinearLayout(this);
        errorView.setOrientation(LinearLayout.VERTICAL);
        errorView.setGravity(Gravity.CENTER);
        int padding = dp(28);
        errorView.setPadding(padding, padding, padding, padding);
        errorView.setVisibility(View.GONE);

        TextView title = new TextView(this);
        errorTitle = title;
        title.setText(R.string.gateway_unreachable);
        title.setTextSize(22);
        title.setTextColor(Color.rgb(15, 23, 42));
        title.setGravity(Gravity.CENTER);
        errorView.addView(title, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        errorMessage = new TextView(this);
        errorMessage.setTextSize(15);
        errorMessage.setTextColor(Color.rgb(71, 85, 105));
        errorMessage.setGravity(Gravity.CENTER);
        errorMessage.setPadding(0, dp(12), 0, dp(20));
        errorView.addView(errorMessage, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button retry = new Button(this);
        retry.setText(R.string.retry);
        retry.setOnClickListener(v -> {
            if (ProviderPolicy.showDshPreviewNotice(dshSelected, demoActive)) {
                showGatewayDialog(false);
            } else if (dshSelected && gatewayUrl != null) {
                dshError = null;
                dshUnavailable = false;
                dshRetryHandler.removeCallbacks(dshRetry);
                startDshRequest();
                renderProvider();
            } else loadGateway();
        });
        errorView.addView(retry, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button change = new Button(this);
        change.setText(R.string.change_address);
        change.setOnClickListener(v -> showGatewayDialog(false));
        errorView.addView(change, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button pair = new Button(this);
        pairingButton = pair;
        pair.setText(R.string.scan_pairing);
        pair.setOnClickListener(v -> {
            if (dshSelected) showDshPairingDialog();
            else startPairingScan();
        });
        errorView.addView(pair, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        Button preview = new Button(this);
        preview.setText(R.string.preview_interface);
        preview.setOnClickListener(v -> loadDemo());
        errorView.addView(preview, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        root.addView(errorView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        fallbackNavigation = new LinearLayout(this);
        fallbackNavigation.setOrientation(LinearLayout.HORIZONTAL);
        fallbackNavigation.setBackgroundColor(Color.WHITE);
        fallbackAntigravity = fallbackItem("反重力", this::openAntigravity);
        fallbackAntigravity.setOnLongClickListener(v -> { openAntigravity(); return true; });
        fallbackDsh = fallbackItem("DSH", () -> selectProvider(true));
        fallbackTasks = fallbackItem("Codex", this::openCodexTasks);
        fallbackSettings = fallbackItem("设置", this::openCodexSettings);
        fallbackNavigation.setVisibility(View.GONE);
        root.addView(fallbackNavigation, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(48)));
        FrameLayout outer = new FrameLayout(this);
        outer.setBackgroundColor(savedBg);
        outer.addView(root, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        fullscreenContainer = new FrameLayout(this);
        fullscreenContainer.setBackgroundColor(Color.BLACK);
        fullscreenContainer.setVisibility(View.GONE);
        outer.addView(fullscreenContainer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(outer);
    }

    private TextView fallbackItem(String label, Runnable action) {
        TextView item = new TextView(this);
        item.setText(label);
        item.setTextSize(14);
        item.setGravity(Gravity.CENTER);
        item.setClickable(true);
        item.setFocusable(true);
        item.setOnClickListener(v -> action.run());
        fallbackNavigation.addView(item, new LinearLayout.LayoutParams(0, dp(48), 1f));
        return item;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        // Android's document and photo pickers return content:// URIs. WebView
        // must be allowed to read the URI selected by the user so <input
        // type="file"> can expose the actual File to the web composer.
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(true);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSafeBrowsingEnabled(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setUserAgentString(settings.getUserAgentString()
                + " FangcunAndroid/" + BuildConfig.VERSION_NAME);
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        webView.addJavascriptInterface(
                new TaskNotificationBridge(), "FangcunAndroidNotifications");
        webView.addJavascriptInterface(
                new GatewayConfigurationBridge(), "FangcunAndroidGateways");
        webView.addJavascriptInterface(
                new AppUpdateBridge(), "FangcunAndroidUpdater");
        webView.addJavascriptInterface(
                new DocumentBridge(), "FangcunAndroidDocuments");
        webView.addJavascriptInterface(
                new DownloadBridge(), "FangcunAndroidDownloads");
        webView.addJavascriptInterface(
                new AppearanceBridge(), "FangcunAndroidAppearance");
        webView.addJavascriptInterface(
                new VoiceBridge(), "FangcunAndroidVoice");

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, false);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams fileChooserParams) {
                if (fileChooserCallback != null) {
                    fileChooserCallback.onReceiveValue(null);
                }
                fileChooserCallback = callback;
                Intent picker = fileChooserParams.createIntent();
                if (fileChooserParams.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                    picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                try {
                    startActivityForResult(picker, FILE_CHOOSER_REQUEST);
                } catch (ActivityNotFoundException exception) {
                    fileChooserCallback = null;
                    callback.onReceiveValue(null);
                    Toast.makeText(MainActivity.this, R.string.no_file_picker, Toast.LENGTH_SHORT).show();
                }
                return true;
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customFullscreenView != null) {
                    if (callback != null) callback.onCustomViewHidden();
                    return;
                }
                customFullscreenView = view;
                customViewCallback = callback;
                if (fullscreenContainer != null) {
                    fullscreenContainer.removeAllViews();
                    fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                    fullscreenContainer.setVisibility(View.VISIBLE);
                }
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR);
                applyImmersiveSystemBars(true);
            }

            @Override
            public void onHideCustomView() {
                exitCustomFullscreenView();
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            Uri uri = Uri.parse(url);
            if (!isGatewayOrigin(uri)) {
                if ("http".equalsIgnoreCase(uri.getScheme())) {
                    showBlockedHttpMessage();
                } else {
                    openExternalBrowser(uri);
                }
                return;
            }
            enqueueGatewayDownload(uri, userAgent, contentDisposition, mimeType);
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                mainFrameFailed = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                updateWebViewInsets();
                if (historyClearTargetOrigin != null
                        && isGatewayOrigin(historyClearTargetOrigin, url)) {
                    // A gateway switch must never leave a back-stack entry for the
                    // previous paired origin. Same-origin navigation is retained.
                    view.clearHistory();
                    historyClearTargetOrigin = null;
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleNavigation(Uri.parse(url));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        WebResourceError error) {
                if (request.isForMainFrame()) {
                    mainFrameFailed = true;
                    if (isGatewayOrigin(gatewayUrl, request.getUrl().toString())
                            && isFallbackableNetworkError(error.getErrorCode())
                            && tryAlternateGateway()) {
                        return;
                    }
                    showError(getString(R.string.gateway_load_failed, error.getDescription()));
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                            WebResourceResponse response) {
                if (request.isForMainFrame() && response.getStatusCode() >= 500) {
                    mainFrameFailed = true;
                    showError("HTTP " + response.getStatusCode());
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler,
                                           android.net.http.SslError error) {
                mainFrameFailed = true;
                handler.cancel();
                showError(getString(R.string.gateway_load_failed,
                        String.valueOf(error.getPrimaryError())));
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                String previousUrl = view.getUrl();
                ViewGroup parent = (ViewGroup) view.getParent();
                int index = parent.indexOfChild(view);
                ViewGroup.LayoutParams layout = view.getLayoutParams();
                parent.removeView(view);
                view.destroy();
                webView = new WebView(MainActivity.this);
                parent.addView(webView, index, layout);
                configureWebView();
                mainFrameFailed = false;
                renderProvider();
                // The old renderer cannot be reused after Android terminates it.
                if (demoActive) webView.loadUrl(DEMO_URL);
                else if (isGatewayOrigin(gatewayUrl, previousUrl)) webView.loadUrl(previousUrl);
                else loadGateway();
                return true;
            }
        });
    }

    private void updateWebViewInsets() {
        if (webView == null || activityDestroyed) return;
        // Restore Codex's original edge-to-edge header. DSH and native recovery
        // screens still need their controls inset by the Android status bar.
        boolean nativeTop = dshSelected || (errorView != null && errorView.getVisibility() == View.VISIBLE);
        rootView.setPadding(0, nativeTop ? nativeSafeTop : 0, 0, nativeSafeBottom);
        float top = nativeTop ? 0 : nativeSafeTop / getResources().getDisplayMetrics().density;
        webView.evaluateJavascript("document.documentElement && document.documentElement.style.setProperty('--native-safe-top','"
                + top + "px')", null);
    }

    private void selectProvider(boolean dsh) {
        dshSelected = dsh;
        if (dsh) {
            fallbackTab = "dsh";
            getPreferences().edit().putString(PREF_PROVIDER, "dsh").apply();
        } else {
            if ("dsh".equals(fallbackTab)) fallbackTab = fallbackTabForWebViewUrl();
            getPreferences().edit().putString(PREF_PROVIDER, "antigravity").apply();
        }
        if (!dsh) dshRetryHandler.removeCallbacks(dshRetry);
        if (dsh && gatewayUrl == null && !demoActive) {
            dshError = getString(R.string.gateway_required);
        }
        if (dsh && gatewayUrl != null && !demoActive && dshNeedsLoad) {
            dshError = null;
            startDshRequest();
        }
        if (dsh) scheduleDshRetry();
        renderProvider();
        configureEdgeToEdge();
    }

    private String fallbackTabForWebViewUrl() {
        String current = webView == null ? null : webView.getUrl();
        if (current != null) {
            try {
                Uri uri = Uri.parse(current);
                String path = isDemoUri(uri) ? uri.getFragment() : uri.getPath();
                if (path != null) {
                    if (path.startsWith("/threads")) return "tasks";
                    if (path.startsWith("/settings")) return "settings";
                }
            } catch (RuntimeException ignored) {
                // Fall back to the default Antigravity tab.
            }
        }
        return "antigravity";
    }

    private boolean isWebViewAtRoute(String prefix) {
        String current = webView == null ? null : webView.getUrl();
        if (current == null) return false;
        try {
            Uri uri = Uri.parse(current);
            String path;
            if (demoActive && isDemoUri(uri)) {
                path = uri.getFragment();
            } else if (!demoActive && isGatewayOrigin(uri)) {
                path = uri.getPath();
            } else {
                return false;
            }
            return path != null && (prefix.equals(path) || path.startsWith(prefix + "/"));
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private void startDshRequest() {
        if (gatewayUrl == null) return;
        dshView.getSettings().setJavaScriptEnabled(true);
        dshNeedsLoad = false;
        dshRequestFailed = false;
        if (!dshHasLoadedPage) {
            dshError = "正在连接电脑上的 DSH。首次连接可点击“扫码连接 DSH”，扫描电脑 Fangcun 控制中心的二维码。";
            renderProvider();
        }
        // Always a fresh, read-only GET of the integration entry point; never reload a POST.
        dshView.loadUrl(gatewayUrl + "dsh/");
    }

    private void scheduleDshRetry() {
        dshRetryHandler.removeCallbacks(dshRetry);
        if (ProviderPolicy.shouldRetryDsh(activityForeground, dshSelected, dshUnavailable,
                gatewayUrl != null)) dshRetryHandler.postDelayed(dshRetry, DSH_RETRY_DELAY_MS);
    }

    private void retryUnavailableDsh() {
        if (ProviderPolicy.shouldRetryDsh(activityForeground, dshSelected, dshUnavailable,
                gatewayUrl != null)) startDshRequest();
    }

    private void renderProvider() {
        String error = ProviderPolicy.showDshPreviewNotice(dshSelected, demoActive)
                ? "DSH 需要连接电脑，预览模式不包含 DSH。请设置网关地址。"
                : dshSelected ? dshError : codexError;
        webView.setVisibility(!dshSelected && error == null ? View.VISIBLE : View.GONE);
        dshView.setVisibility(dshSelected && error == null ? View.VISIBLE : View.GONE);
        errorView.setVisibility(error == null ? View.GONE : View.VISIBLE);
        fallbackNavigation.setVisibility(error == null ? View.GONE : View.VISIBLE);
        updateFallbackSelection(fallbackTasks, "tasks".equals(fallbackTab));
        updateFallbackSelection(fallbackDsh, "dsh".equals(fallbackTab));
        updateFallbackSelection(fallbackAntigravity, "antigravity".equals(fallbackTab));
        updateFallbackSelection(fallbackSettings, "settings".equals(fallbackTab));
        if (error != null) errorMessage.setText(error);
        errorTitle.setText(dshSelected ? "连接 DSH" : getString(R.string.gateway_unreachable));
        pairingButton.setText(dshSelected ? "扫码连接 DSH" : getString(R.string.scan_pairing));
        updateWebViewInsets();
    }

    private void updateFallbackSelection(TextView item, boolean selected) {
        item.setSelected(selected);
        item.setTextColor(selected ? Color.rgb(37, 99, 235) : Color.rgb(100, 116, 139));
        item.setTypeface(null, selected ? android.graphics.Typeface.BOLD : android.graphics.Typeface.NORMAL);
    }

    private void openCodexSettings() {
        selectProvider(false);
        fallbackTab = "settings";
        if (demoActive) {
            codexError = null;
            webView.loadUrl("file:///android_asset/web/index.html?demo=1#/settings");
            renderProvider();
        } else if (gatewayUrl != null) {
            codexError = null;
            webView.loadUrl(gatewayUrl + "settings");
            renderProvider();
        } else {
            renderProvider();
            showGatewayDialog(false);
        }
    }

    private boolean handleProviderCommand(Uri target) {
        String provider = ProviderPolicy.providerCommand(target.toString());
        if (provider == null) return false;
        if ("antigravity".equals(provider) || "antigravity-settings".equals(provider)) {
            openAntigravity();
            return true;
        }
        if ("codex".equals(provider)) {
            openCodexTasks();
            return true;
        }
        selectProvider("dsh".equals(provider));
        return true;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureDshView() {
        WebSettings settings = dshView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSafeBrowsingEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(dshView, false);
        dshView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return navigateDsh(request.getUrl());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return navigateDsh(Uri.parse(url));
            }
            @Override public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (!dshRequestFailed && isGatewayOrigin(gatewayUrl, url)
                        && ProviderPolicy.isDshPath(Uri.parse(url).getEncodedPath())) {
                    dshHasLoadedPage = true;
                    dshUnavailable = false;
                    dshError = null;
                    dshRetryHandler.removeCallbacks(dshRetry);
                    renderProvider();
                }
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    dshRequestFailed = true;
                    dshUnavailable = ProviderPolicy.retryColdNetworkError(
                            isFallbackableNetworkError(error.getErrorCode()), dshHasLoadedPage);
                    dshRetryHandler.removeCallbacks(dshRetry);
                    showDshError(getString(R.string.gateway_load_failed, error.getDescription()));
                    if (dshUnavailable) scheduleDshRetry();
                }
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (!request.isForMainFrame()) return;
                dshRequestFailed = true;
                if (response.getStatusCode() == 401 || response.getStatusCode() == 403) {
                    dshNeedsLoad = true;
                    dshUnavailable = false;
                    dshRetryHandler.removeCallbacks(dshRetry);
                    dshError = "请点击“扫码连接 DSH”，扫描电脑 Fangcun 控制中心的二维码。DSH 与 Codex 共用配对。";
                    codexError = "Relay 需要配对，请扫描配对二维码。";
                    renderProvider();
                } else if (response.getStatusCode() == 503) {
                    dshUnavailable = !dshHasLoadedPage;
                    // Discard the gateway's retry document so its JavaScript cannot
                    // continue polling while the Activity is backgrounded.
                    view.getSettings().setJavaScriptEnabled(false);
                    view.stopLoading();
                    if (dshUnavailable) view.loadUrl("about:blank");
                    showDshError(dshUnavailable ? "DSH 暂不可用，正在等待服务恢复。"
                            : "DSH 暂不可用，请检查连接后重试。");
                    scheduleDshRetry();
                } else if (response.getStatusCode() >= 400) {
                    dshUnavailable = false;
                    dshRetryHandler.removeCallbacks(dshRetry);
                    showDshError("DSH HTTP " + response.getStatusCode());
                }
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, android.net.http.SslError error) {
                handler.cancel();
                dshRequestFailed = true;
                dshUnavailable = false;
                dshRetryHandler.removeCallbacks(dshRetry);
                showDshError("DSH TLS error " + error.getPrimaryError());
            }
            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                int index = rootView.indexOfChild(view);
                ViewGroup.LayoutParams params = view.getLayoutParams();
                rootView.removeView(view);
                view.destroy();
                dshView = new WebView(MainActivity.this);
                dshHasLoadedPage = false;
                rootView.addView(dshView, index, params);
                configureDshView();
                showDshError("DSH 页面已停止，请重试。");
                renderProvider();
                return true;
            }
        });
        dshView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            Uri uri = Uri.parse(url);
            if (!isGatewayOrigin(uri)) {
                if ("http".equalsIgnoreCase(uri.getScheme())) {
                    showBlockedHttpMessage();
                } else {
                    openExternalBrowser(uri);
                }
                return;
            }
            enqueueGatewayDownload(uri, userAgent, contentDisposition, mimeType);
        });
    }

    private boolean navigateDsh(Uri target) {
        if (handleProviderCommand(target)) return true;
        if (isGatewayOrigin(target) && target.getUserInfo() == null
                && ProviderPolicy.isDshPairingRoute(target.getEncodedPath(),
                target.getEncodedQuery(), target.getEncodedFragment() != null)) {
            showDshPairingDialog();
            return true;
        }
        if (isGatewayOrigin(target) && ProviderPolicy.isDshPath(target.getEncodedPath())) return false;
        if (isGatewayOrigin(target)) {
            String exit = target.getUserInfo() == null
                    ? ProviderPolicy.dshExitRoute(target.getEncodedPath(),
                    target.getEncodedQuery() != null, target.getEncodedFragment() != null) : null;
            if ("tasks".equals(exit)) {
                openCodexTasks();
                return true;
            }
            if ("antigravity".equals(exit)) {
                openAntigravity();
                return true;
            }
            if ("settings".equals(exit)) {
                openCodexSettings();
                return true;
            }
            if ("/pair".equals(target.getPath())) {
                dshNeedsLoad = true;
                dshError = "请点击“扫码连接 DSH”，扫描电脑 Fangcun 控制中心的二维码。";
                codexError = "Relay 需要配对，请扫描配对二维码。";
                renderProvider();
            } else {
                showDshError("DSH 跳转到了代理路径之外，请重试或检查网关配置。");
            }
            return true;
        }
        if ("https".equalsIgnoreCase(target.getScheme()) && !isGatewayOrigin(target)) openExternalBrowser(target);
        else if ("http".equalsIgnoreCase(target.getScheme()) && !isGatewayOrigin(target)) showBlockedHttpMessage();
        return true;
    }

    private void showDshError(String detail) {
        dshError = detail;
        renderProvider();
    }

    private boolean handleNavigation(Uri target) {
        if (handleProviderCommand(target)) return true;
        if (isGatewayOrigin(target) && target.getUserInfo() == null
                && "antigravity".equals(ProviderPolicy.dshExitRoute(target.getEncodedPath(),
                target.getEncodedQuery() != null, target.getEncodedFragment() != null))) {
            fallbackTab = "antigravity";
        }
        if (isGatewayOrigin(target) && ProviderPolicy.isDshPath(target.getEncodedPath())) {
            selectProvider(true);
            return true;
        }
        if (isPairingScanUri(target)) {
            startPairingScan();
            return true;
        }
        if (isSettingsUri(target)) {
            showGatewayDialog(false);
            return true;
        }
        if (isDemoUri(target)) {
            return false;
        }
        if (isGatewayOrigin(target)) {
            if (isGatewayDownloadPath(target.getPath())) {
                enqueueGatewayDownload(
                        target,
                        webView.getSettings().getUserAgentString(),
                        null,
                        null);
                return true;
            }
            return false;
        }
        if ("http".equalsIgnoreCase(target.getScheme())) {
            showBlockedHttpMessage();
        } else if ("https".equalsIgnoreCase(target.getScheme())) {
            openExternalBrowser(target);
        }
        return true;
    }

    static boolean isGatewayDownloadPath(String path) {
        return path != null
                && (PUBLIC_DOWNLOAD_PATH.matcher(path).matches()
                || ARTIFACT_DOWNLOAD_PATH.matcher(path).matches()
                || THREAD_MEDIA_DOWNLOAD_PATH.matcher(path).matches());
    }

    static boolean isPublicDownloadPath(String path) {
        return path != null && PUBLIC_DOWNLOAD_PATH.matcher(path).matches();
    }

    private void enqueueGatewayDownload(Uri uri, String userAgent,
                                        String contentDisposition, String mimeType) {
        String url = uri.toString();
        String suggestedName = uri.getQueryParameter("filename");
        String filename = isSafeDownloadName(suggestedName)
                ? suggestedName
                : URLUtil.guessFileName(url, contentDisposition, mimeType);
        if (mediaSaveManager == null) {
            Toast.makeText(this, R.string.download_fallback_browser, Toast.LENGTH_LONG).show();
            openExternalBrowser(uri);
            return;
        }
        mediaSaveManager.save(gatewayUrl, url, filename, mimeType, userAgent, true, null);
    }

    static boolean isSafeDownloadName(String value) {
        return value != null
                && !value.isBlank()
                && value.length() <= 255
                && value.indexOf('/') < 0
                && value.indexOf('\\') < 0
                && value.indexOf('\u0000') < 0;
    }

    private void showBlockedHttpMessage() {
        Toast.makeText(this, R.string.external_http_blocked, Toast.LENGTH_LONG).show();
    }

    private void openAntigravity() {
        selectProvider(false);
        fallbackTab = "antigravity";
        getPreferences().edit().putString(PREF_PROVIDER, "antigravity").apply();
        if (demoActive) {
            codexError = null;
            if (!isWebViewAtRoute("/antigravity")) {
                webView.loadUrl("file:///android_asset/web/index.html?demo=1#/antigravity");
            }
        } else if (gatewayUrl != null) {
            if (codexError != null || !isWebViewAtRoute("/antigravity")) {
                codexError = null;
                webView.loadUrl(gatewayUrl + "antigravity");
            }
        } else {
            showGatewayDialog(false);
        }
        renderProvider();
    }

    private void openCodexTasks() {
        selectProvider(false);
        fallbackTab = "tasks";
        getPreferences().edit().putString(PREF_PROVIDER, "codex").apply();
        if (demoActive) {
            codexError = null;
            if (!isWebViewAtRoute("/threads")) {
                webView.loadUrl("file:///android_asset/web/index.html?demo=1#/threads");
            }
        } else if (gatewayUrl != null) {
            if (codexError != null || !isWebViewAtRoute("/threads")) {
                codexError = null;
                webView.loadUrl(gatewayUrl + "threads");
            }
        } else {
            showGatewayDialog(false);
        }
        renderProvider();
    }

    private void openExternalBrowser(Uri target) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, target));
        } catch (ActivityNotFoundException exception) {
            Toast.makeText(this, R.string.no_browser, Toast.LENGTH_SHORT).show();
        }
    }

    private boolean isSettingsUri(Uri uri) {
        return "fangcun".equalsIgnoreCase(uri.getScheme())
                && "settings".equalsIgnoreCase(uri.getHost())
                && "/gateway".equals(uri.getPath());
    }

    private boolean isPairingScanUri(Uri uri) {
        return "fangcun".equalsIgnoreCase(uri.getScheme())
                && "pair".equalsIgnoreCase(uri.getHost())
                && "/scan".equals(uri.getPath());
    }

    private void showDshPairingDialog() {
        new AlertDialog.Builder(this)
                .setTitle("扫码连接 DSH")
                .setMessage("请扫描电脑 Fangcun 控制中心里的配对二维码。DSH 与 Codex 共用连接，配对完成后会自动返回 DSH。")
                .setPositiveButton("开始扫码", (dialog, which) -> startPairingScan(true))
                .setNeutralButton("连接地址", (dialog, which) -> showGatewayDialog(false))
                .setNegativeButton(R.string.cancel, null)
                .show();
    }

    private void startPairingScan() {
        Uri current = webView.getUrl() == null ? null : Uri.parse(webView.getUrl());
        boolean returning = current != null && isGatewayOrigin(current)
                && ProviderPolicy.isDshPairingRoute(current.getEncodedPath(),
                current.getEncodedQuery(), current.getEncodedFragment() != null);
        startPairingScan(dshSelected || returning);
    }

    private void startPairingScan(boolean returnToDsh) {
        pairingReturnsToDsh = returnToDsh;
        new IntentIntegrator(this)
                .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
                .setPrompt(returnToDsh ? "扫描电脑 Fangcun 控制中心的二维码，连接 DSH"
                        : getString(R.string.scan_pairing_prompt))
                .setBeepEnabled(false)
                .setBarcodeImageEnabled(false)
                .setOrientationLocked(false)
                .initiateScan();
    }

    private void applyPairingScan(String contents) {
        PairingScanResult result = parseScannedPairing(
                contents,
                gatewayConfiguration == null ? null : gatewayConfiguration.lanUrl,
                gatewayConfiguration == null ? null : gatewayConfiguration.publicUrl,
                gatewayUrl);
        if (result == null) {
            Toast.makeText(this, R.string.invalid_pairing_qr, Toast.LENGTH_LONG).show();
            return;
        }
        requestPairingGateway(result);
    }

    private void requestPairingGateway(PairingScanResult pairing) {
        String source = gatewayUrl;
        if (source == null || isGatewayOrigin(source, pairing.gatewayRoot)) {
            loadPairingGateway(pairing);
            return;
        }
        checkDrafts(source, composer -> {
            if (activityDestroyed || !source.equals(gatewayUrl)) return;
            if (!composer.blocksOriginSwitch()) {
                loadPairingGateway(pairing);
                return;
            }
            confirmManualGatewaySwitch(composer, () -> loadPairingGateway(pairing));
        });
    }

    /** A QR code is an explicit pairing action, never an automatic credential migration. */
    private void loadPairingGateway(PairingScanResult pairing) {
        invalidateGatewayProbe();
        if (gatewayConfiguration == null
                || !GatewayConfiguration.hasEndpointForMode(gatewayConfiguration, GatewayConfiguration.MODE_AUTO)) {
            saveGatewayConfiguration(new GatewayConfiguration.Values(
                    GatewayConfiguration.isValidLan(pairing.gatewayRoot) ? pairing.gatewayRoot : null,
                    GatewayConfiguration.isValidPublic(pairing.gatewayRoot) ? pairing.gatewayRoot : null,
                    GatewayConfiguration.MODE_AUTO));
        }
        boolean changedOrigin = gatewayUrl != null
                && !isGatewayOrigin(pairing.gatewayRoot, gatewayUrl);
        if (changedOrigin) resetDsh();
        setGateway(pairing.gatewayRoot);
        deferredGatewaySwitch = null;
        promptedPublicPairingOrigin = null;
        cancelDeferredGatewayRecheck();
        demoActive = false;
        codexError = null;
        selectProvider(false);
        if (changedOrigin) {
            historyClearTargetOrigin = gatewayUrl;
            webView.clearHistory();
        }
        String pairingQuery = pairingReturnsToDsh ? "?next=dsh" : "";
        pairingReturnsToDsh = false;
        webView.loadUrl(gatewayUrl + "pair" + pairingQuery + "#pair=" + Uri.encode(pairing.code));
        CompletionMonitorService.start(this, gatewayConfiguration.lanUrl,
                gatewayConfiguration.publicUrl, gatewayConfiguration.mode);
    }

    static PairingScanResult parseScannedPairing(String contents, String currentGateway) {
        return parseScannedPairing(contents, currentGateway, null, currentGateway);
    }

    static PairingScanResult parseScannedPairing(String contents, String lanGateway,
                                                 String publicGateway, String currentGateway) {
        if (contents == null) {
            return null;
        }
        String value = contents.trim();
        if (PAIRING_CODE.matcher(value).matches()) {
            return isValidGatewayUrl(currentGateway) ? new PairingScanResult(currentGateway, value) : null;
        }
        try {
            URI scanned = new URI(value);
            String matchingGateway = isGatewayOrigin(lanGateway, value) ? lanGateway
                    : isGatewayOrigin(publicGateway, value) ? publicGateway : null;
            // An explicit first scan supplies the origin. Once configured,
            // continue accepting only the saved endpoints, as before.
            if (matchingGateway == null && !isValidGatewayUrl(lanGateway)
                    && !isValidGatewayUrl(publicGateway) && !isValidGatewayUrl(currentGateway)) {
                String scannedGateway = canonicalGatewayUrl(value);
                if (isValidGatewayUrl(scannedGateway)) matchingGateway = scannedGateway;
            }
            if (matchingGateway == null
                    || scanned.getRawUserInfo() != null
                    || scanned.getRawQuery() != null
                    || !"/pair".equals(scanned.getRawPath())) {
                return null;
            }
            String fragment = scanned.getRawFragment();
            if (fragment == null || !fragment.startsWith("pair=") || fragment.length() <= 5) {
                return null;
            }
            String code = fragment.substring(5);
            if (!PAIRING_CODE.matcher(code).matches()) {
                return null;
            }
            return new PairingScanResult(matchingGateway, code);
        } catch (URISyntaxException | RuntimeException ignored) {
            return null;
        }
    }

    static final class PairingScanResult {
        final String gatewayRoot;
        final String code;

        PairingScanResult(String gatewayRoot, String code) {
            this.gatewayRoot = gatewayRoot;
            this.code = code;
        }
    }

    static final class ComposerState {
        final boolean hasText;
        final boolean hasAttachments;
        final boolean submitting;

        ComposerState(boolean hasText, boolean hasAttachments, boolean submitting) {
            this.hasText = hasText;
            this.hasAttachments = hasAttachments;
            this.submitting = submitting;
        }

        static ComposerState fromJavascriptValue(String value) {
            String state = value == null ? "" : value.trim().replace("\"", "");
            if (state.length() != 3 || !state.matches("[01]{3}")) {
                // An unavailable WebView reply must not turn into an implicit
                // cross-origin discard of a possibly dirty composer.
                return new ComposerState(false, false, true);
            }
            return new ComposerState(state.charAt(0) == '1', state.charAt(1) == '1',
                    state.charAt(2) == '1');
        }

        boolean blocksOriginSwitch() {
            return hasText || hasAttachments || submitting;
        }
    }

    private static final class GatewaySwitchRequest {
        final String target;
        final String source;
        final boolean requirePreferredTarget;

        GatewaySwitchRequest(String target, String source, boolean requirePreferredTarget) {
            this.target = target;
            this.source = source;
            this.requirePreferredTarget = requirePreferredTarget;
        }

        @Override
        public boolean equals(Object other) {
            if (!(other instanceof GatewaySwitchRequest)) return false;
            GatewaySwitchRequest that = (GatewaySwitchRequest) other;
            return target.equals(that.target) && source.equals(that.source)
                    && requirePreferredTarget == that.requirePreferredTarget;
        }

        @Override
        public int hashCode() {
            int result = target.hashCode();
            result = 31 * result + source.hashCode();
            return 31 * result + (requirePreferredTarget ? 1 : 0);
        }
    }

    private boolean isGatewayOrigin(Uri target) {
        return isGatewayOrigin(gatewayUrl, target == null ? null : target.toString());
    }

    private boolean isDemoUri(Uri target) {
        return "file".equalsIgnoreCase(target.getScheme())
                && target.getPath() != null
                && target.getPath().startsWith("/android_asset/web/");
    }

    private void loadGateway() {
        if (gatewayConfiguration == null) {
            showGatewayDialog(true);
            return;
        }
        String preferred = GatewayConfiguration.preferred(gatewayConfiguration, hasValidatedWifi());
        if (preferred == null) {
            showGatewayDialog(true);
            return;
        }
        if (GatewayConfiguration.MODE_AUTO.equals(gatewayConfiguration.mode)
                && gatewayUrl != null
                && GatewayAutoSwitchPolicy.target(gatewayConfiguration, gatewayUrl,
                hasValidatedWifi()) != null) {
            requestAutoGatewaySwitch();
            return;
        }
        loadGatewayAt(preferred);
    }

    private void loadGatewayAt(String root) {
        invalidateGatewayProbe();
        mainFrameFailed = false;
        boolean changedOrigin = gatewayUrl != null && !isGatewayOrigin(root, gatewayUrl);
        String relativeRoute = changedOrigin
                ? safeRelativeGatewayRoute(gatewayUrl, webView.getUrl()) : null;
        if (changedOrigin) resetDsh();
        setGateway(root);
        deferredGatewaySwitch = null;
        promptedPublicPairingOrigin = null;
        cancelDeferredGatewayRecheck();
        fallbackAttempted = false;
        demoActive = false;
        CompletionMonitorService.start(this, gatewayConfiguration.lanUrl,
                gatewayConfiguration.publicUrl, gatewayConfiguration.mode);
        codexError = null;
        renderProvider();
        if (changedOrigin) {
            historyClearTargetOrigin = gatewayUrl;
            webView.clearHistory();
        }
        String targetRoute = pendingNotificationRoute;
        pendingNotificationRoute = null;
        String targetThread = pendingThreadId;
        pendingThreadId = null;
        if (targetRoute != null) {
            webView.loadUrl(gatewayUrl + targetRoute.substring(1));
        } else {
            webView.loadUrl(targetThread == null
                    ? relativeRoute == null ? gatewayUrl : gatewayUrl + relativeRoute.substring(1)
                    : gatewayUrl + "threads/" + Uri.encode(targetThread));
        }
        if (dshSelected && dshNeedsLoad) {
            dshError = null;
            startDshRequest();
            renderProvider();
        }
    }

    private boolean tryAlternateGateway() {
        if (fallbackAttempted || gatewayConfiguration == null) return false;
        String alternate = GatewayConfiguration.alternate(gatewayConfiguration, gatewayUrl);
        if (alternate == null) return false;
        fallbackAttempted = true;
        requestGatewaySwitchAfterHealthCheck(alternate, gatewayUrl, false);
        return true;
    }

    private final class TaskNotificationBridge {
        @JavascriptInterface
        public void notifyTaskEvent(String event, String threadId, String turnId) {
            if (!isKnownNotificationEvent(event)
                    || !validNotificationIdentifier(threadId)
                    || !validNotificationIdentifier(turnId)) {
                return;
            }
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) {
                    return;
                }
                String currentUrl = webView.getUrl();
                if (!isGatewayOrigin(gatewayUrl, currentUrl)) {
                    return;
                }
                TaskNotificationHelper.showCompleted(MainActivity.this, threadId, turnId);
            });
        }

        @JavascriptInterface
        public String getMonitorStatus() {
            return CompletionMonitorService.getStatusJson(MainActivity.this);
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                if (!isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(
                            new String[]{Manifest.permission.POST_NOTIFICATIONS},
                            NOTIFICATION_PERMISSION_REQUEST);
                } else {
                    openSystemNotificationSettings();
                }
            });
        }

        @JavascriptInterface
        public void openNotificationSettings() {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                if (!isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                openSystemNotificationSettings();
            });
        }

        @JavascriptInterface
        public void requestIgnoreBatteryOptimizations() {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                if (!isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                openBatteryOptimizationSettings();
            });
        }

        @JavascriptInterface
        public void openAppDetailsSettings() {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                if (!isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                openSystemAppDetails();
            });
        }

        @JavascriptInterface
        public boolean showLocalTestNotification() {
            return TaskNotificationHelper.showLocalTest(MainActivity.this);
        }

        @JavascriptInterface
        public void reconnectMonitor() {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                if (!isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                if (!demoActive && gatewayConfiguration != null) {
                    CompletionMonitorService.ensureRunningOrSync(
                            MainActivity.this,
                            gatewayConfiguration.lanUrl,
                            gatewayConfiguration.publicUrl,
                            gatewayConfiguration.mode);
                }
            });
        }
    }

    private void openSystemNotificationSettings() {
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
        try {
            startActivity(intent);
        } catch (ActivityNotFoundException ignored) {
            openSystemAppDetails();
        }
    }

    @SuppressLint("BatteryLife")
    private void openBatteryOptimizationSettings() {
        if (!TaskNotificationHelper.isIgnoringBatteryOptimizations(this)) {
            Intent request = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                    .setData(Uri.parse("package:" + getPackageName()));
            try {
                startActivity(request);
                return;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Fall back to system settings page on restricted ROMs.
            }
        }
        try {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        } catch (ActivityNotFoundException ignored) {
            openSystemAppDetails();
        }
    }

    private void openSystemAppDetails() {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                .setData(Uri.parse("package:" + getPackageName()));
        try {
            startActivity(intent);
        } catch (ActivityNotFoundException ignored) {
            // No system settings activity available.
        }
    }

    private static String fallbackTabForNotificationRoute(String route) {
        if (route == null) return "antigravity";
        if (route.startsWith("/threads") || route.equals("/pending")) return "tasks";
        if (route.startsWith("/dsh-workspace")) return "dsh";
        if (route.equals("/settings")) return "settings";
        return "antigravity";
    }

    private final class GatewayConfigurationBridge {
        @JavascriptInterface
        public void configureGateways(String lanUrl, String publicUrl) {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                if (!isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                String lan = blankToNull(lanUrl);
                String publicOrigin = blankToNull(publicUrl);
                if ((lan != null && !GatewayConfiguration.isValidLan(lan))
                        || (publicOrigin != null && !GatewayConfiguration.isValidPublic(publicOrigin))
                        || (lan == null && publicOrigin == null)) {
                    return;
                }
                String mode = gatewayConfiguration == null ? GatewayConfiguration.MODE_AUTO
                        : gatewayConfiguration.mode;
                saveGatewayConfiguration(new GatewayConfiguration.Values(lan, publicOrigin, mode));
                if (GatewayConfiguration.MODE_AUTO.equals(mode)) {
                    requestAutoGatewaySwitch();
                }
            });
        }
    }

    private final class DocumentBridge {
        @JavascriptInterface
        public boolean supportsHtml() {
            return true;
        }

        @JavascriptInterface
        public void openDocument(String requestId, String url, String fileName) {
            if (requestId == null || requestId.length() > 128) return;
            runOnUiThread(() -> {
                if (activityDestroyed || !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                documentOpenManager.open(gatewayUrl, url, fileName,
                        webView.getSettings().getUserAgentString(), (status, message) -> {
                            if (activityDestroyed || !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                            try {
                                JSONObject result = new JSONObject();
                                result.put("requestId", requestId);
                                result.put("status", status);
                                result.put("message", message);
                                webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('fangcun-document-result',{detail:"
                                        + result + "}))", null);
                            } catch (JSONException ignored) {
                                // All result fields are bounded strings.
                            }
                        });
            });
        }
    }

    private final class DownloadBridge {
        @JavascriptInterface
        public void saveFile(String requestId, String url, String fileName) {
            if (requestId == null || requestId.length() > 128) return;
            runOnUiThread(() -> {
                if (activityDestroyed || !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                mediaSaveManager.save(
                        gatewayUrl,
                        url,
                        fileName,
                        null,
                        webView.getSettings().getUserAgentString(),
                        false,
                        (status, message, displayPath, locationLabel, downloadId) -> {
                            if (activityDestroyed || !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                            try {
                                JSONObject result = new JSONObject();
                                result.put("requestId", requestId);
                                result.put("status", status);
                                result.put("message", message);
                                result.put("displayPath", displayPath);
                                result.put("locationLabel", locationLabel);
                                result.put("downloadId", downloadId);
                                webView.evaluateJavascript(
                                        "window.dispatchEvent(new CustomEvent('fangcun-download-result',{detail:"
                                                + result + "}))",
                                        null);
                            } catch (JSONException ignored) {
                                // All result fields are bounded strings.
                            }
                        });
            });
        }

        @JavascriptInterface
        public void openSaved(String downloadId) {
            if (downloadId == null || downloadId.length() > 128) return;
            runOnUiThread(() -> {
                if (activityDestroyed || !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                mediaSaveManager.openSaved(downloadId);
            });
        }
    }

    private final class AppUpdateBridge {
        @JavascriptInterface
        public void installUpdate(String apkUrl, String sha256) {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                if (!isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                appUpdateManager.downloadAndInstall(
                        gatewayUrl, apkUrl, sha256, webView.getSettings().getUserAgentString());
            });
        }
    }

    private final class AppearanceBridge {
        @JavascriptInterface
        public boolean isSystemNight() {
            return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                    == Configuration.UI_MODE_NIGHT_YES;
        }

        @JavascriptInterface
        public void setSystemBars(boolean darkIcons, String background) {
            final int color;
            try {
                if (background == null || !background.trim().matches("#[0-9A-Fa-f]{6}")) return;
                color = Color.parseColor(background.trim());
            } catch (IllegalArgumentException ignored) {
                return;
            }
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                webDarkIcons = darkIcons;
                getPreferences().edit()
                        .putInt(PREF_WEB_BG, color)
                        .putBoolean(PREF_WEB_DARK_ICONS, darkIcons)
                        .apply();
                if (rootView != null) rootView.setBackgroundColor(color);
                if (webView != null) webView.setBackgroundColor(color);
                configureEdgeToEdge();
            });
        }

        @JavascriptInterface
        public void setImmersiveFullscreen(boolean enabled, String orientation) {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed()) return;
                webImmersiveFullscreen = enabled;
                if (enabled) {
                    if ("landscape".equals(orientation)) {
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                    } else if ("portrait".equals(orientation)) {
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
                    } else {
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR);
                    }
                    applyImmersiveSystemBars(true);
                } else {
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                    applyImmersiveSystemBars(false);
                }
            });
        }
    }

    private void dispatchVoiceEvent(String jsonPayload) {
        runOnUiThread(() -> {
            if (activityDestroyed || isFinishing() || isDestroyed() || webView == null) return;
            String script = "window.dispatchEvent(new CustomEvent('fangcun-voice',{detail:" + jsonPayload + "}))";
            webView.evaluateJavascript(script, null);
        });
    }

    private final class VoiceBridge {
        @JavascriptInterface
        public boolean isAvailable() {
            return true;
        }

        @JavascriptInterface
        public boolean hasPermission() {
            return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        }

        @JavascriptInterface
        public void start() {
            runOnUiThread(() -> {
                if (activityDestroyed || isFinishing() || isDestroyed() || voiceRecorderManager == null) return;
                if (!demoActive && !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    dispatchVoiceEvent("{\"type\":\"permission-requested\"}");
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, AUDIO_PERMISSION_REQUEST);
                    return;
                }
                voiceRecorderManager.start();
            });
        }

        @JavascriptInterface
        public void stop() {
            runOnUiThread(() -> {
                if (activityDestroyed || voiceRecorderManager == null) return;
                if (!demoActive && !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                voiceRecorderManager.stop();
            });
        }

        @JavascriptInterface
        public void cancel() {
            runOnUiThread(() -> {
                if (activityDestroyed || voiceRecorderManager == null) return;
                if (!demoActive && !isGatewayOrigin(gatewayUrl, webView.getUrl())) return;
                voiceRecorderManager.cancel();
            });
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == AUDIO_PERMISSION_REQUEST) {
            boolean granted = grantResults != null
                    && grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            dispatchVoiceEvent("{\"type\":\"permission\",\"granted\":" + granted + "}");
        } else if (requestCode == NOTIFICATION_PERMISSION_REQUEST) {
            if (!demoActive && gatewayConfiguration != null
                    && GatewayConfiguration.hasEndpointForMode(gatewayConfiguration, gatewayConfiguration.mode)) {
                CompletionMonitorService.ensureRunningOrSync(
                        this,
                        gatewayConfiguration.lanUrl,
                        gatewayConfiguration.publicUrl,
                        gatewayConfiguration.mode);
            }
        }
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(
                    new String[]{Manifest.permission.POST_NOTIFICATIONS},
                    NOTIFICATION_PERMISSION_REQUEST);
        }
    }


    static boolean isKnownNotificationEvent(String event) {
        return "turn_completed".equals(event);
    }

    static boolean validNotificationIdentifier(String value) {
        if (value == null || value.isEmpty() || value.length() > 160) {
            return false;
        }
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (!(character >= 'a' && character <= 'z')
                    && !(character >= 'A' && character <= 'Z')
                    && !(character >= '0' && character <= '9')
                    && character != '-' && character != '_' && character != '.') {
                return false;
            }
        }
        return true;
    }

    static String notificationKey(String event, String threadId, String turnId) {
        return isKnownNotificationEvent(event)
                && validNotificationIdentifier(threadId)
                && validNotificationIdentifier(turnId)
                ? event + ":" + threadId + ":" + turnId
                : null;
    }

    private void loadDemo() {
        invalidateGatewayProbe();
        demoActive = true;
        stopService(new Intent(this, CompletionMonitorService.class));
        codexError = null;
        selectProvider(false);
        webView.loadUrl(DEMO_URL);
    }

    private void showError(String detail) {
        webView.stopLoading();
        codexError = detail;
        renderProvider();
    }

    private void showGatewayDialog(boolean firstLaunch) {
        int margin = dp(24);
        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(margin, 0, margin, 0);

        TextView lanLabel = gatewayLabel(R.string.lan_gateway_label);
        EditText lanInput = gatewayInput(R.string.lan_gateway_label, R.string.gateway_hint,
                gatewayConfiguration == null ? null : gatewayConfiguration.lanUrl);
        TextView publicLabel = gatewayLabel(R.string.public_gateway_label);
        EditText publicInput = gatewayInput(R.string.public_gateway_label, R.string.gateway_hint,
                gatewayConfiguration == null ? null : gatewayConfiguration.publicUrl);
        container.addView(lanLabel, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        container.addView(lanInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        container.addView(publicLabel, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        container.addView(publicInput, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        RadioGroup modes = new RadioGroup(this);
        modes.setOrientation(RadioGroup.VERTICAL);
        RadioButton auto = modeButton(R.string.gateway_mode_auto, GatewayConfiguration.MODE_AUTO);
        RadioButton lan = modeButton(R.string.gateway_mode_lan, GatewayConfiguration.MODE_LAN);
        RadioButton publicOrigin = modeButton(R.string.gateway_mode_public, GatewayConfiguration.MODE_PUBLIC);
        modes.addView(auto);
        modes.addView(lan);
        modes.addView(publicOrigin);
        String mode = gatewayConfiguration == null ? GatewayConfiguration.MODE_AUTO : gatewayConfiguration.mode;
        modes.check(GatewayConfiguration.MODE_LAN.equals(mode) ? lan.getId()
                : GatewayConfiguration.MODE_PUBLIC.equals(mode) ? publicOrigin.getId() : auto.getId());
        container.addView(modes, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(firstLaunch ? R.string.set_gateway_title : R.string.change_gateway_title)
                .setMessage(R.string.gateway_prompt)
                .setView(container)
                .setNegativeButton(firstLaunch ? R.string.preview_interface : R.string.cancel,
                        firstLaunch ? (ignored, which) -> loadDemo() : null)
                .setNeutralButton(R.string.scan_pairing, (ignored, which) -> startPairingScan())
                .setPositiveButton(R.string.save, null)
                .create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener(view -> {
                    String lanValue = blankToNull(lanInput.getText().toString());
                    String publicValue = blankToNull(publicInput.getText().toString());
                    if (lanValue != null && !GatewayConfiguration.isValidLan(lanValue)) {
                        lanInput.setError(getString(R.string.invalid_lan_gateway));
                        return;
                    }
                    if (publicValue != null && !GatewayConfiguration.isValidPublic(publicValue)) {
                        publicInput.setError(getString(R.string.invalid_public_gateway));
                        return;
                    }
                    String selectedMode = modes.getCheckedRadioButtonId() == lan.getId()
                            ? GatewayConfiguration.MODE_LAN
                            : modes.getCheckedRadioButtonId() == publicOrigin.getId()
                            ? GatewayConfiguration.MODE_PUBLIC : GatewayConfiguration.MODE_AUTO;
                    GatewayConfiguration.Values values = new GatewayConfiguration.Values(
                            lanValue, publicValue, selectedMode);
                    if (!GatewayConfiguration.hasEndpointForMode(values, selectedMode)) {
                        Toast.makeText(this, R.string.gateway_mode_unavailable, Toast.LENGTH_LONG).show();
                        return;
                    }
                    saveGatewayConfiguration(values);
                    dialog.dismiss();
                    String selectedGateway = GatewayConfiguration.preferred(values, hasValidatedWifi());
                    if (selectedGateway != null) {
                        requestGatewayNavigation(selectedGateway, false, false);
                    }
                }));
        dialog.setOnDismissListener(ignored -> {
            if (firstLaunch && gatewayUrl == null && !demoActive) {
                showError(getString(R.string.gateway_required));
            }
        });
        dialog.show();
    }

    private SharedPreferences getPreferences() {
        return getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    private EditText gatewayInput(int label, int hint, String value) {
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint(hint);
        input.setContentDescription(getString(label));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(value == null ? "" : value);
        input.setSelectAllOnFocus(false);
        return input;
    }

    private TextView gatewayLabel(int label) {
        TextView view = new TextView(this);
        view.setText(label);
        view.setTextSize(14);
        view.setPadding(0, dp(8), 0, 0);
        return view;
    }

    private RadioButton modeButton(int label, String value) {
        RadioButton button = new RadioButton(this);
        button.setId(View.generateViewId());
        button.setText(label);
        button.setTag(value);
        return button;
    }

    private GatewayConfiguration.Values loadAndMigrateGatewayConfiguration() {
        SharedPreferences preferences = getPreferences();
        GatewayConfiguration.Values values = GatewayConfiguration.migrate(
                preferences.getString(PREF_LAN_GATEWAY_URL, null),
                preferences.getString(PREF_PUBLIC_GATEWAY_URL, null),
                preferences.getString(PREF_GATEWAY_MODE, null),
                preferences.getString(PREF_GATEWAY_URL, null));
        saveGatewayConfiguration(values);
        return values;
    }

    private void saveGatewayConfiguration(GatewayConfiguration.Values values) {
        gatewayConfiguration = values;
        SharedPreferences.Editor editor = getPreferences().edit()
                .putString(PREF_GATEWAY_MODE, values.mode);
        putOptionalString(editor, PREF_LAN_GATEWAY_URL, values.lanUrl);
        putOptionalString(editor, PREF_PUBLIC_GATEWAY_URL, values.publicUrl);
        String legacy = values.lanUrl != null ? values.lanUrl : values.publicUrl;
        putOptionalString(editor, PREF_GATEWAY_URL, legacy);
        editor.apply();
    }

    private static void putOptionalString(SharedPreferences.Editor editor, String key, String value) {
        if (value == null) editor.remove(key); else editor.putString(key, value);
    }

    private static String blankToNull(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private void setGateway(String url) {
        demoActive = false;
        gatewayUrl = canonicalGatewayUrl(url);
    }

    /**
     * Auto mode is allowed to change a visible WebView only after the target
     * origin has accepted the WebView's own pairing cookie on its health route.
     */
    private void requestAutoGatewaySwitch() {
        if (gatewayConfiguration == null
                || !GatewayConfiguration.MODE_AUTO.equals(gatewayConfiguration.mode)
                || gatewayUrl == null) {
            return;
        }
        boolean validatedWifi = hasValidatedWifi();
        String target = GatewayAutoSwitchPolicy.target(gatewayConfiguration, gatewayUrl, validatedWifi);
        String lanUrl = gatewayConfiguration.lanUrl;
        if (!validatedWifi && hasAnyWifiTransport() && lanUrl != null) {
            if (isGatewayOrigin(lanUrl, gatewayUrl)) {
                probeUnvalidatedWifiLanThenFallback(lanUrl, gatewayUrl, target);
                return;
            }
            if (target == null) {
                probeUnvalidatedWifiLanThenFallback(lanUrl, gatewayUrl, null);
                return;
            }
        }
        if (target == null) {
            invalidateGatewayProbe();
            return;
        }
        requestGatewaySwitchAfterHealthCheck(target, gatewayUrl, true);
    }

    /**
     * Checks the visible composer before a cross-origin navigation. Automatic
     * changes wait for a clean composer; an explicit address change asks first.
     * The web app keeps its own origin-scoped draft, so native code never copies
     * text or attachments into another gateway's storage.
     */
    private void requestGatewayNavigation(String target, boolean automatic,
                                          boolean requirePreferredTarget) {
        if (target == null) return;
        String source = gatewayUrl;
        if (source == null || isGatewayOrigin(source, target)) {
            loadGatewayAt(target);
            return;
        }
        checkDrafts(source, composer -> {
            if (activityDestroyed || !source.equals(gatewayUrl)) return;
            if (!composer.blocksOriginSwitch()) {
                loadGatewayAt(target);
                return;
            }
            if (automatic) {
                deferAutomaticGatewaySwitch(target, source, requirePreferredTarget);
                return;
            }
            confirmManualGatewaySwitch(composer, () -> loadGatewayAt(target));
        });
    }

    private void checkDrafts(String source, java.util.function.Consumer<ComposerState> callback) {
        boolean checkCodex = !mainFrameFailed && isGatewayOrigin(source, webView.getUrl());
        boolean checkDsh = !dshNeedsLoad && !dshRequestFailed && isGatewayOrigin(source, dshView.getUrl());
        if (!checkCodex) {
            ComposerState empty = new ComposerState(false, false, false);
            if (!checkDsh) {
                callback.accept(empty);
                return;
            }
            dshView.evaluateJavascript(DSH_DRAFT_SCRIPT, dshValue ->
                    callback.accept(ComposerState.fromJavascriptValue(dshValue)));
            return;
        }
        webView.evaluateJavascript(COMPOSER_STATE_SCRIPT, value -> {
            ComposerState codex = ComposerState.fromJavascriptValue(value);
            if (!checkDsh) {
                callback.accept(codex);
                return;
            }
            dshView.evaluateJavascript(DSH_DRAFT_SCRIPT, dshValue -> {
                ComposerState dsh = ComposerState.fromJavascriptValue(dshValue);
                callback.accept(new ComposerState(codex.hasText || dsh.hasText,
                        codex.hasAttachments || dsh.hasAttachments,
                        codex.submitting || dsh.submitting));
            });
        });
    }

    private void resetDsh() {
        dshRetryHandler.removeCallbacks(dshRetry);
        dshUnavailable = false;
        dshRequestFailed = false;
        dshHasLoadedPage = false;
        dshView.stopLoading();
        dshView.loadUrl("about:blank");
        dshView.clearHistory();
        dshNeedsLoad = true;
        dshError = null;
    }

    private void deferAutomaticGatewaySwitch(String target, String source,
                                             boolean requirePreferredTarget) {
        GatewaySwitchRequest requested = new GatewaySwitchRequest(target, source,
                requirePreferredTarget);
        boolean changed = !requested.equals(deferredGatewaySwitch);
        deferredGatewaySwitch = requested;
        if (!activityForeground) return;
        scheduleDeferredGatewayRecheck();
        if (changed) {
            Toast.makeText(this, R.string.gateway_switch_deferred, Toast.LENGTH_LONG).show();
        }
    }

    /** Rechecks only a deferred automatic switch; it is not a background poller. */
    private void retryDeferredGatewaySwitch() {
        GatewaySwitchRequest request = deferredGatewaySwitch;
        if (request == null || !activityForeground || activityDestroyed || demoActive
                || gatewayConfiguration == null
                || !GatewayConfiguration.MODE_AUTO.equals(gatewayConfiguration.mode)
                || !request.source.equals(gatewayUrl)) {
            return;
        }
        requestGatewaySwitchAfterHealthCheck(request.target, request.source,
                request.requirePreferredTarget);
    }

    private void scheduleDeferredGatewayRecheck() {
        deferredGatewayHandler.removeCallbacks(deferredGatewayRecheck);
        if (!activityForeground) return;
        deferredGatewayHandler.postDelayed(deferredGatewayRecheck, DEFERRED_GATEWAY_RECHECK_MS);
    }

    private void cancelDeferredGatewayRecheck() {
        deferredGatewayHandler.removeCallbacks(deferredGatewayRecheck);
    }

    private void confirmManualGatewaySwitch(ComposerState composer, Runnable onConfirm) {
        int message = composer.submitting
                ? R.string.gateway_switch_manual_while_submitting
                : composer.hasAttachments
                ? R.string.gateway_switch_manual_with_attachments
                : R.string.gateway_switch_manual_with_draft;
        new AlertDialog.Builder(this)
                .setTitle(R.string.gateway_switch_manual_title)
                .setMessage(message)
                .setNegativeButton(R.string.stay_on_current_gateway, null)
                .setPositiveButton(R.string.switch_gateway_anyway,
                        (ignored, which) -> onConfirm.run())
                .show();
    }

    private void requestGatewaySwitchAfterHealthCheck(String target, String source,
                                                       boolean requirePreferredTarget) {
        if (!GatewayConfiguration.MODE_AUTO.equals(gatewayConfiguration.mode)
                || target == null || source == null) {
            return;
        }
        final long generation = ++gatewayProbeGeneration;
        final GatewayConfiguration.Values configuration = gatewayConfiguration;
        final String healthUrl = target + "api/v1/health";
        final String cookie = CookieManager.getInstance().getCookie(healthUrl);
        gatewayProbeExecutor.execute(() -> {
            int responseCode = gatewayHealthResponse(healthUrl, target, cookie,
                    DEFAULT_PROBE_TIMEOUT_MS);
            runOnUiThread(() -> applyGatewayHealthResult(generation, configuration, source,
                    target, requirePreferredTarget, false, responseCode));
        });
    }

    private void probeUnvalidatedWifiLanThenFallback(String lanUrl, String source,
                                                     String fallbackTarget) {
        if (!GatewayConfiguration.MODE_AUTO.equals(gatewayConfiguration.mode)
                || lanUrl == null || source == null) {
            return;
        }
        final long generation = ++gatewayProbeGeneration;
        final GatewayConfiguration.Values configuration = gatewayConfiguration;
        final String lanHealthUrl = lanUrl + "api/v1/health";
        final String lanCookie = CookieManager.getInstance().getCookie(lanHealthUrl);
        final String fallbackHealthUrl = fallbackTarget == null
                ? null : fallbackTarget + "api/v1/health";
        final String fallbackCookie = fallbackHealthUrl == null
                ? null : CookieManager.getInstance().getCookie(fallbackHealthUrl);
        gatewayProbeExecutor.execute(() -> {
            int lanCode = gatewayHealthResponse(lanHealthUrl, lanUrl, lanCookie,
                    LAN_FAST_PROBE_TIMEOUT_MS);
            if (GatewayAutoSwitchPolicy.acceptsHealthResult(lanUrl, lanCode)) {
                if (isGatewayOrigin(lanUrl, source)) {
                    return;
                }
                runOnUiThread(() -> applyGatewayHealthResult(generation, configuration, source,
                        lanUrl, false, true, lanCode));
                return;
            }
            if (fallbackTarget == null || fallbackHealthUrl == null) {
                return;
            }
            int fallbackCode = gatewayHealthResponse(fallbackHealthUrl, fallbackTarget,
                    fallbackCookie, DEFAULT_PROBE_TIMEOUT_MS);
            runOnUiThread(() -> applyGatewayHealthResult(generation, configuration, source,
                    fallbackTarget, true, false, fallbackCode));
        });
    }

    private void applyGatewayHealthResult(long generation,
                                          GatewayConfiguration.Values configuration,
                                          String source, String target,
                                          boolean requirePreferredTarget,
                                          boolean unvalidatedWifiLanProbe,
                                          int responseCode) {
        if (activityDestroyed || demoActive || isFinishing()
                || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN_MR1 && isDestroyed())
                || generation != gatewayProbeGeneration
                || gatewayConfiguration == null
                || !gatewayConfiguration.sameAs(configuration)
                || !source.equals(gatewayUrl)
                || !GatewayConfiguration.MODE_AUTO.equals(gatewayConfiguration.mode)) {
            return;
        }
        boolean targetStillAllowed = unvalidatedWifiLanProbe
                ? (hasAnyWifiTransport() && target.equals(gatewayConfiguration.lanUrl)
                        && !isGatewayOrigin(target, gatewayUrl))
                : requirePreferredTarget
                ? target.equals(GatewayAutoSwitchPolicy.target(gatewayConfiguration, gatewayUrl,
                hasValidatedWifi()))
                : target.equals(GatewayConfiguration.alternate(gatewayConfiguration, gatewayUrl));
        if (!targetStillAllowed) {
            return;
        }
        if (!GatewayAutoSwitchPolicy.acceptsHealthResult(target, responseCode)) {
            if (shouldOfferPublicPairing(gatewayConfiguration, target,
                    requirePreferredTarget, responseCode)) {
                offerPublicPairing(target);
            }
            if (!requirePreferredTarget) {
                showError(getString(R.string.gateway_load_failed,
                        getString(R.string.gateway_unreachable)));
            }
            return;
        }
        requestGatewayNavigation(target, true, requirePreferredTarget);
    }

    static boolean shouldOfferPublicPairing(GatewayConfiguration.Values values, String target,
                                            boolean requirePreferredTarget, int responseCode) {
        return values != null && requirePreferredTarget && responseCode == 401
                && target != null && target.equals(values.publicUrl);
    }

    private void offerPublicPairing(String publicOrigin) {
        if (!activityForeground || publicOrigin.equals(promptedPublicPairingOrigin)) return;
        promptedPublicPairingOrigin = publicOrigin;
        new AlertDialog.Builder(this)
                .setTitle(R.string.public_pairing_required_title)
                .setMessage(R.string.public_pairing_required_message)
                .setNegativeButton(R.string.not_now, null)
                .setPositiveButton(R.string.scan_public_pairing, (ignored, which) -> startPairingScan())
                .show();
    }

    private static int gatewayHealthResponse(String healthUrl, String origin, String cookie,
                                             int timeoutMs) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(healthUrl).openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(timeoutMs);
            connection.setReadTimeout(timeoutMs);
            connection.setUseCaches(false);
            connection.setRequestProperty("Origin", origin.endsWith("/")
                    ? origin.substring(0, origin.length() - 1) : origin);
            if (cookie != null && !cookie.isEmpty()) {
                connection.setRequestProperty("Cookie", cookie);
            }
            return connection.getResponseCode();
        } catch (IOException | ClassCastException ignored) {
            return -1;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void invalidateGatewayProbe() {
        gatewayProbeGeneration++;
    }

    static String canonicalGatewayUrl(String value) {
        try {
            URI uri = new URI(value);
            return new URI(uri.getScheme(), uri.getRawAuthority(), "/", null, null).toString();
        } catch (URISyntaxException exception) {
            throw new IllegalArgumentException("Invalid gateway URL", exception);
        }
    }

    static boolean isValidGatewayUrl(String value) {
        if (value == null || value.isEmpty()) {
            return false;
        }
        try {
            URI uri = new URI(value);
            if (!isRootOrigin(uri)) {
                return false;
            }
            String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
            if ("https".equals(scheme)) {
                return true;
            }
            return "http".equals(scheme) && isLanHttpGateway(uri);
        } catch (URISyntaxException | RuntimeException ignored) {
            return false;
        }
    }

    static boolean isValidLanGatewayUrl(String value) {
        if (value == null || value.isEmpty()) return false;
        try {
            URI uri = new URI(value);
            return isRootOrigin(uri) && "http".equalsIgnoreCase(uri.getScheme()) && isLanHttpGateway(uri);
        } catch (URISyntaxException | RuntimeException ignored) {
            return false;
        }
    }

    static boolean isValidPublicGatewayUrl(String value) {
        if (value == null || value.isEmpty()) return false;
        try {
            URI uri = new URI(value);
            return isRootOrigin(uri) && "https".equalsIgnoreCase(uri.getScheme());
        } catch (URISyntaxException | RuntimeException ignored) {
            return false;
        }
    }

    /** Compares scheme, host, and effective port only, as required for an origin check. */
    static boolean isGatewayOrigin(String gateway, String target) {
        if (gateway == null || target == null) {
            return false;
        }
        try {
            URI gatewayUri = new URI(gateway);
            URI targetUri = new URI(target);
            String gatewayScheme = gatewayUri.getScheme();
            String targetScheme = targetUri.getScheme();
            String gatewayHost = gatewayUri.getHost();
            String targetHost = targetUri.getHost();
            return gatewayScheme != null && targetScheme != null
                    && gatewayHost != null && targetHost != null
                    && gatewayScheme.equalsIgnoreCase(targetScheme)
                    && gatewayHost.equalsIgnoreCase(targetHost)
                    && normalizedPort(gatewayUri) == normalizedPort(targetUri);
        } catch (URISyntaxException | RuntimeException ignored) {
            return false;
        }
    }

    /**
     * Carries only the app's ordinary same-origin route to another saved
     * gateway. Pairing fragments and arbitrary URLs are deliberately excluded.
     */
    static String safeRelativeGatewayRoute(String gateway, String currentUrl) {
        if (!isGatewayOrigin(gateway, currentUrl)) return null;
        try {
            URI current = new URI(currentUrl);
            if (current.getRawFragment() != null) return null;
            String path = current.getRawPath();
            String query = current.getRawQuery();
            boolean threadRoute = "/threads".equals(path)
                    || (path != null && path.matches("^/threads/[A-Za-z0-9_.-]{1,160}$"));
            boolean antigravityRoute = "/antigravity".equals(path)
                    || (path != null && path.matches("^/antigravity/[A-Za-z0-9_.-]{1,160}$"));
            boolean plainRoute = "/pending".equals(path) || "/connection".equals(path)
                    || "/settings".equals(path);
            boolean previewRoute = "/file-preview".equals(path)
                    || "/markdown-preview".equals(path);
            if (threadRoute) {
                if (query != null && !"archived=1".equals(query)) return null;
            } else if (antigravityRoute) {
                if (query != null) return null;
            } else if (previewRoute) {
                if (!isSafePreviewRouteQuery(query)) return null;
            } else if (!plainRoute || query != null) {
                return null;
            }
            return path + (query == null ? "" : "?" + query);
        } catch (URISyntaxException | RuntimeException ignored) {
            return null;
        }
    }

    private static boolean isSafePreviewRouteQuery(String query) {
        if (query == null || query.length() > 4_096) return false;
        String source = null;
        String name = null;
        for (String part : query.split("&", -1)) {
            int separator = part.indexOf('=');
            if (separator <= 0) return false;
            String key = decodeQueryValue(part.substring(0, separator));
            String value = decodeQueryValue(part.substring(separator + 1));
            if (key == null || value == null) return false;
            if ("source".equals(key) && source == null) source = value;
            else if ("name".equals(key) && name == null) name = value;
            else return false;
        }
        if (source == null || name == null || name.length() > 255) return false;
        String sourcePath = source.split("\\?", 2)[0];
        return sourcePath.matches("^/api/v1/(?:artifacts|threads/[A-Za-z0-9_.-]{1,160}/media)/[^/?#]+(?:/preview)?$");
    }

    private static String decodeQueryValue(String value) {
        try {
            return URLDecoder.decode(value, "UTF-8");
        } catch (UnsupportedEncodingException ignored) {
            return null; // UTF-8 is required by every Android runtime.
        }
    }

    private static boolean isRootOrigin(URI uri) {
        String scheme = uri.getScheme();
        String host = uri.getHost();
        String path = uri.getRawPath();
        return !uri.isOpaque()
                && scheme != null
                && ("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme))
                && host != null && !host.isEmpty()
                && uri.getRawUserInfo() == null
                && uri.getRawQuery() == null
                && uri.getRawFragment() == null
                && (path == null || path.isEmpty() || "/".equals(path));
    }

    private static boolean isLanHttpGateway(URI uri) {
        String host = uri.getHost();
        return uri.getPort() == 43127
                && uri.getRawAuthority().equals(host + ":43127")
                && isCanonicalRfc1918Ipv4(host);
    }

    private static boolean isCanonicalRfc1918Ipv4(String host) {
        if (host == null) {
            return false;
        }
        String[] octets = host.split("\\.", -1);
        if (octets.length != 4) {
            return false;
        }
        int[] values = new int[4];
        for (int index = 0; index < octets.length; index++) {
            String octet = octets[index];
            if (octet.isEmpty() || (octet.length() > 1 && octet.charAt(0) == '0')) {
                return false;
            }
            int value = 0;
            for (int character = 0; character < octet.length(); character++) {
                char digit = octet.charAt(character);
                if (digit < '0' || digit > '9') {
                    return false;
                }
                value = value * 10 + (digit - '0');
                if (value > 255) {
                    return false;
                }
            }
            values[index] = value;
        }
        return values[0] == 10
                || (values[0] == 172 && values[1] >= 16 && values[1] <= 31)
                || (values[0] == 192 && values[1] == 168);
    }

    private static int normalizedPort(URI uri) {
        if (uri.getPort() != -1) {
            return uri.getPort();
        }
        return "http".equalsIgnoreCase(uri.getScheme()) ? 80 : 443;
    }

    static boolean isFallbackableNetworkError(int errorCode) {
        return errorCode == WebViewClient.ERROR_HOST_LOOKUP
                || errorCode == WebViewClient.ERROR_CONNECT
                || errorCode == WebViewClient.ERROR_TIMEOUT
                || errorCode == WebViewClient.ERROR_IO
                || errorCode == WebViewClient.ERROR_UNKNOWN;
    }

    static boolean isValidatedWifi(NetworkCapabilities capabilities) {
        return capabilities != null
                && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }

    private boolean hasValidatedWifi() {
        if (connectivityManager == null) {
            connectivityManager = getSystemService(ConnectivityManager.class);
        }
        if (connectivityManager == null) return false;
        Network activeNetwork = connectivityManager.getActiveNetwork();
        return activeNetwork != null && isValidatedWifi(
                connectivityManager.getNetworkCapabilities(activeNetwork));
    }

    private boolean hasAnyWifiTransport() {
        if (connectivityManager == null) {
            connectivityManager = getSystemService(ConnectivityManager.class);
        }
        if (connectivityManager == null) return false;
        Network activeNetwork = connectivityManager.getActiveNetwork();
        if (activeNetwork == null) return false;
        NetworkCapabilities capabilities = connectivityManager.getNetworkCapabilities(activeNetwork);
        return capabilities != null
                && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
    }

    private void registerNetworkCallback() {
        connectivityManager = getSystemService(ConnectivityManager.class);
        if (connectivityManager == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                scheduleAutoGatewayReevaluation();
            }

            @Override
            public void onLost(Network network) {
                scheduleAutoGatewayReevaluation();
            }

            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
                scheduleAutoGatewayReevaluation();
            }
        };
        connectivityManager.registerDefaultNetworkCallback(networkCallback);
    }

    private void scheduleAutoGatewayReevaluation() {
        networkDebounceHandler.removeCallbacks(networkReevaluateRunnable);
        networkDebounceHandler.postDelayed(networkReevaluateRunnable, NETWORK_DEBOUNCE_MS);
    }

    private void reevaluateAutoGateway() {
        runOnUiThread(() -> {
            if (activityDestroyed || demoActive || gatewayConfiguration == null
                    || !GatewayConfiguration.MODE_AUTO.equals(gatewayConfiguration.mode)) return;
            requestAutoGatewaySwitch();
        });
    }

    @SuppressWarnings("deprecation")
    private void configureEdgeToEdge() {
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        boolean systemLight = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                != Configuration.UI_MODE_NIGHT_YES;
        boolean light = !dshSelected && webDarkIcons != null ? webDarkIcons : systemLight;
        int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
        if (light) {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        getWindow().getDecorView().setSystemUiVisibility(flags);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            getWindow().setStatusBarContrastEnforced(false);
            getWindow().setNavigationBarContrastEnforced(false);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        IntentResult scan = IntentIntegrator.parseActivityResult(requestCode, resultCode, data);
        if (scan != null) {
            if (scan.getContents() != null) {
                applyPairingScan(scan.getContents());
            } else pairingReturnsToDsh = false;
            return;
        }
        if (requestCode == FILE_CHOOSER_REQUEST && fileChooserCallback != null) {
            Uri[] selected = resultCode == RESULT_OK ? extractChosenUris(data) : null;
            fileChooserCallback.onReceiveValue(selected);
            fileChooserCallback = null;
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String route = intent.getStringExtra(TaskNotificationHelper.EXTRA_NOTIFICATION_ROUTE);
        if (TaskNotificationHelper.isSafeNotificationRoute(route)) {
            pendingNotificationRoute = route;
            pendingThreadId = null;
            fallbackTab = fallbackTabForNotificationRoute(route);
            selectProvider(false);
            if (!demoActive && gatewayUrl != null && isGatewayOrigin(gatewayUrl, webView.getUrl())) {
                pendingNotificationRoute = null;
                webView.loadUrl(gatewayUrl + route.substring(1));
            } else {
                loadGateway();
            }
            return;
        }
        String threadId = intent.getStringExtra(EXTRA_THREAD_ID);
        if (validNotificationIdentifier(threadId)) {
            pendingThreadId = threadId;
            pendingNotificationRoute = null;
            fallbackTab = "tasks";
            selectProvider(false);
            loadGateway();
        }
    }

    static Uri[] extractChosenUris(Intent data) {
        if (data == null) {
            return null;
        }
        LinkedHashSet<Uri> selected = new LinkedHashSet<>();
        ClipData clipData = data.getClipData();
        if (clipData != null) {
            for (int index = 0; index < clipData.getItemCount(); index++) {
                Uri uri = clipData.getItemAt(index).getUri();
                if (uri != null) {
                    selected.add(uri);
                }
            }
        }
        Uri uri = data.getData();
        if (uri != null) {
            selected.add(uri);
        }
        return selected.isEmpty() ? null : selected.toArray(new Uri[0]);
    }

    @SuppressLint("GestureBackNavigation")
    @Override
    public void onBackPressed() {
        handleBackNavigation();
    }

    private void exitCustomFullscreenView() {
        if (customFullscreenView != null && fullscreenContainer != null) {
            fullscreenContainer.removeView(customFullscreenView);
            fullscreenContainer.setVisibility(View.GONE);
        }
        customFullscreenView = null;
        if (customViewCallback != null) {
            WebChromeClient.CustomViewCallback cb = customViewCallback;
            customViewCallback = null;
            cb.onCustomViewHidden();
        }
        if (!webImmersiveFullscreen) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            applyImmersiveSystemBars(false);
        }
    }

    private void applyImmersiveSystemBars(boolean immersive) {
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(
                getWindow(), getWindow().getDecorView());
        if (immersive) {
            controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars());
            configureEdgeToEdge();
        }
    }

    private void handleBackNavigation() {
        if (customFullscreenView != null) {
            exitCustomFullscreenView();
            return;
        }
        if (webImmersiveFullscreen) {
            webImmersiveFullscreen = false;
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            applyImmersiveSystemBars(false);
            if (webView != null) {
                webView.evaluateJavascript("window.dispatchEvent(new Event('fangcun-exit-fullscreen'))", null);
            }
            return;
        }
        if (dshSelected) {
            WebBackForwardList history = dshView.copyBackForwardList();
            int previous = history.getCurrentIndex() - 1;
            if (previous >= 0 && isGatewayOrigin(gatewayUrl, history.getItemAtIndex(previous).getUrl())
                    && ProviderPolicy.isDshPath(Uri.parse(history.getItemAtIndex(previous).getUrl()).getEncodedPath())) {
                dshView.goBack();
            } else selectProvider(false);
            return;
        }
        if (demoActive && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        if (webView.canGoBack() && previousHistoryItemMatchesGateway()) {
            webView.goBack();
        } else if (gatewayUrl != null && !isGatewayOrigin(gatewayUrl, webView.getUrl())) {
            // Never return into another gateway's session after a route change.
            historyClearTargetOrigin = gatewayUrl;
            webView.clearHistory();
            webView.loadUrl(gatewayUrl);
        } else {
            finish();
        }
    }

    private boolean previousHistoryItemMatchesGateway() {
        WebBackForwardList history = webView.copyBackForwardList();
        int previous = history.getCurrentIndex() - 1;
        return previous >= 0 && isGatewayOrigin(gatewayUrl, history.getItemAtIndex(previous).getUrl());
    }

    @Override
    protected void onPause() {
        activityForeground = false;
        appInForeground = false;
        dshRetryHandler.removeCallbacks(dshRetry);
        if (dshUnavailable) {
            dshRequestFailed = true;
            dshView.stopLoading();
            dshView.loadUrl("about:blank");
        }
        cancelDeferredGatewayRecheck();
        if (voiceRecorderManager != null && voiceRecorderManager.isRecording()) {
            voiceRecorderManager.cancel();
        }
        CookieManager.getInstance().flush();
        webView.onPause();
        dshView.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        activityForeground = true;
        appInForeground = true;
        webView.onResume();
        dshView.onResume();
        scheduleDshRetry();
        if (isGatewayOrigin(gatewayUrl, webView.getUrl())) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('fangcun-resume'))", null);
        }
        if (appUpdateManager != null) appUpdateManager.resumeInstallIfReady();
        if (deferredGatewaySwitch != null) scheduleDeferredGatewayRecheck();
        if (!demoActive && gatewayConfiguration != null
                && GatewayConfiguration.hasEndpointForMode(gatewayConfiguration, gatewayConfiguration.mode)) {
            CompletionMonitorService.ensureRunningOrSync(
                    this,
                    gatewayConfiguration.lanUrl,
                    gatewayConfiguration.publicUrl,
                    gatewayConfiguration.mode);
        }
        reevaluateAutoGateway();
    }

    @Override
    protected void onDestroy() {
        activityDestroyed = true;
        activityForeground = false;
        dshRetryHandler.removeCallbacks(dshRetry);
        cancelDeferredGatewayRecheck();
        networkDebounceHandler.removeCallbacks(networkReevaluateRunnable);
        if (documentOpenManager != null) documentOpenManager.destroy();
        if (mediaSaveManager != null) mediaSaveManager.destroy();
        if (voiceRecorderManager != null) voiceRecorderManager.destroy();
        invalidateGatewayProbe();
        if (connectivityManager != null && networkCallback != null) {
            connectivityManager.unregisterNetworkCallback(networkCallback);
            networkCallback = null;
        }
        if (fileChooserCallback != null) {
            fileChooserCallback.onReceiveValue(null);
            fileChooserCallback = null;
        }
        CookieManager.getInstance().flush();
        gatewayProbeExecutor.shutdownNow();
        if (appUpdateManager != null) appUpdateManager.destroy();
        webView.stopLoading();
        webView.destroy();
        dshView.stopLoading();
        dshView.destroy();
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
