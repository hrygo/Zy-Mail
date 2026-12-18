/**
 * The migration state file, and the rules for trusting it again.
 *
 * A migration that stops halfway is the normal case, not the exception, so the
 * state on disk has to answer two questions on resume: where did we stop, and
 * is the world still the one this state was written against. The first is a
 * phase string. The second is a set of input hashes, and a resume that finds a
 * different hash is not a resume at all -- it is a new migration against
 * different data, and it must say so instead of quietly continuing.
 *
 * Writes are temp-file plus fsync plus atomic replace, because a state file
 * that is truncated by a crash is exactly the file you need intact.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

import { replacePath } from "../install/atomic.js";
import { MigrationError } from "./errors.js";

export const MIGRATION_PHASES = Object.freeze([
  "planned",
  "quiesced",
  "backup_verified",
  "exported",
  "transformed",
  "imported",
  "indexed",
  "reconciled",
  "rehearsed",
  "ready_to_activate",
  "activated_readonly",
  "accepted",
  "writes_enabled",
]);

export const STATE_FILE = "migration-state.json";
export const PLAN_FILE = "plan.json";

function sha256(text) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** The identity of a JSON document, stable across a write/read round trip. */
export function hashJsonValue(value) {
  return sha256(JSON.stringify(value));
}

export function inputFingerprint(inputs) {
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) {
    throw new TypeError("input hashes must be an object of key -> hash");
  }
  const canon = Object.keys(inputs).sort().map((key) => `${key}\u0000${inputs[key]}`).join("\u0001");
  return sha256(canon);
}

function syncFile(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch {
    // fsync is a durability nicety here; the rename below is the atomic part.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function syncDirectory(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is unavailable on some platforms; best effort only.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Phase order is a monotonic ladder. `advance` may only move to a later phase,
 * so a crashed run cannot be resumed backwards onto data it already replaced.
 */
export function assertPhaseReachable(from, to) {
  const fromIndex = MIGRATION_PHASES.indexOf(from);
  const toIndex = MIGRATION_PHASES.indexOf(to);
  if (fromIndex < 0 || toIndex < 0) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", null, { from, to });
  }
  if (toIndex < fromIndex) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", null, { from, to, reason: "backwards" });
  }
  return to;
}

/**
 * Write JSON so a reader either sees the old file or the new one.
 *
 * Temp file in the same directory, fsync, atomic replace. A migration state
 * file truncated by a crash is the worst possible artifact: it is the file you
 * need in order to recover, and it is also the file a partial write destroys.
 */
