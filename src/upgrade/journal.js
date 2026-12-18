/**
 * Installation intents survive both process exit and database/runtime swaps.
 * File inspection and recovery decisions are read-only. The caller holds the
 * installer lock and derives observed asset facts before executing a decision.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { assertManagedPath, validateUpgradeInput } from "./input.js";

import { inspectJournalEvidence, sameJournalValue as same, sealJournal as seal, UPGRADE_PHASES,
  validJournal, validJournalEvidence as evidenceValid, writeIntentBody as intentBody } from "./journal-evidence.js";

export { UPGRADE_PHASES };

const conflict = () => upgradeError("UPGRADE_JOB_CONFLICT", "Upgrade journal does not match its job or transition");
const recoveryRequired = () => upgradeError("UPGRADE_RECOVERY_REQUIRED", "Upgrade evidence requires conservative recovery");
const clone = value => JSON.parse(JSON.stringify(value));
function managedFiles({ home, jobRoot }) {
  if (dirname(jobRoot) !== join(home, "data", "upgrade", "jobs") ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(basename(jobRoot))) throw conflict();
  assertManagedPath(home, jobRoot, { directory: true });
  const journalPath = join(jobRoot, "journal.json");
  const intentPath = join(jobRoot, "write-intent.json");
  for (const path of [journalPath, intentPath]) assertManagedPath(home, path, { regularFile: true });
  return { journalPath, intentPath };
}

function readObject(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** Existence is conservative evidence even when the intent record is corrupt. */
export function readUpgradeJournal({ home, jobRoot }) {
  const { journalPath, intentPath } = managedFiles({ home, jobRoot });
  const present = existsSync(intentPath);
  return inspectJournalEvidence({
    raw: readObject(journalPath), intent: present ? readObject(intentPath) : null, present, home, jobRoot,
  });
}

/**
 * A job has one input and one monotonic history. Reusing a competing handle
 * refuses a stale write; the outer installer lock serializes cross-process IO.
 */
export function createUpgradeJournal({ input, policy, beforeWrite = () => {} }) {
  validateUpgradeInput(input, { policy });
  const { home } = input.paths;
  const jobRoot = input.job_root;
  const { journalPath, intentPath } = managedFiles({ home, jobRoot });
  let state;
  if (existsSync(journalPath)) {
    const loaded = readUpgradeJournal({ home, jobRoot });
    if (!loaded.journal) throw recoveryRequired();
    if (!same(loaded.journal.input, input)) throw conflict();
    state = loaded.journal;
  } else {
    if (existsSync(intentPath)) throw recoveryRequired();
    state = seal({ schema_version: 1, job_id: basename(jobRoot), job_root: jobRoot,
      input: clone(input), input_hash: hashSourceValue(input), phase: "inspected",
      sequence: 0, intent: null, write_intent: false, history: [] });
    beforeWrite({ kind: "journal", phase: state.phase });
    atomicWriteJson(journalPath, state);
  }

  function assertCurrent() {
    const loaded = readUpgradeJournal({ home, jobRoot });
    if (!loaded.journal) throw recoveryRequired();
    if (loaded.journal.checksum !== state.checksum) throw conflict();
    return loaded;
  }

  function persist(body) {
    assertCurrent();
    const next = seal(body);
    beforeWrite({ kind: "journal", phase: next.intent?.phase ?? next.phase });
    atomicWriteJson(journalPath, next);
    state = next;
    return clone(state);
  }

  function begin(phase, evidence = {}) {
    assertCurrent();
    if (state.intent || UPGRADE_PHASES[UPGRADE_PHASES.indexOf(state.phase) + 1] !== phase ||
        !evidenceValid(evidence)) throw conflict();
    const { checksum, ...body } = state;
    if (phase === "write_intent") {
      const loaded = readUpgradeJournal({ home, jobRoot });
      if (loaded.writeIntent.present && !loaded.writeIntent.valid) throw recoveryRequired();
      if (!loaded.writeIntent.present) {
        // This is intentionally separate from the main journal. If the second
        // write fails, the first remains proof that writes may have been opened.
        beforeWrite({ kind: "write_intent", phase });
        atomicWriteJson(intentPath, seal(intentBody(state)));
      }
      body.write_intent = true;
    }
    const event = { sequence: state.sequence + 1, kind: "begin", phase, evidence: clone(evidence) };
    body.sequence = event.sequence;
    body.intent = { phase, evidence: event.evidence };
    body.history = [...state.history, event];
    return persist(body);
  }

  function complete(phase, evidence = {}) {
    const loaded = assertCurrent();
    if (state.intent?.phase !== phase || !evidenceValid(evidence)) throw conflict();
    if (state.write_intent && !loaded.writeIntent.valid) throw recoveryRequired();
    const { checksum, ...body } = state;
    const event = { sequence: state.sequence + 1, kind: "complete", phase, evidence: clone(evidence) };
    body.sequence = event.sequence;
    body.phase = phase;
    body.intent = null;
    body.history = [...state.history, event];
    return persist(body);
  }

  return Object.freeze({ current: () => clone(state), begin, complete });
}

/**
 * Pure selection only. Each observed boolean must be independently established
 * from the actual database/runtime/marker/backup by the installation coordinator.
 * Snapshot file hashes are deliberately not a completed-job invariant.
 */
export function decideRecovery({ journal, observed = {}, build }) {
  const preserve = { action: "preserve_active", phase: "recovery_required", code: "UPGRADE_RECOVERY_REQUIRED" };
  if (!validJournal(journal) || observed.writeIntent?.present && observed.writeIntent.valid !== true) return preserve;
  if (same(journal.input.to, build) && journal.phase === "completed" &&
      observed.writeIntent?.valid === true && observed.completionMatches === true &&
      observed.activatedDatabaseMatches === true && observed.targetRuntimeMatches === true) {
    return { action: "no_op", phase: "completed", code: "OK" };
  }
  if (journal.write_intent || observed.writeIntent?.present ||
      ["write_intent", "completed"].includes(journal.phase) ||
      observed.marker?.status === "writes_enabled" && observed.activatedDatabaseMatches === true) return preserve;
  if (!same(journal.input.to, build)) {
    return { action: "refuse", phase: journal.phase, code: "UPGRADE_JOB_CONFLICT" };
  }
  const phase = journal.intent?.phase ?? journal.phase;
  if (observed.writesClosed !== true) return preserve;
  if (observed.sourceMatches === true && observed.sourceRuntimeMatches === true &&
      UPGRADE_PHASES.indexOf(phase) <= UPGRADE_PHASES.indexOf("db_switched")) {
    return { action: "resume", phase, code: "OK" };
  }
  if (observed.activatedDatabaseMatches === true && observed.targetCandidateMatches === true &&
      observed.originalAssetsMatch === true) return { action: "resume", phase, code: "OK" };
  if (observed.restorePairSafe === true) return { action: "restore_pair", phase, code: "OK" };
  return { action: "refuse", phase, code: "UPGRADE_RECOVERY_REQUIRED" };
}
