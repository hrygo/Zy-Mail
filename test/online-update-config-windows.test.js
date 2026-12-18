import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import test from "node:test";

import { readManagedUpdateConfig, resolveSystemPowerShell } from "../src/update/config.js";

test("native Windows returns a disabled update channel for an absent managed file", {
  skip: process.platform !== "win32",
}, () => {
  const drive = win32.parse(resolveSystemPowerShell()).root;
  const configPath = win32.join(drive, "ProgramData", `ZyMail-test-${randomUUID()}`, "updates.json");
  assert.deepEqual(readManagedUpdateConfig({ configPath }), { enabled: false, channel: null });
});
