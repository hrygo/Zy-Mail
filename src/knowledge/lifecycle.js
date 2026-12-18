/**
 * What happens to knowledge after it is written.
 *
 * Archive, restore, merge and verify share one temptation: to be quicker by
 * editing what is already there. Un-archiving by flipping a flag back, merging
 * by pointing one row at another and calling the second one finished,
 * verifying by touching a date -- each produces a database that looks right
 * and a history nobody can rely on. So every one of these writes a revision.
 * The old rows are never touched, and who wrote what and when stays readable.
 *
 * Restoring writes the old content again as a new head rather than rewinding
 * the entry to it, and records whose words those were. A restored entry that
 * forgot where its content came from would be indistinguishable from one that
 * had always said it.
 *
 * Merging is the one operation that writes twice. Both heads are checked
 * before anything is written, and both writes land or neither does -- half a
 * merge leaves a source pointing at a target whose content was never replaced,
 * which reads as a finished consolidation that quietly dropped an argument.
 *
 * And verification has to check something. A source that no longer resolves
 * to what was cited is a failed check, not a date to refresh; an entry with no
 * source at all needs a person to say so.
 */
import { contentHash, revisionHash } from "./canonical.js";
import { KnowledgeError } from "./errors.js";

/** How far a merge chain is followed before the answer is "too deep to know". */
export const MAX_MERGE_CHAIN = 8;

const LIFECYCLE_ACTIONS = Object.freeze(["archive", "restore", "merge", "verify"]);
const LIVE_STATUSES = Object.freeze(["active", "draft"]);

const STATUS_LABELS = Object.freeze({
  active: "现行",
  draft: "草稿",
  archived: "已归档",
  merged: "已合并",
  quarantined: "已隔离",
});

function requireLive(entry, what) {
  if (entry.status === "merged") {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: entry.entry_id } });
  }
  if (!LIVE_STATUSES.includes(entry.status)) {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: entry.entry_id } });
  }
  void what;
  return entry;
}

function requireCurrent(entry, expectedRevisionId) {
  if (entry.current_revision_id !== expectedRevisionId) {
    throw new KnowledgeError("REVISION_CONFLICT", {
      details: { entry_id: entry.entry_id, current_revision_id: entry.current_revision_id },
    });
  }
  return entry;
}

/**
 * Add one revision without touching the ones before it.
 *
 * The content hash is recomputed from what is actually being written, so an
 * archive of unchanged words keeps the same content hash and a different
 * revision hash -- the words did not change, and the revision that says so is
 * still a new fact about the entry.
 */
