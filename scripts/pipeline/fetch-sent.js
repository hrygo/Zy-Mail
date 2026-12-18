#!/usr/bin/env node
/**
 * Fetch sent emails — pure API.
 *
 * Flow:
 *   ApiSession.init() → listMessages(fid=3) → readMessage(each) →
 *   persist to DB (direction='outbound') → write sent-*.json
 *
 * Options:
 *   --days N     Fetch sent emails from last N days (default: 7)
 *   --all        Fetch all sent emails (no date limit)
 *   --dry-run    Show what would be fetched without writing
 *
 * Records are persisted with source='sent', direction='outbound'.
 * Existing inbound emails with the same message_id will NOT have their direction overwritten.
 *
 * Output: data/sent-*.json
 */
import { ApiSession, NEXT_FOLDER } from "../../src/auth/api-session.js";
import { getDb, initSchema, closeDb, buildEmailRecord } from "../../src/db/index.js";
import { downloadPendingAttachments } from "../../src/services/attachment-download.js";
import { persistEmailAndSenderExactlyOnce } from "../../src/services/mail-capture-store.js";
import { syntheticId } from "../../src/constants.js";
import { paths } from "../../src/paths.js";
import { parallelLimit } from "../../src/util.js";
import { resolve } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

const FID_SENT = 3;
const DATA_DIR = paths.data;

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { days: 7, all: false, dryRun: false, downloadAttachments: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--days" && args[i + 1]) { const n = parseInt(args[++i], 10); if (!isNaN(n) && n > 0) opts.days = n; }
    else if (args[i] === "--all") { opts.all = true; }
    else if (args[i] === "--dry-run") { opts.dryRun = true; }
    else if (args[i] === "--download-attachments") { opts.downloadAttachments = true; }
  }
  return opts;
}

async function downloadSentAttachments(db, session, since) {
  const downloads = await downloadPendingAttachments({
    db,
    session,
    direction: "outbound",
    since,
  });
  console.log(`  Attachment downloads: ${downloads.downloaded} downloaded, ${downloads.skipped} cached, ${downloads.failed} failed`);
  for (const failure of downloads.errors.slice(0, 5)) {
    console.warn(`  Warning: attachment download failed for ${failure.filename}: ${failure.error}`);
  }
  return downloads;
}

