#!/usr/bin/env node
/**
 * Backfill already-read emails — pure API.
 *
 * Browser is ONLY used by ApiSession.init() for session refresh.
 * All data operations are pure HTTP.
 *
 * Modes:
 *   --auto         Detect date gaps from DB, backfill missing weekdays
 *   --days N       Backfill last N days
 *   --since/until  Explicit range
 *   --backfill-to  Fill to_list/cc_list/html_body for existing records where NULL
 *   --dry-run      Report counts without persisting
 *
 * Usage:
 *   node backfill-read.js --auto
 *   node backfill-read.js --days 3
 *   node backfill-read.js --backfill-to
 *   node backfill-read.js --days 1 --dry-run
 */
import { ApiSession, NEXT_FOLDER } from "../../src/auth/api-session.js";
import { getDb, initSchema, closeDb, buildEmailRecord } from "../../src/db/index.js";
import { classifyEmailDecision, syntheticId } from "../../src/constants.js";
import { paths } from "../../src/paths.js";
import { parallelLimit, getCstDate, cstDateStr } from "../../src/util.js";
import { persistEmailAndSenderExactlyOnce } from "../../src/services/mail-capture-store.js";
import { priorityRuleStore } from "../../src/services/priority-rule-store.js";
import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "../../src/services/maintenance-lock.js";
import { resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";

const DATA_DIR = paths.data;
const STATE_FILE = paths.backfillState;
const MAX_PAGES = 5;

function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf-8")); }
  catch { return { last_backfill: null, gaps_filled: [] }; }
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
}

function detectGaps(db, lookbackDays = 14) {
  const gaps = [];
  const now = new Date();
  for (let i = 1; i <= lookbackDays; i++) {
    const ts = now.getTime() - i * 86400000;
    const dateStr = cstDateStr(ts);
    const d = getCstDate(ts);
    const day = d.getUTCDay();
    if (day === 0 || day === 6) continue;
    const count = db.prepare(
      "SELECT COUNT(*) as c FROM emails WHERE date >= ? AND date < ?"
    ).get(dateStr, dateStr + "T23:59:59").c;
    if (count === 0) gaps.push(dateStr);
  }
  return gaps;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { dryRun: false, auto: false, days: null, since: null, until: null, backfillTo: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run") opts.dryRun = true;
    else if (args[i] === "--auto") opts.auto = true;
    else if (args[i] === "--backfill-to") opts.backfillTo = true;
    else if (args[i] === "--days" && args[i + 1]) { opts.days = parseInt(args[++i]); }
    else if (args[i] === "--since" && args[i + 1]) { opts.since = args[++i]; }
    else if (args[i] === "--until" && args[i + 1]) { opts.until = args[++i]; }
  }
  if (opts.backfillTo) return opts;
  if (opts.auto) return opts;
  if (opts.days) {
    opts.until = cstDateStr();
    opts.since = cstDateStr(Date.now() - opts.days * 86400000);
  }
  if (!opts.since || !opts.until) {
    console.error("Usage: backfill-read.js --auto | --days N | --since YYYY-MM-DD --until YYYY-MM-DD [--dry-run] | --backfill-to");
    process.exit(1);
  }
  return opts;
}

// ── Main backfill flow ───────────────────────────────────────

