import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { RowContextMenu } from "./RowContextMenu";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

test("renders menu items, navigates with arrow keys, triggers selection and restores focus on Escape", async () => {
  const onSelectA = vi.fn();
  const onSelectC = vi.fn();
  const onClose = vi.fn();

  container = document.createElement("div");
  const trigger = document.createElement("button");
  trigger.textContent = "Row";
  container.append(trigger);
  document.body.append(container);
  trigger.focus();

  const mount = document.createElement("div");
  container.append(mount);
  root = createRoot(mount);

  await act(async () => {
    root?.render(
      <RowContextMenu
        open
        anchorPoint={{ x: 120, y: 160 }}
        ariaLabel="示例菜单"
        restoreFocusTo={trigger}
        onClose={onClose}
        items={[
          { id: "a", label: "回复", icon: "reply", onSelect: onSelectA },
          { id: "b", label: "禁用项", disabled: true, onSelect: vi.fn() },
          { id: "c", label: "移至垃圾邮件", icon: "ban", danger: true, dividerBefore: true, onSelect: onSelectC },
        ]}
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
  });

  const menu = document.body.querySelector<HTMLElement>('[data-testid="row-context-menu"]');
  expect(menu).not.toBeNull();
  const items = Array.from(menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  expect(items).toHaveLength(3);
  expect(menu?.querySelector('[role="separator"]')).not.toBeNull();
  expect(document.activeElement).toBe(items[0]);

  await act(async () => {
    items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(document.activeElement).toBe(items[2]);

  await act(async () => {
    items[2].click();
  });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onSelectC).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(trigger);

  onClose.mockClear();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(trigger);

  onClose.mockClear();
  await act(async () => {
    document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});
