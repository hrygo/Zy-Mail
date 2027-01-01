import React, { useEffect, useId, useRef } from "react";
import { isTopmostModalDialog, restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";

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
  const titleId = useId();
  const messageId = useId();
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

  // Capture Escape and Tab on document so clicking non-focusable dialog interior never breaks focus containment.
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!isTopmostModalDialog(dialogRef.current)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCancelRef.current();
        return;
      }
      if (event.key === "Tab") {
        event.stopPropagation();
        event.stopImmediatePropagation();
        trapFocusInContainer(dialogRef.current, event);
      }
    };
    document.addEventListener("keydown", handleCaptureKeyDown, true);
    return () => document.removeEventListener("keydown", handleCaptureKeyDown, true);
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="zy-modal-backdrop confirm-modal-backdrop"
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="zy-modal zy-modal--sm confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="zy-modal__head-row">
          <div className="zy-modal__icon zy-modal__icon--warning" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          </div>
          <h3 id={titleId} className="zy-modal__title">
            {title}
          </h3>
        </div>

        <p id={messageId} className="zy-modal__message">
          {message}
        </p>

        <div className="zy-modal__footer">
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
