import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  enrichParticipantFields,
  lookupParticipantNames,
  parseParticipantEntries,
  splitParticipantEntry,
} from "../src/services/participant-names.js";

const OAB_TABLE_SQL = `
  CREATE TABLE oab_contacts (
    email TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    mobile TEXT DEFAULT '',
    duty TEXT DEFAULT '',
    dept TEXT DEFAULT '',
    oab_id TEXT DEFAULT '',
    updated_at TEXT DEFAULT (datetime('now'))
  );
`;

function fixtureDatabase({ withOab = true } = {}) {
  const db = createDatabase(":memory:");
  initSchema(db);
  if (withOab) {
    db.exec(OAB_TABLE_SQL);
    db.prepare("INSERT INTO oab_contacts (email, name) VALUES (?, ?)").run("zhangwei@example.test", "张伟");
    db.prepare("INSERT INTO oab_contacts (email, name) VALUES (?, ?)").run("lijing@example.test", "李静");
  }
  return db;
}

test("participant entries split display names from addresses", () => {
  assert.deepEqual(splitParticipantEntry("张伟 <zhangwei@example.test>"), {
    raw: "张伟 <zhangwei@example.test>",
    name: "张伟",
    email: "zhangwei@example.test",
  });
  assert.equal(splitParticipantEntry('"Zhang Wei" <ZhangWei@Example.Test>').email, "zhangwei@example.test");
  assert.deepEqual(splitParticipantEntry("lijing@example.test"), {
    raw: "lijing@example.test",
    name: "",
    email: "lijing@example.test",
  });
  assert.equal(splitParticipantEntry("chenqiang<chenqiang@example.test>").name, "chenqiang");
  assert.equal(splitParticipantEntry("not an address"), null);
  assert.equal(splitParticipantEntry(""), null);
});

test("participant entry parsing covers stored JSON, single strings and address strings", () => {
  assert.deepEqual(
    parseParticipantEntries('["a@example.test","名字 <b@example.test>"]').map((entry) => entry.name),
    ["", "名字"],
  );
  assert.deepEqual(parseParticipantEntries(["a@example.test"]).map((entry) => entry.email), ["a@example.test"]);
  assert.deepEqual(parseParticipantEntries('"a@example.test"').map((entry) => entry.email), ["a@example.test"]);
  assert.deepEqual(
    parseParticipantEntries("a@example.test, b@example.test").map((entry) => entry.email),
    ["a@example.test", "b@example.test"],
  );
  assert.deepEqual(parseParticipantEntries(""), []);
  assert.deepEqual(parseParticipantEntries(null), []);
});

test("local directories fill names in a fixed order and tolerate a missing address book", () => {
  const db = fixtureDatabase();
  db.prepare("INSERT INTO entities (type, name, email_addr) VALUES ('department', '客户服务部', ?)")
    .run("service-desk@example.test");
  db.prepare(`INSERT INTO emails (message_id, subject, from_addr, from_name, direction, date)
    VALUES ('<history-1>', '历史往来', 'partner@example.test', '外部同事', 'inbound', '2026-08-01T09:00:00+08:00')`).run();
  db.prepare(`INSERT INTO emails (message_id, subject, from_addr, from_name, direction, date)
    VALUES ('<history-2>', '历史往来 2', 'partner@example.test', '外部同事（新）', 'inbound', '2026-09-01T09:00:00+08:00')`).run();

  const names = lookupParticipantNames(db, [
    "zhangwei@example.test",
    "service-desk@example.test",
    "partner@example.test",
    "unknown@example.test",
  ]);
  assert.equal(names.get("zhangwei@example.test"), "张伟");
  assert.equal(names.get("service-desk@example.test"), "客户服务部");
  assert.equal(names.get("partner@example.test"), "外部同事（新）");
  assert.equal(names.has("unknown@example.test"), false);

  const withoutOab = fixtureDatabase({ withOab: false });
  assert.equal(lookupParticipantNames(withoutOab, ["zhangwei@example.test"]).size, 0);
  withoutOab.close();
  db.close();
});

test("sent mail credentials gain Chinese names while server-written names stay authoritative", () => {
  const db = fixtureDatabase();

  const sent = {
    id: 1,
    direction: "outbound",
    to_list: '["zhangwei@example.test","unknown@example.test"]',
    cc_list: '["lijing@example.test"]',
    to_addr: "zhangwei@example.test, unknown@example.test",
    cc_addr: "",
  };
  enrichParticipantFields(db, sent, ["to_list", "cc_list", "to_addr", "cc_addr"]);
  assert.deepEqual(JSON.parse(sent.to_list), ["张伟 <zhangwei@example.test>", "unknown@example.test"]);
  assert.equal(sent.cc_list, '["李静 <lijing@example.test>"]');
  assert.equal(sent.to_addr, "张伟 <zhangwei@example.test>, unknown@example.test");
  assert.equal(sent.cc_addr, "");

  const received = {
    id: 2,
    direction: "inbound",
    to_list: '["张伟（财务） <zhangwei@example.test>"]',
    to_addr: "张伟（财务） <zhangwei@example.test>",
  };
  enrichParticipantFields(db, received, ["to_list", "cc_list", "to_addr", "cc_addr"]);
  assert.equal(received.to_list, '["张伟（财务） <zhangwei@example.test>"]');
  assert.equal(received.to_addr, "张伟（财务） <zhangwei@example.test>");

  db.close();
});

test("participant enrichment leaves rows untouched when nothing resolves", () => {
  const db = fixtureDatabase({ withOab: false });
  const row = { to_list: '["nobody@example.test"]', to_addr: "nobody@example.test", to_list_was: '["nobody@example.test"]' };
  const rows = [row];
  assert.equal(enrichParticipantFields(db, rows, ["to_list", "cc_list", "to_addr"]), rows);
  assert.equal(row.to_list, row.to_list_was);
  assert.equal(row.to_addr, "nobody@example.test");

  const empty = { to_list: "[]", cc_list: null };
  enrichParticipantFields(db, empty, ["to_list", "cc_list"]);
  assert.equal(empty.to_list, "[]");
  assert.equal(empty.cc_list, null);

  assert.equal(enrichParticipantFields(db, rows, []), rows);
  assert.equal(enrichParticipantFields(null, rows, ["to_list"]), rows);
  db.close();
});
