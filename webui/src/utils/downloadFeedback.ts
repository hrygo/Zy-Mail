import type { SyncToastInfo } from "../components/SyncToast";
import type { DownloadFinishedEvent } from "./hostSurface";

function safeFileName(event: DownloadFinishedEvent): string {
  const explicit = event.fileName?.trim();
  if (explicit) return explicit;
  const fromPath = event.path?.split(/[\\/]/).filter(Boolean).pop()?.trim();
  return fromPath || "下载文件";
}

/**
 * Map the bounded native download event to the shared app toast. The action
 * delegates to the Rust command, which canonicalizes both sides and rejects
 * any path outside the current user's Downloads directory.
 */
export function presentDownloadFinished(
  event: DownloadFinishedEvent,
  options: {
    setToast: (toast: SyncToastInfo | null) => void;
    reveal: (path: string) => Promise<unknown> | unknown;
    nowMs?: number;
  },
): void {
  const nowMs = options.nowMs ?? Date.now();
  const fileName = safeFileName(event);
  const toastId = `download-${nowMs}`;

  if (!event.success) {
    options.setToast({
      id: toastId,
      message: `下载失败：${fileName}`,
      detail: "文件未保存，请重新下载",
      type: "error",
    });
    return;
  }

  if (!event.path) {
    options.setToast({
      id: toastId,
      message: `下载完成：${fileName}`,
      detail: "文件已保存到系统下载目录",
      type: "success",
      actionLabel: "查看同步记录",
    });
    return;
  }

  const path = event.path;
  options.setToast({
    id: toastId,
    message: `下载完成：${fileName}`,
    detail: "已保存到系统下载目录",
    type: "success",
    actionLabel: "在文件夹中显示",
    onAction: () => {
      options.setToast(null);
      Promise.resolve()
        .then(() => options.reveal(path))
        .catch(() => {
          options.setToast({
            id: `${toastId}-reveal-error`,
            message: "无法在文件夹中显示",
            detail: "请前往系统下载目录查看该文件",
            type: "error",
          });
        });
    },
  });
}
