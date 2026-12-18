import { classifyEmailDecision, syntheticId } from "../../src/constants.js";
import { buildEmailRecord } from "../../src/db/index.js";
import { normalizeTimestamp } from "../../src/util.js";

export function buildUnreadFetchRecord(msg, { batchId, priorityRules } = {}) {
  const toStr = msg.to.join(", ");
  const ccStr = msg.cc.join(", ");
  const messageId = msg.messageId || syntheticId(msg.subject, msg.from, msg.date);
  const classification = classifyEmailDecision(msg, { priorityRules });
  const { level } = classification;

  return {
    level,
    classification,
    email: {
      level,
      message_id: messageId,
      api_mid: msg.mid,
      subject: msg.subject,
      from: msg.from,
      to: toStr,
      cc: ccStr,
      date: msg.date,
      text: msg.textBody,
      attachments: msg.attachments.map((attachment) => ({
        remoteId: attachment.id,
        filename: attachment.filename,
        mimeType: attachment.contentType,
        size: attachment.contentLength,
      })),
      html_body: msg.htmlBody,
      to_list: msg.to,
      cc_list: msg.cc,
      _api_source: "readMessage",
      attachment_ids: msg.attachments.map((attachment) => attachment.id),
      in_reply_to: msg.inReplyTo,
      references_hdr: msg.references,
      thread_id: msg.threadId,
    },
    emailRecord: buildEmailRecord(msg, {
      message_id: messageId,
      source: "fetch",
      direction: "inbound",
      batchId,
      date: normalizeTimestamp(msg.date),
    }),
    attachmentMetadata: msg.attachments,
  };
}
