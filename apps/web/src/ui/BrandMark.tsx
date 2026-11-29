/** 全局唯一 SVG 渐变定义，仅在应用根部渲染一次 */
export function BrandSvgDefs() {
  return (
    <svg width="0" height="0" aria-hidden="true" className="m2-svg-defs">
      <defs>
        <linearGradient id="m2-gemini-grad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#4285F4" />
          <stop offset="0.55" stopColor="#9B72CB" />
          <stop offset="1" stopColor="#D96570" />
        </linearGradient>
        <linearGradient id="m2-gemini-arc" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#4285F4" />
          <stop offset="0.6" stopColor="#9B72CB" />
          <stop offset="1" stopColor="#D96570" />
        </linearGradient>
      </defs>
    </svg>
  );
}

/** 暖纸主题原创记号：几何双弧暖阳圆印 */
function WarmSunIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={`m2-burst ${className}`}>
      <g stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" fill="none">
        <circle cx="12" cy="12" r="4.2" />
        <path d="M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6" />
        <path d="M5.4 5.4l1.9 1.9M16.7 16.7l1.9 1.9M18.6 5.4l-1.9 1.9M7.3 16.7l-1.9 1.9" />
      </g>
    </svg>
  );
}

/** 晨光主题原创记号：三色渐变几何棱镜环 */
function AuroraPrismIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={`m2-spark4 ${className}`}>
      <rect
        x="5.2"
        y="5.2"
        width="13.6"
        height="13.6"
        rx="4"
        transform="rotate(45 12 12)"
        fill="none"
        stroke="url(#m2-gemini-grad)"
        strokeWidth="2.4"
      />
      <circle cx="12" cy="12" r="2.8" fill="url(#m2-gemini-grad)" />
    </svg>
  );
}

/** 静态品牌记号：黑夜=发光点，暖纸=暖阳圆印，晨光=渐变棱镜环 */
export function BrandMark({ className = "" }: { className?: string }) {
  return (
    <span className={`m2-mark ${className}`} aria-hidden="true">
      <WarmSunIcon className="only-claude" />
      <AuroraPrismIcon className="only-gemini" />
    </span>
  );
}

/** 运行中动画记号 */
export function RunGlyph({ staticMode = false, className = "" }: { staticMode?: boolean; className?: string }) {
  return (
    <span className={`m2-spin ${staticMode ? "is-static" : ""} ${className}`} aria-hidden="true">
      <WarmSunIcon className="only-claude" />
      <AuroraPrismIcon className="only-gemini" />
    </span>
  );
}

const WAVE_BARS = Array.from({ length: 36 }, (_, k) => ({
  key: k,
  delay: `${-((k * 137) % 1400)}ms`,
  height: `${40 + ((k * 53) % 60)}%`,
}));

export function WaveBars() {
  return (
    <div className="m2-wave" aria-hidden="true">
      {WAVE_BARS.map((bar) => (
        <i key={bar.key} style={{ animationDelay: bar.delay, height: bar.height }} />
      ))}
    </div>
  );
}
