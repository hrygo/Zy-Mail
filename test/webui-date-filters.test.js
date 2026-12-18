import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { getTodayFocus } from "../src/services/today-focus.js";
import { cstDateStr, cstDayBoundaryMs, normalizeTimestamp, parseTimestampToEpochMs } from "../src/util.js";
import { buildWebuiServer } from "../src/webui/server.js";
import { listEmails } from "../src/webui/services/email-query.js";

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

function seedEmail(db, { subject, date, level = null, id = null }) {
  const row = id
    ? db.prepare("INSERT INTO emails (id, subject, from_addr, to_addr, date, direction, is_read) VALUES (?, ?, 'sender@example.invalid', 'me@example.invalid', ?, 'inbound', 0)").run(id, subject, date)
    : db.prepare("INSERT INTO emails (subject, from_addr, to_addr, date, direction, is_read) VALUES (?, 'sender@example.invalid', 'me@example.invalid', ?, 'inbound', 0)").run(subject, date);
  if (level) {
    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, ?, 'rule')").run(row.lastInsertRowid, level);
  }
  return Number(row.lastInsertRowid);
}

function seedTriage(db, emailId, state, snoozedUntil = null) {
  db.prepare("INSERT INTO email_triage (email_id, state, snoozed_until, version) VALUES (?, ?, ?, 1)").run(emailId, state, snoozedUntil);
}

async function withApp(db, fn) {
  const app = await buildWebuiServer({ db, backgroundSync: false });
  try {
    return await fn(app);
  } finally {
    await app.close();
    db.close();
  }
}

describe("ISS-024 since/until CST-calendar half-open interval", () => {
  const iso = "2026-08-25T10:00:00+08:00";
  const prevDayLate = "2026-08-24T23:59:59+08:00";
  const nextMidnight = "2026-08-26T00:00:00+08:00";
  const legacyUtcOnCutoff = "2026-08-24T16:30:00.000Z"; // CST 2026-08-25 00:30
  const legacyUtcBeforeCutoff = "2026-08-24T15:59:59.000Z"; // CST 2026-08-24 23:59:59

  function seed() {
    const db = createDatabase(":memory:");
    initSchema(db);
    const ids = {
      iso: seedEmail(db, { subject: "ISO morning", date: iso }),
      prevDayLate: seedEmail(db, { subject: "Prev day late", date: prevDayLate }),
      nextMidnight: seedEmail(db, { subject: "Next midnight", date: nextMidnight }),
      legacyUtcOnCutoff: seedEmail(db, { subject: "Legacy UTC on cutoff", date: legacyUtcOnCutoff }),
      legacyUtcBeforeCutoff: seedEmail(db, { subject: "Legacy UTC before cutoff", date: legacyUtcBeforeCutoff }),
    };
    return { db, ids };
  }

  async function query(app, params) {
    const res = await app.inject({ method: "GET", url: `/api/emails?direction=inbound&${params}` });
    assert.equal(res.statusCode, 200);
    const json = res.json();
    return { total: json.total, subjects: json.results.map((r) => r.subject).sort() };
  }

  it("until=YYYY-MM-DD includes the whole cutoff day (ISO and legacy .000Z) and excludes the next day", async () => {
    const { db } = seed();
    await withApp(db, async (app) => {
      const r = await query(app, "until=2026-08-25");
      assert.equal(r.total, 4);
      assert.ok(r.subjects.includes("ISO morning"), "ISO +08:00 email on cutoff day must be included");
      assert.ok(r.subjects.includes("Legacy UTC on cutoff"), "legacy .000Z email inside the CST cutoff day must be included");
      assert.ok(!r.subjects.includes("Next midnight"), "next-day 00:00+08:00 must be excluded (half-open)");
    });
  });

  it("until=2026-08-24 excludes the cutoff-day email that the old string comparison dropped entirely", async () => {
    const { db } = seed();
    await withApp(db, async (app) => {
      const r = await query(app, "until=2026-08-24");
      assert.equal(r.total, 2);
      assert.deepEqual(r.subjects, ["Legacy UTC before cutoff", "Prev day late"]);
    });
  });

  it("since=YYYY-MM-DD starts at CST midnight and includes emails dated exactly 00:00+08:00", async () => {
    const { db } = seed();
    await withApp(db, async (app) => {
      const r = await query(app, "since=2026-08-25");
      assert.equal(r.total, 3);
      assert.deepEqual(r.subjects, ["ISO morning", "Legacy UTC on cutoff", "Next midnight"]);
    });
  });

  it("since+until on the same day select exactly that CST calendar day across mixed formats", async () => {
    const { db } = seed();
    await withApp(db, async (app) => {
      const r = await query(app, "since=2026-08-25&until=2026-08-25");
      assert.equal(r.total, 2);
      assert.deepEqual(r.subjects, ["ISO morning", "Legacy UTC on cutoff"]);
    });
  });

  it("explicit timestamp bounds stay half-open [.., until)", async () => {
    const { db } = seed();
    await withApp(db, async (app) => {
      const r = await query(app, "until=2026-08-25T10%3A00%3A00%2B08%3A00");
      assert.equal(r.total, 3);
      assert.ok(!r.subjects.includes("ISO morning"), "email exactly at the exclusive bound must be excluded");
    });
  });
});

