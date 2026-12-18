import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  ResultTooLargeError,
  readSearchGeneration,
  searchFilterIdentity,
  searchMail,
} from "../src/services/agent-mail-query.js";
import {
  CURSOR_MAX_BYTES,
  CursorError,
  decodeCursor,
  encodeCursor,
  filtersFingerprint,
} from "../src/services/mail-search-cursor.js";

function seedDb({ count = 25, body = "body", datePrefix = "2026-09-" } = {}) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const insert = db.prepare(
    "INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction) VALUES (?,?,?,?,?,?)",
  );
  for (let index = 1; index <= count; index += 1) {
    const day = String(index).padStart(2, "0");
    insert.run(
      `m${index}@example.invalid`,
      `Subject ${index}`,
      `sender${index % 4}@example.invalid`,
      `${datePrefix}${day}T09:00:00+08:00`,
      `${body} ${index}`,
      "inbound",
    );
  }
  return db;
}

/** Walk every page and return the ids in the order the caller would see them. */
function drain(db, opts, maxPages = 50) {
  const ids = [];
  let cursor = null;
  let pages = 0;
  let lastPage = null;
  do {
    const page = searchMail(db, { ...opts, cursor });
    ids.push(...page.results.map((row) => row.id));
    cursor = page.next_cursor;
    lastPage = page;
    pages += 1;
    if (pages > maxPages) throw new Error("pagination did not terminate");
  } while (cursor);
  return { ids, pages, lastPage };
}

test("plain keyset pagination covers every row exactly once", () => {
  const db = seedDb({ count: 25 });
  try {
    const { ids, pages, lastPage } = drain(db, { limit: 7, paginate: true  });
    assert.equal(pages, 4);
    assert.equal(ids.length, 25);
    assert.equal(new Set(ids).size, 25, "no row may repeat across pages");
    // Newest first, matching the pre-existing ORDER BY date DESC, id DESC.
    assert.deepEqual(ids.slice(0, 3), [25, 24, 23]);
    // Nothing to page to, so no cursor is emitted; the truncation flag is
    // still answered, and it says the set is exhausted.
    assert.equal(Object.hasOwn(lastPage, "next_cursor"), false);
    assert.equal(lastPage.has_more, false);
  } finally {
    db.close();
  }
});

test("the cursor stays opt-in while truncation is always answered", () => {
  const db = seedDb({ count: 25 });
  try {
    // The cursor token is only worth its bytes to a caller that can actually
    // spend them on the next page, so it stays opt-in. `has_more` is not the
    // same bargain: it costs one boolean already computed from the row count,
    // and without it a caller cannot tell a complete answer from the first N.
    const plain = searchMail(db, { limit: 5 });
    assert.equal(plain.results.length, 5);
    assert.equal(Object.hasOwn(plain, "next_cursor"), false);
    assert.equal(plain.has_more, true);

    // Opt-in: the same page, plus the means to continue.
    const paged = searchMail(db, { limit: 5, paginate: true });
    assert.deepEqual(paged.results.map((row) => row.id), plain.results.map((row) => row.id));
    assert.equal(paged.has_more, true);
    assert.equal(typeof paged.next_cursor, "string");

    // A last page with nothing to continue to stays free even when asked.
    const whole = searchMail(db, { limit: 100, paginate: true });
    assert.equal(whole.results.length, 25);
    assert.equal(whole.has_more, false);
    assert.equal(Object.hasOwn(whole, "next_cursor"), false);
  } finally {
    db.close();
  }
});

