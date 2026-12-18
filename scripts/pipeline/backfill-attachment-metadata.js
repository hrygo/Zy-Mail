#!/usr/bin/env node
/**
 * Backfill attachment metadata for historical emails.
 *
 * Scope:
 *   - Find emails where has_attachment=1 or legacy attachment rows exist but
 *     attachment metadata is incomplete.
 *   - Re-read each matched email via Coremail readMessage API.
 *   - Persist attachment remote_id/filename/mime_type/size metadata only.
 *
 * Supported flags:
 *   --dry-run           Report counts only, do not write.
 *   --id ID             Limit to one email ID.
 *   --direction D       inbound | outbound | both (default both).
 *   --since YYYY-MM-DD  Date window lower bound (inclusive).
 *   --until YYYY-MM-DD  Date window upper bound (inclusive).
 *   --days N            Equivalent: --since N days ago → now.
 *   --limit N           Process at most N rows after filtering.
 */
import { ApiSession } from "../../src/auth/api-session.js";
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { collectAttachmentMetadataRows, upsertAttachmentMetadataInTransaction } from "../../src/services/attachment-store.js";
import { assertMessageIdentity } from "../../src/services/attachment-backfill.js";
import { parallelLimit } from "../../src/util.js";
import { cstDateStr } from "../../src/util.js";
import { NEXT_FOLDER } from "../../src/auth/api-session.js";
import { pathToFileURL } from "node:url";

function printUsageAndExit() {
  console.log("Usage:");
  console.log("  node scripts/pipeline/backfill-attachment-metadata.js [--dry-run] [--direction inbound|outbound|both]");
  console.log("  node scripts/pipeline/backfill-attachment-metadata.js [--days N | --since YYYY-MM-DD --until YYYY-MM-DD]");
  console.log("  node scripts/pipeline/backfill-attachment-metadata.js --id <email_id>");
  process.exit(1);
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {
    dryRun: args.includes("--dry-run"),
    direction: "both",
    since: null,
    until: null,
    id: null,
    limit: null,
  };

  const id = getArgValue(args, "--id");
  if (id !== null) {
    const n = Number.parseInt(id, 10);
    if (!Number.isInteger(n)) printUsageAndExit();
    out.id = n;
  }

  const directionArg = getArgValue(args, "--direction");
  if (directionArg) {
    if (!["both", "inbound", "outbound"].includes(directionArg)) printUsageAndExit();
    out.direction = directionArg;
  }

  const days = getArgValue(args, "--days");
  if (days) {
    const n = Number.parseInt(days, 10);
    if (!Number.isInteger(n) || n < 0) printUsageAndExit();
    out.since = cstDateStr(Date.now() - n * 86400000);
    out.until = cstDateStr(Date.now());
  }

  const since = getArgValue(args, "--since");
  const until = getArgValue(args, "--until");
  if (since) out.since = since;
  if (until) out.until = until;

  const limit = getArgValue(args, "--limit");
  if (limit) {
    const n = Number.parseInt(limit, 10);
    if (!Number.isInteger(n) || n <= 0) printUsageAndExit();
    out.limit = n;
  }

  return out;
}

export function buildEmailRowsQuery(opts) {
  const clauses = ["(e.has_attachment = 1 OR a.id IS NOT NULL)"];
  const params = [];
  if (opts.id !== null) {
    clauses.push("e.id = ?");
    params.push(opts.id);
  }
  if (opts.direction === "inbound") {
    clauses.push("e.direction = 'inbound'");
  } else if (opts.direction === "outbound") {
    clauses.push("e.direction = 'outbound'");
  }

  if (opts.since) {
    clauses.push("(date(e.date, '+8 hours') >= ? OR e.date IS NULL)");
    params.push(opts.since);
  }
  if (opts.until) {
    clauses.push("(date(e.date, '+8 hours') <= ? OR e.date IS NULL)");
    params.push(opts.until);
  }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = opts.limit ? ` LIMIT ${Number(opts.limit)}` : "";

  return {
    sql: `
      SELECT e.id, e.message_id, e.api_mid, e.direction, e.subject, e.date,
             e.has_attachment, COUNT(a.id) AS attachment_count
      FROM emails e
      LEFT JOIN attachments a ON a.email_id = e.id
      ${where}
      GROUP BY e.id
      HAVING SUM(
        CASE
          WHEN a.id IS NULL THEN 1
          WHEN a.remote_id IS NULL THEN 1
          WHEN a.filename IS NULL OR a.filename = '' THEN 1
          WHEN a.mime_type IS NULL OR a.mime_type = '' THEN 1
          WHEN a.size IS NULL OR a.size <= 0 THEN 1
          ELSE 0
        END
      ) > 0
      ORDER BY e.id DESC${limit}
    `.trim(),
    params,
  };
}

export function resolveFolderIds(folders = [], includeInbound, includeOutbound) {
  const ids = [];
  if (includeInbound) {
    for (const folder of folders) {
      const id = Number(folder?.id);
      if (Number.isInteger(id) && id > 0 && id !== 3) ids.push(id);
    }
  }
  if (includeOutbound) ids.push(3);
  return [...new Set(ids)];
}

export function isDirectInvocation(moduleUrl, argvPath) {
  return Boolean(argvPath && moduleUrl === pathToFileURL(argvPath).href);
}

