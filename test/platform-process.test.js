import assert from "node:assert/strict";
import test from "node:test";

import { processOptions, runPlatformCommand } from "../src/platform/process.js";

test("Windows command shims cannot bypass the safe resolver", () => {
  assert.throws(() => processOptions("tool.cmd", {}, "win32"), /WINDOWS_COMMAND_SHIM_UNSUPPORTED/);
  assert.equal(processOptions("tool.exe", {}, "win32").shell, undefined);
  assert.equal(processOptions("tool", {}, "linux").shell, undefined);
});

test("platform command runner passes argument arrays and never builds a command string", () => {
  let observed;
  const result = runPlatformCommand("tool", ["--flag", "value with spaces"], {
    platform: "linux",
    spawnImpl: (command, args, options) => {
      observed = { command, args, options };
      return { status: 0, stdout: "ok", stderr: "" };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(observed.args, ["--flag", "value with spaces"]);
  assert.equal(observed.options.shell, undefined);
  assert.throws(() => runPlatformCommand("tool", "--flag"), /argument array/);
});
