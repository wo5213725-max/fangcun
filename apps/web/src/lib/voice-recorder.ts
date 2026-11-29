/**
 * 跨平台按住录音模块：
 * - Android App 内优先使用原生 MediaRecorder 桥接（绕过局域网 HTTP 禁用 getUserMedia 的限制）
 * - 桌面端或 HTTPS 浏览器降级使用标准 Web MediaRecorder + AudioContext 音量监测
 */

export type VoiceCaptureResult = {
  file: File;
  durationMs: number;
};

type AndroidVoiceEvent =
  | { type: "started" }
  | { type: "level"; level: number }
  | { type: "result"; base64: string; mimeType: string; fileName: string; durationMs: number }
  | { type: "cancelled" }
  | { type: "permission-requested" }
  | { type: "permission"; granted: boolean }
  | { type: "error"; message?: string };

interface AndroidVoiceBridge {
  isAvailable?: () => boolean;
  hasPermission?: () => boolean;
  start: () => void;
  stop: () => void;
  cancel: () => void;
}

declare global {
  interface Window {
    FangcunAndroidVoice?: AndroidVoiceBridge;
  }
}

export function hasAndroidVoiceBridge(): boolean {
  try {
    return typeof window !== "undefined" && window.FangcunAndroidVoice?.isAvailable?.() === true;
  } catch {
    return false;
  }
}

export function isVoiceCaptureSupported(): boolean {
  if (hasAndroidVoiceBridge()) return true;
  return (
    typeof window !== "undefined"
    && typeof navigator !== "undefined"
    && typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof window.MediaRecorder === "function"
  );
}

function base64ToFile(base64: string, mimeType: string, fileName: string): File {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], fileName, { type: mimeType || "audio/mp4" });
}

function pickWebAudioMime(): { mimeType: string; ext: string } {
  if (typeof window.MediaRecorder !== "function" || typeof window.MediaRecorder.isTypeSupported !== "function") {
    return { mimeType: "audio/webm", ext: ".webm" };
  }
  const candidates: Array<{ mimeType: string; ext: string }> = [
    { mimeType: "audio/mp4", ext: ".m4a" },
    { mimeType: "audio/webm;codecs=opus", ext: ".webm" },
    { mimeType: "audio/webm", ext: ".webm" },
    { mimeType: "audio/ogg;codecs=opus", ext: ".ogg" },
  ];
  for (const item of candidates) {
    if (window.MediaRecorder.isTypeSupported(item.mimeType)) return item;
  }
  return { mimeType: "", ext: ".webm" };
}

function voiceFileName(ext: string): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `语音-${hh}${mm}${ss}${ext}`;
}

export interface VoiceRecorderController {
  start(): Promise<void>;
  stop(): void;
  cancel(): void;
  dispose(): void;
}

export interface VoiceRecorderCallbacks {
  onStarted: () => void;
  onLevel: (level: number) => void;
  onResult: (result: VoiceCaptureResult) => void;
  onCancelled: () => void;
  onPermissionNeeded: (message: string) => void;
  onError: (message: string) => void;
}

