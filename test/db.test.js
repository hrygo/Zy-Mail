import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { createDatabase } from "../src/db/driver.js";
import {
  initSchema,
  cleanupZombieRuns,
  prepareUpsertSender,
  prepareIncrementSenderPriority,
  prepareUpsertEmail,
  markEmailsRead,
  buildEmailRecord,
  transactionWithRetry,
} from "../src/db/index.js";

// Each test gets a fresh real node:sqlite file DB in a temp dir.
let dir;
function freshDb() {
  const path = join(dir, randomUUID() + ".db");
  return createDatabase(path);
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "zymail-db-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("driver: node:sqlite better-sqlite3-compatible wrapper", () => {
  it("exec / prepare / run / get / all behave like better-sqlite3", () => {
    const db = freshDb();
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    const ins = db.prepare("INSERT INTO t (v) VALUES (?)");

    const r1 = ins.run("a");
    assert.equal(r1.changes, 1);
    assert.ok(r1.lastInsertRowid !== undefined);

    const got = db.prepare("SELECT v FROM t WHERE id = ?").get(r1.lastInsertRowid);
    assert.equal(got.v, "a");

    assert.equal(db.prepare("SELECT v FROM t WHERE id = ?").get(99999), undefined,
      "get() with no match returns undefined (better-sqlite3 parity)");
    assert.deepEqual(db.prepare("SELECT v FROM t WHERE 1=0").all(), [],
      "all() with no rows returns [] (better-sqlite3 parity)");
    db.close();
  });

  it("pragma() routes journal_mode / foreign_keys through exec", () => {
    const db = freshDb();
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    const mode = db.prepare("PRAGMA journal_mode").get();
    const fk = db.prepare("PRAGMA foreign_keys").get();
    // WAL may normalize to 'wal'; foreign_keys returns 1.
    assert.equal(String(mode.journal_mode).toLowerCase(), "wal");
    assert.equal(fk.foreign_keys, 1);
    db.close();
  });

  it("transaction() commits on success", () => {
    const db = freshDb();
    db.exec("CREATE TABLE t (v TEXT)");
    const ins = db.prepare("INSERT INTO t (v) VALUES (?)");
    db.transaction(() => { ins.run("x"); ins.run("y"); })();
    assert.equal(db.prepare("SELECT COUNT(*) c FROM t").get().c, 2);
    db.close();
  });

  it("transaction() rolls back on throw and re-throws the original error", () => {
    const db = freshDb();
    db.exec("CREATE TABLE t (v TEXT)");
    const ins = db.prepare("INSERT INTO t (v) VALUES (?)");
    assert.throws(
      () => db.transaction(() => { ins.run("x"); throw new Error("boom"); })(),
      /boom/
    );
    assert.equal(db.prepare("SELECT COUNT(*) c FROM t").get().c, 0,
      "rolled back — no rows committed");
    db.close();
  });

  it("transaction() rejects an async body (would release the savepoint early)", () => {
    const db = freshDb();
    db.exec("CREATE TABLE t (v TEXT)");
    const ins = db.prepare("INSERT INTO t (v) VALUES (?)");
    assert.throws(
      () => db.transaction(async () => { ins.run("x"); })(),
      /synchronous/
    );
    // savepoint was rolled back, so the row inserted before the rejection is gone
    assert.equal(db.prepare("SELECT COUNT(*) c FROM t").get().c, 0);
    db.close();
  });

  it("nested transaction() shares the outer tx; inner rollback leaves outer intact", () => {
    const db = freshDb();
    db.exec("CREATE TABLE t (v TEXT)");
    const ins = db.prepare("INSERT INTO t (v) VALUES (?)");
    const inner = db.transaction(() => { ins.run("inner"); throw new Error("inner-boom"); });
    // Outer catches the inner failure; the outer's own row still commits.
    const outer = db.transaction(() => {
      ins.run("outer");
      assert.throws(() => inner(), /inner-boom/);
    });
    outer();
    const rows = db.prepare("SELECT v FROM t ORDER BY v").all().map(r => r.v);
    // outer row committed; inner row rolled back by SAVEPOINT
    assert.deepEqual(rows, ["outer"]);
    db.close();
  });
});

