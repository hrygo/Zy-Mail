const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function isElementVisible(element: HTMLElement): boolean {
  if (element.hidden) return false;
  if (element.getAttribute("aria-hidden") === "true") return false;
  if (element.closest('[hidden], [aria-hidden="true"]')) return false;
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

/**
 * Traps Tab / Shift+Tab keyboard navigation within a modal dialog or drawer container.
 * Returns true if focus was programmatically wrapped/clamped.
 */
export function trapFocusInContainer(
  container: HTMLElement | null,
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">,
): boolean {
  if (event.key !== "Tab" || !container) return false;
  const focusable = getFocusableElements(container);
  if (focusable.length === 0) {
    event.preventDefault();
    container.focus({ preventScroll: true });
    return true;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  if (event.shiftKey) {
    if (!active || active === first || active === container || !container.contains(active)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
    return true;
  }
  return false;
}

/**
 * Safely restores focus to a previously focused element if it is still attached to the DOM,
 * without triggering unexpected viewport scroll jumps.
 */
export function restoreFocusSafely(element: HTMLElement | null | undefined): void {
  if (element?.isConnected) {
    element.focus({ preventScroll: true });
  }
}
