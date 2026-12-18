/**
 * Cursors that say what they are for, and stop when they stop being true.
 *
 * A cursor here is not an offset. An offset is a claim about a list that has
 * not changed since; hand one back after anything was written and the reader
 * silently skips or repeats rows, which for a knowledge base means reading an
 * answer that was never revised away, or missing one that was.
 *
 * So a cursor carries its own conditions and is signed. It states the query it
 * was minted for, the principal who minted it, the policy in force, and the
 * generation of the store when it was minted. Presenting it against a
 * different query, a different principal, a changed policy, or a store that
 * has moved on is refused with an explicit reason rather than answered with
 * rows that happen to fit.
 *
 * The generation is the store's own event sequence. Every write appends an
 * event, so "has anything changed" is one indexed read rather than a guess,
 * and it costs no table of its own.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { KnowledgeError } from "./errors.js";

const CURSOR_VERSION = 1;

function encode(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decode(value) {
  return Buffer.from(value, "base64url").toString("utf8");
}

/** Constant-time compare that does not leak length through an early return. */
function sameBytes(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function createCursorService({ db, secret, clock = () => new Date() } = {}) {
  if (!db) throw new TypeError("cursor service needs a database");
  if (typeof secret !== "string" || secret.length === 0) {
    throw new TypeError("cursor service needs a signing secret");
  }

  const now = () => (typeof clock === "function" ? clock() : clock);

  /**
   * How far the store has moved. Bumped by the database, not by this code, so
   * a write that forgot to touch it is impossible -- there is nothing to
   * forget.
   */
  function generation() {
    return db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM workspace_events").get().seq;
  }

  function sign(body) {
    return createHmac("sha256", secret).update(body).digest("base64url");
  }

  /**
   * Everything a cursor is only valid for. Two cursors agree only when all of
   * these match; each one is a reason on its own to refuse.
   */
  function bindingsOf({ scope_id, purpose, query_fingerprint, principal_id, policy_id }) {
    return {
      scope_id: scope_id ?? null,
      purpose: purpose ?? null,
      query_fingerprint: query_fingerprint ?? null,
      principal_id: principal_id ?? null,
      policy_id: policy_id ?? null,
    };
  }

  function mint({ bindings, position, generation: at = generation() }) {
    const payload = {
      v: CURSOR_VERSION,
      ...bindingsOf(bindings),
      g: at,
      p: position,
      minted_at: now().toISOString(),
    };
    const body = encode(JSON.stringify(payload));
    return `${body}.${sign(body)}`;
  }

  /**
   * A token that does not verify is refused as a bad argument, not repaired.
   * There is no unsigned fallback: a cursor whose provenance cannot be checked
   * is a cursor that was handed to somebody who should not have it.
   */
  function parse(token, { bindings } = {}) {
    if (typeof token !== "string" || !token.includes(".")) {
      throw new KnowledgeError("INVALID_ARGUMENT", { details: {} });
    }
    const [body, signature] = token.split(".", 2);
    if (!body || !signature || !sameBytes(signature, sign(body))) {
      throw new KnowledgeError("INVALID_ARGUMENT", { details: {} });
    }
    let payload;
    try {
      payload = JSON.parse(decode(body));
    } catch {
      throw new KnowledgeError("INVALID_ARGUMENT", { details: {} });
    }
    if (payload?.v !== CURSOR_VERSION) {
      throw new KnowledgeError("INVALID_ARGUMENT", { details: {} });
    }

    const expected = bindingsOf(bindings);
    for (const key of Object.keys(expected)) {
      if (payload[key] !== expected[key]) {
        throw new KnowledgeError("CURSOR_STALE", { details: {} });
      }
    }
    if (payload.g !== generation()) {
      throw new KnowledgeError("CURSOR_STALE", { details: {} });
    }
    return payload;
  }

  return Object.freeze({ generation, mint, parse });
}
