import { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ImageLightbox } from "./ImageLightbox";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

function dialog(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!element) throw new Error("lightbox dialog not found");
  return element;
}

function image(): HTMLImageElement {
  const element = dialog().querySelector<HTMLImageElement>("img");
  if (!element) throw new Error("lightbox image not found");
  return element;
}

function button(label: string): HTMLButtonElement {
  const element = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!element) throw new Error(`button not found: ${label}`);
  return element;
}

function scaleOutput(): HTMLOutputElement {
  const element = document.querySelector<HTMLOutputElement>('output[aria-label="当前比例"]');
  if (!element) throw new Error("scale output not found");
  return element;
}

function viewport(): HTMLDivElement {
  const element = image().parentElement;
  if (!(element instanceof HTMLDivElement)) throw new Error("lightbox viewport not found");
  return element;
}

function setViewportGeometry(width: number, height: number, left = 0, top = 0): void {
  Object.defineProperties(viewport(), {
    clientWidth: { configurable: true, value: width },
    clientHeight: { configurable: true, value: height },
    getBoundingClientRect: {
      configurable: true,
      value: () => ({
        width,
        height,
        left,
        top,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }),
    },
  });
}

function imageOffset(): { x: number; y: number } {
  const match = image().style.transform.match(/translate(?:3d)?\(([-\d.]+)px,\s*([-\d.]+)px/);
  if (!match) throw new Error(`image transform has no translation: ${image().style.transform}`);
  return { x: Number(match[1]), y: Number(match[2]) };
}

function dispatchWheel(target: Element, init: WheelEventInit): WheelEvent {
  const event = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => target.dispatchEvent(event));
  return event;
}

function dispatchGesture(
  target: Element,
  type: "gesturestart" | "gesturechange" | "gestureend",
  scale: number,
  clientX: number,
  clientY: number,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    scale: { value: scale },
    clientX: { value: clientX },
    clientY: { value: clientY },
  });
  act(() => target.dispatchEvent(event));
  return event;
}

function loadImage(naturalWidth: number, naturalHeight: number): void {
  Object.defineProperties(image(), {
    naturalWidth: { configurable: true, value: naturalWidth },
    naturalHeight: { configurable: true, value: naturalHeight },
  });
  act(() => image().dispatchEvent(new Event("load", { bubbles: true })));
}

function renderLightbox(onClose = vi.fn()): void {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(<ImageLightbox src="http://localhost:3000/api/images/7" alt="架构图" onClose={onClose} />);
  });
}

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup",
  clientX: number,
  clientY: number,
): void {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY });
  Object.defineProperty(event, "pointerId", { value: 1 });
  act(() => target.dispatchEvent(event));
}

beforeEach(() => {
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    callback(0);
    return 1;
  });
});

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

test("renders a modal portal and keeps manual zoom within 10 to 800 percent", () => {
  renderLightbox();
  loadImage(800, 600);

  expect(dialog().getAttribute("aria-modal")).toBe("true");
  expect(image().alt).toBe("架构图");
  expect(scaleOutput().textContent).toBe("100%");

  for (let index = 0; index < 40; index += 1) act(() => button("放大图片").click());
  expect(scaleOutput().textContent).toBe("800%");
  expect(button("放大图片").disabled).toBe(true);

  for (let index = 0; index < 40; index += 1) act(() => button("缩小图片").click());
  expect(scaleOutput().textContent).toBe("10%");
  expect(button("缩小图片").disabled).toBe(true);
});

test("zooms continuously around the mouse pointer with the wheel", () => {
  renderLightbox();
  setViewportGeometry(800, 600, 100, 50);
  loadImage(800, 600);

  const event = dispatchWheel(viewport(), {
    clientX: 700,
    clientY: 350,
    deltaY: -100,
    deltaMode: WheelEvent.DOM_DELTA_PIXEL,
  });

  expect(event.defaultPrevented).toBe(true);
  expect(Number.parseInt(scaleOutput().textContent || "0", 10)).toBeGreaterThan(100);
  expect(imageOffset().x).toBeLessThan(0);
  expect(imageOffset().y).toBe(0);
});

test("uses precision trackpad scrolling to pan without changing scale", () => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(764);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(560);
  renderLightbox();
  setViewportGeometry(700, 400);
  loadImage(1200, 800);
  act(() => button("放大图片").click());

  const scaleBeforePan = scaleOutput().textContent;
  const event = dispatchWheel(viewport(), {
    deltaX: 18.5,
    deltaY: 12.25,
    deltaMode: WheelEvent.DOM_DELTA_PIXEL,
  });

  expect(event.defaultPrevented).toBe(true);
  expect(scaleOutput().textContent).toBe(scaleBeforePan);
  expect(imageOffset().x).toBeCloseTo(-18.5);
  expect(imageOffset().y).toBeCloseTo(-12.25);
});

