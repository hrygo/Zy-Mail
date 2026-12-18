import { ApiSession, NEXT_FOLDER } from "../auth/api-session.js";
import { persistCapturedMessages } from "./mail-capture-store.js";
import { downloadAttachmentsForRecords } from "./attachment-download.js";
import { assertNoMaintenanceLock, isPersistentDatabase } from "./maintenance-lock.js";
import { recordVerifiedSessionState } from "../db/index.js";
import { parallelLimit } from "../util.js";

function summaryTime(summary) {
  const raw = summary.receivedDate || summary.sentDate || summary.date || "";
  return !raw || /Z$|[+-]\d\d:\d\d$/.test(raw) ? raw : raw.replace(" ", "T") + "+08:00";
}
function state(db, kind, v) {
  db.prepare("INSERT INTO webui_sync_state (kind,last_attempt_at,last_success_at,next_run_at,consecutive_failures,last_error,last_inserted_count,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,last_success_at=COALESCE(excluded.last_success_at,webui_sync_state.last_success_at),next_run_at=excluded.next_run_at,consecutive_failures=excluded.consecutive_failures,last_error=excluded.last_error,last_inserted_count=excluded.last_inserted_count,updated_at=excluded.updated_at")
    .run(kind, v.attempt, v.success, v.next || null, v.failures, v.error || null, v.inserted || 0, v.attempt);
}
export async function syncMailbox({ db, kind = "inbound", session = new ApiSession(), initializeSession = true, lookbackHours = 72, pageSize = 50, maxPages = 20, concurrency = 3, nextRunAt = null, attachmentRoot, now = () => new Date() } = {}) {
  if (!db) throw new Error("syncMailbox requires db");
  if (!new Set(["inbound", "outbound"]).has(kind)) throw new Error("Unsupported sync kind: " + kind);
  if (isPersistentDatabase(db)) assertNoMaintenanceLock({ label: `WebUI ${kind} sync` });
  const started = now(), attempt = started.toISOString(), cutoff = started.getTime() - Math.max(1, lookbackHours) * 3600000;
  const previous = db.prepare("SELECT consecutive_failures FROM webui_sync_state WHERE kind=?").get(kind);
  state(db, kind, { attempt, success: null, next: nextRunAt, failures: previous?.consecutive_failures || 0 });
  try {
    if (initializeSession) await session.init();
    const fids = kind === "inbound" ? (await session.getInboxFids()).fids : [3];
    const candidates = new Map();
    await session.scanInboxPages({ fids, pageSize, maxPages }, async (messages) => {
      for (const item of messages) {
        const apiMid = String(item.id || item.mid || ""), timestamp = Date.parse(summaryTime(item));
        if (apiMid && !candidates.has(apiMid) && (!Number.isFinite(timestamp) || timestamp >= cutoff)) candidates.set(apiMid, item);
      }
      const oldest = messages.length ? Date.parse(summaryTime(messages[messages.length - 1])) : NaN;
      if (Number.isFinite(oldest) && oldest < cutoff) return NEXT_FOLDER;
    });
    const retries = new Set(db.prepare("SELECT api_mid FROM webui_sync_failures WHERE kind=?").all(kind).map((r) => r.api_mid));
    for (const mid of retries) if (!candidates.has(mid)) candidates.set(mid, {});
    const findExisting = db.prepare("SELECT text_body,html_body,to_list FROM emails WHERE api_mid=? OR (?<>'' AND message_id=?) LIMIT 1");
    const requested = [...candidates].filter(([mid, item]) => {
      if (retries.has(mid)) return true;
      const hmid = item.hmid || item.messageId || "";
      const existing = findExisting.get(mid, hmid, hmid);
      return !existing || (!(existing.text_body || existing.html_body) || !existing.to_list);
    });
    const results = await parallelLimit(requested.map(([mid]) => async () => { try { return { ok: true, mid, message: await session.readMessage(mid) }; } catch (error) { return { ok: false, mid, error: error instanceof Error ? error.message : String(error) }; } }), concurrency);
    const persisted = persistCapturedMessages(db, results.filter((r) => r.ok).map((r) => r.message), { source: kind === "inbound" ? "webui" : "sent", direction: kind, batchId: "webui-" + kind + "-" + attempt });

    // Download attachment binaries for freshly captured mail so the WebUI can
    // serve them immediately (metadata-only rows fall back to on-demand).
    let attachmentsDownloaded = 0, attachmentFailures = 0;
    const okMessages = results.filter((r) => r.ok);
    const attachmentRecords = okMessages
      .map((r, index) => ({
        emailId: persisted.emailIds?.[index],
        apiMid: r.message.mid || r.mid,
        messageId: r.message.messageId || null,
        attachments: r.message.attachments || [],
      }))
      .filter((r) => Number.isSafeInteger(r.emailId) && r.emailId > 0 && r.apiMid);
    if (attachmentRecords.length > 0 && typeof session.downloadAttachment === "function") {
      try {
        const downloads = await downloadAttachmentsForRecords({ db, session, records: attachmentRecords, root: attachmentRoot });
        attachmentsDownloaded = downloads.downloaded;
        attachmentFailures = downloads.failed;
      } catch (error) {
        attachmentFailures = attachmentRecords.length;
      }
    }
    const del = db.prepare("DELETE FROM webui_sync_failures WHERE kind=? AND api_mid=?");
    for (const result of results.filter((item) => item.ok)) del.run(kind, result.mid);
    const fail = db.prepare("INSERT INTO webui_sync_failures (kind,api_mid,attempts,last_error,last_seen_at) VALUES (?,?,1,?,?) ON CONFLICT(kind,api_mid) DO UPDATE SET attempts=attempts+1,last_error=excluded.last_error,last_seen_at=excluded.last_seen_at");
    for (const result of results.filter((item) => !item.ok)) fail.run(kind, result.mid, result.error.slice(0, 500), attempt);
    const failed = results.filter((r) => !r.ok).length;
    const completedAt = now().toISOString();
    state(db, kind, { attempt, success: completedAt, next: nextRunAt, failures: 0, error: failed ? failed + " message(s) queued for retry" : null, inserted: persisted.inserted });
    recordVerifiedSessionState(db, { attemptedAt: completedAt });
    return { kind, scanned: candidates.size, requested: requested.length, inserted: persisted.inserted, enriched: persisted.enriched, failed, attachmentsDownloaded, attachmentFailures, remoteReadStateChanged: false };
  } catch (error) {
    state(db, kind, { attempt, success: null, next: nextRunAt, failures: (previous?.consecutive_failures || 0) + 1, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
    throw error;
  }
}
