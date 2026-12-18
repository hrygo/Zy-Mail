/**
 * Phase F: put the verified database where the application reads, and open it
 * for writes only when a human says so.
 *
 * The active database path does not move. A migration that introduces a pointer
 * file leaves every older binary free to ignore it and create a second
 * database, which is the failure this whole phase exists to prevent -- so the
 * file itself is replaced, at its canonical path, by an atomic rename.
 *
 * Four rules are load-bearing:
 *
 * - Objects first. A row that points at bytes must not become live before the
 *   bytes are in the managed root, so every object resource is copied by
 *   content-addressed key and re-hashed before the database moves.
 * - The marker before the swap. Every entry point reads that marker and refuses
 *   business writes while it says anything other than `writes_enabled`; because
 *   it is written *before* the replacement, a crash in the middle leaves the
 *   application closed rather than half-open.
 * - The old WAL and SHM go away before the new main file appears. A fresh
 *   `mail.db` sitting next to a journal from the old database is a database
 *   nobody wrote: SQLite would replay it on first open.
 * - Writes open in three steps, not one: activate (read-only), accept (a human
 *   confirmed the verified acceptance hash), enable-writes (a second explicit
 *   confirmation). Accepting a migration is not the same decision as letting it
 *   accumulate new knowledge.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { createDatabase } from "../db/driver.js";
import {
  readMigrationMarker,
  writeMigrationMarker,
} from "../db/index.js";
import {
  SCHEMA_V2_TABLE_COUNT,
  readSchemaState,
  v2TableCounts,
  verifySchemaV2,
} from "../db/schema-v2.js";
import { replacePath } from "../install/atomic.js";
import { clearJournalSidecars } from "./database-sidecars.js";
import { MigrationError } from "./errors.js";
import { verifyKnowledgeIndex } from "./index.js";

export const ACTIVATION_STEPS = Object.freeze(["activate", "accept", "enable-writes"]);
export { clearJournalSidecars } from "./database-sidecars.js";

async function sha256File(path) {
  const { createReadStream } = await import("node:fs");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return `sha256:${digest.digest("hex")}`;
}

function nowIso(clock) {
  const value = typeof clock === "function" ? clock() : clock;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function syncFile(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch {
    // fsync is a durability nicety; the rename is the atomic part.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Read-only identity of a database that is supposed to be live. */
export function verifyActivatedDatabase({ database_path }) {
  const db = createDatabase(database_path, { readonly: true });
  try {
    const state = readSchemaState(db);
    const schema = verifySchemaV2(db);
    const tableCounts = v2TableCounts(db);
    const tables = tableCounts.baseline.length;
    let index = null;
    try {
      index = verifyKnowledgeIndex({ db });
    } catch (error) {
      index = { ok: false, error: error?.code ?? String(error) };
    }
    return Object.freeze({
      ok: state.state === "v2"
        && state.epoch === 2
        && schema.ok === true
        && tables === SCHEMA_V2_TABLE_COUNT
        && index.ok === true,
      state,
      schema,
      tables,
      auxiliary_tables: tableCounts.auxiliary,
      index,
    });
  } finally {
    db.close();
  }
}

/**
 * Copy every managed object the staging database references into the live root.
 *
 * Copying is by content-addressed key, so it is idempotent: an object already
 * present with the right bytes is verified and left alone. A mismatch anywhere
 * stops the activation -- a resource row whose bytes do not hash to the row is
 * exactly the kind of "success" that loses a user's attachment.
 */
