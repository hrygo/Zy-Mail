/**
 * The write path: one command, one transaction, one receipt that can be trusted.
 *
 * This is where the pieces built since T03 become one thing an agent can call.
 * Three decisions shape it.
 *
 * The key is claimed before the work starts, and the work happens in its own
 * transaction afterwards. That split is what makes a dropped connection safe:
 * a retry before the commit finds the key already claimed and waits; a retry
 * after the commit replays the receipt that was stored with the write. Without
 * the first transaction there would be no record of an attempt whose outcome
 * nobody saw, and without the second the receipt and the data could disagree.
 *
 * The revision, the entry's head, the index, the event and the receipt commit
 * together. An entry that is searchable but whose receipt was never written is
 * an agent that retries and duplicates; the single commit is what makes the
 * retry a replay instead.
 *
 * And a patch is a patch. A field the patch omits keeps what it had, a field
 * set to null clears, a list set to empty empties. That is T03's rule and this
 * is where it has to hold, because this is the code path the old one lost
 * fields in.
 */
import { randomBytes as defaultRandomBytes } from "node:crypto";

import { applyPatch, contentHash, diffFields, revisionHash } from "./canonical.js";
import { authorizeCapture } from "./capture-policy.js";
import { normalizeDocument } from "./document.js";
import { createEventService } from "./events.js";
import { KnowledgeError, knowledgeErrorCode, knowledgeErrorPayload } from "./errors.js";
import { newKnowledgeId } from "./ids.js";
import {
  performArchive,
  performMerge,
  performRestore,
  performVerify,
} from "./lifecycle.js";
import { createOperationService, knowledgeWriteRetryAt } from "./operations.js";
import { authorizeRead, hasCapability, maxSensitivity } from "./policy.js";
import { createSourceService } from "./sources.js";
import { createTermService } from "./terms.js";

const MAX_BATCH = 10;
const WRITE_OUTCOMES = Object.freeze([
  "created", "revised", "archived", "restored", "merged", "verified", "no_change",
]);

