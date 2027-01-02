/**
 * Reading knowledge without loading all of it.
 *
 * The bug this replaces was not that reads were slow but that they were
 * dishonest about what they cost. A list of four summaries issued ten queries
 * and pulled four complete documents out of storage to show a title and a
 * sentence, because the summary was assembled by fetching the whole revision
 * and keeping two fields. Anyone reading the code could see the document being
 * selected; nobody reading the *result* could.
 *
 * So the summary query projects title and claim and never names the document
 * column at all, and the citation count is computed by SQLite rather than by a
 * second round trip. A list of summaries is one query regardless of length.
 *
 * The other half is that reading is bounded on purpose. At most ten items, and
 * a character budget across the whole batch: when the budget runs out the item
 * says so and hands back a cursor instead of silently returning half a
 * document that reads as a whole one.
 *
 * Authorisation happens before content is touched, not after it is shaped. A
 * restricted entry produces an error item, never a redacted one -- a partial
 * answer to an authorised question is how restricted text leaks into logs and
 * transcripts that the redaction was supposed to protect.
 */
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { nonSpamEmailSqlPredicate } from "../infrastructure/sqlite/mail-query-sql.js";
import { KnowledgeError, KNOWLEDGE_ERROR_CATALOG, knowledgeErrorCode } from "./errors.js";
import { authorizeRead } from "./policy.js";

const SPAM_BLOCKED_ENTRY = Object.freeze({
  http_status: 403,
  retryable: false,
  next_action: "none",
  message: "Spam email or attachment source is blocked from agent access",
});

const MAX_ITEMS = 10;
const DEFAULT_MAX_CHARS = 20000;
const HARD_MAX_CHARS = 60000;
const HISTORY_PAGE = 20;

/**
 * The limits the read contract puts on what it returns.
 *
 * These are not preferences: `document.schema.json`, `citation-stored.schema.json`
 * and `read-result.schema.json` close the shapes at these numbers, and every
 * caller validates the answer against them. A migrated revision may legally
 * hold more than this — the import deliberately does not apply the new-write
 * limits to historical content — so the reader has to be the place that turns a
 * big stored value into a contract-shaped answer.
 */
const CONTRACT_MAX_BLOCKS = 200;
const CONTRACT_MAX_BLOCK_TEXT = 32768;
const CONTRACT_MAX_BLOCK_CITATIONS = 100;
const CONTRACT_MAX_CITATIONS = 100;
const CONTRACT_MAX_EXCERPT = 4096;
const CONTRACT_MAX_SELECTOR_EDGE = 256;
const SELECTOR_TYPES = Object.freeze(["text_quote", "line_range", "whole"]);

/**
 * The origin fields the read contract promises.
 *
 * The migration records its legacy bookkeeping (old entry/revision ids, source
 * ordinals, evidence locators, fidelity notes) inside the same
 * `state_json.origin` object it also uses for the archive hashes.
 * `state.schema.json` closes `origin` to the fields below, so passing the
 * stored object straight through answered a shape no caller may receive, and
 * the CLI/MCP output validation turned every migrated document read into
 * `COMMAND_FAILED` — which is what the WebUI showed as 「无法读取知识」. The
 * stored bookkeeping stays where the migration put it and the projection to the
 * contract happens here, so no history has to be rewritten to read it.
 */
const ORIGIN_FIELDS = Object.freeze([
  "migration_id",
  "source_row_hash",
  "archive_manifest_hash",
  "legacy_artifact_source_version_id",
  "original_entry_status",
  "empty_legacy_entry",
]);

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function projectOrigin(stored) {
  if (!stored || typeof stored !== "object") return {};
  const projected = {};
  for (const field of ORIGIN_FIELDS) {
    const value = stored[field];
    if (value !== undefined && value !== null) projected[field] = value;
  }
  return projected;
}