async function resolveInboxMid(session, needed, opts, includeDirection) {
  const pending = new Set(
    needed.filter(row => includeDirection(row.direction)).map((row) => row.message_id).filter(Boolean),
  );
  if (pending.size === 0) return new Map();

  const folders = await session.getAllFolders();
  const fids = resolveFolderIds(
    folders,
    includeDirection("inbound"),
    includeDirection("outbound"),
  );
  if (fids.length === 0) return new Map();

  const uniqueFids = [...new Set(fids)];
  const map = new Map();
  let scanned = 0;
  await session.scanInboxPages({ fids: uniqueFids, pageSize: 100, maxPages: 200 }, async (msgs, fid) => {
    scanned += msgs.length;
    for (const msg of msgs) {
      const msgId = msg.hmid || null;
      if (msgId && pending.has(msgId)) {
        map.set(msgId, msg.id);
        pending.delete(msgId);
      }
      if (pending.size === 0) return true;
    }

    if ((opts.since || opts.until) && msgs.length > 0) {
      const dateStr = (opts.direction === "outbound" ? (msgs[msgs.length - 1]?.sentDate || msgs[msgs.length - 1]?.receivedDate || "") : (msgs[msgs.length - 1]?.receivedDate || "")).slice(0, 10);
      if (opts.since && dateStr && dateStr < opts.since) return NEXT_FOLDER;
      if (opts.until && dateStr && dateStr > opts.until) {
        // `sent` can occasionally be newer-first same as inbox; keep folder
        // scan stable by not forcing a premature stop.
      }
    }
    return false;
  });

  if (pending.size > 0) {
    console.log(`  Not all message IDs were resolvable via folder scan: ${pending.size} unresolved (kept for skip in this run).`);
  }
  console.log(`  Scanned roughly ${scanned} message summaries from API for id resolution.`);
  return map;
}

function chooseMid(row) {
  return row.api_mid || row._resolvedMid || null;
}

async function main() {
  const opts = parseArgs();
  const db = getDb();
  initSchema(db);

  try {
    const query = buildEmailRowsQuery(opts);
    const candidates = db.prepare(query.sql).all(...query.params);
    console.log(`[backfill-attachment-metadata] Found ${candidates.length} emails needing metadata backfill`);
    if (candidates.length === 0) {
      console.log("  Nothing to do.");
      return;
    }

    if (opts.id !== null) {
      console.log("  Target email id filter: " + opts.id);
    }
    if (opts.dryRun) {
      console.log("  [DRY RUN] No API calls; no DB writes.");
      for (const c of candidates.slice(0, 20)) {
        console.log(`  - #${c.id} ${c.direction} ${c.message_id}`);
      }
      if (candidates.length > 20) {
        console.log(`  ... and ${candidates.length - 20} more`);
      }
      return;
    }

    console.log("[1/3] Initializing session + resolving missing api_mid...");
    const session = new ApiSession();
    await session.init();

    const unresolvedRows = candidates.filter(r => !r.api_mid && r.message_id);
    const dirMap = (direction) => opts.direction === "both" || opts.direction === direction;
    const inboxMap = await resolveInboxMid(session, unresolvedRows, opts, dirMap);

    for (const row of unresolvedRows) {
      if (!row.api_mid && inboxMap.has(row.message_id)) row._resolvedMid = inboxMap.get(row.message_id);
    }

    const readyRows = candidates.filter((row) => chooseMid(row));
    const skipRows = candidates.filter((row) => !chooseMid(row));
    if (skipRows.length > 0) {
      console.log(`  Skip ${skipRows.length} rows in this pass (missing resolvable api_mid/hmid): ${skipRows.map(r => "#" + r.id).join(", ")}`);
    }
    if (readyRows.length === 0) {
      console.log("  No resolvable rows to process.");
      return;
    }

    console.log(`[2/3] ReadMessage for ${readyRows.length} rows (concurrency=3)`);
    const readTasks = readyRows.map((row) => () =>
      session.readMessage(String(chooseMid(row)))
        .then((message) => {
          assertMessageIdentity(row, message);
          if ((row.has_attachment === 1 || row.attachment_count > 0) && (!Array.isArray(message.attachments) || message.attachments.length === 0)) {
            throw new Error("readMessage returned no attachment metadata");
          }
          return { ok: true, row, message };
        })
        .catch((error) => ({ ok: false, row, error: error.message }))
    );
    const results = await parallelLimit(readTasks, 3);

    const succeeded = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    if (failed.length > 0) {
      console.log(`  Failed readMessage: ${failed.length}`);
      for (const r of failed.slice(0, 10)) {
        console.log(`    - #${r.row.id}: ${r.error}`);
      }
    }

    let insertedRows = 0;
    let updatedRows = 0;
    db.transaction(() => {
      for (const r of succeeded) {
        const rows = collectAttachmentMetadataRows([r.message], []);
        if (rows.length === 0 && Array.isArray(r.message?.attachments) && r.message.attachments.length > 0) {
          for (const attachment of r.message.attachments) {
            rows.push({
              remoteId: attachment?.id,
              filename: attachment?.filename,
              mimeType: attachment?.contentType,
              size: attachment?.contentLength,
              messageId: r.message.messageId,
            });
          }
        }
        if (rows.length === 0) {
          continue;
        }
        const out = upsertAttachmentMetadataInTransaction(db, r.row.id, rows);
        insertedRows += out.inserted;
        updatedRows += out.updated;
      }
    })();

    console.log("[3/3] Done.");
    console.log(`  Emails attempted: ${readyRows.length}`);
    console.log(`  Succeeded: ${succeeded.length} | Failed: ${failed.length}`);
    console.log(`  Attachment rows inserted/updated: ${insertedRows}/${updatedRows}`);
  } finally {
    closeDb();
  }
}

if (isDirectInvocation(import.meta.url, process.argv[1])) {
  main().catch((error) => {
    console.error("[backfill-attachment-metadata] Fatal:", error);
    process.exit(1);
  });
}
