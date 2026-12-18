/**
 * The change log: a record of what happened, and nothing more.
 *
 * There is deliberately no way to rebuild current state from this table, and
 * the absence is the design. An event log that can be replayed into state
 * becomes a second source of truth the moment one of them is wrong, and then a
 * read has two answers and no way to choose. So events answer "what happened
 * to this entry, in what order" -- an audit question -- and reads come from the
 * tables themselves.
 *
 * Two properties keep the log trustworthy. The sequence is assigned by the
 * database, never by the caller: an event that could be filed anywhere in
 * history is an event that could be forged. And the payload is hashed, so a
 * reader comparing two records learns whether they say the same thing without
 * having to trust that the one being shown is the one that was written.
 */
import { randomBytes as defaultRandomBytes } from "node:crypto";

import { hashCanonical, stableStringify } from "../workspace/canonical.js";
import { KnowledgeError } from "./errors.js";
import { newKnowledgeId } from "./ids.js";

const PAYLOAD_HASH_VERSION = 1;
const APPEND_FIELDS = Object.freeze([
  "aggregate_type", "aggregate_id", "event_type", "operation_id", "actor", "payload",
]);

function requireText(value, limit = 256) {
  if (typeof value !== "string" || value.trim() === "" || value.length > limit) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return value;
}

function requirePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return payload;
}

function rowWithParsedPayload(row) {
  let payload = null;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = null;
  }
  return { ...row, payload_json: payload };
}

export function createEventService({ db, clock = () => new Date(), randomBytes = defaultRandomBytes } = {}) {
  if (!db) throw new TypeError("event service needs a database");
  const nowIso = () => {
    const value = typeof clock === "function" ? clock() : clock;
    return (value instanceof Date ? value : new Date(value)).toISOString();
  };

  /**
   * Record one thing that happened.
   *
   * Unknown fields are refused rather than ignored. A caller passing `seq` is
   * asking to choose where the event sits in history, and that is the one
   * thing this table exists to prevent.
   */
  function append(input = {}) {
    for (const key of Object.keys(input)) {
      if (!APPEND_FIELDS.includes(key)) throw new KnowledgeError("INVALID_ARGUMENT");
    }
    requireText(input.aggregate_type);
    requireText(input.aggregate_id, 512);
    requireText(input.event_type);
    requireText(input.actor);
    const payload = requirePayload(input.payload);
    const operationId = input.operation_id === undefined || input.operation_id === null
      ? null
      : requireText(input.operation_id);

    const eventId = newKnowledgeId("ev", randomBytes);
    const payloadHash = hashCanonical("knowledge-event", PAYLOAD_HASH_VERSION, payload);
    const inserted = db.prepare(
      `INSERT INTO workspace_events
         (event_id, aggregate_type, aggregate_id, event_type, operation_id, actor,
          payload_hash, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING seq`,
    ).get(
      eventId,
      input.aggregate_type,
      input.aggregate_id,
      input.event_type,
      operationId,
      input.actor,
      payloadHash,
      stableStringify(payload),
      nowIso(),
    );
    return Object.freeze({
      seq: inserted.seq,
      event_id: eventId,
      payload_hash: payloadHash,
      operation_id: operationId,
    });
  }

  /** One aggregate's history, oldest first, optionally after a known sequence. */
  function list({ aggregate_type: aggregateType, aggregate_id: aggregateId, after_seq: afterSeq = 0, limit = 100 } = {}) {
    requireText(aggregateType);
    requireText(aggregateId, 512);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new KnowledgeError("INVALID_ARGUMENT");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new KnowledgeError("INVALID_ARGUMENT");
    return db.prepare(
      `SELECT * FROM workspace_events
        WHERE aggregate_type = ? AND aggregate_id = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
    ).all(aggregateType, aggregateId, afterSeq, limit).map(rowWithParsedPayload);
  }

  function latestSeq({ aggregate_type: aggregateType, aggregate_id: aggregateId } = {}) {
    requireText(aggregateType);
    requireText(aggregateId, 512);
    return db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS seq FROM workspace_events WHERE aggregate_type = ? AND aggregate_id = ?",
    ).get(aggregateType, aggregateId).seq;
  }

  function projectionChanges({after_seq=0,limit=50}={}) {
    if(!Number.isSafeInteger(after_seq)||after_seq<0||!Number.isSafeInteger(limit)||limit<1||limit>100) throw new KnowledgeError("INVALID_ARGUMENT");
    return db.prepare(`SELECT seq,aggregate_id,event_type FROM workspace_events WHERE seq>? AND aggregate_type='knowledge_entry'
      AND event_type IN ('revision_written','entry_archived','entry_restored','entry_merged','entry_verified') ORDER BY seq LIMIT ?`).all(after_seq,limit);
  }

  return Object.freeze({ append, list, latestSeq, projectionChanges });
}
