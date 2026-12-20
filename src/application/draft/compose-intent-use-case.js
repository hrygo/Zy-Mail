/**
 * Human compose intent use case (application layer).
 *
 * Reads the source email row and its attachment count, then delegates the
 * recipient/subject/thread plan to `src/domain/draft/compose-intent.js`.
 */
import {
  cleanText,
  intentError,
  newComposeIntent,
  normalizeHumanComposeMode,
  normalizeReplyScope,
  parseStoredRecipientList,
  planThreadedIntent,
} from "../../domain/draft/compose-intent.js";

function sourceRow(db, sourceEmailId) {
  if (!Number.isSafeInteger(sourceEmailId) || sourceEmailId < 1) {
    throw intentError("COMPOSE_REPLY_TARGET_UNAVAILABLE", "原邮件不存在或无法作为线程目标");
  }
  const row = db.prepare("SELECT * FROM emails WHERE id = ?").get(sourceEmailId);
  if (!row || !cleanText(row.api_mid)) {
    throw intentError("COMPOSE_REPLY_TARGET_UNAVAILABLE", "原邮件不存在或缺少 Coremail 线程标识");
  }
  return row;
}

export function createHumanComposeIntentUseCase({ db } = {}) {
  if (!db) throw new TypeError("Human compose intent requires db");

  function buildHumanComposeIntent({
    mode = "new",
    replyScope,
    sourceEmailId = null,
    senderEmail = "",
  } = {}) {
    const normalizedMode = normalizeHumanComposeMode(mode);
    const normalizedScope = normalizeReplyScope(replyScope, normalizedMode);
    const normalizedSender = cleanText(senderEmail).toLowerCase();
    void normalizedSender;
    if (normalizedMode === "new") {
      if (sourceEmailId !== null && sourceEmailId !== undefined) {
        throw intentError("COMPOSE_INPUT_INVALID", "New compose cannot have a source email");
      }
      return newComposeIntent({ replyScope: normalizedScope });
    }
    const row = sourceRow(db, sourceEmailId);
    const sourceTo = parseStoredRecipientList(row.to_list || row.to_addr);
    const sourceCc = parseStoredRecipientList(row.cc_list || row.cc_addr);
    const attachmentCount = Number(db.prepare("SELECT COUNT(*) AS count FROM attachments WHERE email_id = ?").get(row.id)?.count || 0);
    return planThreadedIntent({
      mode: normalizedMode,
      replyScope: normalizedScope,
      senderEmail,
      sourceEmailId,
      row,
      sourceTo,
      sourceCc,
      attachmentCount,
    });
  }

  return buildHumanComposeIntent;
}
