import { useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  Globe,
  Maximize2,
  Music,
  RotateCcw,
} from "lucide-react";
import { Link } from "react-router-dom";
import { filePreviewHref } from "../lib/file-preview";

export type InlineMediaKind = "video" | "audio" | "image" | "html";

export interface InlineMediaItem {
  id: string;
  kind: InlineMediaKind;
  title: string;
  caption?: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  streamUrl: string;
  downloadUrl: string;
  previewUrl?: string;
  missing?: boolean;
}

export interface InlineMediaGroup {
  title?: string;
  items: InlineMediaItem[];
}

const GLOBAL_MEDIA_PLAY_EVENT = "fangcun-inline-media-play";

export function isVideoAttachment(fileName: string, mimeType?: string): boolean {
  if (typeof mimeType === "string" && mimeType.toLowerCase().startsWith("video/")) return true;
  return /\.(?:mp4|webm|mov|m4v|mkv|ogv)$/iu.test(fileName);
}

function withDisposition(url: string, disposition: "inline" | "attachment"): string {
  try {
    const parsed = new URL(url, "https://relay.invalid");
    parsed.searchParams.set("disposition", disposition);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}disposition=${disposition}`;
  }
}

export function attachmentToInlineMedia(params: {
  id?: string;
  url: string;
  displayName: string;
  mimeType?: string;
  sizeBytes?: number;
  downloadUrl?: string;
}): InlineMediaGroup {
  const displayName = params.displayName || "视频";
  const url = params.url;
  return {
    items: [{
      id: params.id || url,
      kind: "video",
      title: displayName,
      displayName,
      mimeType: params.mimeType || "video/mp4",
      sizeBytes: params.sizeBytes ?? 0,
      url,
      streamUrl: withDisposition(url, "inline"),
      downloadUrl: params.downloadUrl ?? withDisposition(url, "attachment"),
    }],
  };
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function shortTabLabel(title: string, index: number): string {
  const clean = title.replace(/^\d{1,2}\s*[｜|·.\-、]\s*/u, "").trim() || title.trim();
  const chars = Array.from(clean);
  const trimmed = chars.length > 16 ? `${chars.slice(0, 16).join("")}…` : clean;
  return `${String(index + 1).padStart(2, "0")} · ${trimmed}`;
}

function extensionLabel(displayName: string): string {
  const dot = displayName.lastIndexOf(".");
  return dot >= 0 && dot < displayName.length - 1 ? displayName.slice(dot + 1).toUpperCase() : "MEDIA";
}

function triggerSaveFile(
  event: MouseEvent<HTMLAnchorElement>,
  downloadUrl: string,
  displayName: string,
  onSavedHint?: (hint: string) => void,
) {
  const bridge = window.FangcunAndroidDownloads;
  if (typeof bridge?.saveFile === "function") {
    event.preventDefault();
    const requestId = `inline-save-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      bridge.saveFile(requestId, new URL(downloadUrl, window.location.origin).href, displayName);
      onSavedHint?.("已提交保存到手机相册/下载");
    } catch {
      onSavedHint?.("保存失败，请点全屏进入后再试");
    }
  }
}

function useExclusiveMediaPlayback(ref: RefObject<HTMLMediaElement | null>) {
  useEffect(() => {
    const onOtherPlay = (event: Event) => {
      const active = (event as CustomEvent<HTMLMediaElement | null>).detail;
      const current = ref.current;
      if (current && active && active !== current && !current.paused) {
        try {
          current.pause();
        } catch {
          // Ignore pause errors on detached elements.
        }
      }
    };
    window.addEventListener(GLOBAL_MEDIA_PLAY_EVENT, onOtherPlay);
    return () => window.removeEventListener(GLOBAL_MEDIA_PLAY_EVENT, onOtherPlay);
  }, [ref]);

  return () => {
    const current = ref.current;
    if (!current) return;
    window.dispatchEvent(new CustomEvent(GLOBAL_MEDIA_PLAY_EVENT, { detail: current }));
  };
}

