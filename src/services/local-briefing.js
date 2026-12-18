import { htmlToText } from "../constants.js";
import {
  buildAnalysisHints,
  buildBriefing,
  extractDeadlines,
} from "../briefing.js";
import { LEVEL_SUBQUERY } from "../db/index.js";
import { cstDateFromTimestamp } from "../util.js";

const VALID_LEVELS = new Set(["P0", "P1", "P2"]);

function parseList(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : null;
  } catch {
    return null;
  }
}

function displayAddress(name, address) {
  if (name && address) return `${name} <${address}>`;
  return name || address || "";
}

function fallbackLevel(row) {
  return VALID_LEVELS.has(row?.level) ? row.level : "P2";
}

const SQLITE_IN_CHUNK = 500;

function queryInChunks(items, queryFn) {
  const rows = [];
  for (let i = 0; i < items.length; i += SQLITE_IN_CHUNK) {
    const chunk = items.slice(i, i + SQLITE_IN_CHUNK);
    if (chunk.length > 0) rows.push(...queryFn(chunk));
  }
  return rows;
}

function loadAttachmentsByEmailIds(db, emailIds) {
  const byEmail = new Map();
  if (!emailIds.length) return byEmail;
  const rows = queryInChunks(emailIds, (chunk) => db.prepare(`
    SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path, content_summary, category
    FROM attachments
    WHERE email_id IN (${chunk.map(() => "?").join(",")})
    ORDER BY email_id ASC, id ASC
  `).all(...chunk));
  for (const row of rows) {
    if (!byEmail.has(row.email_id)) byEmail.set(row.email_id, []);
    byEmail.get(row.email_id).push({
      id: row.id,
      remoteId: row.remote_id,
      filename: row.filename || "",
      mimeType: row.mime_type || "",
      size: row.size,
      parsedPath: row.parsed_path,
      contentSummary: row.content_summary,
      category: row.category,
    });
  }
  return byEmail;
}

function loadThreadPeersByThreadIds(db, threadIds) {
  const byThread = new Map();
  if (!threadIds.length) return byThread;
  const peers = queryInChunks(threadIds, (chunk) => db.prepare(`
    SELECT e2.id, e2.thread_id, e2.message_id, e2.subject, e2.from_addr, e2.from_name,
           e2.date, c.level
    FROM emails e2
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e2.id
    WHERE e2.thread_id IN (${chunk.map(() => "?").join(",")})
    ORDER BY e2.date DESC, e2.id DESC
  `).all(...chunk));
  for (const peer of peers) {
    if (!byThread.has(peer.thread_id)) byThread.set(peer.thread_id, []);
    byThread.get(peer.thread_id).push({
      id: peer.id,
      message_id: peer.message_id,
      subject: peer.subject || "(无主题)",
      from: displayAddress(peer.from_name, peer.from_addr),
      from_addr: peer.from_addr || "",
      date: peer.date || "",
      level: fallbackLevel(peer),
    });
  }
  return byThread;
}

function loadSenderHistories(db, fromAddrs) {
  const byAddr = new Map();
  if (!fromAddrs.length) return byAddr;
  const rows = queryInChunks(fromAddrs, (chunk) => db.prepare(`
    SELECT email_addr, total_sent, p0_count, p1_count, p2_count, last_seen
    FROM senders
    WHERE email_addr IN (${chunk.map(() => "?").join(",")})
  `).all(...chunk));
  for (const row of rows) {
    byAddr.set(row.email_addr, {
      total: row.total_sent || 0,
      p0: row.p0_count || 0,
      p1: row.p1_count || 0,
      p2: row.p2_count || 0,
      last_seen: row.last_seen || null,
    });
  }
  return byAddr;
}

