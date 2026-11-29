import assert from "node:assert/strict";
import test from "node:test";
import {
  IDENTITY_VIEWPORT,
  applyPinchGesture,
  clampTransform,
  distanceBetween,
  formatMediaTime,
  midpointBetween,
  panTransform,
  toggleDoubleTapZoom,
  zoomAroundPoint,
} from "./media-viewport";

const VIEWPORT = { width: 400, height: 800 };

test("clampTransform resets offsets to identity when scale is 1x", () => {
  assert.deepEqual(clampTransform({ scale: 1, x: 120, y: -80 }, VIEWPORT), IDENTITY_VIEWPORT);
  assert.deepEqual(clampTransform({ scale: 0.4, x: 50, y: 50 }, VIEWPORT), IDENTITY_VIEWPORT);
});

test("clampTransform bounds pan offsets within the zoomed overflow range", () => {
  const clamped = clampTransform({ scale: 2, x: 999, y: -999 }, VIEWPORT);
  assert.equal(clamped.scale, 2);
  assert.equal(clamped.x, 200);
  assert.equal(clamped.y, -400);
});

test("zoomAroundPoint keeps the focal point anchored during zoom", () => {
  const focal = { x: 300, y: 200 };
  const zoomed = zoomAroundPoint(IDENTITY_VIEWPORT, 2, focal, VIEWPORT);
  assert.equal(zoomed.scale, 2);
  assert.equal(zoomed.x, -100);
  assert.equal(zoomed.y, 200);
});

test("applyPinchGesture scales around midpoint and tracks two-finger drag", () => {
  const result = applyPinchGesture(
    IDENTITY_VIEWPORT,
    { x: 200, y: 400 },
    { x: 240, y: 360 },
    100,
    250,
    VIEWPORT,
    1,
    4,
  );
  assert.equal(result.scale, 2.5);
  assert.equal(result.x, 40);
  assert.equal(result.y, -40);
});

test("toggleDoubleTapZoom zooms in from 1x and resets back to 1x when already zoomed", () => {
  const zoomed = toggleDoubleTapZoom(IDENTITY_VIEWPORT, { x: 250, y: 450 }, VIEWPORT, 2.5, 5);
  assert.equal(zoomed.scale, 2.5);
  const reset = toggleDoubleTapZoom(zoomed, { x: 250, y: 450 }, VIEWPORT, 2.5, 5);
  assert.deepEqual(reset, IDENTITY_VIEWPORT);
});

test("panTransform ignores drag at 1x and shifts smoothly when zoomed", () => {
  assert.deepEqual(panTransform(IDENTITY_VIEWPORT, 30, 40, VIEWPORT), IDENTITY_VIEWPORT);
  const moved = panTransform({ scale: 2, x: 10, y: -20 }, 25, 15, VIEWPORT);
  assert.deepEqual(moved, { scale: 2, x: 35, y: -5 });
});

test("geometry and media time helpers format accurately", () => {
  assert.equal(distanceBetween({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
  assert.deepEqual(midpointBetween({ x: 10, y: 20 }, { x: 30, y: 40 }), { x: 20, y: 30 });
  assert.equal(formatMediaTime(0), "0:00");
  assert.equal(formatMediaTime(65), "1:05");
  assert.equal(formatMediaTime(3661), "1:01:01");
  assert.equal(formatMediaTime(-5), "0:00");
});
