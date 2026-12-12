import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent,
} from "react";
import {
  ArrowLeft,
  Download,
  Loader2,
  Maximize,
  Minimize,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Scan,
  Smartphone,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { FilePreviewTarget } from "../lib/file-preview";
import {
  IDENTITY_VIEWPORT,
  applyPinchGesture,
  distanceBetween,
  formatMediaTime,
  midpointBetween,
  panTransform,
  toggleDoubleTapZoom,
  zoomAroundPoint,
  type Point2D,
  type ViewportTransform,
} from "../lib/media-viewport";
import { loadThemeChoice, resolveTheme, syncSystemAppearance, systemNight } from "../lib/appearance";

const PLAYBACK_RATES = [1, 1.25, 1.5, 2, 0.75] as const;

export interface MediaViewerProps {
  target: FilePreviewTarget;
  initialZoom?: number;
  onZoomChange?: (zoom: number) => void;
  onBack: () => void;
  onDownload: (event: MouseEvent<HTMLAnchorElement>) => void;
  saving: boolean;
  notices?: ReactNode;
  blocked?: boolean;
}

type FullscreenVideoElement = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
};

type FullscreenContainerElement = HTMLDivElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

export function MediaViewer({
  target,
  initialZoom = 1,
  onZoomChange,
  onBack,
  onDownload,
  saving,
  notices,
  blocked = false,
}: MediaViewerProps) {
  const isVideo = target.kind === "video";
  const maxScale = isVideo ? 4 : 5;
  const doubleTapTarget = isVideo ? 2 : 2.5;

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<FullscreenVideoElement>(null);

  const [transform, setTransform] = useState<ViewportTransform>(() =>
    initialZoom > 1.05 ? { scale: Math.min(maxScale, initialZoom), x: 0, y: 0 } : IDENTITY_VIEWPORT,
  );
  const transformRef = useRef(transform);
  transformRef.current = transform;

  const [animating, setAnimating] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [mediaLoaded, setMediaLoaded] = useState(false);
  const [mediaFailed, setMediaFailed] = useState(false);
  const [naturalMeta, setNaturalMeta] = useState<string | null>(null);

  // Video state
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [muted, setMuted] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [seekingTime, setSeekingTime] = useState<number | null>(null);
  const [playbackRateIndex, setPlaybackRateIndex] = useState(0);
  const [coverFill, setCoverFill] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [landscapeLocked, setLandscapeLocked] = useState(false);

  // Pointer gesture tracking
  const pointersRef = useRef<Map<number, Point2D>>(new Map());
  const gestureRef = useRef<{
    mode: "none" | "pan" | "pinch";
    startTransform: ViewportTransform;
    startPoint: Point2D;
    startMidpoint: Point2D;
    startDistance: number;
    moved: boolean;
  }>({
    mode: "none",
    startTransform: IDENTITY_VIEWPORT,
    startPoint: { x: 0, y: 0 },
    startMidpoint: { x: 0, y: 0 },
    startDistance: 0,
    moved: false,
  });
  const lastTapRef = useRef<{ time: number; point: Point2D } | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const hideChromeTimerRef = useRef<number | null>(null);

  const isAndroidShell = typeof window !== "undefined"
    && typeof window.FangcunAndroidAppearance?.setImmersiveFullscreen === "function";

  // Sync dark pure-black system bars while viewing media, restore user theme on exit.
  useEffect(() => {
    try {
      window.FangcunAndroidAppearance?.setSystemBars(false, "#000000");
    } catch {
      // Ignore legacy shell differences.
    }
    return () => {
      try {
        window.FangcunAndroidAppearance?.setImmersiveFullscreen?.(false, "auto");
      } catch {
        // Ignore legacy shell differences.
      }
      const { theme, autoNight } = loadThemeChoice(window.localStorage);
      syncSystemAppearance(resolveTheme(theme, autoNight, systemNight()));
    };
  }, []);

  // Reset media state when target changes.
  useEffect(() => {
    setMediaLoaded(false);
    setMediaFailed(false);
    setNaturalMeta(null);
    setPlaying(false);
    setBuffering(false);
    setDuration(0);
    setCurrentTime(0);
    setBufferedEnd(0);
    setSeekingTime(null);
    setPlaybackRateIndex(0);
    setCoverFill(false);
    setChromeVisible(true);
    setAnimating(false);
    setTransform(IDENTITY_VIEWPORT);
  }, [target.previewSource]);

  useEffect(() => {
    onZoomChange?.(Number(transform.scale.toFixed(2)));
  }, [transform.scale, onZoomChange]);

  const clearHideChromeTimer = useCallback(() => {
    if (hideChromeTimerRef.current !== null) {
      window.clearTimeout(hideChromeTimerRef.current);
      hideChromeTimerRef.current = null;
    }
  }, []);

  const scheduleHideChrome = useCallback(() => {
    clearHideChromeTimer();
    if (!isVideo || !playing) return;
    hideChromeTimerRef.current = window.setTimeout(() => {
      setChromeVisible(false);
    }, 3400);
  }, [clearHideChromeTimer, isVideo, playing]);

  useEffect(() => {
    if (isVideo && playing && chromeVisible) {
      scheduleHideChrome();
    } else {
      clearHideChromeTimer();
    }
    return clearHideChromeTimer;
  }, [isVideo, playing, chromeVisible, scheduleHideChrome, clearHideChromeTimer]);

  const exitFullscreenMode = useCallback(async () => {
    setIsFullscreen(false);
    setLandscapeLocked(false);
    try {
      window.FangcunAndroidAppearance?.setImmersiveFullscreen?.(false, "auto");
    } catch {
      // Ignore.
    }
    const doc = document as FullscreenDocument;
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      try {
        await (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.());
      } catch {
        // Ignore.
      }
    }
    try {
      const orientation = screen.orientation as ScreenOrientation & { unlock?: () => void };
      orientation.unlock?.();
    } catch {
      // Ignore unsupported orientation API.
    }
  }, []);

  const enterFullscreenMode = useCallback(async (preferLandscape: boolean) => {
    setIsFullscreen(true);
    setLandscapeLocked(preferLandscape);
    if (isAndroidShell) {
      try {
        window.FangcunAndroidAppearance?.setImmersiveFullscreen?.(true, preferLandscape ? "landscape" : "auto");
      } catch {
        // Ignore.
      }
      return;
    }
    const container = rootRef.current as FullscreenContainerElement | null;
    const video = videoRef.current;
    try {
      if (container?.requestFullscreen) {
        await container.requestFullscreen();
      } else if (container?.webkitRequestFullscreen) {
        await container.webkitRequestFullscreen();
      } else if (video?.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    } catch {
      // Fallback to CSS immersive fullscreen within the viewport.
    }
    if (preferLandscape) {
      try {
        const orientation = screen.orientation as ScreenOrientation & { lock?: (mode: string) => Promise<void> };
        await orientation.lock?.("landscape");
      } catch {
        // Ignore browser orientation lock restriction.
      }
    }
  }, [isAndroidShell]);

  const toggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      void exitFullscreenMode();
    } else {
      void enterFullscreenMode(false);
    }
  }, [isFullscreen, enterFullscreenMode, exitFullscreenMode]);

  const toggleOrientation = useCallback(async () => {
    const nextLandscape = !landscapeLocked;
    setLandscapeLocked(nextLandscape);
    if (!isFullscreen) {
      setIsFullscreen(true);
    }
    if (isAndroidShell) {
      try {
        window.FangcunAndroidAppearance?.setImmersiveFullscreen?.(true, nextLandscape ? "landscape" : "portrait");
      } catch {
        // Ignore.
      }
      return;
    }
    const orientation = screen.orientation as ScreenOrientation & { lock?: (mode: string) => Promise<void>; unlock?: () => void };
    try {
      if (nextLandscape) await orientation.lock?.("landscape");
      else orientation.unlock?.();
    } catch {
      // Ignore unsupported browser lock.
    }
  }, [isAndroidShell, isFullscreen, landscapeLocked]);

  // Listen for browser fullscreenchange and Android back-key exit event.
  useEffect(() => {
    const onFullscreenChange = () => {
      const doc = document as FullscreenDocument;
      const active = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      if (!isAndroidShell) {
        setIsFullscreen(active);
        if (!active) setLandscapeLocked(false);
      }
    };
    const onNativeExit = () => {
      void exitFullscreenMode();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    window.addEventListener("fangcun-exit-fullscreen", onNativeExit);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
      window.removeEventListener("fangcun-exit-fullscreen", onNativeExit);
    };
  }, [isAndroidShell, exitFullscreenMode]);

  const viewportSize = useCallback(() => {
    const rect = stageRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? window.innerWidth, height: rect?.height ?? window.innerHeight };
  }, []);

  const toStagePoint = useCallback((clientX: number, clientY: number): Point2D => {
    const rect = stageRef.current?.getBoundingClientRect();
    return {
      x: clientX - (rect?.left ?? 0),
      y: clientY - (rect?.top ?? 0),
    };
  }, []);

  const applyAnimatedTransform = useCallback((next: ViewportTransform) => {
    setAnimating(true);
    setTransform(next);
  }, []);

  const resetZoom = useCallback(() => {
    applyAnimatedTransform(IDENTITY_VIEWPORT);
  }, [applyAnimatedTransform]);

  const stepZoom = useCallback((delta: number) => {
    const size = viewportSize();
    const center = { x: size.width / 2, y: size.height / 2 };
    const nextScale = Number((transformRef.current.scale + delta).toFixed(2));
    applyAnimatedTransform(zoomAroundPoint(transformRef.current, nextScale, center, size, 1, maxScale));
  }, [applyAnimatedTransform, maxScale, viewportSize]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      if (video.readyState < 2) setBuffering(true);
      void video.play().catch(() => {
        setBuffering(false);
      });
    } else {
      video.pause();
    }
    setChromeVisible(true);
  }, []);

  const seekBy = useCallback((deltaSeconds: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;
    const next = Math.min(video.duration, Math.max(0, video.currentTime + deltaSeconds));
    video.currentTime = next;
    setCurrentTime(next);
    setChromeVisible(true);
  }, []);

  const cyclePlaybackRate = useCallback(() => {
    const nextIndex = (playbackRateIndex + 1) % PLAYBACK_RATES.length;
    setPlaybackRateIndex(nextIndex);
    if (videoRef.current) {
      videoRef.current.playbackRate = PLAYBACK_RATES[nextIndex];
    }
    setChromeVisible(true);
  }, [playbackRateIndex]);

  const toggleMute = useCallback(() => {
    if (!videoRef.current) return;
    const next = !muted;
    videoRef.current.muted = next;
    setMuted(next);
    setChromeVisible(true);
  }, [muted]);

  // Keyboard shortcuts for desktop users.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isFullscreen) {
          void exitFullscreenMode();
        } else if (transformRef.current.scale > 1.05) {
          resetZoom();
        } else {
          onBack();
        }
        return;
      }
      if (isVideo && (event.key === " " || event.code === "Space")) {
        event.preventDefault();
        togglePlay();
      } else if (isVideo && event.key === "ArrowLeft") {
        event.preventDefault();
        seekBy(-5);
      } else if (isVideo && event.key === "ArrowRight") {
        event.preventDefault();
        seekBy(5);
      } else if (isVideo && (event.key === "f" || event.key === "F")) {
        event.preventDefault();
        toggleFullscreen();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        stepZoom(0.5);
      } else if (event.key === "-") {
        event.preventDefault();
        stepZoom(-0.5);
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFullscreen, isVideo, exitFullscreenMode, onBack, resetZoom, seekBy, stepZoom, toggleFullscreen, togglePlay]);

  // Pointer gesture handlers (pinch-to-zoom, pan, double-tap zoom, single-tap chrome toggle).
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = toStagePoint(event.clientX, event.clientY);
    pointersRef.current.set(event.pointerId, point);
    setAnimating(false);

    const active = [...pointersRef.current.values()];
    if (active.length === 1) {
      gestureRef.current = {
        mode: "pan",
        startTransform: transformRef.current,
        startPoint: point,
        startMidpoint: point,
        startDistance: 0,
        moved: false,
      };
    } else if (active.length >= 2) {
      if (singleTapTimerRef.current !== null) {
        window.clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      const [first, second] = active;
      gestureRef.current = {
        mode: "pinch",
        startTransform: transformRef.current,
        startPoint: point,
        startMidpoint: midpointBetween(first, second),
        startDistance: Math.max(10, distanceBetween(first, second)),
        moved: true,
      };
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    const point = toStagePoint(event.clientX, event.clientY);
    pointersRef.current.set(event.pointerId, point);
    const active = [...pointersRef.current.values()];
    const gesture = gestureRef.current;

    if (gesture.mode === "pinch" && active.length >= 2) {
      const [first, second] = active;
      const next = applyPinchGesture(
        gesture.startTransform,
        gesture.startMidpoint,
        midpointBetween(first, second),
        gesture.startDistance,
        Math.max(10, distanceBetween(first, second)),
        viewportSize(),
        1,
        maxScale,
      );
      setTransform(next);
      return;
    }

    if (gesture.mode === "pan" && active.length === 1) {
      const dx = point.x - gesture.startPoint.x;
      const dy = point.y - gesture.startPoint.y;
      if (Math.hypot(dx, dy) > 6) {
        gesture.moved = true;
      }
      if (gesture.startTransform.scale > 1.01) {
        setTransform(panTransform(gesture.startTransform, dx, dy, viewportSize(), 1, maxScale));
      }
    }
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    const endPoint = toStagePoint(event.clientX, event.clientY);
    pointersRef.current.delete(event.pointerId);
    const remaining = [...pointersRef.current.values()];

    if (remaining.length === 1) {
      gestureRef.current = {
        mode: "pan",
        startTransform: transformRef.current,
        startPoint: remaining[0],
        startMidpoint: remaining[0],
        startDistance: 0,
        moved: true,
      };
      return;
    }

    const wasTap = gestureRef.current.mode === "pan" && !gestureRef.current.moved;
    gestureRef.current.mode = "none";

    if (!wasTap) return;

    const now = Date.now();
    const lastTap = lastTapRef.current;
    if (lastTap && now - lastTap.time < 280 && distanceBetween(lastTap.point, endPoint) < 36) {
      lastTapRef.current = null;
      if (singleTapTimerRef.current !== null) {
        window.clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      applyAnimatedTransform(
        toggleDoubleTapZoom(transformRef.current, endPoint, viewportSize(), doubleTapTarget, maxScale),
      );
      return;
    }

    lastTapRef.current = { time: now, point: endPoint };
    if (singleTapTimerRef.current !== null) {
      window.clearTimeout(singleTapTimerRef.current);
    }
    singleTapTimerRef.current = window.setTimeout(() => {
      singleTapTimerRef.current = null;
      setChromeVisible((visible) => !visible);
    }, 240);
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;
    const focal = toStagePoint(event.clientX, event.clientY);
    setAnimating(false);
    setTransform(
      zoomAroundPoint(transformRef.current, transformRef.current.scale * factor, focal, viewportSize(), 1, maxScale),
    );
  };

  const shownTime = seekingTime ?? currentTime;
  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, (shownTime / duration) * 100)) : 0;
  const bufferedPercent = duration > 0 ? Math.min(100, Math.max(0, (bufferedEnd / duration) * 100)) : 0;
  const isZoomed = transform.scale > 1.02;
  const playbackRate = PLAYBACK_RATES[playbackRateIndex];

  return (
    <div
      ref={rootRef}
      className={`media-cinema${isFullscreen ? " is-fullscreen" : ""}${chromeVisible ? " is-chrome-visible" : " is-chrome-hidden"}`}
    >
      {/* Top floating glass bar */}
      <header className="media-cinema-top" onPointerDown={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="media-cinema-circle"
          aria-label={isFullscreen ? "退出全屏" : "返回会话"}
          onClick={() => {
            if (isFullscreen) {
              void exitFullscreenMode();
            } else {
              onBack();
            }
          }}
        >
          {isFullscreen ? <Minimize /> : <ArrowLeft />}
        </button>

        <div className="media-cinema-meta">
          <strong>{target.name}</strong>
          <small>
            {isVideo ? "视频" : "图片"}
            {naturalMeta ? ` · ${naturalMeta}` : ""}
            {isZoomed ? ` · ${Math.round(transform.scale * 100)}%` : ""}
          </small>
        </div>

        <a
          className={`media-cinema-save${saving ? " is-saving" : ""}`}
          href={target.download}
          download={target.name}
          onClick={onDownload}
          aria-label="下载原文件"
        >
          <Download />
          <span>{saving ? "保存中…" : "保存"}</span>
        </a>
      </header>

      {/* Floating status / save notices */}
      {notices && <div className="media-cinema-notices" onPointerDown={(e) => e.stopPropagation()}>{notices}</div>}

      {/* Main gesture canvas */}
      <div
        ref={stageRef}
        className={`media-cinema-stage${isZoomed ? " is-zoomed" : ""}`}
        style={{ visibility: blocked ? "hidden" : "visible" }}
        aria-hidden={blocked || undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onWheel={handleWheel}
      >
        {!isVideo && !mediaLoaded && !mediaFailed && (
          <div className="media-cinema-loader" aria-label="正在加载媒体">
            <Loader2 className="media-cinema-spinner" />
          </div>
        )}

        {mediaFailed ? (
          <div className="media-cinema-error">
            <p>{isVideo ? "视频读取失败，请点击右上角保存原文件后用系统播放器查看。" : "图片读取失败，请点击右上角保存原文件查看。"}</p>
            <button
              type="button"
              className="media-cinema-pill-btn"
              onClick={(e) => {
                e.stopPropagation();
                setMediaFailed(false);
                setMediaLoaded(false);
              }}
            >
              <RotateCcw /> 重试
            </button>
          </div>
        ) : (
          <div
            className={`media-cinema-transform${animating ? " is-animating" : ""}`}
            style={{
              transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
            }}
          >
            {isVideo ? (
              <video
                ref={videoRef}
                className={`media-cinema-video${coverFill ? " is-cover" : ""}`}
                src={target.previewSource}
                playsInline
                preload="metadata"
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  setMediaLoaded(true);
                  setDuration(Number.isFinite(v.duration) ? v.duration : 0);
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setNaturalMeta(`${v.videoWidth}×${v.videoHeight}`);
                  }
                }}
                onCanPlay={() => {
                  setMediaLoaded(true);
                  setBuffering(false);
                }}
                onWaiting={() => setBuffering(true)}
                onPlaying={() => {
                  setPlaying(true);
                  setBuffering(false);
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => {
                  setPlaying(false);
                  setChromeVisible(true);
                }}
                onEnded={() => {
                  setPlaying(false);
                  setChromeVisible(true);
                }}
                onTimeUpdate={(e) => {
                  if (seekingTime === null) {
                    setCurrentTime(e.currentTarget.currentTime);
                  }
                }}
                onProgress={(e) => {
                  const v = e.currentTarget;
                  if (v.buffered.length > 0) {
                    setBufferedEnd(v.buffered.end(v.buffered.length - 1));
                  }
                }}
                onError={() => {
                  setMediaFailed(true);
                  setBuffering(false);
                }}
              />
            ) : (
              <img
                className="media-cinema-image"
                src={target.previewSource}
                alt={target.name}
                draggable={false}
                onLoad={(e) => {
                  setMediaLoaded(true);
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalMeta(`${img.naturalWidth}×${img.naturalHeight}`);
                  }
                }}
                onError={() => setMediaFailed(true)}
              />
            )}
          </div>
        )}

        {/* Center play / buffering orb for video */}
        {isVideo && !mediaFailed && (
          <div className="media-cinema-center" onPointerDown={(e) => e.stopPropagation()}>
            {buffering ? (
              <div className="media-cinema-center-orb is-loading" aria-label="缓冲中">
                <Loader2 className="media-cinema-spinner" />
              </div>
            ) : (!playing || chromeVisible) ? (
              <button
                type="button"
                className="media-cinema-center-orb"
                aria-label={playing ? "暂停视频" : "播放视频"}
                onClick={togglePlay}
              >
                {playing ? <Pause /> : <Play className="media-cinema-play-offset" />}
              </button>
            ) : null}
          </div>
        )}

        {/* Floating zoom badge when zoomed while chrome is hidden */}
        {isZoomed && !chromeVisible && (
          <button
            type="button"
            className="media-cinema-zoom-badge"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={resetZoom}
            aria-label="重置缩放"
          >
            {Math.round(transform.scale * 100)}% · 复位
          </button>
        )}
      </div>

      {/* Bottom floating controls */}
      <footer className="media-cinema-bottom" onPointerDown={(e) => e.stopPropagation()}>
        {isVideo ? (
          <div className="media-video-dock">
            <div className="media-video-scrub-row">
              <span className="media-video-time">{formatMediaTime(shownTime)}</span>
              <div className="media-video-slider-wrap">
                <div className="media-video-track">
                  <div className="media-video-buffered" style={{ width: `${bufferedPercent}%` }} />
                  <div className="media-video-filled" style={{ width: `${progressPercent}%` }} />
                </div>
                <input
                  type="range"
                  className="media-video-range"
                  aria-label="视频播放进度"
                  min={0}
                  max={duration > 0 ? duration : 100}
                  step={0.1}
                  value={duration > 0 ? shownTime : 0}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setSeekingTime(next);
                    setChromeVisible(true);
                  }}
                  onPointerUp={() => {
                    if (seekingTime !== null && videoRef.current) {
                      videoRef.current.currentTime = seekingTime;
                      setCurrentTime(seekingTime);
                    }
                    setSeekingTime(null);
                  }}
                  onTouchEnd={() => {
                    if (seekingTime !== null && videoRef.current) {
                      videoRef.current.currentTime = seekingTime;
                      setCurrentTime(seekingTime);
                    }
                    setSeekingTime(null);
                  }}
                  onKeyUp={() => {
                    if (seekingTime !== null && videoRef.current) {
                      videoRef.current.currentTime = seekingTime;
                      setCurrentTime(seekingTime);
                    }
                    setSeekingTime(null);
                  }}
                />
              </div>
              <span className="media-video-time">{formatMediaTime(duration)}</span>
            </div>

            <div className="media-video-actions">
              <div className="media-video-group">
                <button type="button" className="media-ctl-btn" aria-label={playing ? "暂停" : "播放"} onClick={togglePlay}>
                  {playing ? <Pause /> : <Play />}
                </button>
                <button type="button" className="media-ctl-btn media-ctl-text" aria-label="快退 10 秒" onClick={() => seekBy(-10)}>
                  <RotateCcw /><span>10</span>
                </button>
                <button type="button" className="media-ctl-btn media-ctl-text" aria-label="快进 10 秒" onClick={() => seekBy(10)}>
                  <RotateCw /><span>10</span>
                </button>
                <button type="button" className="media-ctl-btn" aria-label={muted ? "取消静音" : "静音"} onClick={toggleMute}>
                  {muted ? <VolumeX /> : <Volume2 />}
                </button>
              </div>

              <div className="media-video-group">
                {isZoomed && (
                  <button type="button" className="media-ctl-chip is-accent" aria-label="复位视频缩放" onClick={resetZoom}>
                    {Math.round(transform.scale * 100)}% 复位
                  </button>
                )}
                <button type="button" className="media-ctl-chip" aria-label="切换播放倍速" onClick={cyclePlaybackRate}>
                  {playbackRate}x
                </button>
                <button
                  type="button"
                  className={`media-ctl-btn${coverFill ? " is-active" : ""}`}
                  aria-label={coverFill ? "切换为完整显示" : "切换为铺满裁切"}
                  onClick={() => setCoverFill((v) => !v)}
                >
                  <Scan />
                </button>
                <button
                  type="button"
                  className={`media-ctl-btn${landscapeLocked ? " is-active" : ""}`}
                  aria-label="切换横竖屏"
                  onClick={() => void toggleOrientation()}
                >
                  <Smartphone className={landscapeLocked ? "is-rotated" : ""} />
                </button>
                <button
                  type="button"
                  className={`media-ctl-btn${isFullscreen ? " is-active" : ""}`}
                  aria-label={isFullscreen ? "退出全屏" : "全屏观看"}
                  onClick={toggleFullscreen}
                >
                  {isFullscreen ? <Minimize /> : <Maximize />}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="media-image-dock">
            <div className="media-zoom-capsule" role="group" aria-label="图片缩放">
              <button
                type="button"
                className="media-ctl-btn"
                aria-label="缩小图片"
                disabled={transform.scale <= 1.01}
                onClick={() => stepZoom(-0.5)}
              >
                <Minus />
              </button>
              <button
                type="button"
                className="media-zoom-readout"
                aria-label="重置为适应屏幕"
                onClick={resetZoom}
              >
                {Math.round(transform.scale * 100)}%
              </button>
              <button
                type="button"
                className="media-ctl-btn"
                aria-label="放大图片"
                disabled={transform.scale >= maxScale - 0.01}
                onClick={() => stepZoom(0.5)}
              >
                <Plus />
              </button>
            </div>
            <span className="media-hint-label">双指捏合或双击画面缩放</span>
          </div>
        )}
      </footer>
    </div>
  );
}