function appendRevision(context, { entry, action, view, state, principalId }) {
  if (!LIFECYCLE_ACTIONS.includes(action)) throw new KnowledgeError("INVALID_ARGUMENT");
  const revisionId = context.newId("kr");
  const revisionNo = context.db.prepare(
    "SELECT COALESCE(MAX(revision_no), 0) + 1 AS next FROM knowledge_revisions WHERE entry_id = ?",
  ).get(entry.entry_id).next;
  const content = contentHash({
    title: view.title,
    claim: view.claim,
    document: view.document,
    citations: view.citations,
  });
  context.db.prepare(
    `INSERT INTO knowledge_revisions
       (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
        document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(revisionId, entry.entry_id, revisionNo, entry.current_revision_id, action,
    view.title, view.claim ?? "", JSON.stringify(view.document), JSON.stringify(view.citations),
    JSON.stringify(state), content,
    revisionHash({ content_hash: content, state, kind: entry.kind, action }),
    principalId, context.nowIso());
  return { revision_id: revisionId, content_hash: content };
}

function moveHead(context, entry, { revisionId, patch = {}, expectedRevisionId }) {
  const columns = Object.keys(patch);
  const assignments = ["current_revision_id = ?", "version = version + 1", "updated_at = ?", ...columns.map((c) => `${c} = ?`)];
  const updated = context.db.prepare(
    `UPDATE knowledge_entries SET ${assignments.join(", ")} WHERE entry_id = ? AND current_revision_id = ?`,
  ).run(revisionId, context.nowIso(), ...columns.map((c) => patch[c]), entry.entry_id, expectedRevisionId);
  if (!updated.changes) {
    throw new KnowledgeError("REVISION_CONFLICT", {
      details: { entry_id: entry.entry_id, current_revision_id: entry.current_revision_id },
    });
  }
  return revisionId;
}

function record(context, entry, operationId, principal, eventType, payload) {
  context.events.append({
    aggregate_type: "knowledge_entry",
    aggregate_id: entry.entry_id,
    event_type: eventType,
    operation_id: operationId,
    actor: principal.principal_id,
    payload,
  });
}

function receipt(command, operationId, outcome, entry, extra = {}) {
  return {
    operation_id: operationId,
    request_id: command.request_id,
    outcome,
    entry_id: entry.entry_id,
    revision_id: extra.revision_id ?? entry.current_revision_id,
    version: extra.version ?? entry.version,
    changed_fields: extra.changed_fields ?? [],
    index_state: extra.index_state ?? "current",
    warnings: extra.warnings ?? [],
  };
}

export function performArchive(context, command, principal, operationId) {
  context.authorizeWrite(principal, command);
  const entry = context.entryRow(command.entry_id);
  if (!entry) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: command.entry_id } });
  context.authorizeRead(principal, { scope_id: entry.scope_id, sensitivity: entry.sensitivity });
  requireLive(entry, "archive");
  requireCurrent(entry, command.expected_revision_id);

  const revision = context.currentRevision(entry);
  const view = context.storedView(entry, revision);
  const state = { ...context.storedState(revision), archived_reason: command.reason };
  const written = appendRevision(context, { entry, action: "archive", view, state, principalId: principal.principal_id });
  moveHead(context, entry, {
    revisionId: written.revision_id,
    patch: { status: "archived" },
    expectedRevisionId: entry.current_revision_id,
  });
  context.index.rebuildEntry(entry.entry_id);
  record(context, entry, operationId, principal, "entry_archived", {
    revision_id: written.revision_id,
    reason: command.reason,
  });
  return receipt(command, operationId, "archived", entry, {
    revision_id: written.revision_id,
    version: entry.version + 1,
    index_state: "current",
  });
}

export function performRestore(context, command, principal, operationId) {
  context.authorizeWrite(principal, command);
  const entry = context.entryRow(command.entry_id);
  if (!entry) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: command.entry_id } });
  context.authorizeRead(principal, { scope_id: entry.scope_id, sensitivity: entry.sensitivity });
  if (entry.status === "merged") {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: entry.entry_id } });
  }
  requireCurrent(entry, command.expected_revision_id);

  // The revision being restored must belong to this entry. Restoring somebody
  // else's words into this entry would write a history that never happened.
  const source = context.db.prepare(
    "SELECT * FROM knowledge_revisions WHERE revision_id = ? AND entry_id = ?",
  ).get(command.restore_revision_id, entry.entry_id);
  if (!source) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: entry.entry_id } });

  const view = context.storedView(entry, source);
  const state = {
    ...context.storedState(source),
    restored_from: {
      revision_id: source.revision_id,
      revision_no: source.revision_no,
      created_by: source.created_by,
      created_at: source.created_at,
    },
    restore_reason: command.reason,
  };
  const written = appendRevision(context, { entry, action: "restore", view, state, principalId: principal.principal_id });
  moveHead(context, entry, {
    revisionId: written.revision_id,
    patch: { status: "active", verified_at: null },
    expectedRevisionId: entry.current_revision_id,
  });
  context.index.indexEntry(entry.entry_id, written.revision_id);
  record(context, entry, operationId, principal, "entry_restored", {
    revision_id: written.revision_id,
    restored_from: source.revision_id,
    reason: command.reason,
  });
  return receipt(command, operationId, "restored", entry, {
    revision_id: written.revision_id,
    version: entry.version + 1,
    changed_fields: ["status"],
  });
}

/**
 * Follow the target's merge chain to the entry that is actually live.
 *
 * Merging into an entry that was itself merged is a normal thing for an agent
 * to do -- it holds a stale pointer to where a conclusion went. So the pointer
 * is followed to the live entry and that is what gets written, rather than
 * refusing a request that names a real destination.
 *
 * Two things end the walk badly. Reaching the source means the merge would
 * close a loop, and following more than a handful of hops means the answer
 * depends on a chain longer than anybody can check by reading. Both are refused
 * rather than resolved, because a consolidation that cannot be explained
 * afterwards is not worth having.
 *
 * Note that the table's own CHECK makes a live entry's chain empty, so this
 * walk only ever has work to do when the named target has been merged into
 * something else -- which is exactly the case worth handling.
 */
function resolveMergeTarget(db, sourceEntryId, target) {
  let cursor = target;
  for (let hop = 0; hop <= MAX_MERGE_CHAIN; hop += 1) {
    if (LIVE_STATUSES.includes(cursor.status)) return cursor;
    const next = cursor.merged_into_id ?? null;
    // A chain that dead-ends (points nowhere, or points at the source) is not
    // a destination. Refuse it rather than guess where it was meant to land.
    if (next === null || next === sourceEntryId) {
      throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: sourceEntryId } });
    }
    const row = db.prepare("SELECT * FROM knowledge_entries WHERE entry_id = ?").get(next);
    if (!row) throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: sourceEntryId } });
    cursor = row;
  }
  throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: sourceEntryId } });
}

export function performMerge(context, command, principal, operationId) {
  context.authorizeWrite(principal, command);
  const source = context.entryRow(command.entry_id);
  let target = context.entryRow(command.into_entry_id);
  if (!source || !target) {
    throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: command.entry_id } });
  }
  if (source.entry_id === target.entry_id) {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: source.entry_id } });
  }
  if (source.scope_id !== target.scope_id) {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { entry_id: source.entry_id } });
  }
  // Follow a merged-away target to where its content actually lives now. This
  // is done before the head is checked so that a chain too deep to trust is
  // refused as a chain problem, not reported as a confusing revision conflict
  // against an entry the caller never meant to touch.
  target = resolveMergeTarget(context.db, source.entry_id, target);
  context.authorizeRead(principal, {
    scope_id: source.scope_id,
    sensitivity: context.maxSensitivity([source.sensitivity, target.sensitivity]),
  });
  requireLive(source, "merge");
  // Both heads are checked before either is written.
  requireCurrent(source, command.expected_revision_id);
  requireCurrent(target, command.into_expected_revision_id);

  const replacement = command.replacement ?? {};
  const normalized = context.normalizeDocument(replacement.document, {
    documentKey: replacement.title,
    citations: replacement.citations ?? [],
  });
  const storedCitations = context.resolveCitations(normalized.citations, {
    sensitivity: target.sensitivity,
    createdBy: principal.principal_id,
  });
  const targetSensitivity = context.decideSensitivity({
    requested: target.sensitivity,
    existing: target.sensitivity,
    storedCitations,
  });
  const targetRevision = context.currentRevision(target);
  const targetBase = context.storedState(targetRevision);
  const writtenTarget = appendRevision(context, {
    entry: target,
    action: "merge",
    view: {
      title: replacement.title,
      claim: replacement.claim,
      document: normalized.document,
      citations: storedCitations,
    },
    state: {
      ...targetBase,
      kind: target.kind,
      identity_key: target.identity_key,
      sensitivity: targetSensitivity,
      tags: targetBase.tags ?? [],
      review_due_at: target.review_due_at,
      valid_until: target.valid_until,
      merge_reason: command.reason,
    },
    principalId: principal.principal_id,
  });

  // The source gets its own merge revision too. The row that says "this was
  // consolidated, into that" is part of the history, not a side effect of the
  // target's rewrite, and its content is left alone so the argument that was
  // folded in stays readable after the fold.
  const sourceRevision = context.currentRevision(source);
  const writtenSource = appendRevision(context, {
    entry: source,
    action: "merge",
    view: context.storedView(source, sourceRevision),
    state: {
      ...context.storedState(sourceRevision),
      merged_into: target.entry_id,
      merge_reason: command.reason,
    },
    principalId: principal.principal_id,
  });
  moveHead(context, target, {
    revisionId: writtenTarget.revision_id,
    patch: { sensitivity: targetSensitivity },
    expectedRevisionId: target.current_revision_id,
  });
  // status and merged_into_id move in one statement. The table's own CHECK
  // refuses a merged entry that does not say where it went, and refuses one
  // that says where it went while still reading as live -- so the two halves of
  // "this was consolidated" cannot be true separately.
  moveHead(context, source, {
    revisionId: writtenSource.revision_id,
    patch: { status: "merged", merged_into_id: target.entry_id },
    expectedRevisionId: source.current_revision_id,
  });
  context.index.rebuildEntry(target.entry_id);
  // The source stops answering searches here, which is the point: two entries
  // claiming the same thing is what the merge was called to end.
  context.index.rebuildEntry(source.entry_id);
  record(context, source, operationId, principal, "entry_merged", {
    revision_id: writtenSource.revision_id,
    into_entry_id: target.entry_id,
    target_revision_id: writtenTarget.revision_id,
    reason: command.reason,
  });
  // The receipt names the target's new head, because that is the revision now
  // holding the merged conclusion. Naming the source's would point the caller
  // at a row whose content is the old, superseded one.
  return receipt(command, operationId, "merged", source, {
    revision_id: writtenTarget.revision_id,
    version: source.version + 1,
    changed_fields: ["status", "merged_into_id"],
    warnings: normalized.orphan_citations.length > 0
      ? [`${normalized.orphan_citations.length} citation(s) are not referenced by any block.`]
      : [],
  });
}

function readJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * Check that the entry still rests on what it said it rested on.
 *
 * There are two ways to have nothing to check, and they are not the same. An
 * entry with citations can be re-resolved: each source is looked up again and
 * asked whether it still fingerprints to what was cited. An entry with no
 * citations at all has nothing to re-resolve, and a stamp on it would be a
 * claim about nothing -- so that needs a person who is actually signed in to
 * say so out loud, and only that.
 *
 * What never happens is a failed check refreshing the date anyway. A source
 * that no longer says what was quoted is the most useful thing this operation
 * can find, and "checked recently" would bury it.
 */
export function performVerify(context, command, principal, operationId) {
  context.authorizeWrite(principal, command);
  const entry = context.entryRow(command.entry_id);
  if (!entry) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: command.entry_id } });
  context.authorizeRead(principal, { scope_id: entry.scope_id, sensitivity: entry.sensitivity });
  requireLive(entry, "verify");
  requireCurrent(entry, command.expected_revision_id);

  const revision = context.currentRevision(entry);
  const view = context.storedView(entry, revision);
  const cited = (view.citations ?? []).filter((citation) => citation?.source_version_id);

  if (cited.length === 0) {
    // `createPrincipal` refuses to mint a human who is not authenticated, so
    // this is the one place a "no source" entry can be confirmed: by a person
    // the system already agreed was at the keyboard.
    const human = principal.kind === "human" && principal.authenticated === true;
    if (!human) throw new KnowledgeError("CAPABILITY_DENIED");
  }

  for (const citation of cited) {
    const row = context.db.prepare(
      "SELECT source_kind, fingerprint, locator_json FROM knowledge_sources WHERE source_version_id = ?",
    ).get(citation.source_version_id);
    if (!row) continue;
    const recheck = context.sources.resolveOne({
      source_kind: row.source_kind,
      locator: readJson(row.locator_json, {}),
      expected_fingerprint: row.fingerprint,
    }, { sensitivity: entry.sensitivity, createdBy: principal.principal_id });
    // `unverifiable` is the one answer that means "it is there and it is no
    // longer what you quoted". The other three -- captured, reference_verified,
    // missing -- describe a source that can still be pointed at.
    if (recheck.verification === "unverifiable") {
      throw new KnowledgeError("SOURCE_FINGERPRINT_MISMATCH", {
        details: { entry_id: entry.entry_id, source_version_id: citation.source_version_id },
      });
    }
  }

  const at = context.nowIso();
  const written = appendRevision(context, {
    entry,
    action: "verify",
    view,
    state: {
      ...context.storedState(revision),
      verified_at: at,
      verified_by: principal.principal_id,
      verify_reason: command.reason,
    },
    principalId: principal.principal_id,
  });
  moveHead(context, entry, {
    revisionId: written.revision_id,
    patch: { verified_at: at },
    expectedRevisionId: entry.current_revision_id,
  });
  context.index.rebuildEntry(entry.entry_id);
  record(context, entry, operationId, principal, "entry_verified", {
    revision_id: written.revision_id,
    sources_checked: cited.length,
    confirmed_by_human: cited.length === 0,
  });
  return receipt(command, operationId, "verified", entry, {
    revision_id: written.revision_id,
    version: entry.version + 1,
    changed_fields: ["verified_at"],
    warnings: cited.length === 0
      ? ["No source to re-resolve; recorded as a human confirmation."]
      : [],
  });
}

/**
 * What a stored reference should say when a reader follows it.
 *
 * A context link outlives the entry it points at. The pointer is the durable
 * thing, so following it has to be able to answer "this is gone, and here is
 * what happened" instead of failing, and an entry nobody can find has to say
 * so rather than read as a link that was never followed.
 */
export function describeContextLink(db, entryId) {
  const row = db.prepare(
    "SELECT entry_id, status, merged_into_id FROM knowledge_entries WHERE entry_id = ?",
  ).get(entryId);
  if (!row) {
    return {
      entry_id: entryId,
      status: "absent",
      resolvable: false,
      merged_into_id: null,
      label: "该条目已不存在",
    };
  }
  return {
    entry_id: row.entry_id,
    status: row.status,
    resolvable: LIVE_STATUSES.includes(row.status),
    merged_into_id: row.merged_into_id ?? null,
    label: STATUS_LABELS[row.status] ?? row.status,
  };
}
