import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";
import {
  CENTER_POINT,
  clamp,
  clampOffset,
  EMPTY_SIZE,
  fitScale,
  focalPoint,
  IDENTITY_TRANSFORM,
  MAX_SCALE,
  minimumScale,
  MIN_MANUAL_SCALE,
  panBounds,
  wheelDeltaInPixels,
  wheelIntent,
  zoomAroundPoint,
} from "../image-lightbox-transform";
import type {
  ImageOffset,
  ImageSize,
  ImageTransform,
  ViewportGeometry,
  WheelIntent,
} from "../image-lightbox-transform";

const ZOOM_STEP = 0.25;
const WHEEL_ZOOM_SENSITIVITY = 0.0025;
const WHEEL_GESTURE_TIMEOUT_MS = 180;
const HORIZONTAL_CHROME = 64;
const VERTICAL_CHROME = 160;

interface ImageLightboxProps {
  src: string;
  alt: string;
  onClose: () => void;
}

interface WheelGesture {
  intent: WheelIntent;
  lastEventAt: number;
}

interface TrackpadGestureEvent extends Event {
  scale: number;
  clientX: number;
  clientY: number;
}

interface TrackpadGesture {
  startScale: number;
}

function fallbackViewportGeometry(): ViewportGeometry {
  return {
    width: Math.max(1, window.innerWidth - HORIZONTAL_CHROME),
    height: Math.max(1, window.innerHeight - VERTICAL_CHROME),
    left: HORIZONTAL_CHROME / 2,
    top: (VERTICAL_CHROME - 64) / 2,
  };
}

function viewportGeometry(viewport: HTMLDivElement | null): ViewportGeometry {
  const fallback = fallbackViewportGeometry();
  if (!viewport) return fallback;
  const rect = viewport.getBoundingClientRect();
  return {
    width: viewport.clientWidth || rect.width || fallback.width,
    height: viewport.clientHeight || rect.height || fallback.height,
    left: rect.left,
    top: rect.top,
  };
}

