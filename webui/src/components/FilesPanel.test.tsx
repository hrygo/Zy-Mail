import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { FilesPanel } from "./FilesPanel";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

test("opens the first available root and explains file preview states", async () => {
  const requestedUrls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url === "/api/files/roots") {
      return {
        ok: true,
        json: async () => ({
          roots: [
            {
              id: "attachment-parsed",
              label: "邮件附件",
              description: "已提取的附件，可预览图片和文本，其他格式可下载。",
              available: true,
            },
            {
              id: "obsidian-output",
              label: "最新邮件笔记",
              description: "尚未部署的最新邮件分析和摘要。",
              available: true,
            },
          ],
        }),
      };
    }
    if (url.includes("root=attachment-parsed")) {
      return {
        ok: true,
        json: async () => ({
          type: "directory",
          path: "",
          entries: [
            { name: "report.pdf", path: "report.pdf", type: "file", previewKind: "none", downloadable: true },
            { name: "brief.md", path: "brief.md", type: "file", previewKind: "text", downloadable: true },
            { name: "large.log", path: "large.log", type: "file", previewKind: "text", previewAvailable: false, downloadable: true },
          ],
        }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<FilesPanel />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(requestedUrls[1]).toContain("root=attachment-parsed");
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("邮件附件");
  expect(container.textContent).toContain("邮件附件");
  expect(container.textContent).toContain("已提取的附件，可预览图片和文本，其他格式可下载。");
  expect(container.textContent).toContain("仅支持下载");
  expect(container.textContent).toContain("可预览");
  expect(container.textContent).toContain("large.log");
  expect(Array.from(container.querySelectorAll("span")).filter((item) => item.textContent === "仅支持下载")).toHaveLength(2);
});

test("shows a download action when selected text exceeds the preview limit", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url === "/api/files/roots") {
      return {
        ok: true,
        json: async () => ({ roots: [{ id: "attachment-parsed", label: "邮件附件", available: true }] }),
      };
    }
    if (url.includes("path=large.log")) {
      return {
        ok: true,
        json: async () => ({
          type: "file",
          path: "large.log",
          size: 3 * 1024 * 1024,
          previewKind: "text",
          previewAvailable: false,
          downloadable: true,
          downloadUrl: "/api/files/content?root=attachment-parsed&path=large.log&download=1",
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        type: "directory",
        path: "",
        entries: [{ name: "large.log", path: "large.log", type: "file", previewKind: "text", previewAvailable: false, downloadable: true }],
      }),
    };
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<FilesPanel />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const fileRow = Array.from(container.querySelectorAll("button.controlled-files__entry")).find((item) => item.textContent?.includes("large.log"));
  await act(async () => {
    fileRow?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.textContent).toContain("文本文件超过页面预览上限，请使用“下载文件”。");
  expect(container.querySelector('a[download]')?.getAttribute("href")).toContain("download=1");
  expect(container.querySelector("pre")).toBeNull();
});

test("filters file names whitespace-insensitively in both directions", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url === "/api/files/roots") {
      return {
        ok: true,
        json: async () => ({ roots: [{ id: "attachment-parsed", label: "邮件附件", available: true }] }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        type: "directory",
        path: "",
        entries: [
          { name: "AI 网关.pdf", path: "AI 网关.pdf", type: "file", previewKind: "none", downloadable: true },
          { name: "AI网关.pdf", path: "AI网关.pdf", type: "file", previewKind: "none", downloadable: true },
          { name: "其他.txt", path: "其他.txt", type: "file", previewKind: "text", downloadable: true },
        ],
      }),
    };
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(<FilesPanel />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const filterInput = container.querySelector<HTMLInputElement>('input[type="search"]');
  expect(filterInput).not.toBeNull();

  const applyFilter = async (value: string) => {
    await act(async () => {
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      nativeInputValueSetter?.call(filterInput, value);
      filterInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  await applyFilter("AI网关");
  expect(container.textContent).toContain("AI 网关.pdf");
  expect(container.textContent).toContain("AI网关.pdf");
  expect(container.textContent).not.toContain("其他.txt");

  await applyFilter("AI 网关");
  expect(container.textContent).toContain("AI 网关.pdf");
  expect(container.textContent).toContain("AI网关.pdf");
  expect(container.textContent).not.toContain("其他.txt");

  await applyFilter("其他");
  expect(container.textContent).toContain("其他.txt");
  expect(container.textContent).not.toContain("AI 网关.pdf");
});
