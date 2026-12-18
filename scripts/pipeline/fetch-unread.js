#!/usr/bin/env node
/**
 * Phase 1: Fetch unread emails — pure API.
 *
 * Flow:
 *   ApiSession.init() → getFolderStats → listMessages → readMessage(each) →
 *   persist to DB → write unread-*.json → mark committed messages read
 *
 * Browser is ONLY used by ApiSession.init() when the session expires
 * (login + 2FA + save cookies). All data operations are pure HTTP.
 *
 * Output: data/unread-*.json
 */
import { ApiSession } from "../../src/auth/api-session.js";
import { getDb, initSchema, closeDb, markEmailsRead } from "../../src/db/index.js";
import { paths } from "../../src/paths.js";
import { parallelLimit, cstDateFromTimestamp, cstDateStr } from "../../src/util.js";
import { downloadAttachmentsForRecords } from "../../src/services/attachment-download.js";
import { downloadImagesForEmail } from "../../src/webui/services/image-proxy.js";
import { persistEmailAndSenderExactlyOnce } from "../../src/services/mail-capture-store.js";
import { priorityRuleStore } from "../../src/services/priority-rule-store.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { buildUnreadFetchRecord } from "./fetch-unread-record.js";

export async function fetchUnread({ session = new ApiSession() } = {}) {
  const isInit = process.argv.includes("--init");
  const shouldDownloadAttachments = process.argv.includes("--download-attachments");
  const outputIdIndex = process.argv.indexOf("--output-id");
  const requestedOutputId = outputIdIndex >= 0 ? process.argv[outputIdIndex + 1] : null;
  if (requestedOutputId && !/^[A-Za-z0-9._-]{1,100}$/.test(requestedOutputId)) throw new Error("Invalid --output-id");
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const outputId = requestedOutputId || ts;
  const batchBase = "batch-" + outputId;

  mkdirSync(paths.downloads, { recursive: true });

  const db = getDb();
  initSchema(db);

  const runRow = db.prepare("INSERT INTO runs (started_at, batch_id, status) VALUES (?, ?, 'running')")
    .run(now.toISOString(), batchBase);

  try {
    console.log("[1/4] Initializing API session...");
    await session.init();

    console.log("[2/4] Checking unread count...");
    const { fids: inboxFids, folders: inboxFolders } = await session.getInboxFids();
    console.log("  Inbox folders: " + inboxFolders.map(f => f.name + "(fid=" + f.id + ")").join(", "));

    // Collect unread count across all inbox sub-folders
    let unreadCount = 0;
    for (const fid of inboxFids) {
      const stats = await session.getFolderStats(fid);
      const folderStats = stats.var?.[String(fid)] || {};
      unreadCount += folderStats.unreadMessageCount || 0;
    }
    console.log("  Total unread: " + unreadCount);

    if (unreadCount === 0) {
      console.log("  No unread emails.");
      // Write empty JSON so run-all.js can detect API mode and skip extract-attachments
      const emptyPath = resolve(paths.data, "unread-" + outputId + ".json");
      writeFileSync(emptyPath, "[]", "utf-8");
      db.prepare("UPDATE runs SET finished_at = ?, status = 'no_unread', input_count = 0 WHERE id = ?")
        .run(new Date().toISOString(), runRow.lastInsertRowid);
      closeDb();
      return;
    }

    // List messages from ALL inbox sub-folders, filter unread client-side
    let allMessages = [];
    const seenIds = new Set();
    await session.scanInboxPages({ fids: inboxFids, pageSize: 50, maxPages: 20 }, async (msgs) => {
      for (const m of msgs) {
        if (m.flags && !m.flags.read && !seenIds.has(m.id)) {
          allMessages.push(m);
          seenIds.add(m.id);
        }
      }
    });
    console.log("  Found " + allMessages.length + " unread across " + inboxFids.length + " inbox folder(s)");

    // Filter by time window: only keep emails from the last 7 days (skip in INIT mode)
    if (!isInit) {
      const cutoffDate = cstDateStr(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const beforeFilter = allMessages.length;
      const recentUnread = allMessages.filter(m => {
        if (!m.receivedDate) return true; // no date = keep (safety)
        const cstDate = cstDateFromTimestamp(m.receivedDate.replace(" ", "T") + "+08:00");
        return cstDate >= cutoffDate;
      });
      if (recentUnread.length < beforeFilter) {
        console.log("  Time-window filter: " + beforeFilter + " → " + recentUnread.length + " (cutoff: " + cutoffDate + ")");
      }
      allMessages = recentUnread;
    }

    if (allMessages.length === 0) {
      console.log("  No unread found (badge may be stale).");
      const emptyPath = resolve(paths.data, "unread-" + outputId + ".json");
      writeFileSync(emptyPath, "[]", "utf-8");
      db.prepare("UPDATE runs SET finished_at = ?, status = 'no_unread', input_count = 0 WHERE id = ?")
        .run(new Date().toISOString(), runRow.lastInsertRowid);
      closeDb();
      return;
    }

    // readMessage for each (concurrency=3)
    console.log("[3/4] Fetching full content (" + allMessages.length + " emails)...");
    const readResults = await parallelLimit(
      allMessages.map(m => () =>
        session.readMessage(m.id)
          .then(r => ({ ok: true, data: r, id: m.id }))
          .catch(e => ({ ok: false, error: e.message, id: m.id }))
      ),
      3
    );

    const succeeded = readResults.filter(r => r.ok);
    const failed = readResults.filter(r => !r.ok);
    if (failed.length > 0) {
      console.log("  " + failed.length + " failed (skipping):");
      for (const f of failed.slice(0, 5)) console.log("    - " + f.id.slice(0, 30) + ": " + f.error);
    }
    console.log("  OK: " + succeeded.length + "/" + allMessages.length);

    // Persist to DB
    const priorityRules = priorityRuleStore.load({ materialize: false, strict: false, fresh: true }).rules;
    const records = succeeded.map(({ data: msg }) => buildUnreadFetchRecord(msg, {
      batchId: batchBase,
      priorityRules,
    }));
    // Persist each record in its own transaction. A single malformed row
    // (e.g. SQLITE_BUSY from a concurrent patrol at 08:00) must not roll back
    // the entire batch and abort the pipeline — healthy rows persist, bad
    // ones are warned about and skipped.
    let skippedRows = 0;
    for (const r of records) {
      try {
        const result = persistEmailAndSenderExactlyOnce(db, {
          record: r.emailRecord,
          messageId: r.emailRecord.message_id,
          direction: "inbound",
          classification: r.classification,
          attachments: r.attachmentMetadata,
        });
        r.emailRowId = result.emailId;
      } catch (e) {
        skippedRows++;
        console.warn("  Warning: skipped record " + r.emailRecord.message_id + ": " + e.message);
      }
    }
    if (skippedRows > 0) console.warn("  " + skippedRows + " record(s) failed and were skipped; the rest were persisted.");
    const committedRecords = records.filter((record) => record.emailRowId);

    if (shouldDownloadAttachments) {
      const downloads = await downloadAttachmentsForRecords({
        db,
        session,
        records: committedRecords.map(r => ({
          emailId: r.emailRowId,
          messageId: r.emailRecord.message_id,
          apiMid: r.email.api_mid,
          attachments: r.attachmentMetadata,
        })),
      });
      console.log(`  Attachment downloads: ${downloads.downloaded} downloaded, ${downloads.skipped} cached, ${downloads.failed} failed`);
      for (const failure of downloads.errors.slice(0, 5)) {
        console.warn(`  Warning: attachment download failed for ${failure.filename}: ${failure.error}`);
      }
    }

    // Cache inline/CID/Coremail images after the email and attachment metadata
    // are committed. Image failures are isolated so an otherwise valid mail
    // capture is never lost because Coremail served a malformed image header.
    let cachedImageCount = 0;
    for (const r of committedRecords) {
      try {
        cachedImageCount += await downloadImagesForEmail(db, r.emailRowId, session);
      } catch (e) {
        console.log("  Warning: inline image cache failed for " + r.emailRecord.message_id + ": " + e.message);
      }
    }
    if (cachedImageCount > 0) console.log("  Cached " + cachedImageCount + " inline image(s).");

    // Classify and update sender priority counts + run stats
    let p0c = 0, p1c = 0, p2c = 0;
    for (const r of records) {
      const level = r.level;
      if (level === "P0") p0c++; else if (level === "P1") p1c++; else p2c++;
    }

    // Collect all emails for JSON output
    const allEmails = records.map(r => r.email);

    // Write JSON BEFORE marking as read to prevent data loss
    // (if write fails, emails stay unread and will be retried)
    const outPath = resolve(paths.data, "unread-" + outputId + ".json");
    writeFileSync(outPath, JSON.stringify(allEmails, null, 2), "utf-8");

    // Keep uncommitted mail unread on the server so the next fetch can retry it.
    const markedReadIds = [];
    for (let i = 0; i < committedRecords.length; i += 50) {
      const batch = committedRecords.slice(i, i + 50);
      try {
        await session.updateMessageInfos(batch.map((r) => r.email.api_mid), { read: true });
        markedReadIds.push(...batch.map((r) => r.emailRecord.message_id));
      } catch (e) {
        // Best-effort: JSON is already persisted, so a failed batch isn't data
        // loss. Those rows keep is_read=0 in DB; patrol later re-captures them.
        // prepareUpsertEmail's is_read is now MONOTONIC (ratchet), so a later
        // patrol/fetch re-capture can only HOLD or RAISE is_read — a concurrent
        // pre-mark snapshot can no longer flip a markEmailsRead-mirrored 1 back
        // to 0. Residual drift is reconciled by sync-read-state.
        console.log("  Warning: mark-read batch failed: " + e.message);
      }
    }

    // Mirror the server-side mark-read into DB (second is_read write path, kept
    // in markEmailsRead so all is_read writes live in src/db). Without this, DB
    // stays at the pre-mark is_read=0 snapshot even though the server sees read.
    if (markedReadIds.length > 0) {
      const mirrored = markEmailsRead(db, markedReadIds);
      console.log("  Mirrored is_read=1 for " + mirrored + " email(s).");
    }

    console.log("[4/4] Done. " + allEmails.length + " emails -> " + outPath);

    db.prepare("UPDATE runs SET finished_at = ?, status = 'done', input_count = ?, p0_count = ?, p1_count = ?, p2_count = ? WHERE id = ?")
      .run(new Date().toISOString(), allEmails.length, p0c, p1c, p2c, runRow.lastInsertRowid);
  } catch (e) {
    db.prepare("UPDATE runs SET finished_at = ?, status = 'error', error = ? WHERE id = ?")
      .run(new Date().toISOString(), e.message.slice(0, 500), runRow.lastInsertRowid);
    throw e;
  } finally {
    closeDb();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fetchUnread().catch(e => { console.error("Fatal:", e); process.exitCode = 1; });
}
