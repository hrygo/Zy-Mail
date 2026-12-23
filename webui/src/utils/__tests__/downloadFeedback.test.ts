import { describe, expect, it, vi } from "vitest";
import type { SyncToastInfo } from "../../components/SyncToast";
import { presentDownloadFinished } from "../downloadFeedback";

describe("presentDownloadFinished", () => {
  it("offers show-in-folder for a successful download and delegates the path", async () => {
    const captured: { toast: SyncToastInfo | null } = { toast: null };
    const reveal = vi.fn(async () => undefined);

    presentDownloadFinished(
      {
        schemaVersion: 1,
        success: true,
        path: "/Users/tester/Downloads/invoice.pdf",
        fileName: "invoice.pdf",
      },
      {
        setToast: (next) => {
          captured.toast = next;
        },
        reveal,
        nowMs: 100,
      },
    );

    expect(captured.toast).toMatchObject({
      id: "download-100",
      type: "success",
      message: "下载完成：invoice.pdf",
      actionLabel: "在文件夹中显示",
    });
    captured.toast?.onAction?.();
    expect(captured.toast).toBeNull();
    await Promise.resolve();
    expect(reveal).toHaveBeenCalledWith("/Users/tester/Downloads/invoice.pdf");
  });

  it("reports a failed download without offering a reveal action", () => {
    const captured: { toast: SyncToastInfo | null } = { toast: null };
    const reveal = vi.fn();

    presentDownloadFinished(
      {
        schemaVersion: 1,
        success: false,
        fileName: "large.zip",
      },
      {
        setToast: (next) => {
          captured.toast = next;
        },
        reveal,
        nowMs: 200,
      },
    );

    expect(captured.toast).toMatchObject({
      id: "download-200",
      type: "error",
      message: "下载失败：large.zip",
    });
    expect(captured.toast?.onAction).toBeUndefined();
    expect(reveal).not.toHaveBeenCalled();
  });

  it("falls back to an ordinary completion toast when the native path is unavailable", () => {
    const captured: { toast: SyncToastInfo | null } = { toast: null };

    presentDownloadFinished(
      {
        schemaVersion: 1,
        success: true,
        fileName: "report.pdf",
      },
      {
        setToast: (next) => {
          captured.toast = next;
        },
        reveal: vi.fn(),
        nowMs: 300,
      },
    );

    expect(captured.toast).toMatchObject({
      id: "download-300",
      type: "success",
      message: "下载完成：report.pdf",
    });
    expect(captured.toast?.onAction).toBeUndefined();
  });

  it("shows a safe error if the reveal command rejects", async () => {
    const toasts: Array<SyncToastInfo | null> = [];
    presentDownloadFinished(
      {
        schemaVersion: 1,
        success: true,
        path: "/Users/tester/Downloads/report.pdf",
        fileName: "report.pdf",
      },
      {
        setToast: (next) => {
          toasts.push(next);
        },
        reveal: vi.fn(async () => {
          throw new Error("DOWNLOAD_PATH_OUT_OF_BOUNDS");
        }),
        nowMs: 400,
      },
    );

    toasts[0]?.onAction?.();
    await vi.waitFor(() => {
      expect(toasts.at(-1)).toMatchObject({
        id: "download-400-reveal-error",
        type: "error",
        message: "无法在文件夹中显示",
      });
    });
  });
});