/**
 * Keep a stored citation selector inside `citation-stored.schema.json`.
 *
 * The selector travels from the legacy row, whose shape is whatever the old
 * build wrote. Anything the contract does not name is dropped rather than
 * forwarded — an unknown key would fail output validation and take the whole
 * entry's read down with it. Returns null when nothing usable is left, so the
 * caller can count it and say so.
 */
function projectSelector(stored) {
  if (!stored || typeof stored !== "object") return null;
  if (!SELECTOR_TYPES.includes(stored.type)) return null;
  const projected = { type: stored.type };
  for (const [field, limit] of [["prefix", CONTRACT_MAX_SELECTOR_EDGE], ["suffix", CONTRACT_MAX_SELECTOR_EDGE]]) {
    const value = stored[field];
    if (typeof value === "string") projected[field] = value.slice(0, limit);
  }
  for (const field of ["start_line", "end_line"]) {
    const value = stored[field];
    if (Number.isInteger(value) && value >= 1) projected[field] = value;
  }
  return projected;
}

/**
 * Fidelity notes that the read contract cannot carry.
 *
 * `degraded_blocks` and `legacy_excerpt_truncations` say that migrated content
 * lost something on the way in. They are outside the promised state shape, so
 * they ride out as warnings rather than disappearing with the projection: a
 * reader that cannot see a degradation has no way to ask about it.
 */
function legacyFidelityWarnings(storedOrigin) {
  const origin = storedOrigin && typeof storedOrigin === "object" ? storedOrigin : {};
  const warnings = [];
  const degraded = Array.isArray(origin.degraded_blocks) ? origin.degraded_blocks.length : 0;
  if (degraded > 0) warnings.push(`${degraded} migrated block(s) were degraded when the revision was imported.`);
  const truncated = Array.isArray(origin.legacy_excerpt_truncations) ? origin.legacy_excerpt_truncations.length : 0;
  if (truncated > 0) warnings.push(`${truncated} migrated excerpt(s) were truncated when the revision was imported.`);
  return warnings;
}

function resolvedKnowledgeErrorCode(error) {
  if (error?.code === "SPAM_BLOCKED") return "SPAM_BLOCKED";
  return knowledgeErrorCode(error);
}

function errorItem(code, details = {}) {
  const entry = code === "SPAM_BLOCKED"
    ? SPAM_BLOCKED_ENTRY
    : (KNOWLEDGE_ERROR_CATALOG[code] ?? KNOWLEDGE_ERROR_CATALOG.COMMAND_FAILED);
  const cleanDetails = {};
  if (details && typeof details === "object" && typeof details.entry_id === "string" && details.entry_id) {
    cleanDetails.entry_id = details.entry_id;
  }
  return {
    view: "error",
    error: {
      code,
      message: entry.message,
      retryable: entry.retryable,
      next_action: entry.next_action,
      details: cleanDetails,
    },
  };
}

/**
 * Everything a summary needs, in one projection.
 *
 * `document_json` is deliberately absent. It is the largest column in the
 * table and the only one a summary does not need, and naming it here would put
 * it back on the path.
 */
const SUMMARY_SELECT = `
  SELECT e.entry_id, e.scope_id, e.status, e.sensitivity, e.kind, e.version,
         e.updated_at,
         e.review_due_at, e.current_revision_id,
         r.title, r.claim,
         json_array_length(r.citations_json) AS source_count
    FROM knowledge_entries AS e
    JOIN knowledge_revisions AS r
      ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id`;

