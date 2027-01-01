import { useEffect, useRef, useState } from "react";
import type { ActionItem } from "../types";
import { isTopmostModalDialog, restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";

/** Explicitly resolve pending actions before handling their source email. */
export function LinkedActionsDialog({
  actions,
  onConfirm,
  onCancel,
}: {
  actions: ActionItem[];
  onConfirm: (selected: { id: number; version: number }[]) => Promise<void>;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus({ preventScroll: true });
    return () => restoreFocusSafely(previous);
  }, []);

  // Capture Escape so it never leaks to underlying drawers or global shortcuts.
  useEffect(() => {
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.key !== "Escape") return;
      if (!isTopmostModalDialog(dialogRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!busyRef.current) onCancelRef.current();
    };
    document.addEventListener("keydown", handleCaptureKeyDown, true);
    return () => document.removeEventListener("keydown", handleCaptureKeyDown, true);
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      if (!busy) onCancel();
      return;
    }
    trapFocusInContainer(dialogRef.current, event);
  };

  const submit = async (ids: number[]) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(
        actions.filter((action) => ids.includes(action.id))
          .map((action) => ({ id: action.id, version: action.version! })),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "处置失败，请刷新后重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="linked-actions-backdrop" onKeyDown={handleKeyDown}>
      <div
        ref={dialogRef}
        className="linked-actions-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="linked-actions-title"
        aria-describedby="linked-actions-description"
      >
        <h3 id="linked-actions-title">邮件处理后，待办怎么安排？</h3>
        <p id="linked-actions-description">
          这封邮件还有 {actions.length} 项未完成待办。处理邮件不会自动完成工作，请确认哪些已经真正完成。
        </p>
        <div className="linked-actions-options">
          {actions.map((action) => (
            <label key={action.id} className="linked-actions-option">
              <input
                type="checkbox"
                checked={selected.includes(action.id)}
                disabled={busy}
                onChange={() => setSelected((previous) => previous.includes(action.id)
                  ? previous.filter((id) => id !== action.id)
                  : [...previous, action.id])}
              />
              <span>
                {action.description || action.task}
                {action.feishu_linked && <small> · 关联飞书（仅更新本地）</small>}
              </span>
            </label>
          ))}
        </div>
        {error && <p role="alert" className="today-inline-error">{error}</p>}
        <div className="linked-actions-buttons">
          <button ref={cancelRef} type="button" className="btn btn-md btn-secondary" disabled={busy} onClick={onCancel}>
            取消
          </button>
          <button type="button" className="btn btn-md btn-secondary" disabled={busy} onClick={() => void submit([])}>
            仅处理邮件，保留待办
          </button>
          <button type="button" className="btn btn-md btn-primary" disabled={busy || selected.length === 0} onClick={() => void submit(selected)}>
            处理邮件并完成所选 {selected.length} 项
          </button>
        </div>
      </div>
    </div>
  );
}

export async function pendingActionsForEmail(emailId: number): Promise<ActionItem[]> {
  const response = await fetch(`/api/action-items?status=pending&email_id=${emailId}`, {
    credentials: "same-origin",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || "无法读取关联待办，请重试");
  if (!Array.isArray(data.items) || data.items.some((item: ActionItem) =>
    !Number.isSafeInteger(item.id) || !Number.isSafeInteger(item.version))) {
    throw new Error("关联待办数据已变化，请刷新后重试");
  }
  return data.items;
}