async function main() {
  const opts = parseArgs();
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const batchBase = "sent-" + ts;

  mkdirSync(paths.downloads, { recursive: true });

  const db = getDb();
  initSchema(db);

  const runRow = db.prepare("INSERT INTO runs (started_at, batch_id, status) VALUES (?, ?, 'running')")
    .run(now.toISOString(), batchBase);

  try {
    console.log("[1/4] Initializing API session...");
    const session = new ApiSession();
    await session.init();

    // Check sent folder stats
    console.log("[2/4] Checking sent folder...");
    const stats = await session.getFolderStats(FID_SENT);
    const sentStats = stats.var?.[String(FID_SENT)] || {};
    const totalCount = sentStats.messageCount || 0;
    console.log("  Sent folder total: " + totalCount);

    if (totalCount === 0) {
      console.log("  No sent emails.");
      db.prepare("UPDATE runs SET finished_at = ?, status = 'no_sent', input_count = 0 WHERE id = ?")
        .run(new Date().toISOString(), runRow.lastInsertRowid);
      closeDb();
      return;
    }

    // Compute date window
    const sinceDate = opts.all ? null : new Date(Date.now() - opts.days * 24 * 60 * 60 * 1000);
    const sinceStr = sinceDate ? sinceDate.toISOString().slice(0, 10) : null;
    if (sinceStr) {
      console.log("  Filtering sent emails since " + sinceStr + " (" + opts.days + " days)");
    } else {
      console.log("  Fetching ALL sent emails (--all mode)");
    }

    // List sent messages, filter by date client-side
    const allMessages = [];
    let pages = 0;
    await session.scanInboxPages({ fids: [FID_SENT], pageSize: 50, maxPages: 30 }, async (msgs) => {
      pages++;
      for (const m of msgs) {
        const dateStr = (m.receivedDate || m.sentDate || "").slice(0, 10);
        if (!sinceStr || dateStr >= sinceStr) allMessages.push(m);
      }
      // Oldest-before-window → remaining (older) pages are all out of range.
      // FID_SENT is single-fid today so NEXT_FOLDER == halt; using NEXT_FOLDER
      // keeps the per-folder semantic correct if sent ever gains sub-folders.
      if (sinceStr && msgs.length > 0) {
        const oldest = msgs[msgs.length - 1];
        const oldestDate = (oldest?.receivedDate || oldest?.sentDate || "").slice(0, 10);
        if (oldestDate < sinceStr) return NEXT_FOLDER;
      }
    });
    console.log("  Found " + allMessages.length + " sent emails across " + pages + " page(s)");

    if (allMessages.length === 0) {
      console.log("  No sent emails in range.");
      db.prepare("UPDATE runs SET finished_at = ?, status = 'no_sent', input_count = 0 WHERE id = ?")
        .run(new Date().toISOString(), runRow.lastInsertRowid);
      closeDb();
      return;
    }

    // Dedup against DB — skip emails we already have
    const existingMids = new Set(
      db.prepare("SELECT message_id FROM emails WHERE direction = 'outbound'").all()
        .map(r => r.message_id)
    );
    const newMessages = allMessages.filter(m => {
      const mid = m.hmid || ("synthetic-" + m.id);
      return !existingMids.has(mid);
    });
    console.log("  After dedup: " + newMessages.length + " new sent emails");

    if (newMessages.length === 0) {
      console.log("  All sent emails already in DB.");
      if (opts.downloadAttachments) await downloadSentAttachments(db, session, sinceStr);
      db.prepare("UPDATE runs SET finished_at = ?, status = 'done', input_count = 0 WHERE id = ?")
        .run(new Date().toISOString(), runRow.lastInsertRowid);
      closeDb();
      return;
    }

    if (opts.dryRun) {
      console.log("\n  [DRY RUN] Would fetch " + newMessages.length + " sent emails:");
      for (const m of newMessages.slice(0, 10)) {
        console.log("    - " + (m.subject || "(no subject)").slice(0, 60) + " (" + m.sentDate + ")");
      }
      if (newMessages.length > 10) console.log("    ... and " + (newMessages.length - 10) + " more");
      db.prepare("UPDATE runs SET finished_at = ?, status = 'dry_run', input_count = ? WHERE id = ?")
        .run(new Date().toISOString(), newMessages.length, runRow.lastInsertRowid);
      closeDb();
      return;
    }

    // readMessage for each (concurrency=3)
    console.log("[3/4] Fetching full content (" + newMessages.length + " emails)...");
    const readResults = await parallelLimit(
      newMessages.map(m => () =>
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
    console.log("  OK: " + succeeded.length + "/" + newMessages.length);

    const records = succeeded.map(({ data: msg }) => {
      const toStr = msg.to.join(", ");
      const ccStr = msg.cc.join(", ");
      const messageId = msg.messageId || syntheticId(msg.subject, msg.from, msg.date);

      return {
        email: {
          message_id: messageId,
          api_mid: msg.mid,
          subject: msg.subject,
          from: msg.from,
          to: toStr,
          cc: ccStr,
          date: msg.date,
          text: msg.textBody,
          attachments: msg.attachments.map(a => ({
            remoteId: a.id, filename: a.filename, mimeType: a.contentType, size: a.contentLength,
          })),
          html_body: msg.htmlBody,
          to_list: msg.to,
          cc_list: msg.cc,
          _api_source: "readMessage",
          attachment_ids: msg.attachments.map(a => a.id),
          in_reply_to: msg.inReplyTo,
          references_hdr: msg.references,
          thread_id: msg.threadId,
          direction: "outbound",
        },
        emailRecord: buildEmailRecord(msg, {
          message_id: messageId,
          source: "sent",
          direction: "outbound",
          batchId: batchBase,
          isRead: 1,
        }),
        messageId,
        attachmentMetadata: msg.attachments,
      };
    });
    // Persist each record in its own transaction. A single malformed row
    // (e.g. SQLITE_BUSY from a concurrent patrol) must not roll back the
    // entire batch and abort the pipeline — healthy rows persist, bad ones
    // are warned about and skipped.
    let skippedRows = 0;
    for (const r of records) {
      try {
        persistEmailAndSenderExactlyOnce(db, {
          record: r.emailRecord,
          messageId: r.messageId,
          direction: "outbound",
          level: "P2",
          attachments: r.attachmentMetadata,
        });
      } catch (e) {
        skippedRows++;
        console.warn("  Warning: skipped record " + r.emailRecord.message_id + ": " + e.message);
      }
    }
    if (skippedRows > 0) console.warn("  " + skippedRows + " record(s) failed and were skipped; the rest were persisted.");

    if (opts.downloadAttachments) {
      await downloadSentAttachments(db, session, sinceStr);
    }

    // Write JSON output
    const allEmails = records.map(r => r.email);
    const outPath = resolve(DATA_DIR, "sent-" + ts + ".json");
    writeFileSync(outPath, JSON.stringify(allEmails, null, 2), "utf-8");

    console.log("[4/4] Done. " + allEmails.length + " sent emails -> " + outPath);

    db.prepare("UPDATE runs SET finished_at = ?, status = 'done', input_count = ? WHERE id = ?")
      .run(new Date().toISOString(), allEmails.length, runRow.lastInsertRowid);
  } catch (e) {
    db.prepare("UPDATE runs SET finished_at = ?, status = 'error', error = ? WHERE id = ?")
      .run(new Date().toISOString(), e.message.slice(0, 500), runRow.lastInsertRowid);
    throw e;
  } finally {
    closeDb();
  }
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
