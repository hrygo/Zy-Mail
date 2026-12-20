import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
// The Playwright fallback lives in one isolated headless-compatibility adapter;
// the legacy auth facades only orchestrate the desktop AuthBroker and delegate.
const adapterSource = () => readFileSync(resolve(root, "src/infrastructure/headless-compat/playwright-browser.js"), "utf8");

test("browser refresh verifies the persisted Session before closing its context", () => {
  const source = adapterSource();
  const verifyIndex = source.indexOf("await persistAndVerifySession(session)");
  const closeIndex = source.indexOf("await context.close().catch");

  assert.ok(verifyIndex >= 0, "browser refresh must use the shared Session verification boundary");
  assert.ok(closeIndex > verifyIndex, "browser context must close after Session verification");
});

test("browser refresh waits for timeout cleanup before releasing the profile lock", () => {
  const source = adapterSource();
  const timeoutIndex = source.indexOf("return await runWithTimeoutAndCleanup(doLogin");
  const releaseIndex = source.lastIndexOf("releaseLock();");

  assert.ok(timeoutIndex >= 0, "browser refresh must use the cleanup-aware timeout boundary");
  assert.ok(releaseIndex > timeoutIndex, "profile lock must be released after timeout cleanup completes");
  assert.match(source, /onTimeout: \(\) => \{[\s\S]*activeContext\.close\(\)/);
});

test("legacy auth facades never import Playwright directly", () => {
  for (const file of ["src/auth/browser-session.js", "src/auth/login.js"]) {
    const source = readFileSync(resolve(root, file), "utf8");
    assert.doesNotMatch(source, /from\s+["']playwright-core/, file + " must not statically import playwright-core");
  }
});