export function atomicWriteJson(path, value) {
  const temporary = `${path}.partial-${process.pid}-${randomUUID()}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  syncFile(temporary);
  replacePath(temporary, path);
  syncDirectory(resolve(path, ".."));
  return sha256(JSON.stringify(value));
}

export function createJournal({ work_dir, fsOps = null, clock = () => new Date() } = {}) {
  if (typeof work_dir !== "string" || work_dir === "") {
    throw new TypeError("migration journal needs a work directory");
  }
  const directory = resolve(work_dir);
  const nowIso = () => {
    const value = typeof clock === "function" ? clock() : clock;
    return (value instanceof Date ? value : new Date(value)).toISOString();
  };

  function pathFor(name) {
    if (typeof name !== "string" || name === "" || name.includes("..") || name.includes("/") || name.includes("\\")) {
      throw new TypeError("journal file names are flat");
    }
    return resolve(directory, name);
  }

  function ensureDirectory() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  /** Temp file, fsync, atomic replace. Never a partial JSON document on disk. */
  function writeJsonAtomic(path, value) {
    ensureDirectory();
    return atomicWriteJson(path, value);
  }

  function readJson(path, { optional = false } = {}) {
    let raw;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if (optional && error?.code === "ENOENT") return null;
      throw new MigrationError("MIGRATION_JOURNAL_CORRUPT", null, { file: path, reason: "unreadable" });
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new MigrationError("MIGRATION_JOURNAL_CORRUPT", null, { file: path, reason: "malformed_json" });
    }
  }

  function readState() {
    const state = readJson(pathFor(STATE_FILE), { optional: true });
    if (state === null) return null;
    if (state.schema_version !== 1 || !MIGRATION_PHASES.includes(state.phase)) {
      throw new MigrationError("MIGRATION_JOURNAL_CORRUPT", null, { reason: "unknown_schema_or_phase" });
    }
    return state;
  }

  function readPlan() {
    return readJson(pathFor(PLAN_FILE), { optional: true });
  }

  function writePlan(plan) {
    return writeJsonAtomic(pathFor(PLAN_FILE), plan);
  }

  function startState({ migration_id = null, source = {}, target_schema_epoch = 2 } = {}) {
    if (readState()) {
      throw new MigrationError("MIGRATION_PHASE_INVALID", "a migration state already exists", { reason: "already_started" });
    }
    const state = {
      schema_version: 1,
      migration_id: migration_id ?? `mig_${new Date().toISOString().slice(0, 10).replaceAll("-", "")}_${randomUUID().slice(0, 8)}`,
      source_archive_sha256: source.source_archive_sha256 ?? null,
      source_schema_epoch: source.source_schema_epoch ?? 1,
      target_schema_epoch,
      phase: "planned",
      source_db_path: source.database_path ?? null,
      source_fingerprint: source.fingerprint ?? null,
      input_hashes: {},
      backup_manifest_hash: null,
      target_manifest_hash: null,
      writes_enabled: false,
      last_completed_step: null,
      blocking_errors: [],
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    writeJsonAtomic(pathFor(STATE_FILE), state);
    return state;
  }

  function writeState(state) {
    const next = { ...state, updated_at: nowIso() };
    writeJsonAtomic(pathFor(STATE_FILE), next);
    return next;
  }

  function advance(state, phase, patch = {}) {
    assertPhaseReachable(state.phase, phase);
    const next = { ...state, ...patch, phase, last_completed_step: patch.last_completed_step ?? state.last_completed_step, updated_at: nowIso() };
    writeJsonAtomic(pathFor(STATE_FILE), next);
    return next;
  }

  /**
   * Move to a phase, or stay where we are if we already passed it.
   *
   * Re-running a completed step is a retry, not a rewind: capturing a second
   * verified backup while already at `backup_verified` must refresh the
   * manifest hash without pushing the state backwards down the ladder.
   */
  function advanceAtLeast(state, phase, patch = {}) {
    if (MIGRATION_PHASES.indexOf(state.phase) >= MIGRATION_PHASES.indexOf(phase)) {
      return writeState({ ...state, ...patch });
    }
    return advance(state, phase, patch);
  }

  /**
   * Resume is allowed only against the same world.
   *
   * `current` is recomputed from the source right now; anything the state
   * recorded and the present disagrees on is a hard stop, because continuing
   * would apply a plan built for different bytes.
   */
  function verifyInputs(state, current) {
    const recorded = state?.input_hashes ?? {};
    // `source_fingerprint` is a reserved key: it is compared on its own below,
    // so it must not also be treated as an input hash that the state forgot to
    // record.
    const keys = new Set([
      ...Object.keys(recorded),
      ...Object.keys(current ?? {}),
    ].filter((key) => key !== "source_fingerprint"));
    const mismatches = [];
    for (const key of [...keys].sort()) {
      if (recorded[key] !== current?.[key]) mismatches.push(key);
    }
    if (state?.source_fingerprint && current?.source_fingerprint && state.source_fingerprint !== current.source_fingerprint) {
      mismatches.push("source_fingerprint");
    }
    if (mismatches.length > 0) {
      throw new MigrationError("MIGRATION_INPUT_CHANGED", null, { mismatches });
    }
    return true;
  }

  /** A single comparable value to hand to `verifyInputs`. */
  function fingerprintInputs(inputs) {
    return inputFingerprint(inputs);
  }

  return Object.freeze({
    directory,
    pathFor,
    readState,
    readPlan,
    writePlan,
    startState,
    writeState,
    advance,
    advanceAtLeast,
    verifyInputs,
    fingerprintInputs,
    writeJsonAtomic,
  });
}