test("a default page reports nothing about pagination, because it read no counter", () => {
  const db = seedDb({ count: 25 });
  try {
    // The default path skips the generation read entirely. That is an
    // optimisation, not a degraded mailbox, and must not be reported as one.
    const plain = searchMail(db, { limit: 5 });
    assert.equal(Object.hasOwn(plain, "pagination_unavailable"), false);
    assert.equal(Object.hasOwn(plain, "budget"), false);
  } finally {
    db.close();
  }

  // A mailbox whose counter is genuinely missing must say so when the caller
  // asked for a cursor, and must refuse a continuation rather than guess.
  const bare = createDatabase(":memory:");
  initSchema(bare);
  try {
    bare.exec("DROP TRIGGER IF EXISTS agent_query_generation_emails_ai");
    bare.prepare("DELETE FROM agent_query_generation").run();
    const paged = searchMail(bare, { limit: 5, paginate: true });
    assert.equal(paged.pagination_unavailable, "GENERATION_UNAVAILABLE");
    assert.equal(Object.hasOwn(paged, "next_cursor"), false);
    assert.throws(
      () => searchMail(bare, { limit: 5, cursor: "eyJ2IjoxLCJmIjoiYWJjIiwiZyI6MSwiYSI6MTcwMDAwMDAwMDAwLCJzIjpudWxsLCJpIjoxfQ" }),
      (error) => {
        assert.equal(error.code, "CURSOR_UNAVAILABLE");
        return true;
      },
    );
  } finally {
    bare.close();
  }
});

test("ranked keyset pagination covers every match exactly once", () => {
  const db = seedDb({ count: 20 });
  try {
    // 5 decoys share no keyword, so the match set is a strict subset.
    const insert = db.prepare(
      "INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction) VALUES (?,?,?,?,?,?)",
    );
    for (let index = 1; index <= 5; index += 1) {
      insert.run(
        `noise${index}@example.invalid`,
        `Unrelated ${index}`,
        `noise${index}@example.invalid`,
        `2026-09-3${index}T09:00:00+08:00`,
        "nothing to see",
        "inbound",
      );
    }
    const { ids, lastPage } = drain(db, { keyword: "Subject", limit: 6, paginate: true });
    assert.equal(ids.length, 20);
    assert.equal(new Set(ids).size, 20);
    assert.equal(lastPage.search.mode !== undefined, true);
  } finally {
    db.close();
  }
});

test("a row inserted above the window does not repeat or skip existing rows", () => {
  const db = seedDb({ count: 20 });
  try {
    const first = searchMail(db, { limit: 5, paginate: true  });
    // A newer mail arrives between pages — the classic keyset failure mode.
    db.prepare(
      "INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction) VALUES (?,?,?,?,?,?)",
    ).run("fresh@example.invalid", "Fresh", "fresh@example.invalid", "2026-09-30T09:00:00+08:00", "new", "inbound");

    // The generation moved, so continuing is refused rather than answered from
    // a window that no longer describes the mailbox.
    assert.throws(
      () => searchMail(db, { limit: 5, paginate: true, cursor: first.next_cursor  }),
      (error) => {
        assert.ok(error instanceof CursorError);
        assert.equal(error.code, "CURSOR_STALE");
        return true;
      },
    );

    // Restarting is clean and returns the new mail exactly once.
    const { ids } = drain(db, { limit: 5, paginate: true  });
    assert.equal(ids.length, 21);
    assert.equal(new Set(ids).size, 21);
    assert.equal(ids[0], db.prepare("SELECT id FROM emails ORDER BY date DESC, id DESC LIMIT 1").get().id);
  } finally {
    db.close();
  }
});

test("marking mail read does not invalidate a live cursor", () => {
  const db = seedDb({ count: 10 });
  try {
    const first = searchMail(db, { limit: 4, paginate: true  });
    // is_read is not part of the search projection, so a patrol that only flips
    // read state must not force every open cursor to restart.
    db.prepare("UPDATE emails SET is_read = 1 WHERE id IN (SELECT id FROM emails ORDER BY id LIMIT 3)").run();
    const second = searchMail(db, { limit: 4, paginate: true, cursor: first.next_cursor  });
    assert.equal(second.results.length, 4);
    const ids = new Set([...first.results, ...second.results].map((row) => row.id));
    assert.equal(ids.size, 8);
  } finally {
    db.close();
  }
});

