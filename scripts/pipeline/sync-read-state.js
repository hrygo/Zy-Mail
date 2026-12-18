#!/usr/bin/env node
/**
 * sync-read-state.js — one-shot / on-demand reconciliation of emails.is_read.
 *
 * DB's is_read drifted from the server (ISS-010): 527 inbound emails marked
 * is_read=0 while the server's inbox unread count is 0. Root causes (now fixed
 * at the write side) left stale rows behind — this script reconciles them.
 *
 * Strategy: listMessages already returns flags.read per message, so we scan
 * the inbox (and sub-folders) via the existing API and mirror the server's read
 * flag back into DB. No new API surface needed.
 *
 * Reconciliation classes:
 *   - verified read: matched in inbox AND server flags.read=true → is_read=1.
 *   - inferred read: matched nowhere in inbox (user read+deleted/archived/moved
 *     it out) → is_read=1, BUT only when the inbox reports zero unread via
 *     getFolderStats. If unread > 0, "not found" might mean "beyond the page
 *     cap" rather than "handled" — flipping those to read would silently lose
 *     real unread mail, exactly the ISS-010 failure mode. --force-infer overrides.
 *   - legit unread: matched in inbox AND server flags.read=false → kept is_read=0.
 *
 * Usage:
 *   node scripts/pipeline/sync-read-state.js              # reconcile all is_read=0
 *   node scripts/pipeline/sync-read-state.js --days 30    # limit to recent N days
 *   node scripts/pipeline/sync-read-state.js --dry-run    # report only, no writes
 *   node scripts/pipeline/sync-read-state.js --force-infer # treat not-found as read even if inbox unread > 0
 */