test("keeps responsive fit active when a trackpad pan has no movable overflow", () => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  renderLightbox();
  loadImage(2000, 1200);
  expect(scaleOutput().textContent).toBe("45%");

  dispatchWheel(viewport(), { deltaX: 8.5, deltaY: 12.5 });
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(800);
  act(() => window.dispatchEvent(new Event("resize")));

  expect(scaleOutput().textContent).toBe("37%");
});

test("coalesces rapid trackpad movement into one animation frame", () => {
  const callbacks: FrameRequestCallback[] = [];
  vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => {
    callbacks.push(callback);
    return callbacks.length;
  });
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(764);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(560);
  renderLightbox();
  setViewportGeometry(700, 400);
  loadImage(1200, 800);
  act(() => button("放大图片").click());

  dispatchWheel(viewport(), { deltaX: 2.5, deltaY: 3.5 });
  dispatchWheel(viewport(), { deltaX: 4.5, deltaY: 5.5 });
  dispatchWheel(viewport(), { deltaX: 6.5, deltaY: 7.5 });

  expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
  expect(imageOffset()).toEqual({ x: 0, y: 0 });
  act(() => callbacks[0]?.(16));
  expect(imageOffset().x).toBeCloseTo(-13.5);
  expect(imageOffset().y).toBeCloseTo(-16.5);
});

test("uses a trackpad pinch to zoom at the gesture focal point", () => {
  renderLightbox();
  setViewportGeometry(800, 600);
  loadImage(800, 600);

  dispatchWheel(viewport(), {
    clientX: 600,
    clientY: 300,
    ctrlKey: true,
    deltaY: -24,
    deltaMode: WheelEvent.DOM_DELTA_PIXEL,
  });

  expect(Number.parseInt(scaleOutput().textContent || "0", 10)).toBeGreaterThan(100);
  expect(imageOffset().x).toBeLessThan(0);
});

test("supports Safari trackpad pinch gestures without stepped zoom", () => {
  renderLightbox();
  setViewportGeometry(800, 600);
  loadImage(800, 600);

  expect(dispatchGesture(viewport(), "gesturestart", 1, 600, 300).defaultPrevented).toBe(true);
  expect(dispatchGesture(viewport(), "gesturechange", 1.5, 600, 300).defaultPrevented).toBe(true);
  expect(scaleOutput().textContent).toBe("150%");
  expect(imageOffset().x).toBe(-100);

  dispatchGesture(viewport(), "gesturechange", 1.8, 600, 300);
  expect(scaleOutput().textContent).toBe("180%");
  dispatchGesture(viewport(), "gestureend", 1.8, 600, 300);
});

test("clamps continuous wheel zoom at both scale limits", () => {
  renderLightbox();
  setViewportGeometry(800, 600);
  loadImage(800, 600);

  for (let index = 0; index < 40; index += 1) {
    dispatchWheel(viewport(), { clientX: 400, clientY: 300, deltaY: -100 });
  }
  expect(scaleOutput().textContent).toBe("800%");

  for (let index = 0; index < 60; index += 1) {
    dispatchWheel(viewport(), { clientX: 400, clientY: 300, deltaY: 100 });
  }
  expect(scaleOutput().textContent).toBe("10%");
  expect(Number.isFinite(imageOffset().x)).toBe(true);
  expect(Number.isFinite(imageOffset().y)).toBe(true);
});

test("keeps fit available for an extreme image smaller than the manual zoom floor", () => {
  renderLightbox();
  setViewportGeometry(1000, 500);
  loadImage(100_000, 50_000);

  expect(scaleOutput().textContent).toBe("1%");
  expect(button("缩小图片").disabled).toBe(true);
  act(() => button("放大图片").click());
  expect(scaleOutput().textContent).toBe("26%");
  act(() => button("适应窗口").click());
  expect(scaleOutput().textContent).toBe("1%");
});

test("double click toggles between fitted and original image size", () => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  renderLightbox();
  setViewportGeometry(936, 540);
  loadImage(2000, 1200);
  expect(scaleOutput().textContent).toBe("45%");

  act(() => image().dispatchEvent(new MouseEvent("dblclick", {
    bubbles: true,
    clientX: 468,
    clientY: 270,
  })));
  expect(scaleOutput().textContent).toBe("100%");

  act(() => image().dispatchEvent(new MouseEvent("dblclick", {
    bubbles: true,
    clientX: 468,
    clientY: 270,
  })));
  expect(scaleOutput().textContent).toBe("45%");
});

