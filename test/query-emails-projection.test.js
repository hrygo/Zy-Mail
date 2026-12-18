import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

let dir;
let db;

const TO_ADDR = "收件人甲<recipient1@example.test>, 收件人乙<recipient2@example.test>";
const TO_LIST = JSON.stringify(["收件人甲<recipient1@example.test>", "收件人乙<recipient2@example.test>"]);

function runQuery(args) {
  const stdout = execFileSync(
    process.execPath,
    [resolve("scripts/pipeline/query-emails.js"), ...args],
    { cwd: resolve("."), env: { ...process.env, ZYMAIL_HOME: dir }, encoding: "utf8" },
  );
  return JSON.parse(stdout);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zymail-query-projection-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  db = createDatabase(join(dir, "data", "mail.db"));
  initSchema(db);
  const insert = db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, from_name, to_addr, to_list,
                        cc_addr, cc_list, date, thread_id, batch_id, eml_file, text_body)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    41, "<mail-41@example.test>", "关于开展季度专题学习的通知",
    "sender@example.test", "示例发件人", TO_ADDR, TO_LIST,
    "收件人丙<recipient3@example.test>", JSON.stringify(["收件人丙<recipient3@example.test>"]),
    "2026-09-07T15:31:56+08:00", "thread-41", "batch-7", "/tmp/raw/41.eml", "通知正文",
  );
  insert.run(
    42, "<mail-42@example.test>", "转发：关于开展季度专题学习的通知",
    "owner@example.test", "本机邮箱所有者", TO_ADDR, TO_LIST,
    null, null, "2026-09-16T09:11:00+08:00", "thread-41", "batch-7", "/tmp/raw/42.eml", "转发说明",
  );
  db.close();
  db = null;
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("query field projection", () => {
  it("show drops the recipient duplicate and the internal bookkeeping fields by default", () => {
    const result = runQuery(["show", "41"]);

    assert.equal(result.email.fields_mode, "compact");
    assert.equal(result.email.to_addr, TO_ADDR);
    assert.equal(result.email.to_addr.includes("收件人甲"), true, "display names survive in to_addr");
    assert.equal("to_list" in result.email, false);
    assert.equal("cc_list" in result.email, false);
    assert.equal("batch_id" in result.email, false);
    assert.equal("eml_file" in result.email, false);
    // Analytical fields are untouched.
    assert.equal(result.email.cc_addr, "收件人丙<recipient3@example.test>");
    assert.equal(result.email.subject, "关于开展季度专题学习的通知");
    assert.equal(result.email.body, "通知正文");
  });

  it("show --full returns the raw email row", () => {
    const result = runQuery(["show", "41", "--full"]);

    assert.equal(result.email.fields_mode, "full");
    assert.equal(result.email.to_list, TO_LIST);
    assert.equal(result.email.cc_list, JSON.stringify(["收件人丙<recipient3@example.test>"]));
    assert.equal(result.email.batch_id, "batch-7");
    assert.equal(result.email.eml_file, "/tmp/raw/41.eml");
  });

  it("thread reports recipients through to_addr and drops the duplicate list", () => {
    const result = runQuery(["thread", "41"]);
    const forwarded = result.emails.find((mail) => mail.id === 42);

    assert.equal(result.emails.length, 2);
    assert.equal(forwarded.to_addr, TO_ADDR);
    assert.equal("to_list" in forwarded, false);
    assert.equal(forwarded.fields_mode, "compact");
  });
});
