(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom exposes the dialog element but does not implement its top-layer methods.
if (typeof HTMLDialogElement.prototype.showModal !== "function") {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = true; },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = false; },
    },
  });
}
