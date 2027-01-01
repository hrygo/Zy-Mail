const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), details > summary:first-of-type, summary, [tabindex]:not([tabindex="-1"])';

function isInsideClosedDetails(element: HTMLElement): boolean {
  let current: HTMLElement | null = element;
  while (current) {
    const parentDetails: HTMLDetailsElement | null =
      current.parentElement?.closest("details") ?? null;
    if (!parentDetails) return false;
    if (!parentDetails.hasAttribute("open")) {
      const directSummary = Array.from(parentDetails.children).find(
        (child) => child.tagName === "SUMMARY",
      );
      if (!directSummary || !directSummary.contains(element)) {
        return true;
      }
    }
    current = parentDetails;
  }
  return false;
}

function isElementVisible(element: HTMLElement): boolean {
  if (element.hidden) return false;
  if (element.getAttribute("aria-hidden") === "true") return false;
  if (element.closest('[hidden], [aria-hidden="true"]')) return false;
  if (isInsideClosedDetails(element)) return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

const MODAL_DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"], dialog[open]';

export function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(MODAL_DIALOG_SELECTOR));
}

function isTopLayerDialog(element: HTMLElement): boolean {
  if (element.tagName !== "DIALOG" || !element.hasAttribute("open")) return false;
  try {
    if (element.matches(":modal")) return true;
  } catch {
    // Environments without `:modal` support (e.g. Safari 15.4-15.5)
  }
  // Native showModal() dialogs omit fallback role="dialog" / aria-modal="true"
  // (CommandPalette adds them only when supportsShowModal is false; SoftwareUpdateModal never adds them).
  return element.getAttribute("aria-modal") !== "true" && element.getAttribute("role") !== "dialog";
}

function effectiveLayerZIndex(element: HTMLElement): number {
  if (isTopLayerDialog(element)) return Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  let current: HTMLElement | null = element;
  while (current && current !== document.body && current !== document.documentElement) {
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const parsed = Number.parseFloat(window.getComputedStyle(current).zIndex);
      if (Number.isFinite(parsed)) {
        maxZ = Math.max(maxZ, parsed);
      }
    }
    current = current.parentElement;
  }
  return maxZ === Number.NEGATIVE_INFINITY ? 0 : maxZ;
}

/**
 * Returns true when `dialog` is the topmost mounted modal dialog by effective z-index
 * (breaking ties by later DOM order).
 */
export function isTopmostModalDialog(dialog: HTMLElement | null): boolean {
  if (!dialog || typeof document === "undefined") return false;
  const target = dialog.matches(MODAL_DIALOG_SELECTOR)
    ? dialog
    : dialog.closest<HTMLElement>(MODAL_DIALOG_SELECTOR);
  if (!target) return false;
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR));
  if (dialogs.length <= 1) return dialogs.includes(target);
  let winner = dialogs[0];
  let winnerZ = effectiveLayerZIndex(winner);
  for (let i = 1; i < dialogs.length; i += 1) {
    const candidate = dialogs[i];
    const candidateZ = effectiveLayerZIndex(candidate);
    if (candidateZ >= winnerZ) {
      winner = candidate;
      winnerZ = candidateZ;
    }
  }
  return winner === target;
}

/**
 * Traps Tab / Shift+Tab keyboard navigation within a modal dialog or drawer container.
 * Returns true if focus was programmatically wrapped/clamped.
 */
export function trapFocusInContainer(
  container: HTMLElement | null,
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault"> & {
    stopImmediatePropagation?: () => void;
  },
): boolean {
  if (event.key !== "Tab" || !container) return false;
  const focusable = getFocusableElements(container);
  if (focusable.length === 0) {
    event.preventDefault();
    event.stopImmediatePropagation?.();
    container.focus({ preventScroll: true });
    return true;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  if (event.shiftKey) {
    if (!active || active === first || active === container || !container.contains(active)) {
      event.preventDefault();
      event.stopImmediatePropagation?.();
      last.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    event.stopImmediatePropagation?.();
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
