import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { PriorityBadge } from "./Badge";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe("PriorityBadge", () => {
  it("returns null when level is omitted", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<PriorityBadge />));
    expect(container.firstChild).toBeNull();
  });

  it("normalizes levels, applies semantic classes, and forwards custom className", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <div>
          <PriorityBadge level="p0" className="custom-p0" data-testid="badge-p0" />
          <PriorityBadge level="P1" />
          <PriorityBadge level="p2" />
          <PriorityBadge level="unknown" data-testid="badge-unknown" />
        </div>,
      );
    });

    const p0 = container.querySelector('[data-testid="badge-p0"]')!;
    const p1 = container.querySelector('[data-priority-level="P1"]')!;
    const p2 = container.querySelector('[data-priority-level="P2"]')!;
    const unknown = container.querySelector('[data-testid="badge-unknown"]')!;
    expect(p0.getAttribute("data-priority-level")).toBe("P0");
    expect(p0.className).toBe("zy-priority-badge badge-p0 custom-p0");
    expect(p0.textContent).toBe("紧急");
    expect(p1.className).toBe("zy-priority-badge badge-p1");
    expect(p1.textContent).toBe("重要");
    expect(p2.className).toBe("zy-priority-badge badge-p2");
    expect(p2.textContent).toBe("常规");
    expect(unknown.getAttribute("data-priority-level")).toBe("P2");
    expect(unknown.textContent).toBe("常规");
    expect(container.textContent).not.toMatch(/\bP[012]\b/);
  });
});
