import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function createHome() {
  const home = mkdtempSync(join(tmpdir(), "zymail-contact-cli-"));
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDatabase(join(home, "data", "mail.db"));
  initSchema(db);
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare("INSERT INTO oab_contacts (email, name, dept) VALUES (?, ?, ?)")
    .run("contact1@example.invalid", "示例联系人", "研发/数据平台");
  db.prepare("INSERT INTO oab_contacts (email, name, dept) VALUES (?, ?, ?)")
    .run("contact2@example.invalid", "示例联系人", "研发/应用组");
  db.close();
  return home;
}

function run(home, args) {
  return spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
  });
}

test("contacts binding commands persist, replace, list, and remove a selected candidate", () => {
  const home = createHome();
  try {
    const first = run(home, ["contacts", "bind", "--name", "示例联系人", "--email", "contact1@example.invalid"]);
    const firstPayload = JSON.parse(first.stdout);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(firstPayload.status, "ready");
    assert.equal(firstPayload.data.binding.email, "contact1@example.invalid");
    assert.equal(firstPayload.data.replaced, false);
    assert.equal(firstPayload.side_effects.remote_read, false);
    assert.equal(firstPayload.side_effects.remote_write, false);

    const second = run(home, ["contacts", "bind", "--name", "示例联系人", "--email", "contact2@example.invalid"]);
    const secondPayload = JSON.parse(second.stdout);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(secondPayload.data.replaced, true);

    const listed = run(home, ["contacts", "bindings"]);
    const listedPayload = JSON.parse(listed.stdout);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(listedPayload.data.bindings.map(({ display_name, email }) => ({ display_name, email })), [
      { display_name: "示例联系人", email: "contact2@example.invalid" },
    ]);
    assert.equal(listedPayload.side_effects.local_write, false);

    const removed = run(home, ["contacts", "unbind", "--name", "示例联系人"]);
    const removedPayload = JSON.parse(removed.stdout);
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(removedPayload.data.removed, true);

    const removedAgain = run(home, ["contacts", "unbind", "--name", "示例联系人"]);
    const removedAgainPayload = JSON.parse(removedAgain.stdout);
    assert.equal(removedAgain.status, 0, removedAgain.stderr);
    assert.equal(removedAgainPayload.data.removed, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("contacts bind rejects an email outside the exact-name candidate set", () => {
  const home = createHome();
  try {
    const result = run(home, ["contacts", "bind", "--name", "示例联系人", "--email", "other@example.com"]);
    const payload = JSON.parse(result.stdout);
    assert.notEqual(result.status, 0);
    assert.equal(payload.status, "failed");
    assert.equal(payload.code, "CONTACT_BINDING_CANDIDATE_MISMATCH");
    assert.equal(payload.side_effects.local_write, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("contacts binding rejects a whitespace-only name as missing", () => {
  const home = createHome();
  try {
    const result = run(home, ["contacts", "bind", "--name", " ", "--email", "contact1@example.invalid"]);
    const payload = JSON.parse(result.stdout);
    assert.equal(result.status, 1);
    assert.equal(payload.code, "CONTACT_NAME_REQUIRED");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("contacts binding queries and invalid requests do not initialize an absent mailbox", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-contact-empty-"));
  try {
    const missing = run(home, ["contacts", "bindings"]);
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stdout).code, "DB_NOT_INITIALIZED");
    const invalid = run(home, ["contacts", "bind", "--name", " ", "--email", "a@example.invalid"]);
    assert.equal(JSON.parse(invalid.stdout).code, "CONTACT_NAME_REQUIRED");
    for (const args of [
      ["contacts", "bindings", "--bad"],
      ["contacts", "bind", "--name", "甲", "--name", "乙", "--email", "a@example.invalid"],
      ["contacts", "unbind", "--name", "甲", "unexpected"],
    ]) {
      const result = run(home, args);
      assert.equal(JSON.parse(result.stdout).code, "CONTACTS_ARGUMENT_INVALID");
      assert.equal(JSON.parse(result.stdout).side_effects.local_write, false);
    }
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
