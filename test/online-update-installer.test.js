import assert from "node:assert/strict";
import test from "node:test";

import { runVerifiedInstaller } from "../src/update/installer.js";

test("the legacy release-channel installer entry is explicitly retired", async () => {
  await assert.rejects(runVerifiedInstaller(), (error) => {
    assert.equal(error.code, "UPDATE_LEGACY_INSTALLER_RETIRED");
    assert.match(error.message, /retired/);
    return true;
  });
});
