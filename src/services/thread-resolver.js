/**
 * Shared RFC thread identity resolver.
 *
 * A Coremail `api_mid` identifies a message inside a folder.  A RFC
 * Message-ID (`hmid`) identifies the message across folders.  Local
 * `thread_id` is always the RFC Message-ID of the resolved root (or a
 * provisional parent Message-ID while the parent is not local yet).
 *
 * This module deliberately has no database or WebUI dependencies.  Callers
 * pass rows in and receive an auditable plan, which makes local recomputation,
 * capture-time convergence, and migration dry-runs use the same algorithm.
 */

export const THREAD_SOURCES = Object.freeze({
  SERVER: "server",
  HEADER: "header",
  PROVISIONAL: "provisional",
});

const SOURCE_RANK = Object.freeze({
  "": 0,
  null: 0,
  provisional: 1,
  header: 2,
  server: 3,
});

const MESSAGE_ID_PATTERN = /<[^<>\r\n]+>/g;

function asString(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

/**
 * Extract RFC Message-ID tokens from a header value.
 *
 * Header values may be folded, may contain several IDs, or may be represented
 * by an array by postal-mime.  Bare single tokens are accepted for historical
 * Coremail fixtures, but prose and whitespace-separated ambiguous values are
 * not turned into a thread key.
 */
export function extractMessageIds(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.flatMap((item) => extractMessageIds(item)))];
  }

  const raw = asString(value);
  if (!raw) return [];

  const angleIds = raw.match(MESSAGE_ID_PATTERN);
  if (angleIds?.length) return [...new Set(angleIds.map((id) => id.trim()))];

  // A bare Message-ID is only safe when it is one token.  This keeps a
  // malformed References header from silently becoming a merge instruction.
  if (!/\s/.test(raw) && !/[<>]/.test(raw)) return [raw];
  return [];
}

export function normalizeMessageId(value) {
  const ids = extractMessageIds(value);
  return ids.length === 1 ? ids[0] : null;
}

export function normalizeHeaderIds(value) {
  return extractMessageIds(value).join(" ") || null;
}

export function sourceRank(source) {
  return SOURCE_RANK[String(source ?? "").trim()] || 0;
}

export function isServerThreadSource(source) {
  return String(source || "").trim() === THREAD_SOURCES.SERVER;
}

function rowMessageId(row) {
  return normalizeMessageId(row?.message_id ?? row?.messageId);
}

function rowApiMid(row) {
  const value = asString(row?.api_mid ?? row?.apiMid);
  return value || null;
}

function rowParentCandidates(row, byMessageId, diagnostics) {
  const inReplyTo = extractMessageIds(row?.in_reply_to ?? row?.inReplyTo);
  if (inReplyTo.length > 0) {
    if (inReplyTo.length > 1) {
      diagnostics.ambiguousInReplyTo.push({
        id: row.id,
        messageId: rowMessageId(row),
        candidates: inReplyTo,
      });
      return { parentId: null, relation: "references-ambiguous", candidates: inReplyTo };
    }
    return {
      parentId: inReplyTo[0],
      relation: "in-reply-to",
      candidates: inReplyTo,
    };
  }

  const references = extractMessageIds(row?.references_hdr ?? row?.references);
  if (references.length === 0) return { parentId: null, relation: null, candidates: [] };

  const local = references.filter((id) => byMessageId.has(id));
  if (local.length === 1) {
    return { parentId: local[0], relation: "references", candidates: references };
  }

  if (local.length > 1) {
    diagnostics.ambiguousReferences.push({
      id: row.id,
      messageId: rowMessageId(row),
      references,
      localCandidates: local,
    });
  } else {
    diagnostics.unresolvedReferences.push({
      id: row.id,
      messageId: rowMessageId(row),
      references,
    });
  }
  return { parentId: null, relation: "references-ambiguous", candidates: references };
}

function chooseServerRoot(row) {
  if (!isServerThreadSource(row?.thread_source)) return null;
  const root = normalizeMessageId(row.thread_id);
  return root ? {
    root,
    source: THREAD_SOURCES.SERVER,
    rootApiMid: asString(row.thread_root_api_mid) || null,
    safe: true,
  } : null;
}

function emptyDiagnostics() {
  return {
    duplicateMessageIds: [],
    ambiguousReferences: [],
    ambiguousInReplyTo: [],
    unresolvedReferences: [],
    cycles: [],
    selfReferences: [],
    missingMessageIds: [],
    maxDepthExceeded: [],
  };
}

