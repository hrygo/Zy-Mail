/**
 * The source service: one citation resolves to one immutable version.
 *
 * What this exists to prevent is a citation quietly changing meaning. A note
 * says "see the approval rule in this mail"; the mail is later edited, or a
 * second copy appears in another account, or the local cache is rebuilt. If the
 * citation re-resolves each time it is read, the note now points at something
 * nobody approved. So a citation names a `source_version_id`, that row never
 * changes, and a revision written against it keeps pointing at it forever --
 * including after the underlying mail is updated, which produces a *new*
 * version beside the old one rather than mutating this one.
 *
 * The four verification states are the honest answer to "can you prove this is
 * what it was". `captured` means the bytes are held here. `reference_verified`
 * means it resolved to a real local record but the content was not copied.
 * `unverifiable` means it resolved to something whose content cannot now be
 * checked. `missing` means it did not resolve at all. The one thing none of them
 * permits is inventing a capture: a fingerprint that does not match produces
 * `unverifiable`, never a snapshot built from whatever happens to be there now.
 */
import { randomBytes as defaultRandomBytes } from "node:crypto";

import { KnowledgeError } from "./errors.js";
import { maxSensitivity } from "./policy.js";
import {
  canonicalFingerprint,
  findReusableVersion,
  insertVersion,
  resolveLocator,
  versionsForSource,
} from "./source-resolver.js";

