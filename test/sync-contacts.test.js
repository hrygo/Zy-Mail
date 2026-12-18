import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getDB, upsertContacts } from "../scripts/pipeline/sync-contacts.js";

/**
 * Exactly the shape ApiSession.listOABMembers() returns — including `location`,
 * which has no column in oab_contacts. Binding the raw member object made
 * node:sqlite throw "Unknown named parameter 'location'" after a full 40-page
 * fetch, so the address book could never be refreshed.
 */
function member(overrides = {}) {
  return {
    name: "张三",
    email: "zhangsan@example.com",
    mobile: "13800000000",
    duty: "工程师",
    dept: "研发中心",
    location: "/总部/研发中心",
    id: "u-1001",
    ...overrides,
  };
}

function withTempDb(run) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-contacts-"));
  const db = getDB(join(dir, "mail.db"));
  try {
    return run(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("writes OAB members with normalized full org path from location and ignores extra fields", () => {
  withTempDb((db) => {
    upsertContacts(db, [
      member({ location: "/总部/研发中心/平台组/" }),
      member({ email: "lisi@example.com", name: "李四", dept: "业务部", location: "/总部/业务部", id: "u-1002" }),
      member({ email: "wangwu@example.com", name: "王五", dept: " 财务处 ", location: "", id: "u-1003", gender: "M" }),
    ]);

    const rows = db.prepare("SELECT * FROM oab_contacts ORDER BY email").all();
    assert.equal(rows.length, 3);
    assert.deepEqual(
      { ...rows[0], updated_at: undefined },
      {
        email: "lisi@example.com",
        name: "李四",
        mobile: "13800000000",
        duty: "工程师",
        dept: "总部/业务部",
        oab_id: "u-1002",
        updated_at: undefined,
      },
    );
    assert.equal(rows[1].dept, "财务处");
    assert.equal(rows[2].dept, "总部/研发中心/平台组");
    assert.ok(rows.every((row) => typeof row.updated_at === "string" && row.updated_at.length > 0));
  });
});

test("re-syncing updates the existing row instead of duplicating it", () => {
  withTempDb((db) => {
    upsertContacts(db, [member()]);
    const first = db.prepare("SELECT updated_at FROM oab_contacts WHERE email = ?").get("zhangsan@example.com");

    upsertContacts(db, [member({ name: "张三丰", duty: "架构师" })]);

    const rows = db.prepare("SELECT * FROM oab_contacts").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, "张三丰");
    assert.equal(rows[0].duty, "架构师");
    assert.ok(rows[0].updated_at >= first.updated_at);
  });
});

test("tolerates members with missing optional fields", () => {
  withTempDb((db) => {
    upsertContacts(db, [
      { email: "sparse@example.com", location: "/总部" },
      { email: "bare@example.com" },
    ]);

    const rows = db.prepare("SELECT * FROM oab_contacts ORDER BY email").all();
    assert.equal(rows.length, 2);
    assert.deepEqual(
      { ...rows[0], updated_at: undefined },
      {
        email: "bare@example.com",
        name: "",
        mobile: "",
        duty: "",
        dept: "",
        oab_id: "",
        updated_at: undefined,
      },
    );
    assert.deepEqual(
      { ...rows[1], updated_at: undefined },
      {
        email: "sparse@example.com",
        name: "",
        mobile: "",
        duty: "",
        dept: "总部",
        oab_id: "",
        updated_at: undefined,
      },
    );
  });
});