/**
 * Resolve one message without a database row set.
 *
 * A direct parent that is not available locally is intentionally provisional;
 * the next capture/reconciliation pass can converge it to the real root.
 */
export function resolveSingleMessageThread(message = {}, { messageId } = {}) {
  const ownId = normalizeMessageId(message.message_id ?? message.messageId ?? messageId);
  const diagnostics = emptyDiagnostics();
  if (!ownId) {
    diagnostics.missingMessageIds.push({ id: message.id ?? null });
    return { threadId: null, threadSource: null, threadRootApiMid: null, diagnostics };
  }

  if (isServerThreadSource(message.thread_source ?? message.threadSource)) {
    const serverRoot = normalizeMessageId(message.thread_id ?? message.threadId);
    if (serverRoot) {
      return {
        threadId: serverRoot,
        threadSource: THREAD_SOURCES.SERVER,
        threadRootApiMid: asString(message.thread_root_api_mid ?? message.threadRootApiMid) || null,
        diagnostics,
      };
    }
  }

  const inReplyTo = extractMessageIds(message.in_reply_to ?? message.inReplyTo);
  if (inReplyTo.length > 1) {
    diagnostics.ambiguousInReplyTo.push({ messageId: ownId, candidates: inReplyTo });
    return {
      threadId: ownId,
      threadSource: THREAD_SOURCES.HEADER,
      threadRootApiMid: rowApiMid(message),
      diagnostics,
    };
  }
  if (inReplyTo[0]) {
    if (inReplyTo[0] === ownId) {
      diagnostics.selfReferences.push({ id: message.id ?? null, messageId: ownId });
      return { threadId: message.thread_id ?? null, threadSource: null, threadRootApiMid: null, diagnostics };
    }
    return {
      threadId: inReplyTo[0],
      threadSource: THREAD_SOURCES.PROVISIONAL,
      threadRootApiMid: null,
      diagnostics,
    };
  }

  const references = extractMessageIds(message.references_hdr ?? message.references);
  if (references.length > 1) {
    diagnostics.ambiguousReferences.push({ messageId: ownId, references });
  }
  if (references.length === 1 && references[0] === ownId) {
    diagnostics.selfReferences.push({ id: message.id ?? null, messageId: ownId });
    return { threadId: null, threadSource: null, threadRootApiMid: null, diagnostics };
  }
  if (references.length === 1 && references[0] !== ownId) {
    return {
      threadId: references[0],
      threadSource: THREAD_SOURCES.PROVISIONAL,
      threadRootApiMid: null,
      diagnostics,
    };
  }

  return {
    threadId: ownId,
    threadSource: THREAD_SOURCES.HEADER,
    threadRootApiMid: rowApiMid(message),
    diagnostics,
  };
}

function planUpdate(row, resolved, reason, evidence = {}) {
  const oldThreadId = normalizeMessageId(row.thread_id) || (asString(row.thread_id) || null);
  const oldSource = asString(row.thread_source) || null;
  const oldRootApiMid = asString(row.thread_root_api_mid) || null;
  const newThreadId = resolved.root || null;
  const newSource = resolved.source || null;
  const newRootApiMid = resolved.rootApiMid || null;
  if (oldThreadId === newThreadId && oldSource === newSource && oldRootApiMid === newRootApiMid) return null;
  return {
    id: row.id,
    messageId: rowMessageId(row),
    apiMid: rowApiMid(row),
    oldThreadId,
    newThreadId,
    oldSource,
    newSource,
    oldRootApiMid,
    newRootApiMid,
    reason,
    evidence,
  };
}

/**
 * Plan a local, header-derived reconciliation.
 *
 * The planner includes a root row referenced by a child, even if the root has
 * no headers of its own.  Standalone rows with no existing thread key remain
 * untouched, so a maintenance run does not rewrite every singleton merely to
 * add a self-key.
 */
