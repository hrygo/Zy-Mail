import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getFocusableElements, restoreFocusSafely, trapFocusInContainer } from "./focusTrap";

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  host.remove();
});

describe("focusTrap utility", () => {
  it("wraps Tab and Shift+Tab across visible focusable elements and skips hidden or disabled controls", () => {
    host.innerHTML = `
      <div id="dialog" tabindex="-1">
        <button id="first" type="button">First</button>
        <button id="disabled" type="button" disabled>Disabled</button>
        <div hidden><button id="hidden" type="button">Hidden</button></div>
        <button id="last" type="button">Last</button>
      </div>
    `;
    const dialog = host.querySelector<HTMLElement>("#dialog")!;
    const first = host.querySelector<HTMLButtonElement>("#first")!;
    const last = host.querySelector<HTMLButtonElement>("#last")!;

    first.focus();
    const shiftTab = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true });
    expect(trapFocusInContainer(dialog, shiftTab)).toBe(true);
    expect(shiftTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    const forwardTab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    expect(trapFocusInContainer(dialog, forwardTab)).toBe(true);
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it("focuses the container itself when no focusable descendants exist", () => {
    host.innerHTML = `<div id="empty-dialog" tabindex="-1"><p>Read only</p></div>`;
    const dialog = host.querySelector<HTMLElement>("#empty-dialog")!;

    const tab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    expect(trapFocusInContainer(dialog, tab)).toBe(true);
    expect(document.activeElement).toBe(dialog);
  });

  it("restores focus only when the target element is still connected", () => {
    const opener = document.createElement("button");
    const other = document.createElement("button");
    host.append(opener, other);
    other.focus();

    restoreFocusSafely(opener);
    expect(document.activeElement).toBe(opener);

    other.focus();
    opener.remove();
    restoreFocusSafely(opener);
    expect(document.activeElement).toBe(other);
  });

  it("includes details summary while excluding elements inside closed details", () => {
    host.innerHTML = `
      <div id="dialog" tabindex="-1">
        <button id="first" type="button">First</button>
        <details id="closed-details">
          <summary id="summary">Toggle</summary>
          <button id="hidden-inside" type="button">Hidden Inside</button>
        </details>
        <details id="open-details" open>
          <summary id="open-summary">Open Toggle</summary>
          <button id="visible-inside" type="button">Visible Inside</button>
        </details>
        <button id="last" type="button">Last</button>
      </div>
    `;
    const dialog = host.querySelector<HTMLElement>("#dialog")!;
    const ids = getFocusableElements(dialog).map((el) => el.id);
    expect(ids).toEqual(["first", "summary", "open-summary", "visible-inside", "last"]);
  });
});
