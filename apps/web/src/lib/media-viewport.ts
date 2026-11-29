export interface ViewportTransform {
  scale: number;
  x: number;
  y: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export const IDENTITY_VIEWPORT: ViewportTransform = { scale: 1, x: 0, y: 0 };

export function clampScale(scale: number, minScale = 1, maxScale = 5): number {
  if (!Number.isFinite(scale)) return minScale;
  return Math.min(maxScale, Math.max(minScale, scale));
}

/**
 * Clamps pan offsets so the zoomed media stays tethered to the viewport edges
 * instead of drifting completely out of view.
 */
export function clampTransform(
  transform: ViewportTransform,
  viewport: ViewportSize,
  minScale = 1,
  maxScale = 5,
): ViewportTransform {
  const scale = clampScale(transform.scale, minScale, maxScale);
  if (scale <= 1.001 || viewport.width <= 0 || viewport.height <= 0) {
    return IDENTITY_VIEWPORT;
  }
  const maxX = Math.max(0, (viewport.width * (scale - 1)) / 2);
  const maxY = Math.max(0, (viewport.height * (scale - 1)) / 2);
  const x = Math.min(maxX, Math.max(-maxX, Number.isFinite(transform.x) ? transform.x : 0));
  const y = Math.min(maxY, Math.max(-maxY, Number.isFinite(transform.y) ? transform.y : 0));
  return { scale, x, y };
}

/**
 * Computes the new transform when zooming toward a focal point inside the
 * viewport (coordinates relative to the viewport's top-left corner).
 */
export function zoomAroundPoint(
  current: ViewportTransform,
  nextScaleRaw: number,
  focalPoint: Point2D,
  viewport: ViewportSize,
  minScale = 1,
  maxScale = 5,
): ViewportTransform {
  const nextScale = clampScale(nextScaleRaw, minScale, maxScale);
  if (nextScale <= 1.001 || viewport.width <= 0 || viewport.height <= 0) {
    return IDENTITY_VIEWPORT;
  }
  const safeCurrentScale = Math.max(1, current.scale);
  const ratio = nextScale / safeCurrentScale;
  const cx = focalPoint.x - viewport.width / 2;
  const cy = focalPoint.y - viewport.height / 2;
  const x = cx - (cx - current.x) * ratio;
  const y = cy - (cy - current.y) * ratio;
  return clampTransform({ scale: nextScale, x, y }, viewport, minScale, maxScale);
}

/**
 * Applies a two-finger pinch gesture delta (scale change + midpoint translation)
 * relative to the gesture start snapshot.
 */
export function applyPinchGesture(
  startTransform: ViewportTransform,
  startMidpoint: Point2D,
  currentMidpoint: Point2D,
  startDistance: number,
  currentDistance: number,
  viewport: ViewportSize,
  minScale = 1,
  maxScale = 5,
): ViewportTransform {
  if (startDistance <= 0 || currentDistance <= 0) return startTransform;
  const nextScale = clampScale(startTransform.scale * (currentDistance / startDistance), minScale, maxScale);
  if (nextScale <= 1.001) return IDENTITY_VIEWPORT;
  const ratio = nextScale / Math.max(1, startTransform.scale);
  const startCx = startMidpoint.x - viewport.width / 2;
  const startCy = startMidpoint.y - viewport.height / 2;
  const currentCx = currentMidpoint.x - viewport.width / 2;
  const currentCy = currentMidpoint.y - viewport.height / 2;
  const x = currentCx - (startCx - startTransform.x) * ratio;
  const y = currentCy - (startCy - startTransform.y) * ratio;
  return clampTransform({ scale: nextScale, x, y }, viewport, minScale, maxScale);
}

export function panTransform(
  current: ViewportTransform,
  deltaX: number,
  deltaY: number,
  viewport: ViewportSize,
  minScale = 1,
  maxScale = 5,
): ViewportTransform {
  if (current.scale <= 1.001) return IDENTITY_VIEWPORT;
  return clampTransform(
    { scale: current.scale, x: current.x + deltaX, y: current.y + deltaY },
    viewport,
    minScale,
    maxScale,
  );
}

export function toggleDoubleTapZoom(
  current: ViewportTransform,
  tapPoint: Point2D,
  viewport: ViewportSize,
  targetScale = 2.5,
  maxScale = 5,
): ViewportTransform {
  if (current.scale > 1.05) {
    return IDENTITY_VIEWPORT;
  }
  return zoomAroundPoint(current, targetScale, tapPoint, viewport, 1, maxScale);
}

export function distanceBetween(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function midpointBetween(a: Point2D, b: Point2D): Point2D {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const secStr = secs < 10 ? `0${secs}` : `${secs}`;
  if (hrs > 0) {
    const minStr = mins < 10 ? `0${mins}` : `${mins}`;
    return `${hrs}:${minStr}:${secStr}`;
  }
  return `${mins}:${secStr}`;
}