export function createVoiceRecorder(callbacks: VoiceRecorderCallbacks): VoiceRecorderController {
  // 1. Android 原生桥接实现
  if (hasAndroidVoiceBridge()) {
    let active = false;
    const onNativeEvent = (event: Event) => {
      const detail = (event as CustomEvent<AndroidVoiceEvent>).detail;
      if (!detail || typeof detail !== "object") return;
      if (detail.type === "started") {
        active = true;
        callbacks.onStarted();
      } else if (detail.type === "level") {
        if (active) callbacks.onLevel(Math.max(0, Math.min(1, Number(detail.level) || 0)));
      } else if (detail.type === "result") {
        active = false;
        try {
          const file = base64ToFile(detail.base64, detail.mimeType || "audio/mp4", detail.fileName || voiceFileName(".m4a"));
          callbacks.onResult({ file, durationMs: Math.max(0, Number(detail.durationMs) || 0) });
        } catch {
          callbacks.onError("解析录音数据失败。");
        }
      } else if (detail.type === "cancelled") {
        active = false;
        callbacks.onCancelled();
      } else if (detail.type === "permission-requested") {
        active = false;
        callbacks.onPermissionNeeded("请允许麦克风权限后，再次按住说话。");
      } else if (detail.type === "permission") {
        active = false;
        if (detail.granted) {
          callbacks.onPermissionNeeded("麦克风已授权，现在可以按住说话了。");
        } else {
          callbacks.onError("未授予麦克风权限，请在系统设置中允许方寸使用麦克风。");
        }
      } else if (detail.type === "error") {
        active = false;
        callbacks.onError(detail.message || "录音失败，请重试。");
      }
    };
    window.addEventListener("fangcun-voice", onNativeEvent);
    return {
      async start() {
        try {
          window.FangcunAndroidVoice?.start();
        } catch {
          callbacks.onError("无法调用手机麦克风，请更新方寸 Android 客户端。");
        }
      },
      stop() {
        if (!active) {
          callbacks.onCancelled();
          return;
        }
        try {
          window.FangcunAndroidVoice?.stop();
        } catch {
          active = false;
          callbacks.onError("停止录音失败。");
        }
      },
      cancel() {
        active = false;
        try {
          window.FangcunAndroidVoice?.cancel();
        } catch {
          callbacks.onCancelled();
        }
      },
      dispose() {
        if (active) {
          try { window.FangcunAndroidVoice?.cancel(); } catch { /* ignore */ }
        }
        window.removeEventListener("fangcun-voice", onNativeEvent);
      },
    };
  }

  // 2. 浏览器 Web MediaRecorder 降级实现（用于电脑桌面端或 HTTPS 手机浏览器）
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let audioCtx: AudioContext | null = null;
  let meterTimer: number | null = null;
  let chunks: Blob[] = [];
  let startedAt = 0;
  let cancelled = false;
  let chosen = { mimeType: "audio/webm", ext: ".webm" };

  const cleanup = () => {
    if (meterTimer !== null) {
      window.clearInterval(meterTimer);
      meterTimer = null;
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => undefined);
      audioCtx = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    recorder = null;
  };

  return {
    async start() {
      if (!isVoiceCaptureSupported()) {
        callbacks.onError("当前局域网网页不支持直接录音，请更新并使用方寸 Android App（或 HTTPS 访问）。");
        return;
      }
      cancelled = false;
      chunks = [];
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          cleanup();
          callbacks.onCancelled();
          return;
        }
        chosen = pickWebAudioMime();
        recorder = chosen.mimeType
          ? new MediaRecorder(stream, { mimeType: chosen.mimeType })
          : new MediaRecorder(stream);
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onstop = () => {
          const durationMs = Math.max(0, Date.now() - startedAt);
          const wasCancelled = cancelled;
          const mime = (recorder?.mimeType || chosen.mimeType || "audio/webm").split(";", 1)[0] || "audio/webm";
          const blob = new Blob(chunks, { type: mime });
          chunks = [];
          cleanup();
          if (wasCancelled) {
            callbacks.onCancelled();
            return;
          }
          if (durationMs < 450 || blob.size === 0) {
            callbacks.onError("说话时间太短，请按住后再说。");
            return;
          }
          const ext = mime === "audio/mp4" ? ".m4a" : mime === "audio/ogg" ? ".ogg" : ".webm";
          const file = new File([blob], voiceFileName(ext), { type: mime });
          callbacks.onResult({ file, durationMs });
        };
        recorder.onerror = () => {
          cleanup();
          callbacks.onError("录音中断，请重试。");
        };

        // 音量分析
        try {
          const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (Ctx) {
            audioCtx = new Ctx();
            const source = audioCtx.createMediaStreamSource(stream);
            const analyser = audioCtx.createAnalyser();
            analyser.fftSize = 256;
            source.connect(analyser);
            const data = new Uint8Array(analyser.frequencyBinCount);
            meterTimer = window.setInterval(() => {
              analyser.getByteTimeDomainData(data);
              let sum = 0;
              for (let i = 0; i < data.length; i += 1) {
                const v = (data[i]! - 128) / 128;
                sum += v * v;
              }
              const rms = Math.sqrt(sum / data.length);
              callbacks.onLevel(Math.min(1, rms * 3.8));
            }, 80);
          }
        } catch {
          // 音量条不可用时不阻断录音
        }

        startedAt = Date.now();
        recorder.start(150);
        callbacks.onStarted();
      } catch (error) {
        cleanup();
        const name = error instanceof Error ? error.name : "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          callbacks.onError("未授予麦克风权限，请允许访问麦克风后重试。");
        } else {
          callbacks.onError("无法启动麦克风录音，请检查设备或改用方寸 Android App。");
        }
      }
    },
    stop() {
      if (!recorder || recorder.state === "inactive") {
        cancelled = true;
        cleanup();
        callbacks.onCancelled();
        return;
      }
      recorder.stop();
    },
    cancel() {
      cancelled = true;
      if (recorder && recorder.state !== "inactive") {
        recorder.stop();
      } else {
        cleanup();
        callbacks.onCancelled();
      }
    },
    dispose() {
      cancelled = true;
      if (recorder && recorder.state !== "inactive") {
        try { recorder.stop(); } catch { /* ignore */ }
      }
      cleanup();
    },
  };
}

export function isAudioAttachment(fileName: string, mimeType?: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith("audio/")) return true;
  return /\.(?:m4a|mp3|wav|ogg|aac|opus|flac|webm)$/i.test(fileName);
}
