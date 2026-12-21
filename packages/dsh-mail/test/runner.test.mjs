import assert from "node:assert/strict";
import { homedir } from "node:os";
import test from "node:test";

import { createCliRunner } from "../src/runner.mjs";

function handle(exitCode = 0) {
  return {
    done: Promise.resolve({ exitCode }),
    collected: {
      stdout: { readFrom: () => ({ text: "" }) },
      stderr: { readFrom: () => ({ text: "" }) },
    },
  };
}

function makeRunner(spawn) {
  return createCliRunner({ subprocess: { spawn } }, {
    resolve: () => { throw new Error("openDeepLink must not resolve the product"); },
    platform: "darwin",
  });
}

test("openDeepLink supplies the working directory required by the subprocess provider", async () => {
  let spec = null;
  const runner = makeRunner((input) => {
    spec = input;
    assert.equal(typeof input.cwd, "string", "the subprocess provider requires cwd");
    assert.notEqual(input.cwd.length, 0);
    return handle(0);
  });

  const result = await runner.openDeepLink("zy-mail://view/today");

  assert.deepEqual(result, { ok: true, code: "DEEP_LINK_OPENED", exitCode: 0 });
  assert.deepEqual(spec.argv, ["/usr/bin/open", "zy-mail://view/today"]);
  assert.equal(spec.cwd, homedir());
});

test("openDeepLink reports a non-zero opener exit as a deep-link failure", async () => {
  const runner = makeRunner(() => handle(1));
  const result = await runner.openDeepLink("zy-mail://open");
  assert.deepEqual(result, { ok: false, code: "DEEP_LINK_OPEN_FAILED", exitCode: 1 });
});

test("openDeepLink rejects an invalid URL before spawning", async () => {
  let spawned = false;
  const runner = makeRunner(() => { spawned = true; return handle(0); });
  const result = await runner.openDeepLink("zy-mail://open?token=secret");
  assert.deepEqual(result, { ok: false, code: "DEEP_LINK_INVALID" });
  assert.equal(spawned, false);
});