describe("db/index.js contracts on node:sqlite", () => {
  it("initSchema() is idempotent and creates core tables", () => {
    const db = freshDb();
    initSchema(db);
    initSchema(db); // second call must not throw
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    for (const expected of ["emails", "classifications", "action_items", "senders", "runs"]) {
      assert.ok(tables.includes(expected), "missing table: " + expected);
    }
    db.close();
  });

  it("prepareUpsertSender increments total_sent on conflict and updates name", () => {
    const db = freshDb();
    initSchema(db);
    const upsert = prepareUpsertSender(db);
    upsert.run("a@example.test", "A", "2026-06-25T10:00:00Z");
    const base = db.prepare("SELECT total_sent FROM senders WHERE email_addr=?").get("a@example.test").total_sent;
    upsert.run("a@example.test", "A2", "2026-06-25T11:00:00Z");
    const row = db.prepare("SELECT name, total_sent FROM senders WHERE email_addr=?").get("a@example.test");
    assert.equal(row.total_sent, base + 1, "ON CONFLICT increments total_sent");
    assert.equal(row.name, "A2", "name updated (non-empty excluded wins)");
    db.close();
  });

  it("prepareIncrementSenderPriority bumps p0/p1/p2 counters", () => {
    const db = freshDb();
    initSchema(db);
    prepareUpsertSender(db).run("b@example.test", "B", "2026-06-25T10:00:00Z");
    const inc = prepareIncrementSenderPriority(db);
    db.transaction(() => { inc.run(1, 0, 0, "b@example.test"); inc.run(0, 1, 0, "b@example.test"); })();
    const row = db.prepare("SELECT p0_count, p1_count, p2_count FROM senders WHERE email_addr=?").get("b@example.test");
    assert.deepEqual([row.p0_count, row.p1_count, row.p2_count], [1, 1, 0]);
    db.close();
  });

  it("cleanupZombieRuns marks stale running rows as abandoned", () => {
    const db = freshDb();
    initSchema(db);
    db.prepare("INSERT INTO runs (started_at, batch_id, status) VALUES (datetime('now','-2 hours'), ?, 'running')")
      .run("b1");
    const changes = cleanupZombieRuns(db);
    assert.equal(changes, 1);
    const row = db.prepare("SELECT status FROM runs WHERE batch_id=?").get("b1");
    assert.equal(row.status, "abandoned");
    db.close();
  });

  it("transactionWithRetry retries once on SQLITE_BUSY then succeeds", () => {
    const db = freshDb();
    initSchema(db);
    let calls = 0;
    // First call throws SQLITE_BUSY, second succeeds — exercises both the
    // adapter's rollback path and transactionWithRetry's retry loop.
    const result = transactionWithRetry(db, () => {
      calls++;
      if (calls === 1) { const e = new Error("busy"); e.code = "SQLITE_BUSY"; throw e; }
      return "ok";
    }, 1);
    assert.equal(result, "ok");
    assert.equal(calls, 2);
    db.close();
  });

  describe("prepareUpsertEmail (ISS-010)", () => {
    function baseRecord(over = {}) {
      return {
        message_id: "<m1@x>",
        api_mid: "1001",
        subject: "s",
        from_addr: "a@example.test",
        from_name: "A",
        to_addr: "t@example.test",
        cc_addr: "",
        date: "2026-06-25T00:00:00Z",
        text_body: "body",
        batch_id: "b1",
        in_reply_to: null,
        references_hdr: null,
        thread_id: "<m1@x>",
        source: "fetch",
        html_body: "<p>body</p>",
        to_list: '["t@example.test"]',
        cc_list: null,
        is_read: 0,
        has_attachment: 0,
        fetched_via: "api",
        direction: "inbound",
        ...over,
      };
    }

    it("ON CONFLICT raises is_read 0→1 (server marked it read since capture)", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      // First write: unread snapshot (mirrors fetch INSERT at capture time).
      upsert(baseRecord({ is_read: 0 }));
      // Re-capture after server marked it read — is_read must become 1.
      upsert(baseRecord({ is_read: 1 }));
      const row = db.prepare("SELECT is_read FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.is_read, 1, "stale is_read=0 must be raised to 1");
      db.close();
    });

    it("is_read is monotonic — a stale-false re-capture can NOT regress 1→0 (ISS-010 #7/#16)", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      // fetch captured, server marked read, markEmailsRead mirrored is_read=1.
      upsert(baseRecord({ is_read: 1 }));
      // Later, a patrol readMessage-failure fallback / concurrent pre-mark
      // capture writes is_read=0. The ratchet must keep it at 1.
      upsert(baseRecord({ is_read: 0 }));
      const row = db.prepare("SELECT is_read FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.is_read, 1, "monotonic is_read must not regress from a stale-false re-capture");
      db.close();
    });

    it("ON CONFLICT raises has_attachment 0→1 (re-capture sees an attachment)", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      // First capture via an unreliable path (e.g. listMessages-summary fallback)
      // records has_attachment=0; a later readMessage re-capture sees an attachment.
      upsert(baseRecord({ has_attachment: 0 }));
      upsert(baseRecord({ has_attachment: 1 }));
      const row = db.prepare("SELECT has_attachment FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.has_attachment, 1, "stale has_attachment=0 must raise to 1");
      db.close();
    });

    it("has_attachment is monotonic — a stale-false re-capture can NOT regress 1→0", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      upsert(baseRecord({ has_attachment: 1 }));
      upsert(baseRecord({ has_attachment: 0 }));
      const row = db.prepare("SELECT has_attachment FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.has_attachment, 1, "monotonic has_attachment must not regress");
      db.close();
    });

    it("ON CONFLICT preserves first-seen direction (COALESCE) — no forceDirection", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      upsert(baseRecord({ direction: "inbound" }));
      // A later capture (e.g. fetch-sent on a self-CC sharing message_id) passes
      // outbound — without forceDirection, first-seen 'inbound' is preserved.
      upsert(baseRecord({ direction: "outbound" }));
      const row = db.prepare("SELECT direction FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.direction, "inbound", "direction is first-seen without forceDirection");
      db.close();
    });

    it("forceDirection:'outbound' overwrites direction on conflict (fetch-sent site semantic)", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db, { forceDirection: "outbound" });
      upsert(baseRecord({ direction: "inbound" }));
      upsert(baseRecord({ direction: "outbound" }));
      const row = db.prepare("SELECT direction FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.direction, "outbound", "forceDirection must correct a prior inbound to outbound");
      db.close();
    });

    it("ON CONFLICT backfills empty text_body but does not clobber existing", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      upsert(baseRecord({ text_body: "full body" }));
      // Re-capture with empty body (e.g. summary-only fallback) must NOT erase the full body.
      upsert(baseRecord({ text_body: "" }));
      const row = db.prepare("SELECT text_body FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.text_body, "full body", "COALESCE(NULLIF(...)) preserves non-empty local value");
      db.close();
    });

    it("ON CONFLICT preserves first-seen source (patrol then fetch keeps source=patrol)", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      upsert(baseRecord({ source: "patrol" }));
      upsert(baseRecord({ source: "fetch" }));
      const row = db.prepare("SELECT source FROM emails WHERE message_id=?").get("<m1@x>");
      assert.equal(row.source, "patrol", "source is first-seen, not overwritten by later captures");
      db.close();
    });

    it("treats missing record keys as NULL (object form tolerates partial records)", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      upsert({ message_id: "<m2@x>", subject: "s", source: "fetch", is_read: 1 });
      const row = db.prepare("SELECT api_mid, html_body, is_read FROM emails WHERE message_id=?").get("<m2@x>");
      assert.equal(row.api_mid, null);
      assert.equal(row.html_body, null);
      assert.equal(row.is_read, 1);
      db.close();
    });

    it("promotes thread provenance without allowing lower-confidence recaptures to overwrite a server root", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      upsert(baseRecord({
        thread_id: "<provisional@test>",
        thread_source: "provisional",
      }));
      upsert(baseRecord({
        in_reply_to: "<parent@test>",
        references_hdr: "<parent@test>",
        thread_id: "<server-root@test>",
        thread_source: "server",
        thread_root_api_mid: "api-root",
        thread_updated_at: "2026-08-12T08:00:00Z",
      }));
      upsert(baseRecord({
        in_reply_to: "<lower-confidence@test>",
        thread_id: "<wrong-root@test>",
        thread_source: "header",
        thread_root_api_mid: "wrong-api",
      }));
      const row = db.prepare("SELECT in_reply_to,references_hdr,thread_id,thread_source,thread_root_api_mid FROM emails WHERE message_id=?").get("<m1@x>");
      assert.deepEqual({ ...row }, {
        in_reply_to: "<lower-confidence@test>",
        references_hdr: "<parent@test>",
        thread_id: "<server-root@test>",
        thread_source: "server",
        thread_root_api_mid: "api-root",
      });
      db.close();
    });
  });

  describe("markEmailsRead (ISS-010 second is_read path)", () => {
    function baseRecord(over = {}) {
      return {
        message_id: "<m@x>", api_mid: "1", subject: "s", from_addr: "a@example.test", from_name: "A",
        to_addr: "t@example.test", cc_addr: "", date: "2026-06-25T00:00:00Z", text_body: "b",
        batch_id: "b1", in_reply_to: null, references_hdr: null, thread_id: "<m@x>",
        source: "fetch", html_body: "", to_list: null, cc_list: null,
        is_read: 0, has_attachment: 0, fetched_via: "api", direction: "inbound",
        ...over,
      };
    }

    it("flips is_read=0 → 1 only for rows that are currently unread", () => {
      const db = freshDb();
      initSchema(db);
      const upsert = prepareUpsertEmail(db);
      upsert(baseRecord({ message_id: "<a@x>", is_read: 0 }));
      upsert(baseRecord({ message_id: "<b@x>", is_read: 0 }));
      upsert(baseRecord({ message_id: "<c@x>", is_read: 1 }));
      const n = markEmailsRead(db, ["<a@x>", "<b@x>", "<c@x>", "<missing@x>"]);
      assert.equal(n, 2, "only the two is_read=0 rows change; already-read + missing are no-ops");
      const rows = db.prepare("SELECT is_read FROM emails WHERE message_id IN ('<a@x>','<b@x>','<c@x>') ORDER BY message_id").all();
      assert.deepEqual(rows.map(r => r.is_read), [1, 1, 1]);
      db.close();
    });

    it("is idempotent (re-run over already-read rows updates 0)", () => {
      const db = freshDb();
      initSchema(db);
      prepareUpsertEmail(db)(baseRecord({ message_id: "<a@x>", is_read: 0 }));
      assert.equal(markEmailsRead(db, ["<a@x>"]), 1);
      assert.equal(markEmailsRead(db, ["<a@x>"]), 0, "second run is a no-op");
      db.close();
    });

    it("returns 0 for empty/null input without touching DB", () => {
      const db = freshDb();
      initSchema(db);
      assert.equal(markEmailsRead(db, []), 0);
      assert.equal(markEmailsRead(db, null), 0);
      db.close();
    });
  });

  describe("buildEmailRecord (ISS-010 #10 — single record shape)", () => {
    function mockMsg(over = {}) {
      return {
        mid: "1:abc", messageId: "<m@x>", subject: "s",
        fromAddr: "a@example.test", fromName: "A",
        to: ["t@example.test", "u@example.test"], cc: ["c@example.test"],
        date: "2026-06-25T10:00:00.000Z", textBody: "body", htmlBody: "<p>body</p>",
        inReplyTo: null, references: null, threadId: "<m@x>",
        flags: { read: false, attached: false }, attachments: [],
        ...over,
      };
    }

    it("builds all 24 fields with correct derivations from a readMessage msg", () => {
      const r = buildEmailRecord(mockMsg(), {
        message_id: "<m@x>", source: "fetch", direction: "inbound", batchId: "b1",
      });
      assert.equal(r.message_id, "<m@x>");
      assert.equal(r.api_mid, "1:abc");
      assert.equal(r.to_addr, "t@example.test, u@example.test");
      assert.equal(r.to_list, '["t@example.test","u@example.test"]');
      assert.equal(r.cc_list, '["c@example.test"]');
      assert.equal(r.is_read, 0, "defaults to flags.read");
      assert.equal(r.has_attachment, 0, "defaults to attachments.length");
      assert.equal(r.source, "fetch");
      assert.equal(r.fetched_via, "api");
      assert.equal(r.direction, "inbound");
      assert.equal(Object.keys(r).length, 24, "matches EMAIL_COLUMNS count");
    });

    it("isRead/date/hasAttachment overrides win over msg defaults (per-pipeline behavior)", () => {
      const r = buildEmailRecord(
        mockMsg({ flags: { read: false }, attachments: [{ id: 1 }] }),
        { message_id: "<m@x>", source: "sent", direction: "outbound", batchId: "b1",
          isRead: 1, date: "2026-06-25 +08:00", hasAttachment: 0 },
      );
      assert.equal(r.is_read, 1, "sent hardcodes isRead=1 even though flags.read=false");
      assert.equal(r.date, "2026-06-25 +08:00", "date override (normalized) wins");
      assert.equal(r.has_attachment, 0, "hasAttachment override wins over attachments.length>0");
    });

    it("flags.read=true / attachments present flow into defaults", () => {
      const r = buildEmailRecord(
        mockMsg({ flags: { read: true }, attachments: [{ id: 1 }, { id: 2 }] }),
        { message_id: "<m@x>", source: "patrol", direction: "inbound", batchId: "b1" },
      );
      assert.equal(r.is_read, 1);
      assert.equal(r.has_attachment, 1);
    });
  });
});
