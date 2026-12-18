export const MIN_MANUAL_SCALE = 0.1;
export const MAX_SCALE = 8;

const DISCRETE_WHEEL_PIXEL_THRESHOLD = 40;

export interface ImageSize {
  width: number;
  height: number;
}

export interface ImageOffset {
  x: number;
  y: number;
}

export interface ViewportGeometry extends ImageSize {
  left: number;
  top: number;
}

export interface ImageTransform {
  scale: number;
  offset: ImageOffset;
}

export type WheelIntent = "pan" | "zoom";

export const EMPTY_SIZE: ImageSize = { width: 0, height: 0 };
export const CENTER_POINT: ImageOffset = { x: 0, y: 0 };
export const IDENTITY_TRANSFORM: ImageTransform = { scale: 1, offset: CENTER_POINT };

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

export function fitScale(size: ImageSize, viewport: ViewportGeometry): number {
  if (!size.width || !size.height) return 1;
  return Math.min(1, viewport.width / size.width, viewport.height / size.height);
}

export function minimumScale(size: ImageSize, viewport: ViewportGeometry): number {
  return Math.min(MIN_MANUAL_SCALE, fitScale(size, viewport));
}

export function panBounds(
  size: ImageSize,
  scale: number,
  viewport: ViewportGeometry,
): ImageOffset {
  if (!size.width || !size.height) return CENTER_POINT;
  return {
    x: Math.max(0, (size.width * scale - viewport.width) / 2),
    y: Math.max(0, (size.height * scale - viewport.height) / 2),
  };
}

export function clampOffset(
  offset: ImageOffset,
  size: ImageSize,
  scale: number,
  viewport: ViewportGeometry,
): ImageOffset {
  const bounds = panBounds(size, scale, viewport);
  return {
    x: clamp(offset.x, -bounds.x, bounds.x),
    y: clamp(offset.y, -bounds.y, bounds.y),
  };
}

export function focalPoint(
  clientX: number,
  clientY: number,
  viewport: ViewportGeometry,
): ImageOffset {
  return {
    x: clientX - viewport.left - viewport.width / 2,
    y: clientY - viewport.top - viewport.height / 2,
  };
}

export function zoomAroundPoint(
  current: ImageTransform,
  nextScale: number,
  point: ImageOffset,
  size: ImageSize,
  viewport: ViewportGeometry,
): ImageTransform {
  const ratio = nextScale / current.scale;
  const offset = {
    x: point.x - (point.x - current.offset.x) * ratio,
    y: point.y - (point.y - current.offset.y) * ratio,
  };
  return {
    scale: nextScale,
    offset: clampOffset(offset, size, nextScale, viewport),
  };
}

/**
 * WheelEvent does not expose whether the source is a wheel or trackpad.
 * Discrete/line deltas map to zoom; two-axis, fractional, or fine pixel
 * deltas map to trackpad panning. The caller locks this intent per gesture.
 */
export function wheelIntent(event: WheelEvent): WheelIntent {
  if (event.ctrlKey || event.metaKey) return "zoom";
  if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return "zoom";
  if (Math.abs(event.deltaX) > 0) return "pan";
  if (!Number.isInteger(event.deltaY)) return "pan";
  return Math.abs(event.deltaY) >= DISCRETE_WHEEL_PIXEL_THRESHOLD ? "zoom" : "pan";
}

export function wheelDeltaInPixels(event: WheelEvent, viewport: ViewportGeometry): number {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY * 16;
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * viewport.height;
  return event.deltaY;
}
