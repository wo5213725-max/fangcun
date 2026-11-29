package com.mioda.fangcun;

import android.content.Context;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Native push-to-talk audio recorder for WebView so LAN HTTP and HTTPS work reliably. */
final class VoiceRecorderManager {
    private static final long MAX_DURATION_MS = 180_000L;
    private static final long MIN_DURATION_MS = 450L;
    private static final long LEVEL_INTERVAL_MS = 80L;

    interface Listener {
        void onStarted();
        void onLevel(float level);
        void onResult(String base64, String mimeType, String fileName, long durationMs);
        void onCancelled();
        void onError(String message);
    }

    private final Context context;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private MediaRecorder recorder;
    private File outputFile;
    private String outputName;
    private long startedAtMs;
    private boolean recording;
    private boolean destroyed;

    private final Runnable levelTicker = new Runnable() {
        @Override
        public void run() {
            if (!recording || recorder == null || destroyed) return;
            long elapsed = System.currentTimeMillis() - startedAtMs;
            if (elapsed >= MAX_DURATION_MS) {
                stop();
                return;
            }
            try {
                int amp = recorder.getMaxAmplitude();
                // Map 0..32767 logarithmically-ish to 0..1 for natural visual bars.
                float normalized = amp <= 0 ? 0f : (float) Math.min(1.0, Math.sqrt(amp / 18000.0));
                listener.onLevel(normalized);
            } catch (RuntimeException ignored) {
                // Recorder may be transitioning state.
            }
            mainHandler.postDelayed(this, LEVEL_INTERVAL_MS);
        }
    };

    VoiceRecorderManager(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    boolean isRecording() {
        return recording;
    }

    void start() {
        if (destroyed) return;
        if (recording) cancelInternal(false);
        File dir = new File(context.getCacheDir(), "voice-capture");
        if (!dir.exists() && !dir.mkdirs()) {
            listener.onError("无法创建录音缓存目录。");
            return;
        }
        String stamp = new SimpleDateFormat("HHmmss", Locale.US).format(new Date());
        String name = "语音-" + stamp + ".m4a";
        File target = new File(dir, "rec-" + System.currentTimeMillis() + ".m4a");
        MediaRecorder created = null;
        try {
            created = createRecorder();
            created.setAudioSource(MediaRecorder.AudioSource.MIC);
            created.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            created.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            created.setAudioChannels(1);
            created.setAudioSamplingRate(16_000);
            created.setAudioEncodingBitRate(64_000);
            created.setOutputFile(target.getAbsolutePath());
            created.prepare();
            created.start();
            recorder = created;
            outputFile = target;
            outputName = name;
            startedAtMs = System.currentTimeMillis();
            recording = true;
            listener.onStarted();
            mainHandler.postDelayed(levelTicker, LEVEL_INTERVAL_MS);
        } catch (IOException | RuntimeException error) {
            releaseQuietly(created);
            deleteQuietly(target);
            listener.onError("启动麦克风录音失败，请检查录音权限是否被其他应用占用。");
        }
    }

    void stop() {
        if (!recording || recorder == null) {
            listener.onCancelled();
            return;
        }
        mainHandler.removeCallbacks(levelTicker);
        MediaRecorder active = recorder;
        File file = outputFile;
        String name = outputName != null ? outputName : "语音消息.m4a";
        long durationMs = Math.max(0L, System.currentTimeMillis() - startedAtMs);
        recorder = null;
        outputFile = null;
        outputName = null;
        recording = false;

        boolean stoppedOk = false;
        try {
            active.stop();
            stoppedOk = true;
        } catch (RuntimeException ignored) {
            stoppedOk = false;
        } finally {
            releaseQuietly(active);
        }

        if (!stoppedOk || file == null || !file.isFile() || file.length() == 0 || durationMs < MIN_DURATION_MS) {
            deleteQuietly(file);
            listener.onError("说话时间太短，请按住后再说。");
            return;
        }

        final File finalFile = file;
        ioExecutor.execute(() -> {
            try {
                byte[] bytes = readAllBytes(finalFile);
                String encoded = Base64.encodeToString(bytes, Base64.NO_WRAP);
                mainHandler.post(() -> {
                    if (!destroyed) listener.onResult(encoded, "audio/mp4", name, durationMs);
                });
            } catch (IOException error) {
                mainHandler.post(() -> {
                    if (!destroyed) listener.onError("读取录音文件失败。");
                });
            } finally {
                deleteQuietly(finalFile);
            }
        });
    }

    void cancel() {
        cancelInternal(true);
    }

    void destroy() {
        destroyed = true;
        cancelInternal(false);
        ioExecutor.shutdownNow();
    }

    private void cancelInternal(boolean notify) {
        mainHandler.removeCallbacks(levelTicker);
        MediaRecorder active = recorder;
        File file = outputFile;
        boolean wasRecording = recording;
        recorder = null;
        outputFile = null;
        outputName = null;
        recording = false;
        if (active != null) {
            try {
                if (wasRecording) active.stop();
            } catch (RuntimeException ignored) {
                // Ignore stop failure on short or cancelled capture.
            } finally {
                releaseQuietly(active);
            }
        }
        deleteQuietly(file);
        if (notify) listener.onCancelled();
    }

    @SuppressWarnings("deprecation")
    private MediaRecorder createRecorder() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return new MediaRecorder(context);
        }
        return new MediaRecorder();
    }

    private static byte[] readAllBytes(File file) throws IOException {
        long len = file.length();
        if (len <= 0 || len > 24L * 1024L * 1024L) {
            throw new IOException("Invalid audio capture size");
        }
        byte[] buffer = new byte[(int) len];
        try (FileInputStream in = new FileInputStream(file)) {
            int offset = 0;
            while (offset < buffer.length) {
                int read = in.read(buffer, offset, buffer.length - offset);
                if (read < 0) break;
                offset += read;
            }
            if (offset == buffer.length) return buffer;
            byte[] trimmed = new byte[offset];
            System.arraycopy(buffer, 0, trimmed, 0, offset);
            return trimmed;
        }
    }

    private static void releaseQuietly(MediaRecorder target) {
        if (target == null) return;
        try {
            target.reset();
        } catch (RuntimeException ignored) {
            // ignore
        }
        try {
            target.release();
        } catch (RuntimeException ignored) {
            // ignore
        }
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }
}
