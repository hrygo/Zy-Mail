import assert from "node:assert/strict";
import { test } from "node:test";

const { rootRelativeWebuiIndex } = await import("../src/webui/index-html.js");

test("production entry HTML keeps asset references compatible with the loopback verifier", () => {
  const html = '<script type="module" src="./assets/index-A1.js"></script>'
    + '<link rel="stylesheet" href="./assets/index-B2.css">';
  assert.equal(rootRelativeWebuiIndex(html),
    '<script type="module" src="/assets/index-A1.js"></script>'
    + '<link rel="stylesheet" href="/assets/index-B2.css">');
});