async function doBackfill(session, db, opts, state) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const batchId = "backfill-" + ts;

  let gapDates = [];
  if (opts.auto) {
    gapDates = detectGaps(db);
    if (gapDates.length === 0) {
      console.log("  No date gaps detected. All weekdays covered.");
      return 0;
    }
    const prevFilled = new Set(state.gaps_filled || []);
    const newGaps = gapDates.filter(d => !prevFilled.has(d));
    if (newGaps.length === 0) {
      console.log("  All detected gaps already backfilled.");
      return 0;
    }
    gapDates = newGaps;
    opts.since = gapDates[gapDates.length - 1];
    opts.until = gapDates[0];
    console.log("  Auto: " + gapDates.length + " gap(s): " + gapDates.join(", "));
  }
  console.log("  Range: " + opts.since + " ~ " + opts.until + (opts.dryRun ? " (DRY RUN)" : ""));

  // Only load message_ids that could overlap with the backfill range
  const sinceTs = opts.since + "T00:00:00";
  const untilTs = opts.until + "T23:59:59";
  const existingIds = new Set(
    db.prepare("SELECT message_id FROM emails WHERE message_id IS NOT NULL AND date >= ? AND date <= ?").all(sinceTs, untilTs).map(r => r.message_id)
  );
  console.log("  DB has " + existingIds.size + " existing message_ids");

  // List messages from API across ALL inbox sub-folders, filter by date range
  console.log("[2/3] Listing messages from API...");
  const { fids: inboxFids, folders: inboxFolders } = await session.getInboxFids();
  console.log("  Inbox folders: " + inboxFolders.map(f => f.name + "(fid=" + f.id + ")").join(", "));

  const allApiEmails = [];
  const seenIds = new Set();
  await session.scanInboxPages({ fids: inboxFids, pageSize: 100, maxPages: MAX_PAGES }, async (msgs) => {
    for (const m of msgs) {
      const dateStr = (m.receivedDate || "").slice(0, 10);
      if (dateStr >= opts.since && dateStr <= opts.until && !seenIds.has(m.id)) {
        allApiEmails.push(m);
        seenIds.add(m.id);
      }
    }
    // Oldest before range → remaining (older) pages of THIS folder are all out
    // of range, but peer folders may still hold in-range messages: advance to
    // the next fid rather than halting the whole scan (ISS-010 regression).
    if (msgs.length > 0) {
      const oldest = msgs[msgs.length - 1];
      const oldestDate = (oldest?.receivedDate || "").slice(0, 10);
      if (oldestDate < opts.since) return NEXT_FOLDER;
    }
  });

  console.log("  API returned " + allApiEmails.length + " emails in range across " + inboxFids.length + " folder(s)");

  // Filter out already-known emails
  const newEmails = allApiEmails.filter(e => {
    const mid = e.hmid || ("synthetic-" + e.id);
    return !existingIds.has(mid);
  });
  console.log("  After dedup: " + newEmails.length + " new emails");

  if (opts.dryRun) {
    console.log("\n  [DRY RUN] Would process " + newEmails.length + " emails");
    return newEmails.length;
  }

  if (newEmails.length === 0) {
    console.log("  No new emails to backfill.");
    return 0;
  }

  // readMessage for each
  console.log("[3/3] Fetching full content for " + newEmails.length + " emails...");
  const readResults = await parallelLimit(
    newEmails.map(e => () =>
      session.readMessage(e.id)
        .then(r => ({ ok: true, data: r }))
        .catch(err => ({ ok: false, error: err.message, id: e.id }))
    ),
    3
  );

  const succeeded = readResults.filter(r => r.ok);
  const failed = readResults.filter(r => !r.ok);
  if (failed.length > 0) {
    console.log("  " + failed.length + " failed");
  }

  // Persist to DB
  const priorityRules = priorityRuleStore.load({ materialize: false, strict: false, fresh: true }).rules;
  for (const { data: msg } of succeeded) {
    // Synthetic-id fallback (parity with fetch-unread/fetch-sent): readMessage
    // returns messageId=null when Coremail omits hmid, and SQLite UNIQUE
    // allows multiple NULLs — without a fallback those rows evade ON CONFLICT
    // dedup and accumulate as duplicates across backfill runs.
    const messageId = msg.messageId || syntheticId(msg.subject, msg.from, msg.date);
    // Ensure api_mid is set even when hmid is missing, so synthetic rows stay
    // reconcilable by sync-read-state (which matches on api_mid). msg.mid is
    // the Coremail UID passed to readMessage; on edge paths where it comes
    // back empty, fall back to the synthesized message_id so the row always
    // has a non-empty api_mid to reconcile against.
    if (!msg.mid) msg.mid = messageId;
    const classification = classifyEmailDecision(msg, { priorityRules });
    try {
      persistEmailAndSenderExactlyOnce(db, {
        record: buildEmailRecord(msg, {
          message_id: messageId,
          source: "backfill",
          direction: "inbound",
          batchId: batchId,
        }),
        messageId,
        direction: "inbound",
        classification,
        attachments: msg.attachments,
      });
    } catch (e) { console.warn("[db] capture failed:", e.message); }
  }

  // Update state for auto mode
  if (gapDates.length > 0) {
    const filled = new Set([...(state.gaps_filled || []), ...gapDates]);
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    state.gaps_filled = [...filled].filter(d => d >= cutoff);
    state.last_backfill = new Date().toISOString();
    saveState(state);
  }

  console.log("\n  Inserted: " + succeeded.length + ", Skipped: " + (newEmails.length - succeeded.length) + ", Failed: " + failed.length);
  return succeeded.length;
}

