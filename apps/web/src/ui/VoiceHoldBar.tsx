import { useEffect, useRef, useState } from "react";
import { Keyboard, Mic, Volume2 } from "lucide-react";
import { createVoiceRecorder, type VoiceCaptureResult, type VoiceRecorderController } from "../lib/voice-recorder";

const CANCEL_DRAG_PX = 52;
const BAR_WEIGHTS = [0.45, 0.72, 0.92, 0.65, 1.0, 0.85, 0.95, 0.78, 0.96, 0.68, 0.82, 0.48];

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export function VoiceModeToggle({
  active,
  disabled,
  onToggle,
}: {
  active: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`m2-cp-plus m2-voice-toggle ${active ? "is-active" : ""}`}
      aria-label={active ? "切回键盘输入" : "切到按住语音输入"}
      aria-pressed={active}
      title={active ? "切回键盘输入" : "按住说话"}
      disabled={disabled}
      onClick={onToggle}
    >
      {active ? <Keyboard size={19} /> : <Mic size={19} />}
    </button>
  );
}

export function VoiceHoldButton({
  disabled,
  sending,
  queueMode,
  onSendVoice,
  onStatusMessage,
}: {
  disabled?: boolean;
  sending?: boolean;
  queueMode?: boolean;
  onSendVoice: (result: VoiceCaptureResult) => Promise<void> | void;
  onStatusMessage?: (message: string, isError?: boolean) => void;
}) {
  const [holding, setHolding] = useState(false);
  const [recording, setRecording] = useState(false);
  const [cancelZone, setCancelZone] = useState(false);
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);

  const startYRef = useRef(0);
  const cancelRef = useRef(false);
  const holdingRef = useRef(false);
  const pointerIdRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const controllerRef = useRef<VoiceRecorderController | null>(null);
  const onSendRef = useRef(onSendVoice);
  const onStatusRef = useRef(onStatusMessage);
  onSendRef.current = onSendVoice;
  onStatusRef.current = onStatusMessage;

  useEffect(() => {
    const controller = createVoiceRecorder({
      onStarted() {
        startedAtRef.current = Date.now();
        setRecording(true);
        setElapsedMs(0);
        if (!holdingRef.current) {
          // 用户在权限/硬件启动完成前已经松手，立即安全取消
          controller.cancel();
        }
      },
      onLevel(nextLevel) {
        setLevel(nextLevel);
      },
      onResult(result) {
        setRecording(false);
        setHolding(false);
        setCancelZone(false);
        setLevel(0);
        setElapsedMs(0);
        holdingRef.current = false;
        void onSendRef.current(result);
      },
      onCancelled() {
        setRecording(false);
        setHolding(false);
        setCancelZone(false);
        setLevel(0);
        setElapsedMs(0);
        holdingRef.current = false;
      },
      onPermissionNeeded(message) {
        setRecording(false);
        setHolding(false);
        setCancelZone(false);
        holdingRef.current = false;
        onStatusRef.current?.(message, false);
      },
      onError(message) {
        setRecording(false);
        setHolding(false);
        setCancelZone(false);
        setLevel(0);
        setElapsedMs(0);
        holdingRef.current = false;
        onStatusRef.current?.(message, true);
      },
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAtRef.current);
    }, 150);
    return () => window.clearInterval(timer);
  }, [recording]);

  const finishPointer = (shouldCancel: boolean) => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    pointerIdRef.current = null;
    setHolding(false);
    if (shouldCancel) {
      controllerRef.current?.cancel();
    } else {
      controllerRef.current?.stop();
    }
  };

  return (
    <div className="m2-voice-zone">
      {(holding || recording) && (
        <div className={`m2-voice-hud ${cancelZone ? "is-cancel" : ""}`} role="status" aria-live="polite">
          <div className="m2-voice-hud-top">
            <span className="m2-voice-dot" aria-hidden="true" />
            <strong>{cancelZone ? "松开 取消发送" : queueMode ? "正在录音 · 松手排队发送" : "正在录音 · 松手直接发送"}</strong>
            <time className="tnum">{formatDuration(elapsedMs)}</time>
          </div>
          <div className="m2-voice-bars" aria-hidden="true">
            {BAR_WEIGHTS.map((weight, idx) => {
              const pct = cancelZone ? 22 : Math.max(18, Math.min(100, Math.round((0.18 + level * 0.82 * weight) * 100)));
              return <i key={idx} style={{ height: `${pct}%` }} />;
            })}
          </div>
          <span className="m2-voice-tip">{cancelZone ? "已移出发送区" : "手指上滑可取消"}</span>
        </div>
      )}

      <button
        type="button"
        className={`m2-voice-hold ${holding ? "is-holding" : ""} ${cancelZone ? "is-cancel" : ""}`}
        disabled={disabled || sending}
        aria-label={sending ? "正在发送语音" : queueMode ? "按住说话，松手排队发送" : "按住说话，松手直接发送"}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (disabled || sending || event.button > 0) return;
          event.preventDefault();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // ignore
          }
          pointerIdRef.current = event.pointerId;
          startYRef.current = event.clientY;
          cancelRef.current = false;
          holdingRef.current = true;
          setCancelZone(false);
          setHolding(true);
          onStatusRef.current?.("", false);
          try { navigator.vibrate?.(16); } catch { /* ignore */ }
          void controllerRef.current?.start();
        }}
        onPointerMove={(event) => {
          if (!holdingRef.current || pointerIdRef.current !== event.pointerId) return;
          const dy = startYRef.current - event.clientY;
          const nextCancel = dy >= CANCEL_DRAG_PX;
          if (nextCancel !== cancelRef.current) {
            cancelRef.current = nextCancel;
            setCancelZone(nextCancel);
            try { navigator.vibrate?.(10); } catch { /* ignore */ }
          }
        }}
        onPointerUp={(event) => {
          if (pointerIdRef.current !== event.pointerId) return;
          finishPointer(cancelRef.current);
        }}
        onPointerCancel={(event) => {
          if (pointerIdRef.current !== event.pointerId) return;
          finishPointer(true);
        }}
      >
        <Mic size={17} aria-hidden="true" />
        <span>
          {sending
            ? "正在发送语音…"
            : holding
              ? (cancelZone ? "松开 取消" : "松开 发送")
              : queueMode
                ? "按住 说话（忙时排队）"
                : "按住 说话"}
        </span>
      </button>
    </div>
  );
}

export function AudioMessageCard({
  src,
  name,
  downloadHref,
}: {
  src: string;
  name: string;
  downloadHref?: string;
}) {
  return (
    <div className="m2-audio-card">
      <div className="m2-audio-head">
        <span className="m2-audio-ic" aria-hidden="true"><Volume2 size={16} /></span>
        <strong>{name}</strong>
        {downloadHref && (
          <a href={downloadHref} download={name} className="m2-audio-dl">下载</a>
        )}
      </div>
      <audio controls preload="metadata" src={src} className="m2-audio-player" />
    </div>
  );
}