function mapEmailRow(row, { attachmentsByEmail, peersByThread, senderByAddr }) {
  const toList = parseList(row.to_list);
  const ccList = parseList(row.cc_list);
  const to = toList?.join(", ") || row.to_addr || "";
  const cc = ccList?.join(", ") || row.cc_addr || "";
  const from = displayAddress(row.from_name, row.from_addr);
  const text = row.text_body || htmlToText(row.html_body || "");
  const attachments = attachmentsByEmail.get(row.id) || [];
  const threadPeers = row.thread_id
    ? (peersByThread.get(row.thread_id) || []).filter((peer) => peer.id !== row.id).slice(0, 5)
    : [];
  return {
    id: row.id,
    db_id: row.id,
    mail_index: row.id,
    message_id: row.message_id,
    api_mid: row.api_mid,
    subject: row.subject || "(无主题)",
    from,
    from_addr: row.from_addr || "",
    from_name: row.from_name || "",
    to,
    cc,
    to_list: toList,
    cc_list: ccList,
    date: row.date || "",
    text,
    is_read: row.is_read,
    source: row.source,
    direction: row.direction,
    in_reply_to: row.in_reply_to,
    references_hdr: row.references_hdr,
    thread_id: row.thread_id,
    thread_source: row.thread_source,
    attachments,
    level: fallbackLevel(row),
    sender_history: senderByAddr.get(row.from_addr) || null,
    thread_peers: threadPeers,
  };
}

export function loadLocalInboundEmails(db, { startIndex, endIndex }) {
  if (!Number.isInteger(startIndex) || startIndex < 0) throw new TypeError("startIndex must be a non-negative integer");
  if (!Number.isInteger(endIndex) || endIndex < 0) throw new TypeError("endIndex must be a non-negative integer");
  if (endIndex < startIndex) return [];
  const rows = db.prepare(`
    SELECT e.id, e.message_id, e.api_mid, e.subject, e.from_addr, e.from_name,
           e.to_addr, e.cc_addr, e.to_list, e.cc_list, e.date, e.text_body,
           CASE WHEN e.text_body IS NULL OR e.text_body = '' THEN e.html_body ELSE '' END AS html_body,
           e.is_read, e.source, e.direction, e.in_reply_to, e.references_hdr,
           e.thread_id, e.thread_source,
           c.level, c.classified_by, c.reason_code, c.evidence_json, c.reasoning
    FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.id > ? AND e.id <= ? AND e.direction = 'inbound'
    ORDER BY e.id ASC
  `).all(startIndex, endIndex);
  if (rows.length === 0) return [];
  const emailIds = rows.map((row) => row.id);
  const threadIds = [...new Set(rows.map((row) => row.thread_id).filter(Boolean))];
  const fromAddrs = [...new Set(rows.map((row) => row.from_addr).filter(Boolean))];
  const attachmentsByEmail = loadAttachmentsByEmailIds(db, emailIds);
  const peersByThread = loadThreadPeersByThreadIds(db, threadIds);
  const senderByAddr = loadSenderHistories(db, fromAddrs);
  return rows.map((row) => mapEmailRow(row, { attachmentsByEmail, peersByThread, senderByAddr }));
}

function mapOutboundRow(row) {
  const toList = parseList(row.to_list);
  const to = toList?.join(", ") || row.to_addr || "";
  return {
    id: row.id,
    db_id: row.id,
    mail_index: row.id,
    message_id: row.message_id,
    subject: row.subject || "(无主题)",
    from: displayAddress(row.from_name, row.from_addr),
    from_addr: row.from_addr || "",
    to,
    to_addr: row.to_addr || to,
    to_list: toList,
    date: row.date || "",
    in_reply_to: row.in_reply_to,
    direction: row.direction,
  };
}

function shiftDay(dateStr, deltaDays) {
  const parsed = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setUTCDate(parsed.getUTCDate() + deltaDays);
  return parsed.toISOString().slice(0, 10);
}

export function loadLocalReplySignals(db, { endIndex, sinceDate } = {}) {
  if (!Number.isInteger(endIndex) || endIndex < 0) throw new TypeError("endIndex must be a non-negative integer");
  const lowerBound = sinceDate ? shiftDay(sinceDate, -1) : null;
  const rows = lowerBound
    ? db.prepare(`
      SELECT id, message_id, subject, from_addr, from_name, to_addr, to_list,
             date, in_reply_to, direction
      FROM emails
      WHERE direction = 'outbound' AND id <= ? AND date >= ?
      ORDER BY id ASC
    `).all(endIndex, lowerBound)
    : db.prepare(`
      SELECT id, message_id, subject, from_addr, from_name, to_addr, to_list,
             date, in_reply_to, direction
      FROM emails
      WHERE direction = 'outbound' AND id <= ?
      ORDER BY id ASC
    `).all(endIndex);
  return rows
    .filter((row) => !sinceDate || cstDateFromTimestamp(row.date) >= sinceDate)
    .map(mapOutboundRow);
}

