import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";

test("only dsh-mail's duplicated component identifier is hidden during its client lifecycle", async () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <section data-plugin-detail="dsh-mail">
      <h3>Zy-Mail 邮件集成</h3><p><code>dsh-mail</code></p>
      <div data-plugin-row="include:dsh-mail"><code>dsh-mail</code><code>dsh-mail</code></div>
      <div data-plugin-row="dsh-mail"><code>dsh-mail</code><code>dsh-mail</code></div>
      <div data-plugin-row="other"><code>first</code><code>second</code></div>
    </section>
    <section data-plugin-detail="other">
      <div data-plugin-row="include:dsh-mail"><code>first</code><code>second</code></div>
    </section>
  </body></html>`);
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const cleanups = [];
  let client;
  dom.window.__ModuleLoader__ = { load({ id, factory }) { assert.equal(id, "dsh-coremail"); client = factory(() => React); } };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    await import("../client.js?display-dedup");
    client.apply({
      locale: { getLocale: () => ({ active: "zh" }), subscribe: () => () => {} },
      effect(fn) { const cleanup = fn(); if (typeof cleanup === "function") cleanups.push(cleanup); },
      slots: { inject() {} },
    });
    const display = (selector) => dom.window.getComputedStyle(dom.window.document.querySelector(selector)).display;
    assert.notEqual(display('[data-plugin-detail="dsh-mail"] p code'), "none");
    assert.notEqual(display('[data-plugin-row="include:dsh-mail"] code:first-child'), "none");
    assert.equal(display('[data-plugin-detail="dsh-mail"] [data-plugin-row="include:dsh-mail"] code + code'), "none");
    assert.equal(display('[data-plugin-detail="dsh-mail"] [data-plugin-row="dsh-mail"] code + code'), "none");
    assert.notEqual(display('[data-plugin-row="other"] code + code'), "none");
    assert.notEqual(display('[data-plugin-detail="other"] code + code'), "none");
    for (const cleanup of cleanups.reverse()) cleanup();
    assert.notEqual(display('[data-plugin-detail="dsh-mail"] [data-plugin-row="include:dsh-mail"] code + code'), "none");
  } finally {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
    dom.window.close();
  }
});
