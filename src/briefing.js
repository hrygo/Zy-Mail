/**
 * Briefing enrichment — pure functions for building agent briefings.
 *
 * Extracted from run-all.js and mail-patrol.js so they can be unit-tested
 * and reused without pulling in CLI scaffolding.
 */
import { MY_NAME, normalizeSubject, extractEmail } from "./constants.js";
import { config } from "./config.js";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { paths } from "./paths.js";
import { cstDateFromTimestamp } from "./util.js";
import { attachmentParserFormat, isRasterAttachment } from "./parsers/index.js";

const DATA = paths.data;
const VALID_LEVELS = new Set(["P0", "P1", "P2"]);
const P2_TEXT_MAX = 800;

function persistedLevel(email) {
  return VALID_LEVELS.has(email?.level) ? email.level : "P2";
}

const TEXTUAL_ATTACHMENT_EXTS = new Set([
  ".txt", ".text", ".csv", ".md", ".markdown", ".json", ".xml", ".html", ".htm", ".log", ".eml",
]);
const TEXTUAL_ATTACHMENT_MIME = /^(?:text\/|application\/(?:json|xml|xhtml\+xml|ld\+json)|message\/rfc822)/i;
const RASTER_MIME = /^image\/(?:png|jpe?g|gif|bmp|webp|tiff?)(?:$|;)/i;

/**
 * How the daily run can read this attachment's text, if at all.
 *
 * Existing text is read directly. A parser format denotes bounded local
 * extraction. OCR and unsupported formats do not have a daily parser.
 * Format support is a deterministic DTO fact, not an Agent guess.
 */
export function attachmentReadMode(attachment) {
  const filename = String(attachment?.filename || "").trim().toLowerCase();
  const mime = String(attachment?.media_type ?? attachment?.mime_type ?? attachment?.mimeType ?? "").trim().toLowerCase();
  const extension = extname(filename);
  const format = attachmentParserFormat(filename);
  if (format) return format;
  if (isRasterAttachment(filename) || RASTER_MIME.test(mime)) return "ocr_required";
  if (TEXTUAL_ATTACHMENT_MIME.test(mime) || TEXTUAL_ATTACHMENT_EXTS.has(extension)) return "text";
  return "unsupported";
}

// ── Adaptive text limits ────────────────────────────────────

/**
 * How much email body text to include in the briefing, by daily volume.
 */
export function textLimitForCount(count) {
  if (count <= 3) return 4000;
  if (count <= 10) return 1500;
  if (count <= 20) return 800;
  return 500;
}