export function ImageLightbox({ src, alt, onClose }: ImageLightboxProps) {
  const [naturalSize, setNaturalSize] = useState<ImageSize>(EMPTY_SIZE);
  const [transform, setTransform] = useState<ImageTransform>(IDENTITY_TRANSFORM);
  const [imageError, setImageError] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const naturalSizeRef = useRef<ImageSize>(EMPTY_SIZE);
  const transformRef = useRef<ImageTransform>(IDENTITY_TRANSFORM);
  const viewportGeometryRef = useRef<ViewportGeometry>(fallbackViewportGeometry());
  const manualZoomRef = useRef(false);
  const pendingTransformRef = useRef<ImageTransform | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const animationFramePendingRef = useRef(false);
  const wheelGestureRef = useRef<WheelGesture | null>(null);
  const trackpadGestureRef = useRef<TrackpadGesture | null>(null);
  const pointerStartRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  const cancelScheduledTransform = useCallback(() => {
    const frame = animationFrameRef.current;
    if (animationFramePendingRef.current && frame !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frame);
    }
    animationFramePendingRef.current = false;
    animationFrameRef.current = null;
    pendingTransformRef.current = null;
  }, []);

  const commitTransform = useCallback((next: ImageTransform, immediate = false) => {
    transformRef.current = next;
    if (immediate || typeof window.requestAnimationFrame !== "function") {
      cancelScheduledTransform();
      setTransform(next);
      return;
    }

    pendingTransformRef.current = next;
    if (animationFramePendingRef.current) return;

    animationFramePendingRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      animationFramePendingRef.current = false;
      animationFrameRef.current = null;
      const pending = pendingTransformRef.current;
      pendingTransformRef.current = null;
      if (pending) setTransform(pending);
    });
    if (animationFramePendingRef.current) animationFrameRef.current = frame;
  }, [cancelScheduledTransform]);

  const currentViewport = useCallback(() => {
    const next = viewportGeometry(viewportRef.current);
    viewportGeometryRef.current = next;
    return next;
  }, []);

  const constrainTransform = useCallback((next: ImageTransform): ImageTransform => {
    const size = naturalSizeRef.current;
    const viewport = currentViewport();
    return {
      scale: next.scale,
      offset: clampOffset(next.offset, size, next.scale, viewport),
    };
  }, [currentViewport]);

  const fit = useCallback((size = naturalSizeRef.current) => {
    manualZoomRef.current = false;
    commitTransform({
      scale: fitScale(size, currentViewport()),
      offset: CENTER_POINT,
    }, true);
  }, [commitTransform, currentViewport]);

  const zoomToScale = useCallback((
    requestedScale: number,
    point: ImageOffset = CENTER_POINT,
    immediate = false,
  ) => {
    const size = naturalSizeRef.current;
    if (!size.width || !size.height) {
      manualZoomRef.current = true;
      commitTransform({
        scale: clamp(requestedScale, MIN_MANUAL_SCALE, MAX_SCALE),
        offset: CENTER_POINT,
      }, immediate);
      return;
    }
    const viewport = currentViewport();
    const nextScale = clamp(requestedScale, minimumScale(size, viewport), MAX_SCALE);
    manualZoomRef.current = true;
    commitTransform(
      zoomAroundPoint(transformRef.current, nextScale, point, size, viewport),
      immediate,
    );
  }, [commitTransform, currentViewport]);

  const zoom = useCallback((direction: -1 | 1) => {
    zoomToScale(transformRef.current.scale + direction * ZOOM_STEP, CENTER_POINT, true);
  }, [zoomToScale]);

  const showOriginalSize = useCallback(() => {
    const size = naturalSizeRef.current;
    if (!size.width || !size.height) return;
    const viewport = currentViewport();
    manualZoomRef.current = true;
    commitTransform({
      scale: clamp(1, minimumScale(size, viewport), MAX_SCALE),
      offset: CENTER_POINT,
    }, true);
  }, [commitTransform, currentViewport]);

  const panBy = useCallback((deltaX: number, deltaY: number) => {
    const current = transformRef.current;
    const next = constrainTransform({
      scale: current.scale,
      offset: {
        x: current.offset.x - deltaX,
        y: current.offset.y - deltaY,
      },
    });
    if (next.offset.x === current.offset.x && next.offset.y === current.offset.y) return;
    manualZoomRef.current = true;
    commitTransform(next);
  }, [commitTransform, constrainTransform]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      restoreFocusSafely(previousFocusRef.current);
    };
  }, []);

  useEffect(() => () => cancelScheduledTransform(), [cancelScheduledTransform]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
        return;
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === " ") {
          const target = event.target instanceof HTMLElement ? event.target : null;
          const insideControl = Boolean(target?.closest("button, a, input, select, textarea"));
          if (!insideControl || target === closeRef.current) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            onClose();
            return;
          }
        }
        if (!imageError) {
          if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            zoom(1);
            return;
          }
          if (event.key === "-") {
            event.preventDefault();
            zoom(-1);
            return;
          }
          if (event.key === "0") {
            event.preventDefault();
            fit();
            return;
          }
        }
      }

      if (event.key !== "Tab") return;
      trapFocusInContainer(dialogRef.current, event);
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [fit, imageError, onClose, zoom]);

  useEffect(() => {
    const viewportElement = viewportRef.current;
    if (!viewportElement) return undefined;

    const handleWheel = (event: WheelEvent) => {
      const size = naturalSizeRef.current;
      if (imageError || !size.width || !size.height) return;
      event.preventDefault();
      if (trackpadGestureRef.current) return;

      const previousGesture = wheelGestureRef.current;
      const elapsed = previousGesture ? event.timeStamp - previousGesture.lastEventAt : Infinity;
      const forcedZoom = event.ctrlKey || event.metaKey;
      const intent = !forcedZoom && previousGesture && elapsed >= 0 && elapsed <= WHEEL_GESTURE_TIMEOUT_MS
        ? previousGesture.intent
        : wheelIntent(event);
      wheelGestureRef.current = { intent, lastEventAt: event.timeStamp };

      const viewport = currentViewport();
      if (intent === "pan") {
        panBy(event.deltaX, event.deltaY);
        return;
      }

      const delta = wheelDeltaInPixels(event, viewport);
      const nextScale = transformRef.current.scale * Math.exp(-delta * WHEEL_ZOOM_SENSITIVITY);
      zoomToScale(nextScale, focalPoint(event.clientX, event.clientY, viewport));
    };

    const handleGestureStart = (rawEvent: Event) => {
      const size = naturalSizeRef.current;
      if (imageError || !size.width || !size.height) return;
      const event = rawEvent as TrackpadGestureEvent;
      event.preventDefault();
      wheelGestureRef.current = null;
      trackpadGestureRef.current = { startScale: transformRef.current.scale };
    };

    const handleGestureChange = (rawEvent: Event) => {
      const gesture = trackpadGestureRef.current;
      if (!gesture) return;
      const event = rawEvent as TrackpadGestureEvent;
      event.preventDefault();
      if (!Number.isFinite(event.scale) || event.scale <= 0) return;
      const viewport = currentViewport();
      zoomToScale(
        gesture.startScale * event.scale,
        focalPoint(event.clientX, event.clientY, viewport),
      );
    };

    const handleGestureEnd = (event: Event) => {
      if (!trackpadGestureRef.current) return;
      event.preventDefault();
      trackpadGestureRef.current = null;
    };

    viewportElement.addEventListener("wheel", handleWheel, { passive: false });
    viewportElement.addEventListener("gesturestart", handleGestureStart, { passive: false });
    viewportElement.addEventListener("gesturechange", handleGestureChange, { passive: false });
    viewportElement.addEventListener("gestureend", handleGestureEnd, { passive: false });
    return () => {
      viewportElement.removeEventListener("wheel", handleWheel);
      viewportElement.removeEventListener("gesturestart", handleGestureStart);
      viewportElement.removeEventListener("gesturechange", handleGestureChange);
      viewportElement.removeEventListener("gestureend", handleGestureEnd);
    };
  }, [currentViewport, imageError, panBy, zoomToScale]);

  useEffect(() => {
    const handleResize = () => {
      const size = naturalSizeRef.current;
      if (!size.width || !size.height) return;
      if (!manualZoomRef.current) {
        fit(size);
        return;
      }
      commitTransform(constrainTransform(transformRef.current), true);
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [commitTransform, constrainTransform, fit]);

  const handleLoad = (event: React.SyntheticEvent<HTMLImageElement>) => {
    const size = {
      width: event.currentTarget.naturalWidth,
      height: event.currentTarget.naturalHeight,
    };
    naturalSizeRef.current = size;
    setNaturalSize(size);
    setImageError(false);
    wheelGestureRef.current = null;
    trackpadGestureRef.current = null;
    fit(size);
  };

  const handleImageError = () => {
    naturalSizeRef.current = EMPTY_SIZE;
    setNaturalSize(EMPTY_SIZE);
    setImageError(true);
    wheelGestureRef.current = null;
    trackpadGestureRef.current = null;
    pointerStartRef.current = null;
    setDragging(false);
    commitTransform(IDENTITY_TRANSFORM, true);
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLImageElement>) => {
    if (imageError) return;
    const viewport = currentViewport();
    const fittedScale = fitScale(naturalSizeRef.current, viewport);
    if (Math.abs(transformRef.current.scale - fittedScale) <= 0.01 && fittedScale < 1) {
      zoomToScale(1, focalPoint(event.clientX, event.clientY, viewport), true);
      return;
    }
    fit();
  };

  const viewport = viewportGeometryRef.current;
  const bounds = panBounds(naturalSize, transform.scale, viewport);
  const canPan = !imageError && (bounds.x > 0 || bounds.y > 0);
  const decreaseDisabled = imageError || transform.scale <= minimumScale(naturalSize, viewport);
  const increaseDisabled = imageError || transform.scale >= MAX_SCALE;
  const originalSizeDisabled = imageError || (
    Math.abs(transform.scale - 1) <= 0.001 &&
    Math.abs(transform.offset.x) <= 0.001 &&
    Math.abs(transform.offset.y) <= 0.001
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLImageElement>) => {
    if (!canPan || event.button !== 0) return;
    const current = transformRef.current;
    pointerStartRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      offsetX: current.offset.x,
      offsetY: current.offset.y,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLImageElement>) => {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const current = transformRef.current;
    commitTransform(constrainTransform({
      scale: current.scale,
      offset: {
        x: start.offsetX + event.clientX - start.clientX,
        y: start.offsetY + event.clientY - start.clientY,
      },
    }));
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLImageElement>) => {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    pointerStartRef.current = null;
    setDragging(false);
  };

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="邮件正文图片预览"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: "var(--layer-lightbox)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px 32px",
        boxSizing: "border-box",
        background: "var(--overlay-lightbox-scrim)",
        WebkitBackdropFilter: "blur(6px)",
        backdropFilter: "blur(var(--native-dialog-blur))",
      }}
    >
      <div
        ref={viewportRef}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        style={{
          flex: 1,
          width: "100%",
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
          touchAction: "none",
          overscrollBehavior: "contain",
        }}
      >
        {imageError && (
          <div role="status" style={{ color: "var(--color-slate-50)", fontSize: "var(--font-md)", fontWeight: "var(--weight-semibold)" }}>
            图片无法加载
          </div>
        )}
        <img
          src={src}
          alt={alt || "邮件正文图片"}
          onLoad={handleLoad}
          onError={handleImageError}
          onDoubleClick={handleDoubleClick}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          draggable={false}
          style={{
            display: imageError ? "none" : "block",
            flexShrink: 0,
            width: naturalSize.width || "auto",
            height: naturalSize.height || "auto",
            maxWidth: "none",
            maxHeight: "none",
            objectFit: "contain",
            transform: `translate3d(${transform.offset.x}px, ${transform.offset.y}px, 0) scale(${transform.scale})`,
            transformOrigin: "center",
            borderRadius: "var(--radius-md)",
            boxShadow: "var(--shadow-image-lightbox)",
            WebkitUserSelect: "none",
            userSelect: "none",
            touchAction: "none",
            cursor: canPan ? (dragging ? "grabbing" : "grab") : "zoom-in",
            willChange: "transform",
          }}
        />
      </div>

      <div
        className="zymail-lightbox-toolbar"
        role="toolbar"
        aria-label="图片缩放工具栏"
        onMouseDown={(event) => event.stopPropagation()}
        style={{
          marginTop: 16,
          padding: 6,
          display: "flex",
          alignItems: "center",
          gap: 6,
          border: "1px solid var(--border-lightbox-control)",
          borderRadius: "var(--radius-xl)",
          background: "var(--surface-lightbox-control)",
          boxShadow: "var(--shadow-image-lightbox-control)",
          WebkitBackdropFilter: "blur(14px)",
          backdropFilter: "blur(var(--native-popover-blur))",
        }}
      >
        <span
          className="zymail-lightbox-hint"
          aria-hidden="true"
          style={{
            maxWidth: 176,
            padding: "0 7px",
            color: "var(--text-muted)",
            fontSize: "var(--font-xs)",
            fontWeight: "var(--weight-semibold)",
            lineHeight: "var(--leading-tight)",
            whiteSpace: "nowrap",
          }}
        >
          滚轮/捏合缩放 · 双指/拖拽移动
        </span>
        <button
          className="btn btn-icon btn-secondary zymail-lightbox-control"
          type="button"
          aria-label="缩小图片"
          aria-keyshortcuts="-"
          title="缩小图片 (-)"
          disabled={decreaseDisabled}
          onClick={() => zoom(-1)}
        >
          −
        </button>
        <output
          aria-label="当前比例"
          title="当前缩放比例"
          style={{ minWidth: 54, color: "var(--text-secondary)", fontSize: "var(--font-sm)", fontWeight: "var(--weight-bold)", textAlign: "center" }}
        >
          {Math.round(transform.scale * 100)}%
        </output>
        <button
          className="btn btn-icon btn-secondary zymail-lightbox-control"
          type="button"
          aria-label="放大图片"
          aria-keyshortcuts="= Shift+="
          title="放大图片 (+)"
          disabled={increaseDisabled}
          onClick={() => zoom(1)}
        >
          ＋
        </button>
        <button
          className="btn btn-sm btn-secondary zymail-lightbox-control"
          type="button"
          aria-label="显示原始尺寸"
          title="显示原始尺寸 (双击图片)"
          disabled={originalSizeDisabled}
          onClick={showOriginalSize}
        >
          100%
        </button>
        <button
          className="btn btn-sm btn-secondary zymail-lightbox-control"
          type="button"
          aria-label="适应窗口"
          aria-keyshortcuts="0"
          title="适应窗口 (0)"
          disabled={imageError}
          onClick={() => fit()}
        >
          适应窗口
        </button>
        <button
          ref={closeRef}
          className="btn btn-icon btn-secondary zymail-lightbox-control zymail-lightbox-control--close"
          type="button"
          aria-label="关闭图片预览"
          aria-keyshortcuts="Escape"
          title="关闭图片预览 (Esc)"
          onClick={onClose}
        >
          ×
        </button>
      </div>
    </div>,
    document.body,
  );
}