export function InlineMediaCard({
  media,
  returnTo,
}: {
  media: InlineMediaGroup;
  returnTo: string;
}) {
  const videos = media.items.filter((item) => item.kind === "video");
  const audios = media.items.filter((item) => item.kind === "audio");
  const images = media.items.filter((item) => item.kind === "image");
  const htmls = media.items.filter((item) => item.kind === "html");

  if (media.items.length === 0) return null;

  return (
    <section className="inline-media-card" aria-label={media.title || "会话内嵌媒体"}>
      {media.title && (
        <header className="inline-media-header">
          <span className="inline-media-badge">
            <Film size={14} aria-hidden="true" />
            <span>{media.title}</span>
          </span>
          <span className="inline-media-count">{media.items.length} 项</span>
        </header>
      )}
      {videos.length > 0 && <InlineVideoDeck videos={videos} returnTo={returnTo} showGroupCount={!media.title} />}
      {audios.length > 0 && <InlineAudioList audios={audios} />}
      {images.length > 0 && <InlineImageStrip images={images} returnTo={returnTo} />}
      {htmls.length > 0 && (
        <div className="inline-media-html-list">
          {htmls.map((item) => {
            const href = filePreviewHref(item.previewUrl ?? item.url, item.displayName) ?? item.streamUrl;
            return (
              <Link key={item.id} className="m2-file-card" to={href} state={{ returnTo }}>
                <span className="m2-file-ic" aria-hidden="true"><Globe size={18} /></span>
                <span>
                  <strong>{item.title}</strong>
                  <small>{item.caption || "预览前端页面"}</small>
                </span>
              </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}

function InlineVideoDeck({
  videos,
  returnTo,
  showGroupCount,
}: {
  videos: InlineMediaItem[];
  returnTo: string;
  showGroupCount: boolean;
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [retryKey, setRetryKey] = useState(0);
  const [failed, setFailed] = useState(false);
  const [metaText, setMetaText] = useState("");
  const [saveHint, setSaveHint] = useState("");
  const videoRef = useRef<HTMLVideoElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const notifyPlay = useExclusiveMediaPlayback(videoRef);

  const safeIndex = activeIndex < videos.length ? activeIndex : 0;
  const active = videos[safeIndex]!;

  useEffect(() => {
    setFailed(false);
    setMetaText("");
    setSaveHint("");
  }, [active.id, retryKey]);

  useEffect(() => {
    const tab = tabRefs.current[safeIndex];
    if (tab && typeof tab.scrollIntoView === "function") {
      tab.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
  }, [safeIndex]);

  useEffect(() => {
    if (!saveHint) return;
    const timer = window.setTimeout(() => setSaveHint(""), 2600);
    return () => window.clearTimeout(timer);
  }, [saveHint]);

  const switchTo = (nextIndex: number) => {
    const wrapped = (nextIndex + videos.length) % videos.length;
    if (wrapped === safeIndex) return;
    try {
      videoRef.current?.pause();
    } catch {
      // Ignore.
    }
    setActiveIndex(wrapped);
  };

  const previewHref = filePreviewHref(active.url, active.displayName);
  const sizeLabel = formatSize(active.sizeBytes);
  const subParts = [extensionLabel(active.displayName), sizeLabel, metaText].filter(Boolean);

  return (
    <div className="inline-video-deck">
      {videos.length > 1 && (
        <div className="inline-video-tabs-bar">
          <div className="inline-video-tabs" role="tablist" aria-label="切换视频">
            {videos.map((item, idx) => (
              <button
                key={item.id}
                ref={(el) => { tabRefs.current[idx] = el; }}
                type="button"
                role="tab"
                aria-selected={idx === safeIndex}
                className={`inline-video-tab${idx === safeIndex ? " is-active" : ""}${item.missing ? " is-missing" : ""}`}
                onClick={() => switchTo(idx)}
                title={item.title}
              >
                {shortTabLabel(item.title, idx)}
              </button>
            ))}
          </div>
          {showGroupCount && <span className="inline-video-counter">{safeIndex + 1}/{videos.length}</span>}
        </div>
      )}

      <div className="inline-video-stage">
        {active.missing ? (
          <div className="inline-video-fallback">
            <p>电脑上的源文件不存在或已移动：{active.displayName}</p>
          </div>
        ) : failed ? (
          <div className="inline-video-fallback">
            <p>内嵌播放暂时失败，可重试、进入影院模式或保存原文件查看。</p>
            <div className="inline-video-fallback-actions">
              <button
                type="button"
                className="inline-media-btn"
                onClick={() => {
                  setFailed(false);
                  setRetryKey((v) => v + 1);
                }}
              >
                <RotateCcw size={14} /> 重试
              </button>
              {previewHref && (
                <Link className="inline-media-btn" to={previewHref} state={{ returnTo }}>
                  <Maximize2 size={14} /> 影院打开
                </Link>
              )}
            </div>
          </div>
        ) : (
          <video
            key={`${active.id}-${retryKey}`}
            ref={videoRef}
            className="inline-video-el"
            src={retryKey > 0 ? `${active.streamUrl}&retry=${retryKey}` : active.streamUrl}
            controls
            playsInline
            preload="metadata"
            onPlay={notifyPlay}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              const bits: string[] = [];
              if (el.videoWidth > 0 && el.videoHeight > 0) bits.push(`${el.videoWidth}×${el.videoHeight}`);
              const dur = formatDuration(el.duration);
              if (dur) bits.push(dur);
              setMetaText(bits.join(" · "));
            }}
            onError={() => setFailed(true)}
          />
        )}
      </div>

      <div className="inline-video-footer">
        <div className="inline-video-meta">
          <div className="inline-video-title-row">
            <strong>{active.title}</strong>
            {videos.length > 1 && <span className="inline-video-index-pill">{safeIndex + 1} / {videos.length}</span>}
          </div>
          {active.caption && <p className="inline-video-caption">{active.caption}</p>}
          {subParts.length > 0 && <small className="inline-video-sub">{subParts.join(" · ")}</small>}
          {saveHint && <small className="inline-video-hint">{saveHint}</small>}
        </div>

        <div className="inline-video-actions">
          {videos.length > 1 && (
            <div className="inline-video-nav" role="group" aria-label="切换上下条视频">
              <button
                type="button"
                className="inline-media-icon-btn"
                aria-label="上一条视频"
                onClick={() => switchTo(safeIndex - 1)}
              >
                <ChevronLeft size={16} />
              </button>
              <button
                type="button"
                className="inline-media-icon-btn"
                aria-label="下一条视频"
                onClick={() => switchTo(safeIndex + 1)}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}
          {previewHref && !active.missing && (
            <Link
              className="inline-media-btn"
              to={previewHref}
              state={{ returnTo }}
              aria-label={`全屏放大播放 ${active.title}`}
            >
              <Maximize2 size={14} />
              <span>全屏</span>
            </Link>
          )}
          {!active.missing && (
            <a
              className="inline-media-btn"
              href={active.downloadUrl}
              download={active.displayName}
              onClick={(event) => triggerSaveFile(event, active.downloadUrl, active.displayName, setSaveHint)}
              aria-label={`保存 ${active.title}`}
            >
              <Download size={14} />
              <span>保存</span>
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

function InlineAudioList({ audios }: { audios: InlineMediaItem[] }) {
  return (
    <div className="inline-audio-list">
      {audios.map((item, idx) => (
        <InlineAudioRow key={item.id} item={item} index={idx} />
      ))}
    </div>
  );
}

function InlineAudioRow({ item, index }: { item: InlineMediaItem; index: number }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [durationText, setDurationText] = useState("");
  const [saveHint, setSaveHint] = useState("");
  const notifyPlay = useExclusiveMediaPlayback(audioRef);

  const subParts = [extensionLabel(item.displayName), formatSize(item.sizeBytes), durationText].filter(Boolean);

  return (
    <div className="inline-audio-row">
      <div className="inline-audio-top">
        <span className="inline-audio-idx" aria-hidden="true">
          <Music size={13} />
          <span>{index + 1}</span>
        </span>
        <div className="inline-audio-meta">
          <strong>{item.title}</strong>
          {item.caption && <p>{item.caption}</p>}
          {subParts.length > 0 && <small>{subParts.join(" · ")}</small>}
          {saveHint && <small className="inline-video-hint">{saveHint}</small>}
        </div>
        {!item.missing && (
          <a
            className="inline-media-btn"
            href={item.downloadUrl}
            download={item.displayName}
            onClick={(event) => triggerSaveFile(event, item.downloadUrl, item.displayName, setSaveHint)}
          >
            <Download size={14} />
            <span>保存</span>
          </a>
        )}
      </div>
      {item.missing ? (
        <div className="inline-audio-missing">电脑上的源文件不存在或已移动</div>
      ) : (
        <audio
          ref={audioRef}
          className="inline-audio-el"
          src={item.streamUrl}
          controls
          preload="metadata"
          onPlay={notifyPlay}
          onLoadedMetadata={(event) => setDurationText(formatDuration(event.currentTarget.duration))}
        />
      )}
    </div>
  );
}

function InlineImageStrip({ images, returnTo }: { images: InlineMediaItem[]; returnTo: string }) {
  return (
    <div className={`inline-image-grid${images.length === 1 ? " is-single" : ""}`}>
      {images.map((item) => {
        const preview = filePreviewHref(item.url, item.displayName);
        const figure = (
          <figure className="inline-image-item">
            <img src={item.streamUrl} alt={item.title} loading="lazy" />
            {(item.title || item.caption) && (
              <figcaption>
                <strong>{item.title}</strong>
                {item.caption && <span>{item.caption}</span>}
              </figcaption>
            )}
          </figure>
        );
        return preview ? (
          <Link key={item.id} className="inline-image-link" to={preview} state={{ returnTo }}>
            {figure}
          </Link>
        ) : (
          <div key={item.id}>{figure}</div>
        );
      })}
    </div>
  );
}
