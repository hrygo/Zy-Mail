import assert from "node:assert/strict";
import test from "node:test";

import { resolveNodeExecutable } from "../src/webui/services/node-runtime.js";

test("uses the resident Node executable while it still exists", () => {
  assert.equal(resolveNodeExecutable({
    processExecPath: "/opt/homebrew/Cellar/node/26.9.0/bin/node",
    nodePathExists: () => true,
  }), "/opt/homebrew/Cellar/node/26.9.0/bin/node");
});

test("falls back to PATH when a resident Node executable was removed", () => {
  assert.equal(resolveNodeExecutable({
    processExecPath: "/opt/homebrew/Cellar/node/26.8.2/bin/node",
    nodePathExists: () => false,
  }), "node");
});
