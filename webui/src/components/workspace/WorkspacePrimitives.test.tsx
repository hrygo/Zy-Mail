import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { WorkspaceBadge } from "./WorkspaceBadge";
import { WorkspaceDetail } from "./WorkspaceDetail";
import { WorkspaceList } from "./WorkspaceList";
import { WorkspaceState } from "./WorkspaceState";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(node));
}

test("distinguishes degraded state from a true empty state and exposes the request id", () => {
  mount(<WorkspaceState kind="degraded" title="搜索暂时降级" detail="当前使用受限检索" requestId="req_abcdefghijklmnopqrstuvwxyz" />);

  expect(container?.querySelector('[data-workspace-state="degraded"][role="status"]')?.textContent).toContain("搜索暂时降级");
  expect(container?.textContent).toContain("req_abcdefghijklmnopqrstuvwxyz");
  expect(container?.textContent).not.toContain("暂无内容");
});

test("renders semantic badges without encoding state only as color", () => {
  mount(<WorkspaceBadge tone="warning">需要处理</WorkspaceBadge>);

  expect(container?.querySelector('[data-workspace-badge="warning"]')?.textContent).toBe("需要处理");
});

test("renders an accessible selected list item and forwards selection", () => {
  const onSelect = vi.fn();
  mount(
    <WorkspaceList
      ariaLabel="待处理"
      items={[{ id: "one", label: "第一项" }, { id: "two", label: "第二项" }]}
      selectedId="two"
      onSelect={onSelect}
      renderItem={(item) => <span>{item.label}</span>}
    />,
  );

  const selected = container?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
  expect(selected?.textContent).toBe("第二项");
  act(() => selected?.click());
  expect(onSelect).toHaveBeenCalledWith({ id: "two", label: "第二项" });
});

test("gives narrow layouts a predictable detail back action", () => {
  const onBack = vi.fn();
  mount(<WorkspaceDetail title="候选详情" onBack={onBack}><p>内容</p></WorkspaceDetail>);

  const back = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent === "返回列表");
  act(() => back?.click());
  expect(onBack).toHaveBeenCalledOnce();
  expect(container?.querySelector("h2")?.textContent).toBe("候选详情");
});

test("keeps workbench visual values behind shared design tokens", () => {
  const componentRoot = resolve(process.cwd(), "webui/src/components/workspace");
  const style = readFileSync(resolve(process.cwd(), "webui/src/styles/workbench.css"), "utf8");
  const componentSources = ["WorkspaceState.tsx", "WorkspaceBadge.tsx", "WorkspaceList.tsx", "WorkspaceDetail.tsx"]
    .map((name) => readFileSync(resolve(componentRoot, name), "utf8"))
    .concat(readFileSync(resolve(process.cwd(), "webui/src/components/FilesPanel.tsx"), "utf8"))
    .join("\n");

  expect(style).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(style).not.toMatch(/rgba?\(/);
  expect(Array.from(style.matchAll(/box-shadow:\s*([^;]+)/g), (match) => match[1].trim()).every((value) => value === "none" || value.startsWith("var("))).toBe(true);
  expect(componentSources).not.toContain("style={{");
});
