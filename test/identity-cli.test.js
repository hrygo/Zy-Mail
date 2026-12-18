import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { getCommand } from "../src/cli/command-catalog.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function createHome() {
  return mkdtempSync(join(tmpdir(), "zymail-identity-cli-"));
}

function run(home, args = []) {
  return spawnSync(process.execPath, [CLI, "identity", ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
  });
}

function parse(result) {
  assert.ok(result.stdout.trim(), result.stderr);
  return JSON.parse(result.stdout);
}

test("identity returns the configured sender without opening the mailbox", () => {
  const home = createHome();
  writeFileSync(join(home, "config.toml"), [
    "[user]",
    'name = "测试用户"',
    'email = "sender@example.invalid"',
    "",
  ].join("\n"), "utf8");
  try {
    const result = run(home);
    const payload = parse(result);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.command, "identity");
    assert.equal(payload.status, "ready");
    assert.equal(payload.code, "IDENTITY_READY");
    assert.deepEqual({
      configured: payload.data.configured,
      name: payload.data.name,
      email: payload.data.email,
      email_user: payload.data.email_user,
      source: payload.data.source,
      missing_fields: payload.data.missing_fields,
    }, {
      configured: true,
      name: "测试用户",
      email: "sender@example.invalid",
      email_user: "sender",
      source: "config",
      missing_fields: [],
    });
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, false);
    assert.equal(payload.side_effects.remote_read, false);
    assert.equal(payload.side_effects.remote_write, false);
    assert.equal(existsSync(join(home, "data")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("identity reports missing fields as a successful local read with a configuration next action", () => {
  const home = createHome();
  try {
    const result = run(home);
    const payload = parse(result);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.data.configured, false);
    assert.deepEqual(payload.data.missing_fields, ["name", "email"]);
    assert.equal(payload.next_action.code, "CONFIGURE_IDENTITY");
    assert.equal(existsSync(join(home, "data")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("identity rejects unknown arguments before reading configuration", () => {
  const home = createHome();
  try {
    const result = run(home, ["--unexpected"]);
    const payload = parse(result);
    assert.equal(result.status, 1);
    assert.equal(payload.status, "failed");
    assert.equal(payload.code, "IDENTITY_ARGUMENT_INVALID");
    assert.equal(payload.side_effects.local_read, false);
    assert.equal(payload.side_effects.local_write, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("identity is a read-only first-class command", () => {
  const command = getCommand("identity");
  assert.ok(command);
  assert.equal(command.group, "session");
  assert.equal(command.script, "identity.js");
  assert.deepEqual(command.sideEffectClass, ["READ_LOCAL"]);
  assert.equal(command.supportsAgentJson, true);
});