test("supports keyboard zoom and fit shortcuts", () => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  renderLightbox();
  loadImage(2000, 1200);

  act(() => document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "+",
    bubbles: true,
    cancelable: true,
  })));
  expect(scaleOutput().textContent).toBe("70%");

  act(() => document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "-",
    bubbles: true,
    cancelable: true,
  })));
  expect(scaleOutput().textContent).toBe("45%");

  act(() => document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "+",
    bubbles: true,
    cancelable: true,
  })));
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "0",
    bubbles: true,
    cancelable: true,
  })));
  expect(scaleOutput().textContent).toBe("45%");
});

test("fits an oversized image to the viewport and preserves manual zoom on resize", () => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  renderLightbox();
  loadImage(2000, 1200);
  expect(image().style.flexShrink).toBe("0");
  expect(scaleOutput().textContent).toBe("45%");

  act(() => button("放大图片").click());
  expect(scaleOutput().textContent).toBe("70%");
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(800);
  act(() => window.dispatchEvent(new Event("resize")));
  expect(scaleOutput().textContent).toBe("70%");

  act(() => button("适应窗口").click());
  expect(scaleOutput().textContent).toBe("37%");
});

test("keeps the fitted scale when a cached image loads before passive effects flush", () => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1000);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(700);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  function CachedImageHarness() {
    useLayoutEffect(() => {
      const previewImage = image();
      Object.defineProperties(previewImage, {
        naturalWidth: { configurable: true, value: 2000 },
        naturalHeight: { configurable: true, value: 1200 },
      });
      previewImage.dispatchEvent(new Event("load", { bubbles: true }));
    }, []);
    return (
      <ImageLightbox
        src="http://localhost:3000/api/images/cached"
        alt="缓存图片"
        onClose={vi.fn()}
      />
    );
  }
  act(() => root?.render(<CachedImageHarness />));

  expect(scaleOutput().textContent).toBe("45%");
});

test("closes from Escape, close button, or backdrop but not image content", () => {
  const onClose = vi.fn();
  renderLightbox(onClose);

  act(() => image().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  expect(onClose).not.toHaveBeenCalled();

  act(() => image().parentElement?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  expect(onClose).toHaveBeenCalledTimes(1);

  act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(onClose).toHaveBeenCalledTimes(2);

  act(() => button("关闭图片预览").click());
  expect(onClose).toHaveBeenCalledTimes(3);

  act(() => dialog().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  expect(onClose).toHaveBeenCalledTimes(4);
});

test("focuses close on open and restores the previous focus after closing", () => {
  const opener = document.createElement("button");
  opener.textContent = "opener";
  document.body.append(opener);
  opener.focus();

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  function Harness() {
    const [open, setOpen] = useState(true);
    return open
      ? <ImageLightbox src="http://localhost:3000/api/images/7" alt="架构图" onClose={() => setOpen(false)} />
      : null;
  }
  act(() => root?.render(<Harness />));
  expect(document.activeElement).toBe(button("关闭图片预览"));

  act(() => button("关闭图片预览").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

test("keeps keyboard focus inside the modal controls", () => {
  renderLightbox();
  loadImage(800, 600);

  expect(document.activeElement).toBe(button("关闭图片预览"));
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Tab",
    bubbles: true,
    cancelable: true,
  })));
  expect(document.activeElement).toBe(button("缩小图片"));

  act(() => document.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Tab",
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  })));
  expect(document.activeElement).toBe(button("关闭图片预览"));
});

test("shows a useful error and disables zoom when the preview image fails", () => {
  renderLightbox();
  act(() => image().dispatchEvent(new Event("error", { bubbles: true })));
  expect(dialog().textContent).toContain("图片无法加载");
  expect(button("放大图片").disabled).toBe(true);
  expect(button("缩小图片").disabled).toBe(true);
  expect(button("显示原始尺寸").disabled).toBe(true);
  expect(button("适应窗口").disabled).toBe(true);
  expect(dispatchWheel(viewport(), { deltaY: -100 }).defaultPrevented).toBe(false);
});

