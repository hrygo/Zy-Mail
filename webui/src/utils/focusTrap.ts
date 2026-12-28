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