export async function copyManagedObjects({
  staging_path,
  source_object_root,
  target_object_root,
} = {}) {
  if (!source_object_root || !target_object_root) {
    return Object.freeze({ copied: 0, verified: 0, skipped: "object_roots_not_configured" });
  }
  const db = createDatabase(staging_path, { readonly: true });
  let rows;
  try {
    rows = db.prepare(
      "SELECT resource_id, object_key, object_hash FROM workspace_resources WHERE storage_class IN ('object','managed_object') ORDER BY resource_id",
    ).all();
  } finally {
    db.close();
  }

  const copied = [];
  const verified = [];
  const problems = [];
  for (const row of rows) {
    const key = row.object_key ?? "";
    if (key === "" || key.startsWith("/") || key.split("/").includes("..")) {
      problems.push({ resource_id: row.resource_id, reason: "unsafe_object_key", object_key: key });
      continue;
    }
    const target = resolve(target_object_root, key);
    if (existsSync(target) && await sha256File(target) === row.object_hash) {
      verified.push(row.resource_id);
      continue;
    }
    const source = resolve(source_object_root, key);
    if (!existsSync(source)) {
      problems.push({ resource_id: row.resource_id, reason: "object_missing", object_key: key });
      continue;
    }
    const actual = await sha256File(source);
    if (actual !== row.object_hash) {
      problems.push({ resource_id: row.resource_id, reason: "object_hash_mismatch", expected: row.object_hash, actual });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    syncFile(target);
    copied.push(row.resource_id);
  }
  if (problems.length > 0) {
    throw new MigrationError("RESOURCE_HASH_MISMATCH", null, { problems: problems.slice(0, 5), total: problems.length });
  }
  return Object.freeze({ copied: copied.length, verified: verified.length, rows: rows.length, skipped: null });
}

/**
 * Replace the live database with the verified staging file.
 *
 * The caller is responsible for the journal; this function owns the marker, the
 * sidecar handling, the atomic rename and the read-only verification.
 */
export async function activateMigration({
  staging_path,
  database_path,
  source_object_root = null,
  target_object_root = null,
  marker_path = null,
  migration_id = null,
  backup_database_path = null,
  confirm_manifest = null,
  expected_manifest_hash = null,
  strict_sidecars = false,
  clock = () => new Date(),
  hooks = {},
} = {}) {
  if (typeof staging_path !== "string" || !existsSync(staging_path)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not present", { staging_path: staging_path ?? null });
  }
  if (typeof database_path !== "string" || database_path === "") {
    throw new TypeError("activateMigration needs the live database path");
  }
  if (confirm_manifest === null || confirm_manifest === "") {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", "activation needs the verified manifest hash", { reason: "confirm_manifest_required" });
  }
  if (expected_manifest_hash && confirm_manifest !== expected_manifest_hash) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, {
      reason: "confirm_manifest_mismatch",
      expected: expected_manifest_hash,
      actual: confirm_manifest,
    });
  }

  const objects = await copyManagedObjects({
    staging_path,
    source_object_root,
    target_object_root,
  });
  hooks.afterObjects?.({ objects });

  const stagingSha256 = await sha256File(staging_path);
  const base = {
    migration_id,
    database_path,
    staging_path,
    staging_sha256: stagingSha256,
    backup_database_path,
    objects,
    started_at: nowIso(clock),
    host_platform: process.platform,
  };
  writeMigrationMarker({ ...base, status: "activating" }, { markerPath: marker_path });
  hooks.afterMarker?.({ status: "activating" });

  const sidecarsRemoved = clearJournalSidecars(database_path, { strict: strict_sidecars });
  hooks.afterSidecars?.({ sidecarsRemoved });

  const staged = resolve(dirname(database_path), `.${basename(database_path)}.activating-${randomUUID().slice(0, 8)}`);
  copyFileSync(staging_path, staged);
  syncFile(staged);
  hooks.beforeSwap?.({ staged });
  replacePath(staged, database_path);
  hooks.afterSwap?.({ database_path });

  const verification = verifyActivatedDatabase({ database_path });
  if (verification.ok !== true) {
    writeMigrationMarker({
      ...base,
      status: "failed",
      reason: "activation_verification",
      verification: { state: verification.state, tables: verification.tables, index_ok: verification.index?.ok ?? false },
    }, { markerPath: marker_path });
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", "the activated database did not verify", {
      reason: "activation_verification",
      tables: verification.tables,
      state: verification.state,
    });
  }

  const activatedAt = nowIso(clock);
  const activatedSha256 = await sha256File(database_path);
  writeMigrationMarker({
    ...base,
    status: "activated_readonly",
    activated_at: activatedAt,
    activated_sha256: activatedSha256,
    tables: verification.tables,
  }, { markerPath: marker_path });
  hooks.afterActivation?.({ status: "activated_readonly" });

  return Object.freeze({
    ok: true,
    database_path,
    staging_sha256: stagingSha256,
    activated_sha256: activatedSha256,
    activated_at: activatedAt,
    tables: verification.tables,
    objects,
    sidecars_removed: sidecarsRemoved,
    writes_enabled: false,
  });
}

