import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

test("policy status is available through the public Agent CLI without exposing the list", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-policy-cli-"));
  const result = spawnSync(process.execPath, [CLI, "policy", "status", "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_POLICY_TEST: "0", NO_COLOR: "1" },
  });
  assert.equal(result.status, 10, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.command, "policy");
  assert.equal(payload.status, "needs_user_action");
  assert.equal(payload.code, "POLICY_UNAVAILABLE");
  assert.equal(payload.data.status, "unavailable");
  assert.doesNotMatch(result.stdout, /protected-recipient|protected_recipients/i);
});

test("policy rejects unknown, repeated and conflicting arguments before an operation", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-policy-invalid-"));
  for (const args of [
    ["status", "--typo"],
    ["status", "extra"],
    ["pack", "--input", "fixture", "--input", "other", "--output", "bundle.zip"],
    ["install", "one.zip", "--package", "two.zip"],
    ["rollback", "one", "--version", "two"],
  ]) {
    const result = spawnSync(process.execPath, [CLI, "policy", ...args, "--agent-json"], {
      cwd: home,
      encoding: "utf8",
      env: { ...process.env, HOME: home, ZYMAIL_HOME: join(home, ".zymail"), ZYMAIL_POLICY_TEST: "0", NO_COLOR: "1" },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).code, "INVALID_ARGUMENT", args.join(" "));
  }
});