test("cancels a pending animation frame when the preview closes", async () => {
  vi.mocked(window.requestAnimationFrame).mockReturnValue(42);
  const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame");
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(764);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(560);
  renderLightbox();
  setViewportGeometry(700, 400);
  loadImage(1200, 800);
  act(() => button("放大图片").click());
  dispatchWheel(viewport(), { deltaX: 2.5, deltaY: 3.5 });

  await act(() => root?.unmount());
  root = undefined;
  expect(cancelAnimationFrame).toHaveBeenCalledWith(42);
});

test("drags a zoomed image within its overflow bounds and resets on fit", () => {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(764);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(560);
  renderLightbox();
  const previewImage = image();
  const imageViewport = previewImage.parentElement as HTMLDivElement;
  Object.defineProperties(imageViewport, {
    clientWidth: { configurable: true, value: 700 },
    clientHeight: { configurable: true, value: 400 },
  });
  Object.defineProperties(previewImage, {
    setPointerCapture: { configurable: true, value: vi.fn() },
    releasePointerCapture: { configurable: true, value: vi.fn() },
    hasPointerCapture: { configurable: true, value: vi.fn().mockReturnValue(true) },
  });
  loadImage(1200, 800);

  expect(previewImage.style.cursor).toBe("zoom-in");
  dispatchPointer(previewImage, "pointerdown", 300, 200);
  dispatchPointer(previewImage, "pointermove", 240, 150);
  expect(imageOffset()).toEqual({ x: 0, y: 0 });

  act(() => button("放大图片").click());
  expect(previewImage.style.cursor).toBe("grab");
  dispatchPointer(previewImage, "pointerdown", 300, 200);
  dispatchPointer(previewImage, "pointermove", 240, 150);
  expect(imageOffset()).toEqual({ x: -60, y: -50 });

  dispatchPointer(previewImage, "pointermove", -500, -500);
  expect(imageOffset()).toEqual({ x: -100, y: -100 });
  dispatchPointer(previewImage, "pointerup", -500, -500);
  expect(previewImage.releasePointerCapture).toHaveBeenCalledWith(1);

  act(() => button("适应窗口").click());
  expect(imageOffset()).toEqual({ x: 0, y: 0 });
  expect(previewImage.style.cursor).toBe("zoom-in");
});

test("captures Escape so lower listeners do not run and closes on Space outside zoom controls", () => {
  const onClose = vi.fn();
  const lowerListener = vi.fn();
  document.addEventListener("keydown", lowerListener);
  try {
    renderLightbox(onClose);
    loadImage(800, 600);

    // Space on zoom button should NOT close the lightbox
    const zoomIn = button("放大图片");
    zoomIn.focus();
    act(() => {
      zoomIn.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Space on close button / viewport SHOULD close the lightbox
    const closeBtn = button("关闭图片预览");
    closeBtn.focus();
    act(() => {
      closeBtn.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape is captured and does not leak to lower document bubble listeners
    lowerListener.mockClear();
    act(() => {
      dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(lowerListener).not.toHaveBeenCalled();
    expect(dialog().getAttribute("tabindex")).toBe("-1");
    expect(dialog().querySelector(".zymail-lightbox-toolbar")).toBeNull();
    expect(dialog().querySelector(".zymail-lightbox-hint")).toBeNull();
  } finally {
    document.removeEventListener("keydown", lowerListener);
  }
});

test("yields Escape/Tab to a higher stacked modal and recaptures focus only on interior mousedown", () => {
  const onClose = vi.fn();
  renderLightbox(onClose);
  loadImage(800, 600);

  const lightbox = dialog();
  const focusSpy = vi.spyOn(lightbox, "focus");
  const img = lightbox.querySelector<HTMLImageElement>("img")!;
  const hint = lightbox.querySelector<HTMLElement>(".zy-lightbox__hint")!;
  const viewport = lightbox.querySelector<HTMLElement>(".zy-lightbox__viewport")!;

  act(() => {
    img.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    hint.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  });
  expect(focusSpy).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();

  // Clicking the viewport backdrop closes without bubbling to focus the lightbox container.
  focusSpy.mockClear();
  act(() => {
    viewport.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(focusSpy).not.toHaveBeenCalled();

  // Mounting a higher Top-Layer <dialog open> blocks ImageLightbox Escape and Tab interception.
  const topLayer = document.createElement("dialog");
  topLayer.setAttribute("open", "");
  const topBtn = document.createElement("button");
  topLayer.append(topBtn);
  document.body.append(topLayer);
  try {
    topBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => {
      topBtn.dispatchEvent(esc);
      topBtn.dispatchEvent(tab);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(tab.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(topBtn);
  } finally {
    topLayer.remove();
  }
});
