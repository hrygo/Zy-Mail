import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const PKG_ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(PKG_ROOT, "bin/zy-mail.js");

test("recall rejects a call without a message selector before opening a session", () => {
  const result = spawnSync(process.execPath, [CLI, "recall"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  });

  // 10 is `needs_user_action` (bin/zy-mail.js exitCodeForAgentStatus). The
  // receipt is now the contract, which makes the "before opening a session"
  // half of this test's name checkable rather than inferred: every side effect
  // is false, so nothing was contacted, written or claimed.
  assert.equal(result.status, 10);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.code, "INPUT_INVALID");
  assert.equal(envelope.status, "needs_user_action");
  assert.match(envelope.message, /--mid or --id/);
  // `local_read` stays true and is honest -- the call did read local config to
  // get far enough to refuse. What the test is about is the other end: no
  // session was opened and nothing was written anywhere.
  assert.equal(envelope.side_effects.remote_read, false);
  for (const effect of ["local_write", "remote_write", "external_notification", "destructive_remote"]) {
    assert.equal(envelope.side_effects[effect], false, `${effect} must be false`);
  }
});

test("recall help documents both message selectors without an approval flag", () => {
  const result = spawnSync(process.execPath, [CLI, "help", "recall"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /--mid <mid>/);
  assert.match(result.stdout, /--id <email_id>/);
  assert.doesNotMatch(result.stdout, /--approved/);
});

test("recall help states that preview works with selectors and not only --input", () => {
  const result = spawnSync(process.execPath, [CLI, "help", "recall"], {
    cwd: PKG_ROOT,
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /--preview/);
  assert.match(result.stdout, /--input <path>/);
  assert.match(result.stdout, /--mid \/ --id/);
  assert.match(result.stdout, /替代 --mid \/ --id/);
  assert.match(result.stdout, /--approval-request/);
});
