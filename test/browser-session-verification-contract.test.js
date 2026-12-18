import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");

test("browser refresh verifies the persisted Session before closing its context", () => {
  const source = readFileSync(resolve(root, "src/auth/browser-session.js"), "utf8");
  const verifyIndex = source.indexOf("await persistAndVerifySession(session)");
  const closeIndex = source.indexOf("await context.close().catch");

  assert.ok(verifyIndex >= 0, "browser refresh must use the shared Session verification boundary");
  assert.ok(closeIndex > verifyIndex, "browser context must close after Session verification");
});

test("browser refresh waits for timeout cleanup before releasing the profile lock", () => {
  const source = readFileSync(resolve(root, "src/auth/browser-session.js"), "utf8");
  const timeoutIndex = source.indexOf("return await runWithTimeoutAndCleanup(doLogin");
  const releaseIndex = source.lastIndexOf("releaseLock();");

  assert.ok(timeoutIndex >= 0, "browser refresh must use the cleanup-aware timeout boundary");
  assert.ok(releaseIndex > timeoutIndex, "profile lock must be released after timeout cleanup completes");
  assert.match(source, /onTimeout: \(\) => \{[\s\S]*activeContext\.close\(\)/);
});
