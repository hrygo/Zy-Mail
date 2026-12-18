import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";

test("the Node test command isolates ZYMAIL_HOME from the real user profile", () => {
  assert.ok(process.env.ZYMAIL_HOME, "ZYMAIL_HOME must be set by the test runner");
  assert.notEqual(resolve(process.env.ZYMAIL_HOME), resolve(homedir(), ".zymail"));
  assert.ok(process.env.TMPDIR, "TMPDIR must be provided by the test runner");
  assert.equal(resolve(process.env.TMPDIR), resolve(tmpdir()));
  assert.equal(existsSync(process.env.ZYMAIL_HOME), true);
  assert.equal(existsSync(process.env.TMPDIR), true);
});