import { ApiSession } from "../../src/auth/api-session.js";
import { getDb, initSchema, closeDb, markEmailsReadWithRetry } from "../../src/db/index.js";
import { cstDateStr, cstDateFromTimestamp } from "../../src/util.js";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const forceInfer = process.argv.includes("--force-infer");
  const daysIdx = process.argv.indexOf("--days");
  const daysRaw = daysIdx >= 0 ? process.argv[daysIdx + 1] : undefined;
  // Parse --days strictly: a missing/non-numeric value is an error, not a
  // silent fall-through to full-scan (otherwise `--days` with no number would
  // touch the entire DB with no console hint that the flag was ignored).
  let days = null;
  if (daysIdx >= 0) {
    const parsed = parseInt(daysRaw, 10);
    if (daysRaw === undefined || Number.isNaN(parsed)) {
      console.error("--days requires a numeric value, e.g. --days 30");
      process.exit(1);
    }
    days = parsed;
  }

  const db = getDb();
  initSchema(db);

  try {
    // 1. Collect DB rows that claim unread. Date filtering is done in JS (not
    //    via SQL `date >= ?`): the `date` column mixes UTC .000Z and CST +08:00
    //    formats, so SQL string comparison misses CST-early-morning .000Z rows.
    //    See AGENTS.md "已知陷阱 → DB 时间戳格式混用".
    const allStale = db.prepare("SELECT message_id, api_mid, date FROM emails WHERE direction='inbound' AND is_read=0 AND COALESCE(local_read_override, 0)=0").all();
    let staleRows = allStale;
    if (days !== null) {
      const cutoff = cstDateStr(Date.now() - days * 24 * 60 * 60 * 1000);
      // Legacy rows with NULL/empty date are INCLUDED even under --days: they
      // can't be date-filtered, and excluding them (as cstDateFromTimestamp→''
      // would) leaves them stale forever if the operator only runs scoped sweeps.
      staleRows = allStale.filter(r => {
        if (!r.date) return true;
        const d = cstDateFromTimestamp(r.date);
        return d && d >= cutoff;
      });
    }
    console.log("[1/3] DB claims " + allStale.length + " unread inbound email(s)" +
      (days !== null ? " — filtering to last " + days + " days → " + staleRows.length : "") +
      (dryRun ? " [dry-run]" : ""));

    if (staleRows.length === 0) {
      console.log("  Nothing to reconcile.");
      return;
    }

    // Build matchers. api_mid is preferred (server UID); message_id (hmid) is
    // the fallback for historical fetch rows that never recorded api_mid.
    // api_mid has no UNIQUE constraint, so two DB rows CAN share one (a real
    // message_id + a synthetic one for the same physical mail). When that
    // happens, prefer the non-synthetic message_id in the map — the synthetic
    // twin is still reachable via the hmid branch below.
    const byApiMid = new Map();        // api_mid → message_id
    const staleMessageIds = new Set(); // every is_read=0 message_id
    let noApiMid = 0;
    for (const r of staleRows) {
      staleMessageIds.add(r.message_id);
      if (r.api_mid) {
        const key = String(r.api_mid);
        const existing = byApiMid.get(key);
        const existingIsSynthetic = typeof existing === "string" && existing.startsWith("synthetic");
        const candidateIsSynthetic = typeof r.message_id === "string" && r.message_id.startsWith("synthetic");
        if (existing === undefined || (existingIsSynthetic && !candidateIsSynthetic)) {
          byApiMid.set(key, r.message_id);
        }
      } else noApiMid++;
    }
    console.log("  Stale rows: " + staleMessageIds.size + " | with api_mid: " + byApiMid.size +
      " | message_id-only fallback: " + noApiMid);

    // 2. Scan inbox sub-folders via listMessages, collect server read state.
    console.log("[2/3] Scanning server inbox for current read state...");
    const session = new ApiSession();
    await session.init();
    const { fids, folders } = await session.getInboxFids();
    console.log("  Inbox folders: " + folders.map(f => f.name + "(fid=" + f.id + ")").join(", "));

    // message_id → server read flag. A single server message may correspond to
    // MORE than one stale DB row (a real-message_id capture + a synthetic one
    // sharing the same api_mid): record EVERY match, not just the first, so a
    // shadowed twin isn't pushed into inferredCandidates and false-inferred.
    const serverRead = new Map();
    let remainingCount = staleMessageIds.size;
    // maxPages × pageSize caps how deep each folder is scanned. 80 × 50 = 4000
    // msgs/folder; rows beyond that can't be verified and become inferred
    // candidates — the statsOk guard below prevents false-inferring them.
    const MAX_PAGES = 80;
    const PAGE_SIZE = 50;
    let pageCalls = 0;
    await session.scanInboxPages({ fids, pageSize: PAGE_SIZE, maxPages: MAX_PAGES }, async (msgs) => {
      pageCalls++;
      for (const m of msgs) {
        const matched = new Set();
        if (m.id != null && byApiMid.has(String(m.id))) matched.add(byApiMid.get(String(m.id)));
        if (m.hmid && staleMessageIds.has(m.hmid)) matched.add(m.hmid);
        for (const msgId of matched) {
          if (!serverRead.has(msgId)) {
            serverRead.set(msgId, !!m.flags?.read);
            remainingCount--;
          }
        }
      }
      if (remainingCount <= 0) return true; // all stale rows matched, halt all folders
    });

    const matchedIds = [...serverRead.keys()];
    const verifiedRead = matchedIds.filter(id => serverRead.get(id));           // server says read
    const stillUnread = matchedIds.filter(id => !serverRead.get(id));           // server says unread
    const inferredCandidates = [...staleMessageIds].filter(id => !serverRead.has(id));

    // Safety guard: only infer "read" when the inbox truly has no unread AND we
    // successfully read the unread counts. If every getFolderStats call failed
    // (session blip mid-loop), inboxUnread stays 0 but the guard is unsound —
    // never infer without --force-infer, otherwise not-found rows (which might
    // simply be beyond the page cap) get silently flipped to read. This is the
    // exact ISS-010 data-loss mode the guard exists to prevent.
    let inboxUnread = 0;
    let statsOk = 0;
    if (inferredCandidates.length > 0 && !forceInfer) {
      for (const fid of fids) {
        try {
          const stats = await session.getFolderStats(fid);
          const fs = stats.var?.[String(fid)] || {};
          inboxUnread += fs.unreadMessageCount || 0;
          statsOk++;
        } catch (e) {
          console.log("  ⚠ getFolderStats failed for fid=" + fid + ": " + e.message);
        }
      }
    }
    const capHit = remainingCount > 0 && inferredCandidates.length > 0;
    const inferAllowed = forceInfer || (statsOk > 0 && inboxUnread === 0);
    const inferredRead = inferAllowed ? inferredCandidates : [];

    console.log("  Scanned " + matchedIds.length + "/" + staleMessageIds.size + " stale rows:");
    console.log("    verified read (server-confirmed): " + verifiedRead.length);
    console.log("    inferred read (no longer in inbox → handled): " + inferredRead.length);
    if (inferredCandidates.length > inferredRead.length) {
      const reason = statsOk === 0
        ? "stats unavailable (all getFolderStats failed)"
        : "inbox reports " + inboxUnread + " unread";
      console.log("    ⚠ " + (inferredCandidates.length - inferredRead.length) +
        " row(s) not found in inbox left untouched: " + reason +
        " — pass --force-infer to treat them as read anyway");
    }
    if (capHit) {
      console.log("    ⚠ page cap may have been reached (" + MAX_PAGES + " pages × " + PAGE_SIZE +
        "/folder, " + pageCalls + " call(s)): " + remainingCount + " stale row(s) unscanned and thus unverifiable");
    }
    console.log("    legit unread (still in inbox, unread): " + stillUnread.length);

    // 3. Write back. verifiedRead + inferredRead → is_read=1.
    const toFix = [...verifiedRead, ...inferredRead];
    console.log("[3/3] Mirroring into DB (" + toFix.length + " to fix)...");
    if (toFix.length === 0) {
      console.log("  Nothing to update.");
      return;
    }
    if (dryRun) {
      console.log("  [dry-run] Would set is_read=1 for " + toFix.length + " email(s)" +
        " (" + verifiedRead.length + " verified, " + inferredRead.length + " inferred).");
      return;
    }

    // Reuse the shared markEmailsReadWithRetry helper (chunked IN(...), idempotent
    // WHERE is_read=0, SQLITE_BUSY-safe) instead of re-implementing it inline.
    const updated = markEmailsReadWithRetry(db, toFix);
    console.log("  Updated " + updated + " row(s) to is_read=1" +
      " (" + verifiedRead.length + " verified, " + inferredRead.length + " inferred).");

    const after = db.prepare("SELECT COUNT(*) c FROM emails WHERE direction='inbound' AND is_read=0 AND COALESCE(local_read_override, 0)=0").get().c;
    console.log("  DB now reports " + after + " unread inbound.");
  } finally {
    closeDb();
  }
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