// ── Backfill-to mode: fill to_list/cc_list/html_body for existing records ──

async function doBackfillTo(session, db) {
  console.log("=== Backfill To/Cc/HtmlBody ===\n");

  const BATCH_SIZE = 100;
  let totalUpdated = 0;

  // Discover inbox folders once (not per batch)
  const { fids: backfillToFids } = await session.getInboxFids();

  while (true) {
    const rows = db.prepare(
      "SELECT id, message_id, subject FROM emails WHERE to_list IS NULL LIMIT ?"
    ).all(BATCH_SIZE);

    if (rows.length === 0) {
      console.log("  No more records with NULL to_list. Done.");
      break;
    }
    console.log("  Processing batch of " + rows.length + " emails...");

    // Need mid (not message_id) for readMessage. Try to extract from message_id pattern
    // or search by subject. The listMessages API returns entries with both .id and .hmid.
    // We'll list messages from ALL inbox sub-folders and match by hmid.
    const midMap = new Map(); // hmid -> id (Coremail mid)
    const neededIds = new Set(rows.map(r => r.message_id));

    await session.scanInboxPages({ fids: backfillToFids, pageSize: 100, maxPages: 10 }, async (msgs) => {
      for (const m of msgs) {
        if (m.hmid && neededIds.has(m.hmid)) midMap.set(m.hmid, m.id);
      }
      if (midMap.size >= rows.length) return true; // found all needed, halt
    });

    // readMessage for matched ones
    const matched = rows.filter(r => midMap.has(r.message_id));
    console.log("  Matched " + matched.length + "/" + rows.length + " via API");

    if (matched.length === 0) {
      console.log("  No matches found in API results. Remaining records may be too old.");
      break;
    }

    const readResults = await parallelLimit(
      matched.map(r => () =>
        session.readMessage(midMap.get(r.message_id))
          .then(msg => ({ ok: true, data: msg, rowId: r.id }))
          .catch(e => ({ ok: false, error: e.message }))
      ),
      3
    );

    const updateStmt = db.prepare(`
      UPDATE emails SET to_list = ?, cc_list = ?, html_body = ?
      WHERE id = ? AND to_list IS NULL
    `);

    const locked = isPersistentDatabase(db);
    if (locked) acquireMaintenanceLock({ label: "backfill email fields" });
    try {
      db.transaction(() => {
        for (const r of readResults) {
          if (!r.ok) continue;
          try {
            updateStmt.run(
              JSON.stringify(r.data.to),
              JSON.stringify(r.data.cc),
              r.data.htmlBody,
              r.rowId,
            );
            totalUpdated++;
          } catch (e) { console.warn("[db] update to_list failed:", e.message); }
        }
      })();
    } finally {
      if (locked) releaseMaintenanceLock();
    }

    console.log("  Updated " + totalUpdated + " records so far");

    // If fewer than BATCH_SIZE matched, remaining ones are probably too old to find
    if (matched.length < BATCH_SIZE) {
      console.log("  Partial match — remaining records likely too old for API listing.");
      break;
    }
  }

  console.log("\n  Total updated: " + totalUpdated);
}

// ── Main ─────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs();
  const state = loadState();

  console.log("=== Backfill Read Emails ===\n");

  console.log("[1/3] Initializing API session...");
  const session = new ApiSession();
  await session.init();

  const db = getDb();
  initSchema(db);

  try {
    if (opts.backfillTo) {
      await doBackfillTo(session, db);
    } else {
      const count = await doBackfill(session, db, opts, state);
      console.log("\nDone. Processed " + count + " emails.");
    }
  } finally {
    closeDb();
  }
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