function sliceCodePoints(value, maxChars) {
  const text = String(value || "");
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * Per-date analysis guidance for the Agent.
 * Adjusts expected depth based on email count.
 */
export function guidanceForDate(count) {
  if (count <= 3) {
    return `DEEP: Very few emails today. Give each email exhaustive analysis — full context, background, implications, what it means for ${MY_NAME} specifically. Quote key sentences. For P0, produce detailed action plans. For P1, provide substantive commentary beyond just summarizing. For P2, still give each a meaningful one-line note. Cross-reference with any related threads or patterns. This is a deep-dive day.`;
  }
  if (count <= 10) {
    return "STANDARD: Moderate volume. P0/P1 get full per-email analysis preserving facts, impact, deadlines and next steps. P2 gets concise per-email coverage without omitting items. Look for cross-email patterns.";
  }
  if (count <= 20) {
    return "COMPACT: Higher volume. P0/P1 keep full per-email facts, impact, deadlines and next steps. P2 gets concise per-email analysis with full coverage rather than dropping items.";
  }
  return "BRIEF: Heavy volume day. P0/P1 still keep per-email facts, impact, deadlines and next steps. P2 remains concise but individually covered so no email is silently skipped.";
}

// ── Deadline extraction ──────────────────────────────────────

/**
 * Extract deadline-like date strings from Chinese email text.
 */
export function extractDeadlines(text) {
  if (!text) return [];
  const patterns = [
    /(\d{4}[年\/\-\.]\d{1,2}[月\/\-\.]\d{1,2}[日]?)\s*[之前前]?(?:完成|反馈|提交|回复)/g,
    /请于\s*(\d{4}[\.\/\-]\d{1,2}[\.\/\-]\d{1,2})/g,
    /截止[日期]*[：:]?\s*(\d{4}[\.\/\-]\d{1,2}[\.\/\-]\d{1,2})/g,
    /(\d{1,2}[\.\/\-]\d{1,2})\s*[之前前]?(?:完成|反馈|提交)/g,
    /(\d{1,2}[\.\/]\d{1,2})\s*(?:日)?\s*\d{0,2}[：:]?\d{0,2}[之前前]?(?:完成|反馈|提交|回复)/g,
  ];
  const hits = new Set();
  for (const p of patterns) {
    let m;
    while ((m = p.exec(text)) !== null) hits.add(m[1]);
  }
  return [...hits];
}

// ── Analysis hints ───────────────────────────────────────────

/**
 * Generate analysis hints for the Agent based on email metadata.
 */
export function buildAnalysisHints(level, email, atts, deadlines, threadPeers) {
  const hints = [];
  if (level === "P0") {
    hints.push("必须读正文，提取2-3句关键事实（不能只用subject）");
    hints.push("必须明确：需要你做什么？是否有deadline？");
    if (email.is_read) hints.push("已读邮件 — 确认是否仍需关注");
  }
  if (level === "P1") {
    hints.push("必须从正文中提取核心信息（不能只用subject）");
    if (atts.length > 0) hints.push("有附件 — 必须引用附件内容摘要或关键发现");
    if (deadlines.length > 0) hints.push("发现deadline: " + deadlines.join(", ") + " — 必须在卡片中标注");
  }
  if (threadPeers.length > 0) {
    hints.push("同线程有" + threadPeers.length + "封相关邮件 — 考虑合并展示");
  }
  if (level === "P0" || level === "P1") {
    hints.push("必须给出1个以上具体行动项或明确的'无需行动'判断");
  }
  return hints;
}

// ── Attachment categorization ────────────────────────────────

/**
 * Categorize an attachment by filename + content keywords.
 */
export function categorizeAttachment(filename, text) {
  const lower = (filename + " " + (text || "").slice(0, 2000)).toLowerCase();
  if (/预算|费用|万元|报价|采购金额/.test(lower)) return "budget";
  if (/立项|采购|招标|投标|供应商/.test(lower)) return "procurement";
  if (/制度|规范|流程|管理办法|操作手册/.test(lower)) return "policy";
  if (/周报|月报|双周|总结|汇报/.test(lower)) return "report";
  if (/会议|评审|通知|日程/.test(lower)) return "meeting";
  return "general";
}

// ── Daily briefing builder ───────────────────────────────────

/**
 * Build agent-briefing.json from raw email data.
 *
 * @param {object[]} emails - Raw email objects (from fetch/patrol merge)
 * @param {object[]} attAnalysis - Attachment analysis results
 * @param {string} date - Target date (YYYY-MM-DD)
 * @returns {object} Structured briefing for Agent consumption
 */
// ── Replied-signal matching (ISS-011) ─────────────────────────

/**
 * Check whether any recipient of a sent email matches the sender of an
 * inbound email. sentTo may be a JSON array (to_list) or a comma string.
 */
function recipientMatchesSender(sentTo, inboundFrom) {
  if (!inboundFrom) return false;
  const targetFrom = extractEmail(inboundFrom);
  if (!targetFrom) return false;

  let toList = [];
  if (Array.isArray(sentTo)) {
    toList = sentTo.map(extractEmail);
  } else if (typeof sentTo === "string" && sentTo) {
    if (sentTo.startsWith("[") && sentTo.endsWith("]")) {
      try {
        toList = JSON.parse(sentTo).map(extractEmail);
      } catch {
        toList = sentTo.split(/[\s,;]+/).map(extractEmail);
      }
    } else {
      toList = sentTo.split(/[\s,;]+/).map(extractEmail);
    }
  }
  return toList.filter(Boolean).includes(targetFrom);
}

/**
 * Build a map of inbound message_id → { replied_at, reply_subject } by
 * matching sent (outbound) emails against inbound emails.
 *
 * Two-layer fallback because Coremail does not always carry In-Reply-To:
 *   1. in_reply_to exact match (most precise, ~61% coverage)
 *   2. normalized subject equality + recipient ∈ sender (covers Coremail gap)
 *
 * Sent emails NEVER enter briefing emails[] — this map is their only use.
 *
 * @param {object[]} sentEmails - outbound emails (source='sent')
 * @param {object[]} inboundEmails - inbound emails (the briefing emails[])
 * @returns {Map<string, {replied_at: string, reply_subject: string}>}
 */
export function buildRepliedMap(sentEmails, inboundEmails) {
  const inboundByMessageId = new Map();
  for (const e of inboundEmails) {
    if (e.message_id) inboundByMessageId.set(e.message_id, e);
  }

  const repliedMap = new Map();
  for (const sent of sentEmails) {
    let matched = null;

    // Layer 1: in_reply_to exact match
    if (sent.in_reply_to && inboundByMessageId.has(sent.in_reply_to)) {
      matched = inboundByMessageId.get(sent.in_reply_to);
    }

    // Layer 2: normalized subject + recipient ∈ sender
    if (!matched) {
      const normSubj = normalizeSubject(sent.subject);
      if (normSubj) {
        for (const e of inboundEmails) {
          if (normalizeSubject(e.subject) === normSubj &&
              recipientMatchesSender(sent.to_list || sent.to_addr || sent.to, e.from_addr || e.from)) {
            matched = e;
            break;
          }
        }
      }
    }

    if (matched && matched.message_id) {
      const existing = repliedMap.get(matched.message_id);
      // Keep the earliest reply time (user may reply more than once)
      if (!existing || (sent.date || "") < existing.replied_at) {
        repliedMap.set(matched.message_id, {
          replied_at: sent.date || "",
          reply_subject: sent.subject || "",
        });
      }
    }
  }
  return repliedMap;
}

export function buildBriefing(emails, attAnalysis, date, sentEmails = []) {
  // Build replied map from sent emails — they never enter emails[], only tag inbound.
  const repliedMap = buildRepliedMap(sentEmails, emails);
  let contacts = {};
  try { contacts = JSON.parse(readFileSync(resolve(DATA, "contacts.json"), "utf-8")); } catch {}

  // First pass: count emails per CST date to determine text limits
  const dateCounts = new Map();
  for (const e of emails) {
    const d = cstDateFromTimestamp(e.date) || (e.date || "").slice(0, 10);
    dateCounts.set(d, (dateCounts.get(d) || 0) + 1);
  }

  const threads = new Map();
  const dateSet = new Set();

  // Pass 1: use the persisted level, populate threads/dates, determine text limits
  const pass1 = emails.map(e => {
    const level = persistedLevel(e);

    const emailDate = cstDateFromTimestamp(e.date) || (e.date || "").slice(0, 10);
    dateSet.add(emailDate);

    const baseLimit = textLimitForCount(dateCounts.get(emailDate) || 1);
    const limit = level === "P0"
      ? Math.max(baseLimit, 3000)
      : level === "P1"
        ? Math.max(baseLimit, 1500)
        : Math.min(baseLimit, P2_TEXT_MAX);

    let attachmentNames = [];
    if (Array.isArray(e.attachments)) {
      attachmentNames = e.attachments
        .map(a => typeof a === "string" ? a : (a.filename || ""))
        .filter(Boolean)
        .slice(0, 8);
    }

    const tid = e.thread_id || e.message_id || e.subject;
    if (!threads.has(tid)) threads.set(tid, []);
    threads.get(tid).push(e.subject);

    return { e, level, limit, attachmentNames, tid };
  });

  const threadGroups = [...threads.entries()]
    .filter(([_, subjects]) => subjects.length > 1)
    .map(([tid, subjects]) => ({ thread_id: tid, count: subjects.length, subjects }));
  const threadSizeMap = new Map(threadGroups.map(g => [g.thread_id, g.count]));

  // Pass 2: build email entries with thread sizes
  const emailEntries = pass1.map(({ e, level, limit, attachmentNames, tid }) => {
    // Resolve full to/cc from to_list/cc_list if available
    let toFull = e.to || "";
    let ccFull = e.cc || "";
    let toListArr = null;
    let ccListArr = null;
    if (e.to_list && Array.isArray(e.to_list)) {
      toListArr = e.to_list;
      toFull = e.to_list.join(", ");
    } else if (typeof e.to_list === "string" && e.to_list) {
      try { toListArr = JSON.parse(e.to_list); toFull = toListArr.join(", "); } catch {}
    }
    if (e.cc_list && Array.isArray(e.cc_list)) {
      ccListArr = e.cc_list;
      ccFull = e.cc_list.join(", ");
    } else if (typeof e.cc_list === "string" && e.cc_list) {
      try { ccListArr = JSON.parse(e.cc_list); ccFull = ccListArr.join(", "); } catch {}
    }
    const rawText = e.text || "";
    const slicedText = sliceCodePoints(rawText, limit);
    return {
      db_id: e.db_id ?? e.id ?? null,
      mail_index: e.mail_index ?? e.id ?? null,
      api_mid: e.api_mid ?? null,
      subject: e.subject || "(无主题)",
      from: e.from || "",
      to: toFull,
      cc: ccFull,
      to_list: toListArr,
      cc_list: ccListArr,
      date: e.date || "",
      level,
      text: slicedText,
      text_truncated: slicedText.length < rawText.length,
      hasAttachments: (e.attachments || []).length > 0,
      attachmentNames,
      attachments: (e.attachments || []).filter(a=>a && typeof a === 'object').map(a=>{
        const readMode = attachmentReadMode(a);
        const hasParsedPath = Boolean(a.parsed_path || a.parsedPath);
        const summary = String(a.content_summary ?? a.contentSummary ?? "").trim();
        const hasReadableText = Boolean(summary) || (readMode === "text" && hasParsedPath);
        return {
          attachment_id:a.attachment_id??a.id, email_id:e.db_id??e.id??null,
          filename:a.filename||'', remote_id:a.remote_id??a.remoteId??null,
          media_type:a.media_type??a.mime_type??a.mimeType??null,size:a.size??null,
          availability:a.availability??(hasReadableText?'unread':hasParsedPath?'raw_only':a.remote_id||a.remoteId?'not_cached':'not_parsed'),
          local_text_available:hasReadableText,
          read_mode:readMode,content_hash:a.content_hash??null,
          ...(summary?{content_summary:summary}:{}),
        };
      }),
      thread_id: e.thread_id || null,
      message_id: e.message_id || null,
      thread_size: threadSizeMap.get(tid) || 1,
      replied_by_me: repliedMap.has(e.message_id || ""),
      replied_at: repliedMap.get(e.message_id || "")?.replied_at || null,
      reply_subject: repliedMap.get(e.message_id || "")?.reply_subject || null,
    };
  });

  const dates = [...dateSet].sort().map(d => {
    const count = emailEntries.filter(e => (cstDateFromTimestamp(e.date) || e.date.slice(0, 10)) === d).length;
    return {
      date: d,
      count,
      text_limit: textLimitForCount(count),
      guidance: guidanceForDate(count),
    };
  });

  const attMap = new Map();
  for (const a of attAnalysis) {
    const key = (a.message_id || a.subject || "").slice(0, 50);
    attMap.set(key, a.attAnalysis || []);
  }
  const attachmentData = [];
  for (const e of emails) {
    const att = attMap.get((e.message_id || e.subject || "").slice(0, 50));
    const stored = Array.isArray(e.attachments)
      ? e.attachments
        .map(a => ({
          filename: a?.filename || "",
          category: a?.category || "general",
          content: String(a?.contentSummary || a?.content_summary || "").trim(),
        }))
        .filter(a => a.content.length > 0)
      : [];
    const resolved = att?.length
      ? att
        .map(a => ({
          filename: a.filename,
          category: a.category,
          content: sliceCodePoints(a.content || "", 500).trim(),
        }))
        .filter(a => a.content.length > 0)
      : stored;
    if (resolved.length) {
      attachmentData.push({
        subject: e.subject,
        attachments: resolved,
      });
    }
  }

  return {
    meta: { date, total: emails.length, source: config.user.email },
    contacts: Object.keys(contacts).length > 0 ? contacts : undefined,
    dates,
    emails: emailEntries,
    threads: threadGroups,
    attachments: attachmentData,
  };
}
