import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { useMediaQuery } from "./use-media-query";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

function Probe() {
  const matches = useMediaQuery("(max-width: 760px)");
  return <output data-testid="matches">{String(matches)}</output>;
}

test("tracks media query changes", async () => {
  let changeListener: ((event: MediaQueryListEvent) => void) | undefined;
  const removeEventListener = vi.fn();
  const media = {
    matches: false,
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      changeListener = listener;
    },
    removeEventListener,
  };
  vi.stubGlobal("matchMedia", undefined);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => media),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<Probe />);
    await Promise.resolve();
  });
  expect(container.querySelector("output")?.textContent).toBe("false");

  await act(async () => {
    changeListener?.({ matches: true } as MediaQueryListEvent);
  });
  expect(container.querySelector("output")?.textContent).toBe("true");

  const registeredListener = changeListener;
  await act(async () => {
    root?.unmount();
    root = undefined;
  });
  expect(removeEventListener).toHaveBeenCalledWith("change", registeredListener);
});

test("falls back to false when matchMedia is unavailable", async () => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: undefined,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await expect(act(async () => {
    root?.render(<Probe />);
    await Promise.resolve();
  })).resolves.toBeUndefined();
  expect(container.querySelector("output")?.textContent).toBe("false");
});