/**
 * Accept the read-only activation against an explicit acceptance hash.
 *
 * This is the human step in the middle of the three, and it re-verifies the
 * live file rather than trusting that activation verified it earlier: the file
 * on disk is what the application will read.
 */
export async function acceptActivation({
  database_path,
  marker_path = null,
  confirm_acceptance = null,
  expected_acceptance_hash = null,
  clock = () => new Date(),
} = {}) {
  const marker = readMigrationMarker({ markerPath: marker_path });
  if (!marker) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, { reason: "no_marker" });
  }
  if (marker.status === "accepted" || marker.status === "writes_enabled") {
    return Object.freeze({ ok: true, already_accepted: true, status: marker.status });
  }
  if (marker.status !== "activated_readonly") {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, { reason: "not_activated_readonly", status: marker.status });
  }
  if (confirm_acceptance === null || confirm_acceptance === "") {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, { reason: "confirm_acceptance_required" });
  }
  if (expected_acceptance_hash && confirm_acceptance !== expected_acceptance_hash) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, {
      reason: "confirm_acceptance_mismatch",
      expected: expected_acceptance_hash,
      actual: confirm_acceptance,
    });
  }
  const verification = verifyActivatedDatabase({ database_path });
  if (verification.ok !== true) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", "the activated database no longer verifies", {
      reason: "accept_verification",
      tables: verification.tables,
      state: verification.state,
    });
  }
  writeMigrationMarker({
    ...marker,
    marker_path: undefined,
    status: "accepted",
    accepted_at: nowIso(clock),
    acceptance_hash: confirm_acceptance,
  }, { markerPath: marker_path });
  return Object.freeze({ ok: true, already_accepted: false, status: "accepted", tables: verification.tables });
}

/**
 * Open the database for business writes, after a second explicit confirmation.
 *
 * The write probe is a real `BEGIN IMMEDIATE`/`ROLLBACK`: it proves the file the
 * application will use accepts a write lock, without leaving a row behind.
 */
export async function enableWrites({
  database_path,
  marker_path = null,
  confirm_manifest = null,
  expected_manifest_hash = null,
  clock = () => new Date(),
} = {}) {
  const marker = readMigrationMarker({ markerPath: marker_path });
  if (!marker) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, { reason: "no_marker" });
  }
  if (marker.status === "writes_enabled") {
    return Object.freeze({ ok: true, already_enabled: true, status: marker.status });
  }
  if (marker.status !== "accepted") {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, { reason: "not_accepted", status: marker.status });
  }
  if (confirm_manifest === null || confirm_manifest === "") {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, { reason: "confirm_manifest_required" });
  }
  if (expected_manifest_hash && confirm_manifest !== expected_manifest_hash) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, {
      reason: "confirm_manifest_mismatch",
      expected: expected_manifest_hash,
      actual: confirm_manifest,
    });
  }
  const db = createDatabase(database_path);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
  const openedAt = nowIso(clock);
  writeMigrationMarker({
    ...marker,
    marker_path: undefined,
    status: "writes_enabled",
    writes_opened_at: openedAt,
  }, { markerPath: marker_path });
  return Object.freeze({ ok: true, already_enabled: false, status: "writes_enabled", writes_opened_at: openedAt });
}
