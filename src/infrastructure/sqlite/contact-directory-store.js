/**
 * Contact directory store — SQLite queries, history/OAB scoring and ranking.
 *
 * Infrastructure layer: external adapters (config, contact bindings, pinyin)
 * are injected by the legacy facade src/services/contact-directory.js.
 */
import { nonSpamEmailSqlPredicate } from "./mail-query-sql.js";
import { isAgentHandoffCaller } from "../../domain/agent-handoff/cli-command-policy.js";

let contactDirectoryDeps = {};
export function configureContactDirectoryStore(dependencies) {
  contactDirectoryDeps = { ...contactDirectoryDeps, ...dependencies };
}

export const HISTORY_ACTIVE_THRESHOLD = 0.5;
export const HISTORY_HALF_LIFE_DAYS = 30;
export const HISTORY_ROLE_WEIGHTS = Object.freeze({
  to: 1.0,
  cc: 0.45,
  bcc: 0.3,
});
export const COOCCURRENCE_ACTIVE_THRESHOLD = 0.5;
export const COOCCURRENCE_MAX_GROUP_SIZE = 20;
const MAX_CONTEXT_EMAILS = 20;
const DAY_MS = 86_400_000;
const BARE_EMAIL_RE = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const ANGLE_EMAIL_RE = /<([^<>@\s]+@[^<>@\s]+)>/g;

