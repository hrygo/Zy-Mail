import React, { useEffect, useRef } from "react";
import { restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";

interface ConfirmModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({
  isOpen,
  title,
  message,
  confirmText = "确认继续",
  cancelText = "取消",
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  // Move focus into the dialog on open and hand it back to the opener on close.
  useEffect(() => {
    if (!isOpen) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus({ preventScroll: true });
    return () => {
      restoreFocusSafely(previous);
    };
  }, [isOpen]);

  // Capture Escape so it always cancels this dialog without leaking to underlying drawers.
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onCancelRef.current();
    };
    document.addEventListener("keydown", handleCaptureKeyDown, true);
    return () => document.removeEventListener("keydown", handleCaptureKeyDown, true);
  }, [isOpen]);

  if (!isOpen) return null;

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      onCancel();
      return;
    }
    trapFocusInContainer(dialogRef.current, event);
  };

  return (
    <div
      className="confirm-modal-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: "var(--layer-modal)",
        background: "var(--native-dialog-scrim)",
        WebkitBackdropFilter: "blur(6px)",
        backdropFilter: "blur(var(--native-dialog-blur))",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
      onClick={onCancel}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        className="confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-modal-title"
        aria-describedby="confirm-modal-message"
        style={{
          width: "100%",
          maxWidth: 440,
          background: "var(--native-dialog-bg)",
          border: "var(--border-width) solid var(--native-dialog-border)",
          borderRadius: "var(--radius-xl)",
          boxShadow: "var(--shadow-native-dialog)",
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: "var(--radius-full)",
              background: "var(--status-warning-bg)",
              color: "var(--status-warning-fg)",
              border: "1px solid var(--status-warning-border)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          </div>
          <h3 id="confirm-modal-title" style={{ margin: 0, fontSize: "var(--font-lg)", fontWeight: "var(--weight-bold)", color: "var(--text-primary)" }}>
            {title}
          </h3>
        </div>

        <p id="confirm-modal-message" style={{ margin: 0, fontSize: "var(--font-md)", color: "var(--text-secondary)", lineHeight: "var(--leading-normal)" }}>
          {message}
        </p>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 8 }}>
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="btn btn-md btn-secondary"
          >
            {cancelText}
          </button>

          <button
            type="button"
            onClick={onConfirm}
            className="btn btn-md btn-primary"
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}