test("a cursor is refused when the filter set, clock or data no longer matches", () => {
  const db = seedDb({ count: 10 });
  try {
    const first = searchMail(db, { keyword: "Subject", limit: 3, paginate: true });
    assert.throws(
      () => searchMail(db, { keyword: "Unrelated", limit: 3, paginate: true, cursor: first.next_cursor }),
      (error) => {
        assert.equal(error.code, "CURSOR_FILTER_MISMATCH");
        return true;
      },
    );
    // Changing the page size or adding a body moves no rows, so it must not
    // force a restart — that would cost a round trip for nothing. Widening to
    // 9 simply returns the 7 matches that were still behind the cursor.
    const wider = searchMail(db, { keyword: "Subject", limit: 9, paginate: true, cursor: first.next_cursor });
    assert.equal(wider.results.length, 7);
    assert.equal(Object.hasOwn(wider, "next_cursor"), false);
    const withBody = searchMail(db, {
      keyword: "Subject",
      limit: 3,
      includeBody: true,
      paginate: true,
      cursor: first.next_cursor,
    });
    assert.equal(withBody.results.length, 3);
    assert.equal(typeof withBody.results[0].text_body, "string");
  } finally {
    db.close();
  }
});

test("an expired or tampered cursor is rejected, never guessed", () => {
  const db = seedDb({ count: 10 });
  try {
    const fingerprint = filtersFingerprint({});
    const generation = Number(
      db.prepare("SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'").get().generation,
    );
    const stale = encodeCursor({
      fingerprint,
      generation,
      // The expiry is derived from as_of plus the fixed TTL, so an expired
      // cursor is one whose frozen instant is old enough.
      asOf: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
      last: { score: null, id: 1 },
      now: Date.now() - 11 * 60 * 1000,
    });
    assert.throws(
      () => decodeCursor(stale, { fingerprint, generation }),
      (error) => {
        assert.equal(error.code, "CURSOR_EXPIRED");
        return true;
      },
    );

    for (const hostile of ["", "not-base64!!", "e30", Buffer.from("[]").toString("base64url")]) {
      assert.throws(
        () => decodeCursor(hostile, { fingerprint, generation }),
        (error) => {
          assert.equal(error.code, "CURSOR_INVALID");
          return true;
        },
      );
    }
  } finally {
    db.close();
  }
});

test("an unknown cursor field is rejected instead of ignored", () => {
  const fingerprint = filtersFingerprint({});
  const forged = Buffer.from(
    JSON.stringify({
      v: 1, f: fingerprint, g: 1, a: Date.now(),
      s: null, i: 1,
      e: Math.floor(Date.now() / 1000) + 60, sql: "DROP TABLE emails",
    }),
  ).toString("base64url");
  assert.throws(
    () => decodeCursor(forged, { fingerprint, generation: 1 }),
    (error) => {
      assert.equal(error.code, "CURSOR_INVALID");
      assert.match(error.message, /unexpected field/);
      return true;
    },
  );
});

test("cursor payloads stay inside the documented size bound", () => {
  const cursor = encodeCursor({
    fingerprint: "f".repeat(12),
    generation: 12345,
    asOf: new Date().toISOString(),
    last: { score: 12.3456789, date: "2026-09-29T09:00:00.000+08:00", id: 987654 },
  });
  assert.ok(Buffer.byteLength(cursor, "utf8") <= CURSOR_MAX_BYTES);
  assert.ok(!/[+/=]/.test(cursor), "base64url keeps the cursor argv- and URL-safe");
  // The cursor is copied into the caller's context on every page, so its size
  // is a token cost, not an implementation detail.
  assert.ok(Buffer.byteLength(cursor, "utf8") <= 128, "a realistic cursor stays under 128 bytes");
});

test("the budget trims the page without ever losing a row", () => {
  const db = seedDb({ count: 20, body: "x".repeat(4000) });
  try {
    const { ids, lastPage } = drain(db, { limit: 20, paginate: true, includeBody: true, maxChars: 2000, budgetBytes: 20000  });
    assert.equal(ids.length, 20, "every mail is still reachable across the trimmed pages");
    assert.equal(new Set(ids).size, 20);
    assert.equal(Object.hasOwn(lastPage, "next_cursor"), false);
  } finally {
    db.close();
  }
});