function splitAddressTokens(raw) {
  const tokens = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of String(raw || "")) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if ((ch === "," || ch === ";") && !inQuotes) {
      if (current.trim()) tokens.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

function cleanDisplayName(raw) {
  return String(raw || "").trim().replace(/^["']+|["']+$/gu, "").trim();
}

function recordAddressEntry(entries, byEmail, email, name) {
  const normalized = contactDirectoryDeps.normalizeContactEmail(email);
  if (!normalized || !contactDirectoryDeps.isContactEmail(normalized)) return;
  const cleanName = cleanDisplayName(name);
  const existing = byEmail.get(normalized);
  if (existing) {
    if (!existing.name && cleanName) existing.name = cleanName;
    return;
  }
  const entry = { email: normalized, name: cleanName };
  byEmail.set(normalized, entry);
  entries.push(entry);
}

function extractAddressEntriesFromHeader(headerValue) {
  if (!headerValue) return [];
  const entries = [];
  const byEmail = new Map();
  for (const token of splitAddressTokens(headerValue)) {
    const angleMatches = [...token.matchAll(ANGLE_EMAIL_RE)];
    if (angleMatches.length > 0) {
      for (let i = 0; i < angleMatches.length; i += 1) {
        const match = angleMatches[i];
        const prefix = i === 0 ? token.slice(0, match.index) : "";
        recordAddressEntry(entries, byEmail, match[1], prefix);
      }
      continue;
    }
    for (const candidate of (token.match(BARE_EMAIL_RE) || [])) {
      recordAddressEntry(entries, byEmail, candidate, "");
    }
  }
  return entries;
}

export function extractEmailsFromHeader(headerValue) {
  return extractAddressEntriesFromHeader(headerValue).map((entry) => entry.email);
}

function extractAddressEntriesFromJsonList(rawJson) {
  if (!rawJson) return [];
  let parsed = rawJson;
  if (typeof rawJson === "string") {
    const trimmed = rawJson.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return extractAddressEntriesFromHeader(trimmed);
    }
  }
  if (!Array.isArray(parsed)) {
    return typeof parsed === "string" ? extractAddressEntriesFromHeader(parsed) : [];
  }
  const entries = [];
  const byEmail = new Map();
  for (const item of parsed) {
    if (typeof item === "string") {
      for (const entry of extractAddressEntriesFromHeader(item)) {
        recordAddressEntry(entries, byEmail, entry.email, entry.name);
      }
      continue;
    }
    const rawEmail = item?.email || item?.address || item?.addr || "";
    const explicitName = item?.name || item?.display_name || item?.displayName || "";
    for (const entry of extractAddressEntriesFromHeader(rawEmail)) {
      recordAddressEntry(entries, byEmail, entry.email, explicitName || entry.name);
    }
  }
  return entries;
}

export function parseTimestampMs(raw) {
  if (raw == null || raw === "") return null;
  if (raw instanceof Date) {
    const t = raw.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (!Number.isFinite(num)) return null;
    return text.length <= 10 ? num * 1000 : num;
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
    ? `${text.replace(" ", "T")}Z`
    : text;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function computeSelectionDecay(timestampMs, nowMs = Date.now()) {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) return 0;
  const ageDays = Math.max(0, (nowMs - timestampMs) / DAY_MS);
  return Math.pow(0.5, ageDays / HISTORY_HALF_LIFE_DAYS);
}

export function computeGroupAttenuation(recipientCount) {
  if (!Number.isFinite(recipientCount) || recipientCount <= 1) return 1;
  return 1 / Math.sqrt(recipientCount);
}

export function computeCooccurrencePairWeight(weightA, weightB, groupSize, decay) {
  if (
    !Number.isFinite(weightA)
    || !Number.isFinite(weightB)
    || weightA <= 0
    || weightB <= 0
    || !Number.isFinite(groupSize)
    || groupSize < 2
    || groupSize > COOCCURRENCE_MAX_GROUP_SIZE
    || !Number.isFinite(decay)
    || decay <= 0
  ) {
    return 0;
  }
  return Math.sqrt(weightA * weightB) * (1 / (groupSize - 1)) * decay;
}

export function parseOrgSegments(value) {
  if (typeof value !== "string") return [];
  return value.split("/").map((segment) => segment.trim()).filter(Boolean);
}

export function normalizeOrgPath(value) {
  return parseOrgSegments(value).join("/");
}

export function computeOrgProximity(selfSegments, candSegments) {
  const selfList = Array.isArray(selfSegments) ? selfSegments : [];
  const candList = Array.isArray(candSegments) ? candSegments : [];
  const hasOrg = candList.length > 0 ? 1 : 0;
  if (selfList.length === 0) {
    return { orgLcp: 0, hasOrg, orgDistance: 0 };
  }
  if (candList.length === 0) {
    return { orgLcp: 0, hasOrg: 0, orgDistance: Number.MAX_SAFE_INTEGER };
  }
  const limit = Math.min(selfList.length, candList.length);
  let orgLcp = 0;
  while (orgLcp < limit && selfList[orgLcp].toLowerCase() === candList[orgLcp].toLowerCase()) {
    orgLcp += 1;
  }
  const orgDistance = (selfList.length - orgLcp) + (candList.length - orgLcp);
  return { orgLcp, hasOrg: 1, orgDistance };
}

function addCandidate(candidates, seen, { name, email, source, duty = "", dept = "", location = "" }) {
  const normalizedEmail = contactDirectoryDeps.normalizeContactEmail(email);
  if (!normalizedEmail || seen.has(normalizedEmail)) return;
  seen.add(normalizedEmail);
  const normalizedDept = normalizeOrgPath(location) || normalizeOrgPath(dept);
  candidates.push({
    name: name || "",
    email: normalizedEmail,
    source,
    ...(duty ? { duty } : {}),
    ...(normalizedDept ? { dept: normalizedDept } : {}),
  });
}

const ASCII_LETTER_RE = /[a-zA-Z]/;

function scoreContactMatch(
  name,
  email,
  duty,
  dept,
  query,
  lowerQuery,
  allowPinyin = ASCII_LETTER_RE.test(query),
) {
  const cleanName = (name || "").trim();
  const cleanEmail = (email || "").trim().toLowerCase();
  let score = 0;

  // 1. 中文完全匹配
  if (cleanName === query) return 100;
  // 2. 中文前缀匹配
  if (cleanName.startsWith(query)) score = Math.max(score, 95);
  // 3. 中文包含
  else if (cleanName.includes(query)) score = Math.max(score, 85);

  // 4. 拼音及首字母匹配（仅当查询含英文字母时触发；pinyin-pro 支持生僻字、多音姓氏、首字母与全拼）
  if (allowPinyin && cleanName) {
    const match = contactDirectoryDeps.matchPinyin(cleanName, query);
    if (Array.isArray(match) && match.length > 0) {
      const start = match[0];
      const end = match[match.length - 1];
      if (start === 0 && end === cleanName.length - 1) {
        score = Math.max(score, 92); // 拼音首字母完全对应全名，或全拼覆盖全名
      } else if (start === 0) {
        score = Math.max(score, 82); // 拼音前缀匹配
      } else {
        score = Math.max(score, 72); // 拼音中段匹配
      }
    }
  }

  // 5. 邮箱前缀/用户名匹配
  const atIndex = cleanEmail.indexOf("@");
  const username = atIndex >= 0 ? cleanEmail.slice(0, atIndex) : cleanEmail;
  if (username === lowerQuery) {
    score = Math.max(score, 78);
  } else if (username.startsWith(lowerQuery)) {
    score = Math.max(score, 68);
  } else if (cleanEmail.includes(lowerQuery)) {
    score = Math.max(score, 50);
  }

  // 6. 职务或部门包含（大小写无关）
  const lowerDuty = String(duty || "").toLowerCase();
  const lowerDept = String(dept || "").toLowerCase();
  if ((lowerDuty && lowerDuty.includes(lowerQuery)) || (lowerDept && lowerDept.includes(lowerQuery))) {
    score = Math.max(score, 40);
  }

  return score;
}

const dbOabCache = new WeakMap();
const dbSelectionCache = new WeakMap();
const dbHistoryContactsCache = new WeakMap();

const SELECTION_CACHE_TTL_MS = 60_000;
const OUTBOUND_HISTORY_SCAN_LIMIT = 5000;
const DATELESS_SEND_DECAY = 0.15;

function getTableColumns(db, tableName) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set(rows.map((row) => String(row.name || "").toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
}

function resolveNormalizedUserEmail(options = {}) {
  const effectiveUserEmail = options.userEmail !== undefined
    ? options.userEmail
    : (contactDirectoryDeps.config.user.email || contactDirectoryDeps.config.credentials.account || "");
  return contactDirectoryDeps.normalizeContactEmail(effectiveUserEmail);
}

function addCooccurrenceEdge(cooccurrence, fromEmail, toEmail, delta) {
  let peers = cooccurrence.get(fromEmail);
  if (!peers) {
    peers = new Map();
    cooccurrence.set(fromEmail, peers);
  }
  peers.set(toEmail, (peers.get(toEmail) ?? 0) + delta);
}

function accumulateSendEvent(
  historyScores,
  cooccurrence,
  knownNames,
  { toEntries, ccEntries, bccEntries, timestampMs, nowMs, normalizedUserEmail },
) {
  const roleByEmail = new Map();
  const coRoleByEmail = new Map();
  const applyRoleList = (entries, weight, includeInCooccurrence) => {
    for (const entry of entries) {
      const email = entry?.email;
      if (!email || email === normalizedUserEmail) continue;
      if (entry.name && !knownNames.has(email)) {
        knownNames.set(email, entry.name);
      }
      const prev = roleByEmail.get(email) ?? 0;
      if (weight > prev) roleByEmail.set(email, weight);
      if (includeInCooccurrence) {
        const prevCo = coRoleByEmail.get(email) ?? 0;
        if (weight > prevCo) coRoleByEmail.set(email, weight);
      }
    }
  };
  applyRoleList(toEntries, HISTORY_ROLE_WEIGHTS.to, true);
  applyRoleList(ccEntries, HISTORY_ROLE_WEIGHTS.cc, true);
  applyRoleList(bccEntries, HISTORY_ROLE_WEIGHTS.bcc, false);
  if (roleByEmail.size === 0) return;

  const groupAttenuation = computeGroupAttenuation(roleByEmail.size);
  const decay = timestampMs != null
    ? computeSelectionDecay(timestampMs, nowMs)
    : DATELESS_SEND_DECAY;

  for (const [email, roleWeight] of roleByEmail) {
    const delta = roleWeight * groupAttenuation * decay;
    if (delta > 0) {
      historyScores.set(email, (historyScores.get(email) ?? 0) + delta);
    }
  }

  if (coRoleByEmail.size >= 2 && coRoleByEmail.size <= COOCCURRENCE_MAX_GROUP_SIZE) {
    const participants = Array.from(coRoleByEmail.entries());
    const groupSize = participants.length;
    for (let i = 0; i < groupSize; i += 1) {
      const [emailA, weightA] = participants[i];
      for (let j = i + 1; j < groupSize; j += 1) {
        const [emailB, weightB] = participants[j];
        const edgeDelta = computeCooccurrencePairWeight(weightA, weightB, groupSize, decay);
        if (edgeDelta > 0) {
          addCooccurrenceEdge(cooccurrence, emailA, emailB, edgeDelta);
          addCooccurrenceEdge(cooccurrence, emailB, emailA, edgeDelta);
        }
      }
    }
  }
}

function buildSelectionFingerprint(db, schemas) {
  const parts = [];
  if (schemas.bindings.has("normalized_name") && schemas.bindings.has("email")) {
    try {
      const updatedExpr = schemas.bindings.has("updated_at") ? "COALESCE(MAX(updated_at), '')" : "''";
      const row = db.prepare(
        `SELECT COUNT(*) AS c, ${updatedExpr} AS m, COALESCE(GROUP_CONCAT(normalized_name || '=' || email, ','), '') AS g FROM contact_bindings`,
      ).get();
      parts.push(`b:${row?.c ?? 0}:${row?.m ?? ""}:${row?.g ?? ""}`);
    } catch {
      parts.push("b:err");
    }
  }
  if (schemas.emails.has("direction")) {
    try {
      const row = db.prepare(
        "SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m FROM emails WHERE direction = 'outbound'",
      ).get();
      parts.push(`e:${row?.c ?? 0}:${row?.m ?? 0}`);
    } catch {
      parts.push("e:err");
    }
  }
  if (schemas.compose.has("compose_id") && schemas.compose.has("status")) {
    try {
      const updatedExpr = schemas.compose.has("updated_at") ? "COALESCE(MAX(updated_at), '')" : "''";
      const sentExpr = schemas.compose.has("sent_at") ? "COALESCE(MAX(sent_at), '')" : "''";
      const row = db.prepare(
        `SELECT COUNT(*) AS c, ${updatedExpr} AS u, ${sentExpr} AS s FROM human_compose_sessions WHERE status IN ('sent_verified', 'sent_unverified')`,
      ).get();
      parts.push(`c:${row?.c ?? 0}:${row?.u ?? ""}:${row?.s ?? ""}`);
    } catch {
      parts.push("c:err");
    }
  }
  if (schemas.drafts.has("draft_id") && schemas.drafts.has("status")) {
    try {
      const updatedExpr = schemas.drafts.has("updated_at") ? "COALESCE(MAX(updated_at), '')" : "''";
      const row = db.prepare(
        `SELECT COUNT(*) AS c, ${updatedExpr} AS u FROM mail_drafts WHERE status IN ('sent', 'sent_unverified')`,
      ).get();
      parts.push(`d:${row?.c ?? 0}:${row?.u ?? ""}`);
    } catch {
      parts.push("d:err");
    }
  }
  return parts.join("|");
}

function getCachedSelectionProfile(db, nowMs, normalizedUserEmail) {
  const emptyProfile = {
    boundByName: new Map(),
    historyScores: new Map(),
    cooccurrence: new Map(),
    knownNames: new Map(),
  };
  if (!db) return emptyProfile;

  const schemas = {
    bindings: getTableColumns(db, "contact_bindings"),
    emails: getTableColumns(db, "emails"),
    compose: getTableColumns(db, "human_compose_sessions"),
    drafts: getTableColumns(db, "mail_drafts"),
    revisions: getTableColumns(db, "mail_draft_revisions"),
  };
  const fingerprint = buildSelectionFingerprint(db, schemas);
  const cached = dbSelectionCache.get(db);
  if (
    cached
    && fingerprint
    && cached.fingerprint === fingerprint
    && cached.userEmail === normalizedUserEmail
    && Math.abs(nowMs - cached.nowMs) < SELECTION_CACHE_TTL_MS
  ) {
    return cached.data;
  }

  const boundByName = new Map();
  const historyScores = new Map();
  const cooccurrence = new Map();
  const knownNames = new Map();
  const sendEvents = [];
  const eventsByApiMid = new Map();
  const eventsByMessageId = new Map();

  function rememberSend(apiMid, messageId, event) {
    if (apiMid) eventsByApiMid.set(apiMid, event);
    if (messageId) eventsByMessageId.set(messageId, event);
    sendEvents.push(event);
  }

  function rememberLocalSend(row) {
    const apiMid = String(row.sent_api_mid || "").trim();
    const messageId = String(row.sent_rfc_message_id || "").trim();
    const existing = eventsByApiMid.get(apiMid) ?? eventsByMessageId.get(messageId);
    if (existing) {
      // A synced outbound copy supplies To/Cc but does not retain the local Bcc list.
      if (!existing.bccEntries.length) {
        existing.bccEntries = extractAddressEntriesFromJsonList(row.bcc_json);
      }
      return;
    }
    rememberSend(apiMid, messageId, {
      to: row.to_json,
      cc: row.cc_json,
      readRecipients: extractAddressEntriesFromJsonList,
      bccEntries: extractAddressEntriesFromJsonList(row.bcc_json),
      timestampMs: parseTimestampMs(row.sent_at) ?? parseTimestampMs(row.updated_at),
    });
  }

  // 1. Explicit bindings from contact_bindings
  if (schemas.bindings.has("normalized_name") && schemas.bindings.has("email")) {
    try {
      const displayCol = schemas.bindings.has("display_name") ? ", display_name" : "";
      for (const row of db.prepare(`SELECT normalized_name, email${displayCol} FROM contact_bindings`).all()) {
        const key = contactDirectoryDeps.normalizeContactName(row.normalized_name);
        const email = contactDirectoryDeps.normalizeContactEmail(row.email);
        if (key && email && contactDirectoryDeps.isContactEmail(email)) {
          boundByName.set(key, email);
          const displayName = cleanDisplayName(row.display_name);
          if (displayName && !knownNames.has(email)) {
            knownNames.set(email, displayName);
          }
        }
      }
    } catch {
      // Optional table in minimal fixtures
    }
  }

  // 2. Outbound emails
  if (schemas.emails.has("direction") && (schemas.emails.has("to_addr") || schemas.emails.has("cc_addr"))) {
    try {
      const cols = [
        schemas.emails.has("message_id") ? "message_id" : "NULL AS message_id",
        schemas.emails.has("api_mid") ? "api_mid" : "NULL AS api_mid",
        schemas.emails.has("to_addr") ? "to_addr" : "NULL AS to_addr",
        schemas.emails.has("cc_addr") ? "cc_addr" : "NULL AS cc_addr",
        schemas.emails.has("date") ? "date" : "NULL AS date",
        schemas.emails.has("created_at") ? "created_at" : "NULL AS created_at",
      ];
      const rows = db.prepare(
        `SELECT ${cols.join(", ")} FROM emails WHERE direction = 'outbound' ORDER BY id DESC LIMIT ${OUTBOUND_HISTORY_SCAN_LIMIT}`,
      ).all();
      for (const row of rows) {
        const apiMid = String(row.api_mid || "").trim();
        const messageId = String(row.message_id || "").trim();
        rememberSend(apiMid, messageId, {
          to: row.to_addr,
          cc: row.cc_addr,
          readRecipients: extractAddressEntriesFromHeader,
          bccEntries: [],
          timestampMs: parseTimestampMs(row.date) ?? parseTimestampMs(row.created_at),
        });
      }
    } catch {
      // Optional table/columns in minimal fixtures
    }
  }

  // 3. Sent human compose sessions (deduplicated against outbound emails)
  if (schemas.compose.has("compose_id") && schemas.compose.has("status")) {
    try {
      const cols = [
        schemas.compose.has("to_json") ? "to_json" : "NULL AS to_json",
        schemas.compose.has("cc_json") ? "cc_json" : "NULL AS cc_json",
        schemas.compose.has("bcc_json") ? "bcc_json" : "NULL AS bcc_json",
        schemas.compose.has("sent_api_mid") ? "sent_api_mid" : "NULL AS sent_api_mid",
        schemas.compose.has("sent_rfc_message_id") ? "sent_rfc_message_id" : "NULL AS sent_rfc_message_id",
        schemas.compose.has("sent_at") ? "sent_at" : "NULL AS sent_at",
        schemas.compose.has("updated_at") ? "updated_at" : "NULL AS updated_at",
      ];
      const rows = db.prepare(
        `SELECT ${cols.join(", ")} FROM human_compose_sessions WHERE status IN ('sent_verified', 'sent_unverified') ORDER BY COALESCE(sent_at, updated_at) DESC LIMIT ${OUTBOUND_HISTORY_SCAN_LIMIT}`,
      ).all();
      for (const row of rows) rememberLocalSend(row);
    } catch {
      // Optional table
    }
  }

  // 4. Sent mail drafts + revisions (deduplicated against emails & human compose sessions)
  if (
    schemas.drafts.has("draft_id")
    && schemas.drafts.has("status")
    && schemas.revisions.has("revision_id")
  ) {
    try {
      const cols = [
        schemas.revisions.has("to_json") ? "r.to_json" : "NULL AS to_json",
        schemas.revisions.has("cc_json") ? "r.cc_json" : "NULL AS cc_json",
        schemas.revisions.has("bcc_json") ? "r.bcc_json" : "NULL AS bcc_json",
        schemas.drafts.has("sent_api_mid") ? "d.sent_api_mid" : "NULL AS sent_api_mid",
        schemas.drafts.has("sent_rfc_message_id") ? "d.sent_rfc_message_id" : "NULL AS sent_rfc_message_id",
        schemas.drafts.has("updated_at") ? "d.updated_at" : "NULL AS updated_at",
      ];
      const rows = db.prepare(
        `SELECT ${cols.join(", ")}
         FROM mail_drafts d
         JOIN mail_draft_revisions r
           ON COALESCE(d.approved_revision_id, d.current_revision_id) = r.revision_id
         WHERE d.status IN ('sent', 'sent_unverified')
         ORDER BY d.updated_at DESC
         LIMIT ${OUTBOUND_HISTORY_SCAN_LIMIT}`,
      ).all();
      for (const row of rows) rememberLocalSend(row);
    } catch {
      // Optional table
    }
  }

  for (const event of sendEvents) {
    accumulateSendEvent(historyScores, cooccurrence, knownNames, {
      toEntries: event.readRecipients(event.to),
      ccEntries: event.readRecipients(event.cc),
      bccEntries: event.bccEntries,
      timestampMs: event.timestampMs,
      nowMs,
      normalizedUserEmail,
    });
  }

  const data = { boundByName, historyScores, cooccurrence, knownNames };
  if (fingerprint) {
    dbSelectionCache.set(db, {
      data,
      fingerprint,
      userEmail: normalizedUserEmail,
      nowMs,
    });
  }
  return data;
}

/**
 * 历史来源（发件人 / 收件人）每次查询读取的行数预算。
 *
 * 这两路原来分别用"最近 500 封邮件"和 `to_addr LIKE ?` 预筛来压成本，实测下来两者都不划算：
 * `LIKE` 那条没有索引可用，必须扫全表（本机 3.7ms，合成 30 万行 74ms），而且只认中文字面，
 * 于是"只当过收件人、从没当过发件人、又不在通讯簿"的人用拼音搜不到；"最近 500 封"则直接
 * 丢掉窗口外的老面孔 —— 本机 1411 封邮件里就有 13 个非通讯簿发件人、51 个只当过收件人的人
 * 查不出来，而这些人恰恰是通讯簿覆盖不到的外部联系人。
 *
 * 改成按行数自适应：存档小于阈值时读全量（覆盖整份存档），超过阈值退回"最近 N 行"，
 * 让查询延迟只跟预算有关、跟邮箱大小无关。实测（本机 1411 行 / 合成 30 万行，各取三次最优）：
 *
 *   查询                          1411 行   30 万行
 *   发件人 GROUP BY 全量           0.8ms    233.6ms
 *   发件人 GROUP BY 预算内         0.8ms      0.8ms
 *   收件人 解析全量                7.7ms    322.7ms
 *   收件人 解析预算内              8.4ms      5.1ms
 *
 * 要做到"任意规模都全量且更快"，下一步得把姓名/邮箱物化成一张联系人表、查询只读那张表
 * （实测查询端能降到 ~2ms），但那需要额外的构建、刷新与回退生命周期，本轮不做。
 */
const HISTORY_FULL_SCAN_MAX_ROWS = 20000;
const HISTORY_RECENT_ROW_BUDGET = 5000;

/**
 * 缓存 entities 与 emails 中的历史联系人的原始 { name, email } 列表，避免每次按键防抖都重扫 SQLite
 * 与正则拆解数千行邮件头；通过表行数 + MAX(id) 指纹自动失效。
 */
function getCachedHistoryContacts(db) {
  const empty = { entities: [], senders: [], recipients: [] };
  if (!db) return empty;

  const agentHandoff = isAgentHandoffCaller();

  let entityKey = "ent:none";
  let hasEntities = false;
  try {
    const row = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m FROM entities").get();
    entityKey = `ent:${row?.c ?? 0}:${row?.m ?? 0}`;
    hasEntities = true;
  } catch {
    hasEntities = false;
  }

  let emailKey = "e:none";
  let hasEmails = false;
  let emailTotal = 0;
  try {
    const row = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m FROM emails").get();
    emailTotal = Number(row?.c ?? 0);
    emailKey = `e:${emailTotal}:${row?.m ?? 0}`;
    hasEmails = true;
  } catch {
    hasEmails = false;
  }

  let spamKey = "|ah:0";
  if (agentHandoff) {
    let triagePart = "t:none";
    try {
      const row = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS u FROM email_triage").get();
      triagePart = `t:${row?.c ?? 0}:${row?.u ?? ""}`;
    } catch {
      triagePart = "t:none";
    }
    let classPart = "cl:none";
    try {
      const row = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m FROM classifications").get();
      classPart = `cl:${row?.c ?? 0}:${row?.m ?? 0}`;
    } catch {
      classPart = "cl:none";
    }
    let eePart = "ee:none";
    try {
      const row = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(email_id), 0) AS m FROM email_entities").get();
      eePart = `ee:${row?.c ?? 0}:${row?.m ?? 0}`;
    } catch {
      eePart = "ee:none";
    }
    spamKey = `|ah:1|${triagePart}|${classPart}|${eePart}`;
  }

  const fingerprint = `${entityKey}|${emailKey}${spamKey}`;
  const now = Date.now();
  const cached = dbHistoryContactsCache.get(db);
  if (cached && cached.fingerprint === fingerprint && (now - cached.timestamp < SELECTION_CACHE_TTL_MS)) {
    return cached.data;
  }

  const entities = [];
  if (hasEntities) {
    try {
      if (agentHandoff && hasEmails) {
        const extractExactNormalizedEmails = (raw) => {
          if (!raw) return [];
          const out = [];
          for (const token of splitAddressTokens(raw)) {
            const angleMatches = [...token.matchAll(ANGLE_EMAIL_RE)];
            if (angleMatches.length > 0) {
              for (const match of angleMatches) {
                const email = String(match[1] || "").trim().toLowerCase();
                if (email) out.push(email);
              }
            } else {
              for (const bare of (token.match(BARE_EMAIL_RE) || [])) {
                const email = String(bare || "").trim().toLowerCase();
                if (email) out.push(email);
              }
            }
          }
          return out;
        };

        const cleanAddrs = new Set();
        const spamAddrs = new Set();
        for (const row of db.prepare(`
          SELECT e.from_addr, e.to_addr, e.cc_addr,
                 CASE WHEN ${nonSpamEmailSqlPredicate("e")} THEN 0 ELSE 1 END AS is_spam
          FROM emails e
        `).all()) {
          const targetSet = row.is_spam ? spamAddrs : cleanAddrs;
          for (const field of [row.from_addr, row.to_addr, row.cc_addr]) {
            for (const addr of extractExactNormalizedEmails(field)) {
              targetSet.add(addr);
            }
          }
        }

        const cleanEntityIds = new Set();
        const spamEntityIds = new Set();
        let hasEmailEntities = false;
        try {
          hasEmailEntities = Boolean(
            db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'email_entities' LIMIT 1").get(),
          );
        } catch {
          hasEmailEntities = false;
        }
        if (hasEmailEntities) {
          for (const row of db.prepare(`
            SELECT ee.entity_id,
                   CASE WHEN ${nonSpamEmailSqlPredicate("e")} THEN 0 ELSE 1 END AS is_spam
            FROM email_entities ee
            JOIN emails e ON e.id = ee.email_id
          `).all()) {
            if (row.is_spam) spamEntityIds.add(row.entity_id);
            else cleanEntityIds.add(row.entity_id);
          }
        }

        const entityRows = db.prepare("SELECT id, name, email_addr AS email FROM entities").all();
        for (const contact of entityRows) {
          const normalizedEmail = contact.email ? String(contact.email).trim().toLowerCase() : "";
          const hasSpam = spamEntityIds.has(contact.id) || (normalizedEmail !== "" && spamAddrs.has(normalizedEmail));
          const hasClean = cleanEntityIds.has(contact.id) || (normalizedEmail !== "" && cleanAddrs.has(normalizedEmail));
          if (hasSpam && !hasClean) continue;
          entities.push({ name: contact.name, email: contact.email });
        }
      } else {
        const entityRows = db.prepare("SELECT name, email_addr AS email FROM entities").all();
        for (const contact of entityRows) {
          entities.push({ name: contact.name, email: contact.email });
        }
      }
    } catch {
      // Entities table is optional
    }
  }

  const senders = [];
  const recipients = [];
  if (hasEmails) {
    const historyBudget = Number.isFinite(emailTotal) && emailTotal > HISTORY_FULL_SCAN_MAX_ROWS
      ? HISTORY_RECENT_ROW_BUDGET
      : null;
    const spamFilter = agentHandoff ? ` AND ${nonSpamEmailSqlPredicate("e")}` : "";

    // 历史发件人：SQL 侧按地址去重，MAX(id) 取最近一条姓名
    try {
      const source = historyBudget
        ? `(SELECT e.id, e.from_addr, e.from_name FROM emails e WHERE e.from_addr IS NOT NULL${spamFilter} ORDER BY e.id DESC LIMIT ${historyBudget})`
        : `(SELECT e.id, e.from_addr, e.from_name FROM emails e WHERE e.from_addr IS NOT NULL${spamFilter})`;
      for (const contact of db.prepare(
        `SELECT from_addr AS email, from_name AS name, MAX(id) FROM ${source} GROUP BY from_addr`,
      ).all()) {
        senders.push({ name: contact.name, email: contact.email });
      }
    } catch {
      // Emails table is optional
    }

    // 历史收件人 / 抄送人：读原始头再按地址去重
    try {
      const rows = db.prepare(
        historyBudget
          ? `SELECT e.to_addr, e.cc_addr FROM emails e WHERE (e.to_addr IS NOT NULL OR e.cc_addr IS NOT NULL)${spamFilter} ORDER BY e.id DESC LIMIT ${historyBudget}`
          : `SELECT e.to_addr, e.cc_addr FROM emails e WHERE 1=1${spamFilter} ORDER BY e.id DESC`,
      ).all();
      const addresses = new Map();
      for (const row of rows) {
        for (const field of [row.to_addr, row.cc_addr]) {
          for (const match of String(field || "").matchAll(/([^<,]+)<([^>]+)>/g)) {
            const email = match[2].trim().toLowerCase();
            if (!email || addresses.has(email)) continue;
            addresses.set(email, match[1].trim());
          }
        }
      }
      for (const [email, name] of addresses) {
        recipients.push({ name, email });
      }
    } catch {
      // Emails address matching optional
    }
  }

  const data = { entities, senders, recipients };
  dbHistoryContactsCache.set(db, { data, fingerprint, timestamp: now });
  return data;
}

/**
 * 只接受正整数上限；其他值（含 undefined/NaN）表示"不截断"，保持旧调用方行为。
 * HTTP 路由与 CLI 的候选数量要求不同，上限由调用方决定，服务层不预设默认值。
 */
function normalizeLimit(value) {
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1) return null;
  return limit;
}

function getCachedOabData(db) {
  let cached = dbOabCache.get(db);
  const now = Date.now();
  if (cached && (now - cached.timestamp < 30000)) {
    return cached.data;
  }
  let rawRows = [];
  let queryOk = false;
  try {
    rawRows = db.prepare("SELECT name, email, duty, dept FROM oab_contacts").all();
    queryOk = true;
  } catch {
    return { rows: [], byEmail: new Map(), deptOrder: new Map() };
  }
  const deptOrder = new Map();
  const byEmail = new Map();
  const rows = [];
  for (const contact of rawRows) {
    const normalizedEmail = contactDirectoryDeps.normalizeContactEmail(contact.email);
    const segments = parseOrgSegments(contact.dept);
    const normalizedDept = segments.join("/");
    let orgOrder = Number.MAX_SAFE_INTEGER;
    if (normalizedDept) {
      if (!deptOrder.has(normalizedDept)) {
        deptOrder.set(normalizedDept, deptOrder.size);
      }
      orgOrder = deptOrder.get(normalizedDept);
    }
    const parts = [];
    if (contact.duty) parts.push(contact.duty);
    const leafDept = segments.at(-1) || "";
    if (leafDept) parts.push(leafDept);
    const source = parts.length ? `oab (${parts.join(", ")})` : "oab";
    const entry = {
      name: contact.name || "",
      email: contact.email || "",
      normalizedEmail,
      duty: contact.duty || "",
      dept: normalizedDept,
      segments,
      orgOrder,
      source,
    };
    rows.push(entry);
    if (normalizedEmail && !byEmail.has(normalizedEmail)) {
      byEmail.set(normalizedEmail, entry);
    }
  }
  const data = { rows, byEmail, deptOrder };
  if (queryOk && rawRows.length > 0) {
    dbOabCache.set(db, { data, timestamp: now });
  }
  return data;
}

function resolveSelfOrgSegments(oab, options = {}) {
  if (typeof options.userDept === "string") {
    return parseOrgSegments(options.userDept);
  }
  const normalizedUserEmail = resolveNormalizedUserEmail(options);
  if (!normalizedUserEmail) return [];
  return oab.byEmail.get(normalizedUserEmail)?.segments ?? [];
}

export function resolveUserOrgPath(db, options = {}) {
  if (typeof options.userDept === "string") {
    return normalizeOrgPath(options.userDept);
  }
  if (!db) return "";
  const oab = getCachedOabData(db);
  return resolveSelfOrgSegments(oab, options).join("/");
}

function buildOrgMetrics(dept, selfSegments, deptOrder) {
  const segments = parseOrgSegments(dept);
  const normalizedDept = segments.join("/");
  const proximity = computeOrgProximity(selfSegments, segments);
  const orgOrder = normalizedDept
    ? (deptOrder.get(normalizedDept) ?? Number.MAX_SAFE_INTEGER - 1)
    : Number.MAX_SAFE_INTEGER;
  return {
    dept: normalizedDept,
    orgLcp: proximity.orgLcp,
    hasOrg: proximity.hasOrg,
    orgDistance: proximity.orgDistance,
    orgOrder,
  };
}

function normalizeContextEmails(contextEmails, normalizedUserEmail) {
  const rawList = Array.isArray(contextEmails)
    ? contextEmails
    : (typeof contextEmails === "string" ? contextEmails.split(",") : []);
  const contextSet = new Set();
  for (const item of rawList) {
    const email = contactDirectoryDeps.normalizeContactEmail(item);
    if (!email || !contactDirectoryDeps.isContactEmail(email) || email === normalizedUserEmail) continue;
    contextSet.add(email);
    if (contextSet.size >= MAX_CONTEXT_EMAILS) break;
  }
  return contextSet;
}

function buildSelectionMetrics({
  name,
  email,
  queryBindingEmail,
  selectionProfile,
  normalizedUserEmail,
  contextEmailSet,
  allowBindingBoost = true,
}) {
  let boundMatch = 0;
  if (allowBindingBoost) {
    if (queryBindingEmail && email === queryBindingEmail) {
      boundMatch = 2;
    } else {
      const candidateKey = contactDirectoryDeps.normalizeContactName(name);
      if (candidateKey && selectionProfile.boundByName.get(candidateKey) === email) {
        boundMatch = 1;
      }
    }
  }

  let cooccurrenceScore = 0;
  if (
    email
    && email !== normalizedUserEmail
    && contextEmailSet
    && contextEmailSet.size > 0
    && !contextEmailSet.has(email)
  ) {
    for (const ctx of contextEmailSet) {
      cooccurrenceScore += selectionProfile.cooccurrence.get(ctx)?.get(email) ?? 0;
    }
  }
  const cooccurrenceActive = cooccurrenceScore >= COOCCURRENCE_ACTIVE_THRESHOLD ? 1 : 0;
  const activeCooccurrenceScore = cooccurrenceActive ? cooccurrenceScore : 0;

  const historyScore = email && email !== normalizedUserEmail
    ? (selectionProfile.historyScores.get(email) ?? 0)
    : 0;
  const historyActive = historyScore >= HISTORY_ACTIVE_THRESHOLD ? 1 : 0;
  const activeHistoryScore = historyActive ? historyScore : 0;

  return {
    boundMatch,
    cooccurrenceScore,
    activeCooccurrenceScore,
    cooccurrenceActive,
    historyScore,
    activeHistoryScore,
    historyActive,
  };
}

function compareContactCandidates(a, b) {
  return (
    b.score - a.score
    || b.boundMatch - a.boundMatch
    || b.cooccurrenceActive - a.cooccurrenceActive
    || b.activeCooccurrenceScore - a.activeCooccurrenceScore
    || b.historyActive - a.historyActive
    || b.activeHistoryScore - a.activeHistoryScore
    || b.orgLcp - a.orgLcp
    || b.hasOrg - a.hasOrg
    || a.orgDistance - b.orgDistance
    || a.orgOrder - b.orgOrder
    || b.cooccurrenceScore - a.cooccurrenceScore
    || b.historyScore - a.historyScore
    || a.name.length - b.name.length
    || a.order - b.order
  );
}

function toPublicCandidate({ name, email, source, duty, dept }) {
  return {
    name,
    email,
    source,
    ...(duty ? { duty } : {}),
    ...(dept ? { dept } : {}),
  };
}

function collectLocalContactEntries(db, query, options = {}) {
  const value = String(query || "").trim();
  const oab = getCachedOabData(db);
  const selfSegments = resolveSelfOrgSegments(oab, options);
  const normalizedUserEmail = resolveNormalizedUserEmail(options);
  const nowMs = options.now !== undefined
    ? (parseTimestampMs(options.now) ?? Date.now())
    : Date.now();
  const selectionProfile = getCachedSelectionProfile(db, nowMs, normalizedUserEmail);
  const contextEmailSet = normalizeContextEmails(options.contextEmails, normalizedUserEmail);
  let queryBindingEmail = "";
  if (value && db) {
    try {
      const binding = contactDirectoryDeps.getContactBinding(db, value);
      if (binding?.email) queryBindingEmail = contactDirectoryDeps.normalizeContactEmail(binding.email);
    } catch {
      queryBindingEmail = "";
    }
  }
  if (!value) {
    return {
      entries: [],
      oab,
      selfSegments,
      selectionProfile,
      queryBindingEmail,
      normalizedUserEmail,
      contextEmailSet,
    };
  }

  const lowerValue = value.toLowerCase();
  const allowPinyin = ASCII_LETTER_RE.test(value);
  const candidatesMap = new Map();

  function collectCandidate(name, email, duty = "", dept = "", source = "local") {
    const normalizedEmail = contactDirectoryDeps.normalizeContactEmail(email);
    if (!normalizedEmail) return;
    const oabEntry = oab.byEmail.get(normalizedEmail);
    const effectiveDuty = duty || oabEntry?.duty || "";
    const effectiveDept = normalizeOrgPath(dept) || oabEntry?.dept || "";
    const score = scoreContactMatch(name, normalizedEmail, effectiveDuty, effectiveDept, value, lowerValue, allowPinyin);
    if (score <= 0) return;

    const existing = candidatesMap.get(normalizedEmail);
    if (!existing) {
      const metrics = buildOrgMetrics(effectiveDept, selfSegments, oab.deptOrder);
      candidatesMap.set(normalizedEmail, {
        name: name || "",
        email: normalizedEmail,
        duty: effectiveDuty,
        dept: metrics.dept,
        source,
        score,
        order: candidatesMap.size,
        orgLcp: metrics.orgLcp,
        hasOrg: metrics.hasOrg,
        orgDistance: metrics.orgDistance,
        orgOrder: metrics.orgOrder,
      });
    } else {
      if (score > existing.score) existing.score = score;
      if (!existing.duty && effectiveDuty) existing.duty = effectiveDuty;
      if (!existing.dept && effectiveDept) {
        const metrics = buildOrgMetrics(effectiveDept, selfSegments, oab.deptOrder);
        existing.dept = metrics.dept;
        existing.orgLcp = metrics.orgLcp;
        existing.hasOrg = metrics.hasOrg;
        existing.orgDistance = metrics.orgDistance;
        existing.orgOrder = metrics.orgOrder;
      }
      if (existing.source === "local" && source.startsWith("oab")) existing.source = source;
    }
  }

  // 1. OAB 企业通讯录
  for (const contact of oab.rows) {
    collectCandidate(contact.name, contact.email, contact.duty, contact.dept, contact.source);
  }

  // 2-4. Entities 与历史收/发件人（走表指纹缓存，避免每次按键重扫 emails 与正则解析）
  const historyContacts = getCachedHistoryContacts(db);
  for (const contact of historyContacts.entities) {
    collectCandidate(contact.name, contact.email, "", "", "local");
  }
  for (const contact of historyContacts.senders) {
    collectCandidate(contact.name, contact.email, "", "", "local");
  }
  for (const contact of historyContacts.recipients) {
    collectCandidate(contact.name, contact.email, "", "", "local");
  }

  const entries = Array.from(candidatesMap.values()).map((entry) => ({
    ...entry,
    ...buildSelectionMetrics({
      name: entry.name,
      email: entry.email,
      queryBindingEmail,
      selectionProfile,
      normalizedUserEmail,
      contextEmailSet,
    }),
  }));
  // 排序：匹配分 -> 显式绑定 -> 达标同组共现 -> 达标历史常用 -> 5 级组织架构 -> 未达标共现/历史 -> 短名 -> 相对稳定序
  entries.sort(compareContactCandidates);

  return {
    entries,
    oab,
    selfSegments,
    selectionProfile,
    queryBindingEmail,
    normalizedUserEmail,
    contextEmailSet,
  };
}

function formatDetailedContactResult(entries, selfSegments, limit) {
  const visibleEntries = limit && entries.length > limit ? entries.slice(0, limit) : entries;
  const candidates = visibleEntries.map(toPublicCandidate);
  const frequentEmails = [];
  const boundEmails = [];
  const cooccurringEmails = [];
  for (const entry of visibleEntries) {
    if (entry.cooccurrenceActive) cooccurringEmails.push(entry.email);
    if (entry.historyActive) frequentEmails.push(entry.email);
    if (entry.boundMatch > 0) boundEmails.push(entry.email);
  }
  return {
    candidates,
    selfDept: selfSegments.join("/"),
    frequentEmails,
    boundEmails,
    cooccurringEmails,
  };
}

export function searchLocalContactsDetailed(db, query, options = {}) {
  const value = String(query || "").trim();
  if (!value) {
    return {
      candidates: [],
      selfDept: "",
      frequentEmails: [],
      boundEmails: [],
      cooccurringEmails: [],
    };
  }
  const limit = normalizeLimit(options.limit);
  const { entries, selfSegments } = collectLocalContactEntries(db, value, options);
  return formatDetailedContactResult(entries, selfSegments, limit);
}

export function recommendLocalContactsDetailed(db, options = {}) {
  if (!db) {
    return {
      candidates: [],
      selfDept: "",
      frequentEmails: [],
      boundEmails: [],
      cooccurringEmails: [],
    };
  }
  const oab = getCachedOabData(db);
  const selfSegments = resolveSelfOrgSegments(oab, options);
  const normalizedUserEmail = resolveNormalizedUserEmail(options);
  const nowMs = options.now !== undefined
    ? (parseTimestampMs(options.now) ?? Date.now())
    : Date.now();
  const selectionProfile = getCachedSelectionProfile(db, nowMs, normalizedUserEmail);
  const contextEmailSet = normalizeContextEmails(options.contextEmails, normalizedUserEmail);

  const poolEmails = new Set();
  for (const email of selectionProfile.historyScores.keys()) {
    if (email && email !== normalizedUserEmail && !contextEmailSet.has(email)) {
      poolEmails.add(email);
    }
  }
  for (const ctx of contextEmailSet) {
    const peers = selectionProfile.cooccurrence.get(ctx);
    if (!peers) continue;
    for (const email of peers.keys()) {
      if (email && email !== normalizedUserEmail && !contextEmailSet.has(email)) {
        poolEmails.add(email);
      }
    }
  }

  if (poolEmails.size === 0) {
    return {
      candidates: [],
      selfDept: selfSegments.join("/"),
      frequentEmails: [],
      boundEmails: [],
      cooccurringEmails: [],
    };
  }

  const missingNameEmails = [];
  for (const email of poolEmails) {
    if (!oab.byEmail.has(email) && !selectionProfile.knownNames.has(email)) {
      missingNameEmails.push(email);
    }
  }
  const entityNames = new Map();
  if (missingNameEmails.length > 0) {
    try {
      for (const row of db.prepare("SELECT name, email_addr FROM entities WHERE email_addr IS NOT NULL").all()) {
        const email = contactDirectoryDeps.normalizeContactEmail(row.email_addr);
        const name = cleanDisplayName(row.name);
        if (email && name && !entityNames.has(email)) {
          entityNames.set(email, name);
        }
      }
    } catch {
      // Entities table is optional
    }
  }

  const entries = [];
  for (const email of poolEmails) {
    const oabEntry = oab.byEmail.get(email);
    const name = oabEntry?.name || selectionProfile.knownNames.get(email) || entityNames.get(email) || "";
    const duty = oabEntry?.duty || "";
    const source = oabEntry?.source || "local";
    const orgMetrics = buildOrgMetrics(oabEntry?.dept || "", selfSegments, oab.deptOrder);
    const selection = buildSelectionMetrics({
      name,
      email,
      queryBindingEmail: "",
      selectionProfile,
      normalizedUserEmail,
      contextEmailSet,
      allowBindingBoost: false,
    });
    entries.push({
      name,
      email,
      duty,
      dept: orgMetrics.dept,
      source,
      score: 0,
      order: entries.length,
      orgLcp: orgMetrics.orgLcp,
      hasOrg: orgMetrics.hasOrg,
      orgDistance: orgMetrics.orgDistance,
      orgOrder: orgMetrics.orgOrder,
      ...selection,
    });
  }
  entries.sort(compareContactCandidates);

  const limit = normalizeLimit(options.limit);
  return formatDetailedContactResult(entries, selfSegments, limit);
}

export function searchLocalContactCandidates(db, query, options = {}) {
  return searchLocalContactsDetailed(db, query, options).candidates;
}

export function mergeContactCandidates(existing, additions) {
  const candidates = [];
  const byEmail = new Map();
  for (const candidate of Array.isArray(existing) ? existing : []) {
    const normalizedDept = normalizeOrgPath(candidate?.location) || normalizeOrgPath(candidate?.dept);
    const next = { ...candidate };
    delete next.location;
    if (normalizedDept) next.dept = normalizedDept;
    candidates.push(next);
    const normalizedEmail = contactDirectoryDeps.normalizeContactEmail(next.email);
    if (normalizedEmail && !byEmail.has(normalizedEmail)) {
      byEmail.set(normalizedEmail, next);
    }
  }
  for (const candidate of Array.isArray(additions) ? additions : []) {
    const normalizedEmail = contactDirectoryDeps.normalizeContactEmail(candidate?.email);
    if (!normalizedEmail) continue;
    const normalizedDept = normalizeOrgPath(candidate?.location) || normalizeOrgPath(candidate?.dept);
    const existingCandidate = byEmail.get(normalizedEmail);
    if (existingCandidate) {
      if (!existingCandidate.duty && candidate?.duty) existingCandidate.duty = candidate.duty;
      if (!existingCandidate.dept && normalizedDept) existingCandidate.dept = normalizedDept;
      continue;
    }
    addCandidate(candidates, new Set(byEmail.keys()), candidate);
    const added = candidates.at(-1);
    if (added && added.email === normalizedEmail) {
      byEmail.set(normalizedEmail, added);
    }
  }
  return candidates;
}

// The default a caller sees when it asks for candidates and does not say how
// many. One letter matches thousands of people in a real directory — measured
// on this mailbox's scale, `l` returned 5,749 candidates — and those rows all
// land in the agent's context, so the default is a ceiling rather than a
// convenience.
export const CONTACT_OUTPUT_LIMIT = 20;

/**
 * Resolve a person to an address, once, for every entry point.
 *
 * The CLI and the MCP surface used to answer this separately, and they did
 * not agree. One of the disagreements was dangerous rather than merely
 * untidy: MCP trimmed the candidate list first and then called "more than one
 * match" ambiguity, so asking for a single candidate turned a genuine
 * duplicate into an apparent unique match. An agent that trusts that mails
 * the wrong person. The CLI avoided this by resolving against the full list
 * and trimming only the output; MCP did not.
 *
 * The rule therefore lives here, once:
 *
 *   - ambiguity and binding are decided on the full candidate set;
 *   - a binding resolves a duplicate name without asking the user again;
 *   - an explicitly supplied address wins over both;
 *   - the output limit is applied last, and says so when it bites.
 *
 * `extraCandidates` lets a caller fold in a live directory lookup without
 * taking over the resolution that follows it.
 */
export function resolveContactQuery({
  db,
  query,
  explicitEmail = null,
  limit = CONTACT_OUTPUT_LIMIT,
  all = false,
  extraCandidates = null,
  userEmail,
  userDept,
  now,
  contextEmails,
} = {}) {
  const name = String(query || "").trim();
  const searchOptions = {
    ...(userEmail !== undefined ? { userEmail } : {}),
    ...(userDept !== undefined ? { userDept } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(contextEmails !== undefined ? { contextEmails } : {}),
  };
  const {
    entries: searchedEntries,
    oab,
    selfSegments,
    selectionProfile,
    queryBindingEmail,
    normalizedUserEmail,
    contextEmailSet,
  } = collectLocalContactEntries(db, name, searchOptions);
  const searched = searchedEntries.map(toPublicCandidate);

  let candidates = searched;
  if (Array.isArray(extraCandidates) && extraCandidates.length > 0) {
    const merged = mergeContactCandidates(searched, extraCandidates);
    const searchedScoreByEmail = new Map(searchedEntries.map((entry) => [entry.email, entry.score]));
    const lowerName = name.toLowerCase();
    const allowPinyin = ASCII_LETTER_RE.test(name);
    candidates = merged
      .map((candidate, index) => {
        const normalizedEmail = contactDirectoryDeps.normalizeContactEmail(candidate.email);
        const oabEntry = oab.byEmail.get(normalizedEmail);
        const duty = candidate.duty || oabEntry?.duty || "";
        const dept = normalizeOrgPath(candidate.location) || normalizeOrgPath(candidate.dept) || oabEntry?.dept || "";
        const computedScore = name
          ? scoreContactMatch(candidate.name, normalizedEmail, duty, dept, name, lowerName, allowPinyin)
          : 0;
        const score = Math.max(searchedScoreByEmail.get(normalizedEmail) ?? 0, computedScore);
        const metrics = buildOrgMetrics(dept, selfSegments, oab.deptOrder);
        const selection = buildSelectionMetrics({
          name: candidate.name || "",
          email: normalizedEmail || "",
          queryBindingEmail,
          selectionProfile,
          normalizedUserEmail,
          contextEmailSet,
        });
        return {
          name: candidate.name || "",
          email: normalizedEmail || candidate.email || "",
          source: candidate.source,
          duty,
          dept: metrics.dept,
          score,
          order: index,
          orgLcp: metrics.orgLcp,
          hasOrg: metrics.hasOrg,
          orgDistance: metrics.orgDistance,
          orgOrder: metrics.orgOrder,
          ...selection,
        };
      })
      .sort(compareContactCandidates)
      .map(toPublicCandidate);
  }

  const binding = contactDirectoryDeps.getContactBinding(db, name);
  // A query that is already an address is the caller answering the question
  // the resolver asks. Both surfaces take one free-text query, so deriving it
  // here is what keeps "explicit address" meaning the same thing on each —
  // rather than one surface growing a flag the other does not have.
  const explicit = explicitEmail ?? (contactDirectoryDeps.isContactEmail(name) ? name : null);
  const resolution = contactDirectoryDeps.resolveContact({ name, candidates, binding, explicitEmail: explicit });

  const ceiling = all
    ? null
    : (Number.isSafeInteger(limit) && limit > 0 ? limit : CONTACT_OUTPUT_LIMIT);
  const truncated = Boolean(ceiling) && candidates.length > ceiling;
  const visible = truncated ? candidates.slice(0, ceiling) : candidates;

  return {
    query: name,
    count: candidates.length,
    returned: visible.length,
    truncated,
    ...(truncated ? {
      truncated_hint: `Showing the top ${visible.length} of ${candidates.length} matches; pass --limit <N> or --all for the rest`,
    } : {}),
    contacts: visible,
    ambiguous: resolution.status === "ambiguous",
    binding_required: resolution.bindingRequired,
    default_contact: resolution.contact,
    binding,
    resolution_status: resolution.status,
  };
}