describe("ISS-024 snooze expiry evaluated by epoch, not string order", () => {
  function seedSnoozed() {
    const db = createDatabase(":memory:");
    initSchema(db);
    const expiredCst = normalizeTimestamp(Date.now() - HOUR_MS); // "...+08:00", one hour ago
    const expiredUtc = new Date(Date.now() - 2 * 60000).toISOString(); // "...Z", two minutes ago
    const futureCst = normalizeTimestamp(Date.now() + DAY_MS);
    const sameDayMidnight = `${cstDateStr()}T00:00:00+08:00`; // already expired today (or exactly now)
    const ids = {
      expiredCst: seedEmail(db, { subject: "Expired CST", date: normalizeTimestamp(Date.now()) }),
      expiredUtc: seedEmail(db, { subject: "Expired UTC", date: normalizeTimestamp(Date.now()) }),
      futureCst: seedEmail(db, { subject: "Future CST", date: normalizeTimestamp(Date.now()) }),
      sameDayMidnight: seedEmail(db, { subject: "Same-day midnight", date: normalizeTimestamp(Date.now()) }),
    };
    seedTriage(db, ids.expiredCst, "snoozed", expiredCst);
    seedTriage(db, ids.expiredUtc, "snoozed", expiredUtc);
    seedTriage(db, ids.futureCst, "snoozed", futureCst);
    seedTriage(db, ids.sameDayMidnight, "snoozed", sameDayMidnight);
    return { db, ids };
  }

  it("expired same-day, cross-day and UTC-timezone snoozes all become effective open while future stays snoozed", async () => {
    const { db, ids } = seedSnoozed();
    await withApp(db, async (app) => {
      const res = await app.inject({ method: "GET", url: "/api/emails?triage_state=open" });
      assert.equal(res.statusCode, 200);
      const open = res.json();
      const openIds = open.results.map((r) => r.id).sort((a, b) => a - b);
      assert.deepEqual(openIds, [ids.expiredCst, ids.expiredUtc, ids.sameDayMidnight].sort((a, b) => a - b));

      const still = await app.inject({ method: "GET", url: "/api/emails?triage_state=snoozed" });
      assert.deepEqual(still.json().results.map((r) => r.id), [ids.futureCst]);
    });
  });

  it("row triage_state field reports effective open for expired snooze regardless of stored format", async () => {
    const { db, ids } = seedSnoozed();
    await withApp(db, async (app) => {
      const res = await app.inject({ method: "GET", url: "/api/emails" });
      const byId = new Map(res.json().results.map((r) => [r.id, r.triage_state]));
      assert.equal(byId.get(ids.expiredCst), "open");
      assert.equal(byId.get(ids.expiredUtc), "open");
      assert.equal(byId.get(ids.sameDayMidnight), "open");
      assert.equal(byId.get(ids.futureCst), "snoozed");
    });
  });

  it("today-focus direct P0 query flips expired snoozes into the review feed and keeps future ones out", async () => {
    const db2 = createDatabase(":memory:");
    initSchema(db2);
    const p0Expired = seedEmail(db2, { subject: "P0 expired snooze", date: normalizeTimestamp(Date.now() - DAY_MS), level: "P0" });
    const p0Future = seedEmail(db2, { subject: "P0 future snooze", date: normalizeTimestamp(Date.now() - DAY_MS), level: "P0" });
    const p0RecentUtc = seedEmail(db2, { subject: "P0 legacy UTC window", date: new Date(Date.now() - 6 * DAY_MS).toISOString(), level: "P0" });
    const p0StaleUtc = seedEmail(db2, { subject: "P0 legacy UTC stale", date: new Date(Date.now() - 8 * DAY_MS).toISOString(), level: "P0" });
    seedTriage(db2, p0Expired, "snoozed", normalizeTimestamp(Date.now() - HOUR_MS));
    seedTriage(db2, p0Future, "snoozed", normalizeTimestamp(Date.now() + DAY_MS));

    const focus = getTodayFocus(db2, { section: "review" });
    const keys = focus.items.map((c) => c.key);
    assert.ok(keys.includes(`email:${p0Expired}`), "expired snooze must surface as effective open");
    assert.ok(keys.includes(`email:${p0RecentUtc}`), "legacy .000Z P0 inside the 7-day window must surface");
    assert.ok(!keys.includes(`email:${p0Future}`), "future snooze must stay hidden");
    assert.ok(!keys.includes(`email:${p0StaleUtc}`), "P0 older than 7 days must stay hidden");
    db2.close();
  });
});