export function createSourceService({
  db,
  // Returns { canonical, resource_id?, captured_at? } for a reference that names
  // something held locally, or null when it does not resolve at all. Capturing
  // the bytes is the caller's job -- it needs the resource store, which is
  // async, and this service runs inside the caller's transaction.
  resolveLocal = null,
  clock = () => new Date(),
  randomBytes = defaultRandomBytes,
} = {}) {
  if (!db) throw new TypeError("source service needs a database");
  const now = () => (typeof clock() === "function" ? clock()() : clock()).toISOString();

  /**
   * Resolve and record one reference.
   *
   * Runs inside whatever transaction the caller already has open, so a write
   * that cites three mails resolves all three without the caller making three
   * more round trips -- the reason an agent used to need a separate resolve
   * call before every write.
   */
  function resolveOne(sourceRef, { sensitivity = "normal", createdBy, provenance = {} } = {}, localResolver = resolveLocal) {
    const resolved = resolveLocator(sourceRef);
    const expectedFingerprint = sourceRef.expected_fingerprint ?? null;

    if (resolved.source_kind === "derived") {
      const parent = db.prepare(
        "SELECT source_version_id, sensitivity FROM knowledge_sources WHERE source_version_id = ?",
      ).get(resolved.locator.parent_source_version_id);
      if (!parent) throw new KnowledgeError("SOURCE_NOT_AVAILABLE");
      const fingerprint = canonicalFingerprint("derived", {
        parent: parent.source_version_id,
        expected: expectedFingerprint,
      });
      const reusable = findReusableVersion(db, { sourceKey: resolved.source_key, fingerprint });
      if (reusable) return reusable;
      return insertVersion(db, {
        sourceKind: resolved.source_kind,
        sourceKey: resolved.source_key,
        fingerprint,
        locator: resolved.locator,
        provenance,
        sensitivity,
        verification: "reference_verified",
        parentSourceVersionId: parent.source_version_id,
        createdBy,
        now: now(),
        randomBytes,
      });
    }

    if (resolved.source_kind === "user_assertion") {
      const fingerprint = canonicalFingerprint("user_assertion", {
        assertion_id: resolved.locator.assertion_id,
        expected: expectedFingerprint,
      });
      const reusable = findReusableVersion(db, { sourceKey: resolved.source_key, fingerprint });
      if (reusable) return reusable;
      return insertVersion(db, {
        sourceKind: resolved.source_kind,
        sourceKey: resolved.source_key,
        fingerprint,
        locator: resolved.locator,
        provenance,
        sensitivity,
        verification: "reference_verified",
        createdBy,
        now: now(),
        randomBytes,
      });
    }

    // Everything else names something that may exist locally.
    //
    // `localResolver` defaults to the one this service was built with and is
    // overridable per call, because the resolver has to be synchronous -- it
    // runs inside the write transaction, and `node:sqlite` cannot be awaited
    // mid-transaction without giving up atomicity. Capturing bytes into the
    // object store is asynchronous, so it has to happen *before* the
    // transaction and arrive here as a lookup. The per-call override is how a
    // caller supplies a capture it performed for this batch; with nothing
    // supplied the citation honestly resolves to `missing` rather than to a
    // version that claims bytes nobody captured.
    const local = localResolver ? localResolver(resolved) : null;
    if (!local) {
      const fingerprint = canonicalFingerprint(resolved.source_kind, {
        locator: resolved.locator,
        expected: expectedFingerprint,
        state: "missing",
      });
      const reusable = findReusableVersion(db, { sourceKey: resolved.source_key, fingerprint });
      if (reusable) return reusable;
      return insertVersion(db, {
        sourceKind: resolved.source_kind,
        sourceKey: resolved.source_key,
        fingerprint,
        locator: resolved.locator,
        provenance,
        sensitivity,
        verification: "missing",
        createdBy,
        now: now(),
        randomBytes,
      });
    }

    // A source version is never less sensitive than the bytes it stands for,
    // and never less sensitive than the caller declared. Deciding this once,
    // here, is what makes every later entry point read the same answer: an
    // entry that cites a restricted mail is restricted because the citation
    // already was, not because a reader remembered to check.
    const effectiveSensitivity = local.sensitivity ? maxSensitivity([sensitivity, local.sensitivity]) : sensitivity;
    const fingerprint = canonicalFingerprint(resolved.source_kind, local.canonical);
    if (expectedFingerprint && expectedFingerprint !== fingerprint) {
      // The bytes are here and they are not what the citation expected. Writing
      // a snapshot of them would produce a citation that verifies against a
      // capture nobody approved, so the honest answer is a version that says so.
      const mismatchFingerprint = canonicalFingerprint(resolved.source_kind, {
        locator: resolved.locator,
        expected: expectedFingerprint,
        state: "unverifiable",
      });
      const reusable = findReusableVersion(db, { sourceKey: resolved.source_key, fingerprint: mismatchFingerprint });
      if (reusable) return reusable;
      return insertVersion(db, {
        sourceKind: resolved.source_kind,
        sourceKey: resolved.source_key,
        fingerprint: mismatchFingerprint,
        locator: resolved.locator,
        provenance: { ...provenance, expected_fingerprint: expectedFingerprint, observed_fingerprint: fingerprint },
        sensitivity: effectiveSensitivity,
        verification: "unverifiable",
        createdBy,
        now: now(),
        randomBytes,
      });
    }

    const reusable = findReusableVersion(db, { sourceKey: resolved.source_key, fingerprint });
    if (reusable) return reusable;

    if (local.resource_id && local.captured_at) {
      return insertVersion(db, {
        sourceKind: resolved.source_kind,
        sourceKey: resolved.source_key,
        fingerprint,
        locator: resolved.locator,
        provenance,
        sensitivity: effectiveSensitivity,
        verification: "captured",
        resourceId: local.resource_id,
        // Only ever the real capture time, supplied by whoever actually wrote
        // the bytes. A version produced without one stays `reference_verified`;
        // backfilling the conversion's date would turn an unknown into a
        // confident wrong answer that later reads as a fact.
        capturedAt: local.captured_at,
        createdBy,
        now: now(),
        randomBytes,
      });
    }

    return insertVersion(db, {
      sourceKind: resolved.source_kind,
      sourceKey: resolved.source_key,
      fingerprint,
      locator: resolved.locator,
      provenance,
      sensitivity: effectiveSensitivity,
      verification: "reference_verified",
      createdBy,
      now: now(),
      randomBytes,
    });
  }

  /** Resolve a whole citation list in one pass, inside one transaction. */
  function resolveAll(sourceRefs, context, localResolver = resolveLocal) {
    return (sourceRefs ?? []).map((sourceRef) => ({
      source_ref: sourceRef,
      resolved: resolveOne(sourceRef, context, localResolver),
    }));
  }

  return Object.freeze({
    resolveOne,
    resolveAll,
    versionsForSource: (sourceKey) => versionsForSource(db, sourceKey),
    get: (sourceVersionId) => db.prepare(
      "SELECT * FROM knowledge_sources WHERE source_version_id = ?",
    ).get(sourceVersionId) ?? null,
  });
}