export function planLocalThreadUpdates(inputRows = [], { maxDepth = 1000 } = {}) {
  const rows = Array.isArray(inputRows) ? inputRows : [];
  const diagnostics = emptyDiagnostics();
  const byMessageId = new Map();
  const duplicateRows = new Set();

  for (const row of rows) {
    const messageId = rowMessageId(row);
    if (!messageId) {
      diagnostics.missingMessageIds.push({ id: row.id ?? null });
      continue;
    }
    const prior = byMessageId.get(messageId);
    if (prior) {
      duplicateRows.add(prior.id);
      duplicateRows.add(row.id);
      diagnostics.duplicateMessageIds.push({ messageId, ids: [prior.id, row.id] });
      continue;
    }
    byMessageId.set(messageId, row);
  }

  const parentById = new Map();
  const relatedIds = new Set();
  for (const row of rows) {
    const messageId = rowMessageId(row);
    if (!messageId || duplicateRows.has(row.id)) continue;
    const relation = rowParentCandidates(row, byMessageId, diagnostics);
    const parent = relation.parentId ? byMessageId.get(relation.parentId) : null;
    if (relation.parentId === messageId) {
      diagnostics.selfReferences.push({ id: row.id, messageId });
    }
    parentById.set(row.id, { ...relation, parent });
    if (relation.parentId || relation.relation) relatedIds.add(row.id);
    if (parent) relatedIds.add(parent.id);
  }

  const memo = new Map();
  const resolving = [];
  const resolveRow = (row, depth = 0) => {
    if (memo.has(row.id)) return memo.get(row.id);
    if (depth > maxDepth) {
      diagnostics.maxDepthExceeded.push({ id: row.id, messageId: rowMessageId(row), maxDepth });
      const unsafe = { root: null, source: null, rootApiMid: null, safe: false };
      memo.set(row.id, unsafe);
      return unsafe;
    }
    const serverRoot = chooseServerRoot(row);
    if (serverRoot) {
      memo.set(row.id, serverRoot);
      return serverRoot;
    }

    const cycleAt = resolving.indexOf(row.id);
    if (cycleAt >= 0) {
      const cycleIds = resolving.slice(cycleAt).concat(row.id);
      diagnostics.cycles.push({ ids: cycleIds });
      const unsafe = { root: null, source: null, rootApiMid: null, safe: false };
      for (const id of cycleIds) memo.set(id, unsafe);
      return unsafe;
    }

    const relation = parentById.get(row.id) || { parent: null, parentId: null, relation: null };
    if (relation.relation === "references-ambiguous") {
      // More than one local References candidate (or an unresolved multi-ID
      // chain) is evidence for diagnosis only.  Do not turn the row into a
      // guessed singleton/root update.
      const unsafe = { root: null, source: null, rootApiMid: null, safe: false };
      memo.set(row.id, unsafe);
      return unsafe;
    }
    if (relation.parentId === rowMessageId(row)) {
      const unsafe = { root: null, source: null, rootApiMid: null, safe: false };
      memo.set(row.id, unsafe);
      return unsafe;
    }

    if (!relation.parentId) {
      // An ambiguous References chain is intentionally not collapsed into a
      // guessed parent.  If the row already has a trustworthy server root,
      // chooseServerRoot above would have returned it.
      const own = rowMessageId(row);
      const resolved = {
        root: own,
        source: THREAD_SOURCES.HEADER,
        rootApiMid: rowApiMid(row),
        safe: true,
      };
      memo.set(row.id, resolved);
      return resolved;
    }

    if (!relation.parent) {
      const resolved = {
        root: relation.parentId,
        source: THREAD_SOURCES.PROVISIONAL,
        rootApiMid: null,
        safe: true,
      };
      memo.set(row.id, resolved);
      return resolved;
    }

    resolving.push(row.id);
    const parentResolved = resolveRow(relation.parent, depth + 1);
    resolving.pop();
    if (!parentResolved.safe) {
      const unsafe = { root: null, source: null, rootApiMid: null, safe: false };
      memo.set(row.id, unsafe);
      return unsafe;
    }
    const resolved = { ...parentResolved, safe: true };
    memo.set(row.id, resolved);
    return resolved;
  };

  const updates = [];
  for (const row of rows) {
    if (!rowMessageId(row) || duplicateRows.has(row.id)) continue;
    const resolved = resolveRow(row);
    if (!resolved.safe) continue;
    const shouldTouch = relatedIds.has(row.id) || Boolean(asString(row.thread_id)) || isServerThreadSource(row.thread_source);
    if (!shouldTouch) continue;
    const update = planUpdate(
      row,
      resolved,
      resolved.source === THREAD_SOURCES.PROVISIONAL ? "header-parent-missing" : "header-parent-root",
      {
        inReplyTo: normalizeMessageId(row.in_reply_to),
        references: extractMessageIds(row.references_hdr),
        rootMessageId: resolved.root,
      },
    );
    if (update) updates.push(update);
  }

  return { updates, diagnostics, rows, byMessageId };
}