describe("ISS-024 snoozed_until write-boundary validation", () => {
  it("rejects timezone-less, garbage and non-string snoozed_until with 400 and accepts explicit offsets", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const id = seedEmail(db, { subject: "Validate me", date: "2026-08-25T10:00:00+08:00" });
    await withApp(db, async (app) => {
      const cases = [
        ["2026-08-30T10:00:00", "timezone-less ISO"],
        ["2026-08-30 10:00:00", "space format without timezone"],
        ["2026-08-30", "date only"],
        ["not-a-date", "garbage"],
        [12345, "non-string"],
      ];
      for (const [value] of cases) {
        const res = await app.inject({
          method: "PATCH",
          url: `/api/emails/${id}/triage`,
          headers: { "x-zymail-ui": "1", "content-type": "application/json" },
          payload: { state: "snoozed", snoozed_until: value, version: 0 },
        });
        assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(value)}`);
        assert.equal(res.json().code, "INVALID_SNOOZE_UNTIL");
      }
      const untouched = db.prepare("SELECT COUNT(*) AS c FROM email_triage").get();
      assert.equal(untouched.c, 0, "rejected writes must not persist");

      for (const [index, value] of ["2026-08-30T10:00:00+08:00", "2026-08-30T02:00:00Z"].entries()) {
        const res = await app.inject({
          method: "PATCH",
          url: `/api/emails/${id}/triage`,
          headers: { "x-zymail-ui": "1", "content-type": "application/json" },
          payload: { state: "snoozed", snoozed_until: value, version: index },
        });
        assert.equal(res.statusCode, 200, `expected 200 for ${value}`);
        assert.equal(res.json().triage.snoozed_until, value);
      }
    });
  });
});

describe("Strict calendar validation of date-filter values (no V8 rollover)", () => {
  // CST (UTC+8) midnight anchors — the epoch domain the SQL filters compare in.
  const CST_MIDNIGHT = (day) => Date.parse(`${day}T00:00:00+08:00`);

  it("rejects impossible calendar dates instead of rolling them into the next month", () => {
    // "2026-02-31" used to parse as March 3 CST via V8 rollover.
    assert.equal(parseTimestampToEpochMs("2026-02-31"), null);
    assert.equal(cstDayBoundaryMs("2026-02-31", "start"), null);
    assert.equal(cstDayBoundaryMs("2026-02-31", "end"), null);
    assert.equal(parseTimestampToEpochMs("2026-02-31T10:00:00"), null); // naive
    assert.equal(parseTimestampToEpochMs("2026-02-31 10:00:00"), null); // space format
    assert.equal(parseTimestampToEpochMs("2026-02-29"), null); // 2026 is not a leap year
    assert.equal(parseTimestampToEpochMs("2026-04-31"), null); // April has 30 days
    assert.equal(parseTimestampToEpochMs("2026-00-15"), null); // month 0
    assert.equal(parseTimestampToEpochMs("2026-13-01"), null); // month 13
    assert.equal(parseTimestampToEpochMs("2026-09-32"), null); // day 32
    assert.equal(parseTimestampToEpochMs("2026-09-00"), null); // day 0
  });

  it("keeps valid date-only, naive and explicit-offset values parsing to the same epochs", () => {
    assert.equal(parseTimestampToEpochMs("2026-09-12"), CST_MIDNIGHT("2026-09-12"));
    assert.equal(parseTimestampToEpochMs("2028-02-29"), CST_MIDNIGHT("2028-02-29")); // leap year
    assert.equal(parseTimestampToEpochMs("2026-09-12T10:00:00"), Date.parse("2026-09-12T10:00:00+08:00"));
    assert.equal(parseTimestampToEpochMs("2026-09-12 10:00:00"), Date.parse("2026-09-12T10:00:00+08:00"));
    assert.equal(parseTimestampToEpochMs("2026-09-12T10:00:00+08:00"), Date.parse("2026-09-12T10:00:00+08:00"));
    assert.equal(parseTimestampToEpochMs("2026-09-12T10:00:00.000Z"), Date.parse("2026-09-12T10:00:00Z"));
    // explicit-offset full timestamps keep their current behavior (must not throw)
    assert.equal(parseTimestampToEpochMs("2026-02-31T10:00:00+08:00"), Date.parse("2026-02-31T10:00:00+08:00"));
    // day-boundary arithmetic unchanged
    assert.equal(cstDayBoundaryMs("2026-09-12", "start"), CST_MIDNIGHT("2026-09-12"));
    assert.equal(cstDayBoundaryMs("2026-09-12", "end"), CST_MIDNIGHT("2026-09-13"));
    assert.equal(cstDayBoundaryMs("2026-09-12T10:00:00+08:00", "end"), Date.parse("2026-09-12T10:00:00+08:00"));
  });

  it("listEmails throws 400 INVALID_DATE_FILTER for a supplied-but-unparseable bound", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    seedEmail(db, { subject: "In range", date: "2026-08-25T10:00:00+08:00" });
    for (const [key, value] of [
      ["since", "2026-02-31"],
      ["until", "2026-02-31"],
      ["since", "not-a-date"],
      ["until", "2026-13-01"],
    ]) {
      assert.throws(
        () => listEmails(db, { [key]: value }),
        (err) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.code, "INVALID_DATE_FILTER");
          return true;
        },
        `expected INVALID_DATE_FILTER for ${key}=${value}`,
      );
    }
    // Absent / empty values keep skipping the clause cleanly.
    assert.equal(listEmails(db, { since: "", until: "" }).total, 1);
    assert.equal(listEmails(db, { since: undefined, until: null }).total, 1);
    assert.equal(listEmails(db, { since: "2026-08-25", until: "2026-08-25" }).total, 1);
    db.close();
  });

  it("HTTP /api/emails answers 400 for invalid bounds while valid mixed-format filtering is unchanged", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    seedEmail(db, { subject: "ISO +08:00", date: "2026-08-25T10:00:00+08:00" });
    seedEmail(db, { subject: "Legacy .000Z", date: "2026-08-24T16:30:00.000Z" }); // CST 2026-08-25 00:30
    await withApp(db, async (app) => {
      for (const params of ["since=2026-02-31", "until=2026-02-31", "since=garbage&until=2026-08-25"]) {
        const res = await app.inject({ method: "GET", url: `/api/emails?direction=inbound&${params}` });
        assert.equal(res.statusCode, 400, `expected 400 for ${params}`);
      }
      // Valid date-only bound over mixed stored formats: both CST 2026-08-25 emails match.
      const ok = await app.inject({ method: "GET", url: "/api/emails?direction=inbound&since=2026-08-25&until=2026-08-25" });
      assert.equal(ok.statusCode, 200);
      assert.deepEqual(ok.json().results.map((r) => r.subject).sort(), ["ISO +08:00", "Legacy .000Z"]);
      // Empty values are the no-filter path, not an error.
      const empty = await app.inject({ method: "GET", url: "/api/emails?direction=inbound&since=&until=" });
      assert.equal(empty.statusCode, 200);
      assert.equal(empty.json().total, 2);
    });
  });
});