test("a single oversized result fails loudly rather than emitting broken JSON", () => {
  const db = seedDb({ count: 3, body: "y".repeat(20000) });
  try {
    assert.throws(
      () => searchMail(db, { limit: 5, paginate: true, includeBody: true, isFull: true, budgetBytes: 512  }),
      (error) => {
        assert.ok(error instanceof ResultTooLargeError);
        assert.equal(error.code, "RESULT_TOO_LARGE");
        assert.equal(error.retryable, false);
        assert.equal(typeof error.details.email_id, "number");
        return true;
      },
    );
  } finally {
    db.close();
  }
});

test("rows with no date form the tail and are still reachable", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  try {
    const insert = db.prepare(
      "INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction) VALUES (?,?,?,?,?,?)",
    );
    for (let index = 1; index <= 6; index += 1) {
      insert.run(`d${index}`, `Dated ${index}`, "a@b.c", `2026-09-0${index}T09:00:00+08:00`, "b", "inbound");
    }
    // SQLite sorts NULL last under DESC; without an explicit clause a keyset
    // would step over these and never return them.
    insert.run("undated", "Undated", "a@b.c", null, "b", "inbound");
    const { ids } = drain(db, { limit: 2, paginate: true  });
    assert.equal(ids.length, 7);
    assert.equal(new Set(ids).size, 7);
    assert.equal(ids[ids.length - 1], db.prepare("SELECT id FROM emails WHERE date IS NULL").get().id);
  } finally {
    db.close();
  }
});

test("as_of is frozen inside the cursor so the ranking cannot drift mid-sequence", () => {
  const db = seedDb({ count: 12 });
  try {
    const page1Clock = Date.parse("2026-09-29T00:00:00Z");
    const first = searchMail(db, { keyword: "Subject", limit: 4, paginate: true, now: () => page1Clock });
    const generation = readSearchGeneration(db);
    const fingerprint = filtersFingerprint(searchFilterIdentity({ keyword: "Subject" }));
    const frozen = decodeCursor(first.next_cursor, { fingerprint, generation, now: page1Clock });
    assert.equal(frozen.asOf, new Date(page1Clock).toISOString());

    const second = searchMail(db, {
      keyword: "Subject",
      limit: 4,
      paginate: true,
      cursor: first.next_cursor,
      // A later wall clock — still inside the cursor TTL — must not change
      // where page 2 starts, because the recency clock is the frozen as_of.
      now: () => page1Clock + 60_000,
    });
    const secondAsOf = decodeCursor(second.next_cursor, { fingerprint, generation, now: page1Clock }).asOf;
    assert.equal(secondAsOf, frozen.asOf, "as_of must not drift to the later clock");
    const expected = searchMail(db, { keyword: "Subject", limit: 12, paginate: true, now: () => page1Clock });
    assert.deepEqual(
      [...first.results, ...second.results].map((row) => row.id),
      expected.results.slice(0, 8).map((row) => row.id),
      "paged order must equal single-shot order for the same as_of",
    );
  } finally {
    db.close();
  }
});

test("the total and page share a WAL snapshot across a concurrent insert", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-search-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "mail.db");
  const writer = createDatabase(file);
  const reader = createDatabase(file, { readonly: true });
  try {
    writer.exec("PRAGMA journal_mode=WAL");
    initSchema(writer);
    const insert = writer.prepare("INSERT INTO emails(message_id, subject) VALUES (?, ?)");
    insert.run("first@example.invalid", "First");
    let inserted = false;
    const observed = {
      exec: (sql) => reader.exec(sql),
      prepare(sql) {
        if (sql.includes("COUNT(*) AS total") && !inserted) {
          insert.run("second@example.invalid", "Second");
          inserted = true;
        }
        return reader.prepare(sql);
      },
    };
    const page = searchMail(observed, { limit: 1, total: true });
    assert.equal(inserted, true);
    assert.equal(page.count, 1);
    assert.equal(page.total, 1);
    assert.equal(page.has_more, false);
    assert.equal(searchMail(reader, { limit: 1, total: true }).total, 2);
  } finally {
    reader.close();
    writer.close();
  }
});