function mappingValue(value) {
  if (typeof value === "string") {
    return { rootHmid: normalizeMessageId(value) || value.trim(), rootApiMid: null };
  }
  return {
    rootHmid: normalizeMessageId(value?.rootHmid ?? value?.root ?? value?.hmid) || null,
    rootApiMid: asString(value?.rootApiMid ?? value?.root_api_mid) || null,
  };
}

/**
 * Convert server api_mid → root hmid mappings into a DB update plan.
 */
export function planServerThreadUpdates(inputRows = [], mappings = new Map()) {
  const rows = Array.isArray(inputRows) ? inputRows : [];
  const byApiMid = new Map();
  const diagnostics = {
    duplicateApiMids: [],
    missingRootHmid: [],
    conflictingRoots: [],
    missingLocalMembers: [],
  };
  for (const row of rows) {
    const apiMid = rowApiMid(row);
    if (!apiMid) continue;
    if (byApiMid.has(apiMid)) {
      diagnostics.duplicateApiMids.push({ apiMid, ids: [byApiMid.get(apiMid).id, row.id] });
      continue;
    }
    byApiMid.set(apiMid, row);
  }

  const entries = mappings instanceof Map ? [...mappings.entries()] : Object.entries(mappings || {});
  const updates = [];
  const mappedLocalIds = new Set();
  const rootsByMember = new Map();
  for (const [apiMidRaw, rawValue] of entries) {
    const apiMid = asString(apiMidRaw);
    const mapped = mappingValue(rawValue);
    if (!apiMid) continue;
    if (!mapped.rootHmid) {
      diagnostics.missingRootHmid.push({ apiMid });
      continue;
    }
    const priorRoot = rootsByMember.get(apiMid);
    if (priorRoot && priorRoot !== mapped.rootHmid) {
      diagnostics.conflictingRoots.push({ apiMid, roots: [priorRoot, mapped.rootHmid] });
      continue;
    }
    rootsByMember.set(apiMid, mapped.rootHmid);

    const row = byApiMid.get(apiMid);
    if (!row) {
      diagnostics.missingLocalMembers.push({ apiMid, rootHmid: mapped.rootHmid });
      continue;
    }
    mappedLocalIds.add(row.id);
    const update = planUpdate(
      row,
      { root: mapped.rootHmid, source: THREAD_SOURCES.SERVER, rootApiMid: mapped.rootApiMid, safe: true },
      "server-thread",
      { apiMid, rootHmid: mapped.rootHmid, rootApiMid: mapped.rootApiMid },
    );
    if (update) updates.push(update);
  }
  return { updates, diagnostics, mappedLocalIds };
}

export function applyThreadUpdates(db, updates = [], { dryRun = false, now = new Date().toISOString() } = {}) {
  if (dryRun || !updates.length) return { updated: 0, applied: [] };
  const updateStmt = db.prepare(`
    UPDATE emails
       SET thread_id = ?, thread_source = ?, thread_root_api_mid = ?, thread_updated_at = ?
     WHERE id = ?
  `);
  let updated = 0;
  const applied = [];
  for (const update of updates) {
    const result = updateStmt.run(
      update.newThreadId,
      update.newSource,
      update.newRootApiMid,
      now,
      update.id,
    );
    if (result.changes) {
      updated += result.changes;
      applied.push(update);
    }
  }
  return { updated, applied };
}

/**
 * Reconcile all local rows after a capture.  The full row set is intentional:
 * a parent may arrive after its child, so a seed-only walk can never converge
 * that component correctly without additional bookkeeping.
 */
export function reconcileLocalThreads(db, { dryRun = false, now = new Date().toISOString(), maxDepth = 1000 } = {}) {
  const rows = db.prepare(`
    SELECT id, message_id, api_mid, in_reply_to, references_hdr,
           thread_id, thread_source, thread_root_api_mid
      FROM emails
     WHERE message_id IS NOT NULL
  `).all();
  const plan = planLocalThreadUpdates(rows, { maxDepth });
  const result = applyThreadUpdates(db, plan.updates, { dryRun, now });
  return { ...plan, ...result };
}