function patrolPayload(emails, generatedAt) {
  const levelCounts = { P0: 0, P1: 0, P2: 0 };
  const aiRelated = [];
  const output = emails.map((email) => {
    const level = fallbackLevel(email);
    levelCounts[level] += 1;
    if (/AI|智能|Agent|网关|开发者平台/.test(`${email.subject} ${email.text || ""}`)) aiRelated.push(email);
    const deadlines = extractDeadlines(email.text || "");
    const atts = email.attachments || [];
    const peers = email.thread_peers || [];
    const textLimit = level === "P0" ? 4000 : level === "P1" ? 2000 : 500;
    return {
      db_id: email.db_id,
      mail_index: email.mail_index,
      api_mid: email.api_mid || null,
      message_id: email.message_id,
      subject: email.subject,
      from: email.from,
      to: email.to,
      cc: email.cc,
      date: email.date,
      is_read: email.is_read,
      level,
      has_attachment: atts.length > 0,
      attachment_names: atts.map((a) => a.filename).filter(Boolean),
      attachment_ids: atts.map((a) => a.remoteId).filter(Boolean),
      text: (email.text || "").slice(0, textLimit),
      text_truncated: (email.text || "").length > textLimit,
      to_list: email.to_list,
      cc_list: email.cc_list,
      _source: "local-db",
      attachment_summaries: atts.map((a) => ({
        filename: a.filename,
        size: a.size,
        content_summary: a.contentSummary || null,
        downloaded: Boolean(a.parsedPath),
        category: a.category || null,
      })),
      thread_peers: peers.map((peer) => ({
        subject: peer.subject,
        from: peer.from,
        date: peer.date,
        level: peer.level,
      })),
      sender_history: email.sender_history,
      thread_id: email.thread_id || null,
      in_reply_to: email.in_reply_to || null,
      references_hdr: email.references_hdr || null,
      deadlines,
      analysis_hints: buildAnalysisHints(level, email, atts, deadlines, peers),
    };
  });
  const globalHints = [];
  if (levelCounts.P0 + levelCounts.P1 > 0) {
    globalHints.push("P0/P1邮件必须基于正文内容分析，禁止只用subject+from");
    globalHints.push("卡片末尾必须有行动项section，列出所有需要采取的行动");
  }
  if (aiRelated.length >= 2) {
    globalHints.push("发现" + aiRelated.length + "封AI相关邮件（"
      + aiRelated.map((email) => "《" + email.subject.slice(0, 20) + "》").join(" / ")
      + "）— 检查跨邮件关联");
  }
  return {
    fetched_at: generatedAt,
    _global_hints: globalHints,
    level_counts: levelCounts,
    emails: output,
  };
}

export function buildCanonicalEnvelope({ pipeline, run, payload, generatedAt = new Date().toISOString() }) {
  if (pipeline !== "patrol" && pipeline !== "daily") throw new TypeError(`Unknown pipeline: ${pipeline}`);
  if (!run || typeof run.runId !== "string") throw new TypeError("run.runId is required");
  const emails = Array.isArray(payload?.emails) ? payload.emails : [];
  return {
    ...payload,
    schema_version: 2,
    pipeline,
    source: "local-db",
    run_id: run.runId,
    cursor: {
      start_exclusive: run.startIndex,
      end_inclusive: run.endIndex,
      committed: false,
    },
    generated_at: generatedAt,
    new_count: emails.length,
  };
}

export function buildPatrolBriefing({ emails, run, generatedAt = new Date().toISOString() }) {
  return buildCanonicalEnvelope({
    pipeline: "patrol",
    run,
    payload: patrolPayload(emails || [], generatedAt),
    generatedAt,
  });
}

export function buildDailyBriefing({ emails, sentEmails = [], attAnalysis = [], date, run, generatedAt = new Date().toISOString() }) {
  const payload = buildBriefing(emails || [], attAnalysis || [], date, sentEmails || []);
  return {...buildCanonicalEnvelope({ pipeline: "daily", run, payload, generatedAt }),analysis_contract:'agent-analysis-v2'};
}