export function createReadService({
  db,
  cursors = null,
  clock = () => new Date(),
  readSourceText = null,
} = {}) {
  if (!db) throw new TypeError("read service needs a database");
  const now = () => (typeof clock === "function" ? clock() : clock);

  function reviewDue(entry, at) {
    if (!entry.review_due_at) return false;
    const stamp = typeof at === "string" ? at : at.toISOString();
    return entry.review_due_at <= stamp;
  }

  function summaryOf(entry) {
    return {
      entry_id: entry.entry_id,
      revision_id: entry.current_revision_id,
      version: entry.version,
      title: entry.title,
      claim: entry.claim,
      kind: entry.kind,
      status: entry.status,
      sensitivity: entry.sensitivity,
      updated_at: entry.updated_at,
      review_due: reviewDue(entry, now()),
      source_count: entry.source_count,
      matched_fields: [],
      warnings: [],
    };
  }

  function loadEntry(entryId) {
    return db.prepare(`${SUMMARY_SELECT} WHERE e.entry_id = ?`).get(entryId) ?? null;
  }

  /**
   * One row for every entry asked about, whatever the mix of views. A batch of
   * summaries is one query, not one per entry.
   */
  function loadSummaries(entryIds) {
    if (entryIds.length === 0) return new Map();
    const placeholders = entryIds.map(() => "?").join(", ");
    const rows = db.prepare(
      `${SUMMARY_SELECT} WHERE e.entry_id IN (${placeholders})`,
    ).all(...entryIds);
    return new Map(rows.map((row) => [row.entry_id, row]));
  }

  function documentOf(entryId) {
    return db.prepare(
      `SELECT r.revision_id, r.document_json, r.citations_json, r.state_json, r.content_hash,
              e.scope_id, e.status, e.sensitivity, e.kind, e.version, e.current_revision_id,
              e.identity_key, e.review_due_at, e.valid_until, e.verified_at, e.merged_into_id
         FROM knowledge_entries AS e
         JOIN knowledge_revisions AS r
           ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id
        WHERE e.entry_id = ?`,
    ).get(entryId) ?? null;
  }

  function stateOf(row, stored = parseJson(row.state_json, {})) {
    return {
      schema_version: 1,
      scope_id: row.scope_id,
      kind: row.kind,
      status: row.status,
      identity_key: stored.identity_key ?? row.identity_key ?? null,
      sensitivity: row.sensitivity,
      tags: stored.tags ?? [],
      verified_at: row.verified_at ?? null,
      review_due_at: row.review_due_at ?? null,
      valid_until: row.valid_until ?? null,
      merged_into_id: row.merged_into_id ?? null,
      recipient_group: stored.recipient_group ?? null,
      origin: projectOrigin(stored.origin),
    };
  }

  /** History is metadata about revisions, never their bodies. */
  function historyRows(entryId, afterRevisionNo) {
    const rows = db.prepare(
      `SELECT revision_id, revision_no, action, created_at, created_by, title
         FROM knowledge_revisions
        WHERE entry_id = ? AND revision_no > ?
        ORDER BY revision_no ASC
        LIMIT ?`,
    ).all(entryId, afterRevisionNo, HISTORY_PAGE + 1);
    return rows.length > HISTORY_PAGE ? rows.slice(0, HISTORY_PAGE) : rows;
  }

  function sourceRow(sourceVersionId) {
    return db.prepare(
      `SELECT s.source_version_id, s.source_kind, s.verification, s.sensitivity,
              s.locator_json, s.resource_id,
              w.display_name, w.availability
         FROM knowledge_sources AS s
         LEFT JOIN workspace_resources AS w ON w.resource_id = s.resource_id
        WHERE s.source_version_id = ?`,
    ).get(sourceVersionId) ?? null;
  }

  function displayNameFor(row) {
    if (row.display_name) return row.display_name;
    const locator = parseJson(row.locator_json, {});
    return locator.subject ?? locator.api_mid ?? locator.file_name ?? row.source_kind;
  }

  /**
   * Read a batch.
   *
   * Each item answers independently: one refused entry does not empty the
   * batch, because a caller asking for five things should be told which one
   * failed rather than handed an error for all five.
   */
  function read({ principal, scope_id: scopeId, items, max_chars: maxChars } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (list.length < 1 || list.length > MAX_ITEMS) {
      throw new KnowledgeError("INVALID_ARGUMENT");
    }
    if (!principal?.scopes?.includes(scopeId)) {
      // "Not available" rather than "denied", so probing cannot map scopes.
      throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
    }
    const budget = Math.min(maxChars ?? DEFAULT_MAX_CHARS, HARD_MAX_CHARS);

    const summaryIds = list
      .filter((item) => item?.entry_id && item.view === "summary")
      .map((item) => item.entry_id);
    const preloaded = loadSummaries(summaryIds);

    let returnedChars = 0;
    let exhausted = false;
    const out = [];

    for (const item of list) {
      if (exhausted) {
        out.push(errorItem("PAYLOAD_TOO_LARGE", { entry_id: item?.entry_id }));
        continue;
      }
      try {
        if (item?.view === "source") {
          out.push(readSource(item));
          continue;
        }
        const entry = item?.entry_id
          ? (preloaded.get(item.entry_id) ?? loadEntry(item.entry_id))
          : null;
        if (!entry) {
          out.push(errorItem("OBJECT_NOT_AVAILABLE", { entry_id: item?.entry_id }));
          continue;
        }
        // Authorisation precedes reading anything beyond the row that named
        // the entry. The projection above carries only what a summary shows.
        authorizeRead(principal, { scope_id: entry.scope_id, sensitivity: entry.sensitivity });

        if (item.view === "summary") {
          out.push({ view: "summary", summary: summaryOf(entry) });
          continue;
        }
        if (item.view === "history") {
          out.push(readHistory(item));
          continue;
        }
        if (item.view === "document") {
          out.push(readDocument(item, entry));
          continue;
        }
        out.push(errorItem("INVALID_ARGUMENT", { entry_id: item.entry_id }));
      } catch (error) {
        out.push(errorItem(resolvedKnowledgeErrorCode(error), { entry_id: item?.entry_id }));
      }
    }

    return { schema_version: 2, items: out, returned_chars: returnedChars };

    function parseItemCursor(item) {
      if (!item.cursor || !cursors) return null;
      return cursors.parse(item.cursor, {
        bindings: {
          scope_id: scopeId,
          purpose: item.view,
          query_fingerprint: item.entry_id ?? item.source_version_id,
          principal_id: principal.principal_id,
          policy_id: null,
        },
      });
    }

    function isSourceLocatorSpam(row) {
      if (!row || (row.source_kind !== "email" && row.source_kind !== "attachment")) return false;
      const locator = parseJson(row.locator_json, {});
      if (!locator || typeof locator !== "object") return false;
      const spamPredicate = nonSpamEmailSqlPredicate("e");

      if (typeof locator.api_mid === "string" && locator.api_mid.trim()) {
        const hit = db.prepare(
          `SELECT 1 FROM emails e WHERE e.api_mid = ? AND NOT (${spamPredicate}) LIMIT 1`,
        ).get(locator.api_mid.trim());
        if (hit) return true;
      }
      if (locator.email_id !== undefined && locator.email_id !== null) {
        const emailId = Number(locator.email_id);
        if (Number.isSafeInteger(emailId) && emailId >= 1) {
          const hit = db.prepare(
            `SELECT 1 FROM emails e WHERE e.id = ? AND NOT (${spamPredicate}) LIMIT 1`,
          ).get(emailId);
          if (hit) return true;
        }
      }
      if (typeof locator.thread_id === "string" && locator.thread_id.trim()) {
        const hit = db.prepare(
          `SELECT 1 FROM emails e WHERE e.thread_id = ? AND NOT (${spamPredicate}) LIMIT 1`,
        ).get(locator.thread_id.trim());
        if (hit) return true;
      }
      if (typeof locator.message_id === "string" && locator.message_id.trim()) {
        const hit = db.prepare(
          `SELECT 1 FROM emails e WHERE e.message_id = ? AND NOT (${spamPredicate}) LIMIT 1`,
        ).get(locator.message_id.trim());
        if (hit) return true;
      }
      if (locator.attachment_id !== undefined && locator.attachment_id !== null) {
        const attachmentId = Number(locator.attachment_id);
        if (Number.isSafeInteger(attachmentId) && attachmentId >= 1) {
          const hit = db.prepare(
            `SELECT 1 FROM attachments a JOIN emails e ON e.id = a.email_id WHERE a.id = ? AND NOT (${spamPredicate}) LIMIT 1`,
          ).get(attachmentId);
          if (hit) return true;
        }
      }
      return false;
    }

    function readSource(item) {
      const row = sourceRow(item.source_version_id);
      if (!row) throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
      authorizeRead(principal, { scope_id: scopeId, sensitivity: row.sensitivity });
      if (isAgentHandoffCaller() && isSourceLocatorSpam(row)) {
        const blocked = new KnowledgeError("CAPABILITY_DENIED");
        blocked.code = "SPAM_BLOCKED";
        blocked.message = SPAM_BLOCKED_ENTRY.message;
        throw blocked;
      }
      const warnings = [];
      let text = "";
      if (readSourceText) {
        text = readSourceText(item.source_version_id, { source: row }) ?? "";
      }
      if (row.availability === "missing") {
        warnings.push("The underlying resource is no longer available.");
      }
      return {
        view: "source",
        source_version_id: row.source_version_id,
        source_kind: row.source_kind,
        verification: row.verification,
        display_name: displayNameFor(row),
        text,
        truncated: false,
        next_cursor: null,
        warnings,
      };
    }

    function readHistory(item) {
      const parsed = parseItemCursor(item);
      const rows = historyRows(item.entry_id, Number(parsed?.p?.after_revision_no ?? 0));
      const last = rows.at(-1);
      const more = last
        ? db.prepare(
          "SELECT 1 AS more FROM knowledge_revisions WHERE entry_id = ? AND revision_no > ? LIMIT 1",
        ).get(item.entry_id, last.revision_no) !== undefined
        : false;
      return {
        view: "history",
        entry_id: item.entry_id,
        revisions: rows.map((row) => ({
          revision_id: row.revision_id,
          revision_no: row.revision_no,
          action: row.action,
          created_at: row.created_at,
          created_by: row.created_by,
          title: row.title,
        })),
        next_cursor: more && cursors
          ? cursors.mint({
            bindings: {
              scope_id: scopeId,
              purpose: "history",
              query_fingerprint: item.entry_id,
              principal_id: principal.principal_id,
              policy_id: null,
            },
            position: { after_revision_no: last.revision_no },
          })
          : null,
      };
    }

    function readDocument(item, summaryRow) {
      const row = documentOf(item.entry_id);
      if (!row) throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
      const storedDocument = parseJson(row.document_json, { schema_version: 1, blocks: [] });
      const storedCitations = parseJson(row.citations_json, []);
      const storedState = parseJson(row.state_json, {});

      // A revision may hold more than the read contract can carry: the import
      // does not apply the new-write limits to historical content, so one long
      // legacy entry could hold hundreds of blocks or citations. Echoing that
      // back answered a shape the caller's own schema rejects, which is how a
      // migrated entry became unreadable instead of merely long. The page below
      // is the largest answer the contract allows, and every omission or
      // shortening is named in `warnings` — the revision keeps the full value.
      const storedBlocks = Array.isArray(storedDocument.blocks) ? storedDocument.blocks : [];
      const cursor = parseItemCursor(item);
      // `parse` hands back the payload under `p` (see the history view above);
      // `blocks` is how far the previous page got.
      const offset = Number.isInteger(cursor?.p?.blocks) && cursor.p.blocks > 0 ? cursor.p.blocks : 0;
      const page = storedBlocks.slice(offset, offset + CONTRACT_MAX_BLOCKS);
      const withheldBlocks = Math.max(0, storedBlocks.length - (offset + page.length));
      let shortenedBlocks = 0;
      let shortenedBlockCitations = 0;
      const blocks = page.map((block) => {
        const text = typeof block?.text === "string" ? block.text : "";
        const citationIds = Array.isArray(block?.citation_ids) ? block.citation_ids : [];
        if (text.length > CONTRACT_MAX_BLOCK_TEXT) shortenedBlocks += 1;
        if (citationIds.length > CONTRACT_MAX_BLOCK_CITATIONS) shortenedBlockCitations += 1;
        return {
          id: block.id,
          kind: block.kind,
          text: text.slice(0, CONTRACT_MAX_BLOCK_TEXT),
          citation_ids: citationIds.slice(0, CONTRACT_MAX_BLOCK_CITATIONS),
          ...(Number.isInteger(block?.level) && block.level >= 1 && block.level <= 6 ? { level: block.level } : {}),
        };
      });
      const document = { schema_version: 1, blocks };

      let shortenedExcerpts = 0;
      let droppedSelectors = 0;
      const citations = storedCitations.slice(0, CONTRACT_MAX_CITATIONS).map((citation) => {
        const excerpt = typeof citation?.excerpt === "string" ? citation.excerpt : "";
        if (excerpt.length > CONTRACT_MAX_EXCERPT) shortenedExcerpts += 1;
        const selector = citation?.selector ? projectSelector(citation.selector) : null;
        if (citation?.selector && !selector) droppedSelectors += 1;
        return {
          id: citation.id,
          source_version_id: citation.source_version_id,
          excerpt: excerpt.slice(0, CONTRACT_MAX_EXCERPT),
          ...(selector ? { selector } : {}),
        };
      });
      const withheldCitations = Math.max(0, storedCitations.length - citations.length);

      const size = JSON.stringify(document).length;
      const remaining = Math.max(0, budget - returnedChars);
      const overBudget = size > remaining;
      const truncated = withheldBlocks > 0 || overBudget;
      returnedChars += Math.min(size, remaining);
      if (truncated) exhausted = true;
      return {
        view: "document",
        summary: summaryOf(summaryRow),
        document,
        citations,
        truncated,
        next_cursor: withheldBlocks > 0 && cursors
          ? cursors.mint({
            bindings: {
              scope_id: scopeId,
              purpose: "document",
              query_fingerprint: item.entry_id,
              principal_id: principal.principal_id,
              policy_id: null,
            },
            position: { blocks: offset + page.length, consumed: returnedChars },
          })
          : null,
        content_hash: row.content_hash,
        warnings: [
          ...(withheldBlocks > 0
            ? [`${withheldBlocks} more block(s) follow this page.`]
            : []),
          ...(overBudget ? ["The document was longer than the character budget."] : []),
          ...(shortenedBlocks > 0
            ? [`${shortenedBlocks} block(s) exceeded 32768 characters and were shortened for this view; the revision keeps the full text.`]
            : []),
          ...(shortenedBlockCitations > 0
            ? [`${shortenedBlockCitations} block(s) listed more than 100 citations and were shortened for this view.`]
            : []),
          ...(withheldCitations > 0
            ? [`${withheldCitations} citation(s) are not shown; this view carries the first 100.`]
            : []),
          ...(shortenedExcerpts > 0
            ? [`${shortenedExcerpts} citation excerpt(s) exceeded 4096 characters and were shortened for this view; the revision keeps the full text.`]
            : []),
          ...(droppedSelectors > 0
            ? [`${droppedSelectors} citation selector(s) were outside the stored-citation contract and are omitted from this view.`]
            : []),
          ...legacyFidelityWarnings(storedState.origin),
        ],
        state: stateOf(row, storedState),
        current_revision_id: row.current_revision_id,
      };
    }
  }

  return Object.freeze({ read });
}