function requireText(value, limit = 256) {
  if (typeof value !== "string" || value.trim() === "" || value.length > limit) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return value;
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** An error built from the catalogue, never from anything the request said. */
function errorPayload(code, details = {}) {
  return knowledgeErrorPayload(new KnowledgeError(code, { details }), { authorized: true });
}

export function createWriteService({
  db,
  clock = () => new Date(),
  randomBytes = defaultRandomBytes,
  resolveLocal = null,
  run = {},
  captureGate = null,
  quota = null,
} = {}) {
  if (!db) throw new TypeError("write service needs a database");

  const operations = createOperationService({ db, clock, randomBytes });
  const sources = createSourceService({ db, resolveLocal, clock, randomBytes });
  const index = createTermService({ db });
  const events = createEventService({ db, clock, randomBytes });
  const nowIso = () => {
    const value = typeof clock === "function" ? clock() : clock;
    return (value instanceof Date ? value : new Date(value)).toISOString();
  };

  /**
   * Who is allowed to write this, and where.
   *
   * Three separate questions, refused separately: may this principal write at
   * all, may it capture in this mode, and does it hold the scope. The scope
   * answer is "not available" rather than "denied" so a probe cannot use the
   * error to map scopes it does not hold.
   */
  function authorizeWrite(principal, command) {
    if (!principal || !hasCapability(principal, "knowledge_write")) {
      throw new KnowledgeError("CAPABILITY_DENIED");
    }
    const mode = command.capture_context?.mode ?? (principal.kind === "human" ? "human" : "explicit_agent");
    authorizeCapture({ principal, mode, run });
    if (!principal.scopes.includes(command.scope_id)) {
      throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
    }
  }

  /**
   * Turn the caller's citations into the stored form.
   *
   * A citation that arrived as a `source_ref` names something, not a version;
   * this is where it is pinned to one immutable version, and where a locator
   * that cannot be resolved becomes a `missing` version rather than a dangling
   * reference the reader has to chase.
   */
  function resolveCitations(citations, { sensitivity, createdBy, localResolver,requireVerified=false }) {
    const list = citations ?? [];
    const refs = list.filter((citation) => citation?.source_ref).map((citation) => citation.source_ref);
    const resolved = refs.length === 0
      ? []
      : sources.resolveAll(refs, { sensitivity, createdBy }, localResolver);
    let cursor = 0;
    const stored = list.map((citation) => {
      const pinned = citation.source_ref
        ? resolved[cursor++].resolved.source_version_id
        : citation.source_version_id;
      if(requireVerified&&citation.source_ref&&db.prepare('SELECT verification FROM knowledge_sources WHERE source_version_id=?').get(pinned)?.verification!=='captured')
        throw new KnowledgeError('SOURCE_FINGERPRINT_MISMATCH');
      return {
        id: citation.id,
        excerpt: citation.excerpt,
        source_version_id: pinned,
        ...(citation.selector ? { selector: citation.selector } : {}),
      };
    });
    stored.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    return stored;
  }

  function citationReceipt(citations) {
    if (!citations.length) return [];
    const ids = [...new Set(citations.map((item) => item.source_version_id))];
    const rows = db.prepare(`SELECT source_version_id, verification FROM knowledge_sources WHERE source_version_id IN (${ids.map(() => "?").join(",")})`).all(...ids);
    const states = new Map(rows.map((row) => [row.source_version_id, row.verification]));
    return citations.map(({ id, source_version_id }) => ({id, source_version_id, verification:states.get(source_version_id) ?? "missing"}));
  }

  function citationWarnings(receipt) {
    return receipt.filter((item) => !["captured", "reference_verified"].includes(item.verification))
      .slice(0, 18).map((item) => `citation_unverified: ${item.id} (${item.verification})`);
  }

  function sensitivityOfSources(sourceVersionIds) {
    if (sourceVersionIds.length === 0) return [];
    const placeholders = sourceVersionIds.map(() => "?").join(", ");
    return db.prepare(
      `SELECT sensitivity FROM knowledge_sources WHERE source_version_id IN (${placeholders})`,
    ).all(...sourceVersionIds).map((row) => row.sensitivity);
  }

  /** An entry is exactly as sensitive as the most sensitive thing it rests on. */
  function decideSensitivity({ requested, existing, storedCitations }) {
    const sourceIds = storedCitations.map((citation) => citation?.source_version_id).filter(Boolean);
    return maxSensitivity([
      requested ?? "normal",
      existing ?? null,
      ...sensitivityOfSources(sourceIds),
    ].filter(Boolean));
  }

  function entryRow(entryId) {
    return db.prepare("SELECT * FROM knowledge_entries WHERE entry_id = ?").get(entryId) ?? null;
  }

  /**
   * Put the entry's terms in step with the revision that just became current.
   *
   * An active entry is indexed. Anything else -- a draft today, an archived
   * entry through a lifecycle path -- gets `rebuildEntry`, which clears its
   * terms and stamps the current tokenizer version, so the absence of results
   * is a decision the store recorded rather than an index that failed. Calling
   * `indexEntry` for a draft used to be a hard write failure, because the DDL
   * admits terms only for active entries.
   */
  function indexCurrent(entryId, revisionId, status) {
    return status === "active"
      ? index.indexEntry(entryId, revisionId)
      : index.rebuildEntry(entryId);
  }

  /**
   * Has this already been written?
   *
   * Two questions, because they catch different mistakes. The same identity
   * means the caller is describing a thing that already has a home. The same
   * content means it wrote the same words twice under a new name. Neither is an
   * error -- the answer to "did I already know this?" is the entry that knows
   * it, and returning that is more useful than a second copy.
   */
  function findDuplicate({ scopeId, identityKey, contentHash: hash }) {
    if (identityKey) {
      const byIdentity = db.prepare(
        `SELECT entry_id, current_revision_id, version FROM knowledge_entries
          WHERE scope_id = ? AND identity_key = ? AND status <> 'merged'`,
      ).get(scopeId, identityKey);
      if (byIdentity) {
        return { ...byIdentity, reason: "An entry with this identity_key already holds this knowledge." };
      }
    }
    if (hash) {
      const byContent = db.prepare(
        `SELECT e.entry_id, e.current_revision_id, e.version
           FROM knowledge_revisions AS r
           JOIN knowledge_entries AS e ON e.entry_id = r.entry_id
          WHERE r.content_hash = ? AND e.scope_id = ? AND e.status = 'active'`,
      ).get(hash, scopeId);
      if (byContent) {
        return { ...byContent, reason: "An active entry already carries this exact content." };
      }
    }
    return null;
  }

  function noChange(command, operationId, duplicate, extra = {}) {
    return {
      operation_id: operationId,
      request_id: command.request_id,
      outcome: "no_change",
      entry_id: duplicate.entry_id,
      revision_id: duplicate.current_revision_id,
      version: duplicate.version,
      changed_fields: [],
      index_state: "not_applicable",
      warnings: [duplicate.reason],
      ...extra,
    };
  }

  function performCreate(command, principal, operationId, localResolver) {
    authorizeWrite(principal, command);
    const scopeId = command.scope_id;
    const identityKey = command.identity_key ?? null;

    const byIdentity = findDuplicate({ scopeId, identityKey, contentHash: null });
    if (byIdentity) return noChange(command, operationId, byIdentity);

    const normalized = normalizeDocument(command.document, {
      documentKey: command.title,
      citations: command.citations ?? [],
    });
    const storedCitations = resolveCitations(normalized.citations, {
      sensitivity: command.sensitivity,
      createdBy: principal.principal_id,
      localResolver,
      requireVerified:Boolean(captureGate)&&command.capture_context?.mode==='daily',
    });
    const content = contentHash({
      title: command.title,
      claim: command.claim,
      document: normalized.document,
      citations: storedCitations,
    });

    const duplicate = findDuplicate({ scopeId, identityKey, contentHash: content });
    if (duplicate) return noChange(command, operationId, duplicate);

    const sensitivity = decideSensitivity({ requested: command.sensitivity, existing: null, storedCitations });
    authorizeRead(principal, { scope_id: scopeId, sensitivity });

    const state = {
      kind: command.kind,
      identity_key: identityKey,
      sensitivity,
      tags: command.tags ?? [],
      review_due_at: command.review_due_at ?? null,
      valid_until: command.valid_until ?? null,
      ...(command.recipient_group ? { recipient_group: command.recipient_group } : {}),
    };
    const entryId = newKnowledgeId("ke", randomBytes);
    const revisionId = newKnowledgeId("kr", randomBytes);
    const status = command.initial_status === "draft" ? "draft" : "active";
    const at = nowIso();

    db.prepare(
      `INSERT INTO knowledge_entries
         (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id,
          version, review_due_at, valid_until, index_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, ?)`,
    ).run(entryId, scopeId, command.kind, identityKey, status, sensitivity, revisionId,
      state.review_due_at, state.valid_until, at, at);
    db.prepare(
      `INSERT INTO knowledge_revisions
         (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
          document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
       VALUES (?, ?, 1, NULL, 'create', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(revisionId, entryId, command.title, command.claim ?? "",
      JSON.stringify(normalized.document), JSON.stringify(storedCitations), JSON.stringify(state),
      content, revisionHash({ content_hash: content, state, kind: command.kind, action: "create" }),
      principal.principal_id, at);

    const indexed = indexCurrent(entryId, revisionId, status);
    events.append({
      aggregate_type: "knowledge_entry",
      aggregate_id: entryId,
      event_type: "revision_written",
      operation_id: operationId,
      actor: principal.principal_id,
      payload: { revision_id: revisionId, action: "create", content_hash: content },
    });

    const citations = citationReceipt(storedCitations);
    return {
      operation_id: operationId,
      request_id: command.request_id,
      outcome: "created",
      entry_id: entryId,
      revision_id: revisionId,
      version: 1,
      changed_fields: [],
      index_state: indexed.skipped ? "not_applicable" : "current",
      citations,
      warnings: [
        ...citationWarnings(citations),
        ...(normalized.orphan_citations.length > 0
          ? [`${normalized.orphan_citations.length} citation(s) are not referenced by any block.`]
          : []),
        ...(indexed.skipped ? ["A draft is not searchable until it is published."] : []),
      ],
    };
  }

  /** Everything a patch is allowed to talk about, as the stored revision sees it. */
  function storedView(entry, revision) {
    const state = parseJson(revision.state_json, {});
    return {
      title: revision.title,
      claim: revision.claim,
      document: parseJson(revision.document_json, { schema_version: 1, blocks: [] }),
      citations: parseJson(revision.citations_json, []),
      kind: state.kind ?? entry.kind,
      identity_key: entry.identity_key,
      sensitivity: entry.sensitivity,
      tags: state.tags ?? [],
      review_due_at: entry.review_due_at,
      valid_until: entry.valid_until,
      ...(state.recipient_group ? { recipient_group: state.recipient_group } : {}),
    };
  }

  /**
   * The same projection `search` and `read` publish, for a caller that has
   * just written and would otherwise have to go back and ask.
   *
   * Deliberately the *current* revision's row rather than the one this command
   * produced: a write that raced another writer must not hand back a summary of
   * a revision that is no longer current and call it the state of the entry.
   */
  function summaryOf(entryId) {
    const row = db.prepare(
      `SELECT e.entry_id, e.status, e.sensitivity, e.kind, e.version, e.updated_at,
              e.review_due_at, e.current_revision_id, r.title, r.claim,
              json_array_length(r.citations_json) AS source_count
         FROM knowledge_entries AS e
         JOIN knowledge_revisions AS r
           ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id
        WHERE e.entry_id = ?`,
    ).get(entryId);
    if (!row) return null;
    return {
      entry_id: row.entry_id,
      revision_id: row.current_revision_id,
      version: row.version,
      title: row.title,
      claim: row.claim,
      kind: row.kind,
      status: row.status,
      sensitivity: row.sensitivity,
      updated_at: row.updated_at,
      review_due: Boolean(row.review_due_at && row.review_due_at <= nowIso()),
      source_count: row.source_count ?? 0,
      matched_fields: [],
      warnings: [],
    };
  }

  function performRevise(command, principal, operationId, localResolver) {
    authorizeWrite(principal, command);
    const entry = entryRow(command.entry_id);
    if (!entry) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: command.entry_id } });
    authorizeRead(principal, { scope_id: entry.scope_id, sensitivity: entry.sensitivity });

    if (entry.current_revision_id !== command.expected_revision_id) {
      throw new KnowledgeError("REVISION_CONFLICT", {
        details: { entry_id: entry.entry_id, current_revision_id: entry.current_revision_id },
      });
    }
    const revision = db.prepare(
      "SELECT * FROM knowledge_revisions WHERE revision_id = ? AND entry_id = ?",
    ).get(entry.current_revision_id, entry.entry_id);
    if (!revision) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: entry.entry_id } });

    const before = storedView(entry, revision);
    const { value: merged } = applyPatch(before, command.patch);
    const normalized = normalizeDocument(merged.document, {
      documentKey: merged.title,
      citations: merged.citations,
    });
    const storedCitations = resolveCitations(normalized.citations, {
      sensitivity: merged.sensitivity,
      createdBy: principal.principal_id,
      localResolver,
      requireVerified:Boolean(captureGate)&&command.capture_context?.mode==='daily',
    });
    // The entry never gets less sensitive than it already was: asking for less
    // is not a way to get it.
    const sensitivity = decideSensitivity({ requested: merged.sensitivity, existing: entry.sensitivity, storedCitations });
    authorizeRead(principal, { scope_id: entry.scope_id, sensitivity });

    const after = {
      ...merged,
      document: normalized.document,
      citations: storedCitations,
      sensitivity,
    };
    const content = contentHash({ title: after.title, claim: after.claim, document: after.document, citations: after.citations });
    const changedFields = diffFields(before, after)
      .filter((field) => field !== "sensitivity" || sensitivity !== entry.sensitivity);

    // The content hash covers the title, the claim, the document and the
    // citations -- not the state beside them. Comparing hashes alone would
    // report an edit that only cleared a tag or moved a review date as "no
    // change", and quietly throw that edit away.
    if (content === revision.content_hash && changedFields.length === 0) {
      return noChange(command, operationId, {
        entry_id: entry.entry_id,
        current_revision_id: entry.current_revision_id,
        version: entry.version,
        reason: "The patch lands on the content already stored.",
      });
    }

    const revisionId = newKnowledgeId("kr", randomBytes);
    const revisionNo = db.prepare(
      "SELECT COALESCE(MAX(revision_no), 0) + 1 AS next FROM knowledge_revisions WHERE entry_id = ?",
    ).get(entry.entry_id).next;
    const state = {
      kind: after.kind,
      identity_key: after.identity_key ?? null,
      sensitivity,
      tags: after.tags ?? [],
      review_due_at: after.review_due_at ?? null,
      valid_until: after.valid_until ?? null,
      ...(after.recipient_group ? { recipient_group: after.recipient_group } : {}),
    };
    const at = nowIso();

    db.prepare(
      `INSERT INTO knowledge_revisions
         (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
          document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
       VALUES (?, ?, ?, ?, 'revise', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(revisionId, entry.entry_id, revisionNo, entry.current_revision_id, after.title, after.claim ?? "",
      JSON.stringify(after.document), JSON.stringify(storedCitations), JSON.stringify(state),
      content, revisionHash({ content_hash: content, state, kind: after.kind, action: "revise" }),
      principal.principal_id, at);

    // The compare-and-set lives in the UPDATE, not only in the check above:
    // two writers can both read the same head, and only one of them moves it.
    const moved = db.prepare(
      `UPDATE knowledge_entries
          SET current_revision_id = ?, version = version + 1, sensitivity = ?, kind = ?,
              identity_key = ?, review_due_at = ?, valid_until = ?, updated_at = ?
        WHERE entry_id = ? AND current_revision_id = ?`,
    ).run(revisionId, sensitivity, after.kind, state.identity_key, state.review_due_at, state.valid_until,
      at, entry.entry_id, entry.current_revision_id);
    if (!moved.changes) {
      throw new KnowledgeError("REVISION_CONFLICT", {
        details: { entry_id: entry.entry_id, current_revision_id: entry.current_revision_id },
      });
    }

    const indexed = indexCurrent(entry.entry_id, revisionId, entry.status);
    events.append({
      aggregate_type: "knowledge_entry",
      aggregate_id: entry.entry_id,
      event_type: "revision_written",
      operation_id: operationId,
      actor: principal.principal_id,
      payload: { revision_id: revisionId, action: "revise", content_hash: content },
    });

    const citations = citationReceipt(storedCitations);
    return {
      operation_id: operationId,
      request_id: command.request_id,
      outcome: "revised",
      entry_id: entry.entry_id,
      revision_id: revisionId,
      version: entry.version + 1,
      changed_fields: changedFields,
      index_state: indexed.skipped ? "not_applicable" : "current",
      citations,
      warnings: [
        ...citationWarnings(citations),
        ...(normalized.orphan_citations.length > 0
          ? [`${normalized.orphan_citations.length} citation(s) are not referenced by any block.`]
          : []),
        ...(indexed.skipped ? ["A draft is not searchable until it is published."] : []),
      ],
    };
  }

  function perform(command, principal, operationId, localResolver) {
    requireText(command?.request_id, 128);
    requireText(command?.scope_id, 128);
    if (command.action === "create") return performCreate(command, principal, operationId, localResolver);
    if (command.action === "revise") return performRevise(command, principal, operationId, localResolver);
    // The lifecycle operations live in their own module but run on exactly the
    // same database, inside this same transaction, under this same idempotency
    // key and authorisation. Handing them the pieces rather than a service
    // object is what keeps "archived" from meaning one thing on the CLI and
    // another on MCP.
    if (["archive", "restore", "merge", "verify"].includes(command.action)) {
      const context = {
        db,
        index,
        events,
        sources,
        nowIso,
        newId: (prefix) => newKnowledgeId(prefix, randomBytes),
        entryRow,
        currentRevision: (entry) => db.prepare(
          "SELECT * FROM knowledge_revisions WHERE revision_id = ?",
        ).get(entry.current_revision_id),
        storedState: (revision) => parseJson(revision?.state_json, {}),
        storedView,
        resolveCitations,
        decideSensitivity,
        normalizeDocument,
        authorizeWrite,
        authorizeRead,
        maxSensitivity,
      };
      if (command.action === "archive") return performArchive(context, command, principal, operationId);
      if (command.action === "restore") return performRestore(context, command, principal, operationId);
      if (command.action === "merge") return performMerge(context, command, principal, operationId);
      return performVerify(context, command, principal, operationId);
    }
    throw new KnowledgeError("INVALID_ARGUMENT");
  }

  function failure(requestId, operationId, error) {
    return {
      operation_id: operationId ?? null,
      request_id: requestId,
      outcome: "failed",
      changed_fields: [],
      index_state: "not_applicable",
      warnings: [],
      error: errorPayload(knowledgeErrorCode(error), {
        ...(error?.details ?? {}),
        ...(operationId ? { operation_id: operationId } : {}),
      }),
    };
  }

  /**
   * One command, start to finish.
   *
   * The key is claimed in its own committed transaction before any work
   * happens. That is what leaves a record of an attempt whose caller never
   * learned the outcome, which is the only honest position to be in when a
   * connection drops mid-request.
   */
  function runOne(command, principal, localResolver, resolveSourceRef = null) {
    const requestId = typeof command?.request_id === "string" && command.request_id.length > 0
      ? command.request_id
      : "req_missing_request_id";

    let begun;
    try {
      begun = db.transaction(() => {
        const started = operations.begin({
          scope_id: command?.scope_id,
          principal_id: principal?.principal_id ?? "unknown",
          kind: "knowledge_write",
          action: String(command?.action ?? "unknown"),
          request_key: requestId,
          request: command ?? {},
        });
        const row = started.operation;
        const operationId = row.operation_id;
        if (started.status === "in_progress") {
          const at = nowIso();
          const retryAt = knowledgeWriteRetryAt(row);
          if (!retryAt) return { ...started, status: "unreconciled" };
          if (retryAt > at) return { ...started, retryAfterMs: Date.parse(retryAt) - Date.parse(at) };
          if (row.attempt >= row.max_attempts) {
            db.prepare(`UPDATE workspace_operations
              SET status='failed', error_code='COMMAND_FAILED', lease_token=NULL,
                  lease_expires_at=NULL, next_run_at=NULL, updated_at=?
              WHERE operation_id=? AND kind='knowledge_write' AND effect_state='none'
                AND attempt>=max_attempts AND status IN ('pending', 'running')`).run(at, operationId);
            quota?.finish(operationId, { outcome: "failed" });
            return { status: "existing", operation: operations.get(operationId) };
          }
        } else if (started.status !== "new") {
          return started;
        }

        const lease = operations.claimLease(operationId);
        try {
          const gate = captureGate?.({ command, principal }) ?? null;
          if (gate && quota) quota.reserve({ operationId, ...gate });
          return { status: "claimed", gate, lease };
        } catch (error) {
          if (started.status === "new") throw error;
          // A recovered request still needs current authorization. Record a
          // refusal against its original key and release any earlier quota.
          const operation = operations.fail(operationId, lease.lease_token, {
            code: knowledgeErrorCode(error), retryable: false,
          });
          quota?.finish(operationId, { outcome: "failed" });
          return { status: "existing", operation, error };
        }
      })();
    } catch (error) {
      return failure(requestId, null, error);
    }

    if (begun.status === "replay") {
      const stored = begun.response ?? {};
      return { ...stored, request_id: requestId, outcome: "replayed" };
    }
    if (begun.status === "in_progress") {
      const result = failure(requestId, begun.operation.operation_id, new KnowledgeError("IDEMPOTENCY_IN_PROGRESS", {
        details: { retry_after_ms: begun.retryAfterMs },
      }));
      return { ...result, outcome: "pending" };
    }
    if (begun.status === "existing" || begun.status === "unreconciled") {
      const row = begun.operation;
      const needsAction = row.status === "needs_action" || row.effect_state === "unknown" || begun.status === "unreconciled";
      const code = needsAction ? "UNKNOWN_EXTERNAL_EFFECT" : row.error_code ?? "COMMAND_FAILED";
      const result = failure(requestId, row.operation_id, begun.error ?? new KnowledgeError(code));
      return { ...result, outcome: needsAction ? "needs_action" : "failed" };
    }

    const lease = begun.lease;
    try {
      return db.transaction(() => {
        // The second idempotency check. Between claiming the key and getting
        // here the lease may have been fenced, and a write that proceeds anyway
        // is a write nobody is waiting for.
        const current = operations.get(lease.operation_id);
        if (!current || current.status !== "running" || current.lease_token !== lease.lease_token) {
          throw new KnowledgeError("OPERATION_FENCED", { details: { operation_id: lease.operation_id } });
        }
        const map = citations => citations?.map(citation => citation.source_ref
          ? { ...citation, source_ref: resolveSourceRef(citation.source_ref) } : citation);
        let normalized = !resolveSourceRef ? command : command.action === 'revise'
          ? {...command,patch:{...command.patch,...(command.patch?.citations ? {citations:map(command.patch.citations)} : {})}}
          : {...command,...(command.citations ? {citations:map(command.citations)} : {})};
        if(quota&&begun.gate)quota.recheck(lease.operation_id);
        if(begun.gate)normalized={...normalized,capture_context:{...normalized.capture_context,mode:begun.gate.mode}};
        const item = begun.gate?.duplicate ? noChange(command,lease.operation_id,begun.gate.duplicate)
          :perform(normalized, principal, lease.operation_id, localResolver);
        if(quota&&begun.gate)quota.finish(lease.operation_id,{outcome:item.outcome,
          substantive:item.outcome==='created'||(item.changed_fields||[]).some(k=>['title','claim','document','citations','kind','identity_key'].includes(k))});
        operations.succeed(lease.operation_id, lease.lease_token, { result: item });
        return item;
      })();
    } catch (error) {
      try {
        db.transaction(()=>{operations.fail(lease.operation_id, lease.lease_token, {
          code: knowledgeErrorCode(error),
          effect_state: "none",
          retry_after_ms: 0,
        });if(quota&&begun.gate)quota.finish(lease.operation_id,{outcome:'failed'});})();
      } catch {
        // The operation was fenced while the work was failing. The original
        // error is still the right thing to report.
      }
      return failure(requestId, lease.operation_id, error);
    }
  }

  function envelope(results) {
    const wrote = results.some((item) => WRITE_OUTCOMES.includes(item.outcome));
    return {
      schema_version: 2,
      results,
      side_effects: {
        local_read: true,
        local_write: wrote,
        remote_read: false,
        remote_write: false,
        external_notification: false,
      },
    };
  }

  /**
   * Run a batch. Each command is its own transaction with its own request id,
   * so one failure is one failure: the items that worked are written, and a
   * retry of the whole batch replays them instead of writing them twice.
   */
  function execute({
    principal,
    commands,
    return_view: returnView = "receipt",
    authorization_ref: authorizationRef = null,
    // A capture performed for this batch, already in hand. See the note in
    // `sources.js`: the resolver is synchronous by necessity, so the
    // asynchronous part happens before the transaction and arrives as a
    // lookup. Omitting it is not an error -- the citations then resolve to
    // `missing`, which is the truth when nothing captured them.
    resolveLocal: localResolver,
    resolveSourceRef = null,
  } = {}) {
    const list = Array.isArray(commands) ? commands : [];
    if (list.length < 1 || list.length > MAX_BATCH) {
      const requestId = typeof list[0]?.request_id === "string" ? list[0].request_id : "req_oversized_batch";
      return envelope([failure(requestId, null, new KnowledgeError("INVALID_ARGUMENT"))]);
    }
    void authorizationRef;
    const results = list.map((command) => runOne(command, principal, localResolver, resolveSourceRef));
    // The caller asked to be handed the state it should now believe, so it can
    // update what is on screen without re-reading. That is only honest for a
    // result this call actually produced: a replay reports what an earlier call
    // did, and `pending` reports nothing at all, so neither may claim to be the
    // current summary of the entry.
    if (returnView === "summary") {
      for (const item of results) {
        if (["created", "revised"].includes(item.outcome) && item.entry_id) {
          item.summary = summaryOf(item.entry_id);
        }
      }
    }
    return envelope(results);
  }

  return Object.freeze({ execute });
}
