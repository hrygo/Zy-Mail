/** Job-bound ownership survives a dead installer without rewriting its gate. */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { createFileLock } from "../services/maintenance-lock.js";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { assertManagedPath } from "./input.js";
import { readUpgradeJournal } from "./journal.js";

const same = (a, b) => a !== undefined && b !== undefined && hashSourceValue(a) === hashSourceValue(b);
const locked = () => upgradeError("UPGRADE_LOCKED", "Upgrade ownership cannot be transferred from an unknown or live process");
export function upgradeProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}
function lockOwner(input) {
  return { schema_version: 1, job_id: basename(input.job_root), job_root: input.job_root,
    input_hash: hashSourceValue(input) };
}
function readGate(input) {
  const path = input.paths.maintenance_marker;
  assertManagedPath(input.paths.home, path, { regularFile: true });
  let gate;
  try { gate = JSON.parse(readFileSync(path, "utf8")); } catch { throw locked(); }
  const expected = { schema_version: 1, job_id: basename(input.job_root), phase: "quiesced",
    parent_pid: gate?.parent_pid, database_path: input.paths.db, job_root: input.job_root,
    service_stopped: true, source_hash: hashSourceValue(input.from), policy_hash: input.policy_hash,
    package_sha256: input.package_sha256 };
  if (!same(gate, expected) || !Number.isSafeInteger(gate.parent_pid) || gate.parent_pid < 1) throw locked();
  return gate;
}
function readOwner(input) {
  const path = join(input.job_root, "recovery-owner.json");
  assertManagedPath(input.paths.home, path, { regularFile: true });
  if (!existsSync(path)) return null;
  try {
    const owner = JSON.parse(readFileSync(path, "utf8"));
    const { record_hash, ...body } = owner;
    if (record_hash !== hashSourceValue(body)) throw locked();
    return owner;
  } catch { throw locked(); }
}
export function assertUpgradeOwnership(input) {
  const gate = readGate(input);
  if (upgradeProcessAlive(gate.parent_pid) && [process.pid, process.ppid].includes(gate.parent_pid)) return gate;
  const owner = readOwner(input);
  if (!owner) throw upgradeError("UPGRADE_JOB_CONFLICT", "A candidate outside the original installer requires a verified recovery owner");
  const loaded = readUpgradeJournal({ home: input.paths.home, jobRoot: input.job_root });
  const expected = owner && { ...lockOwner(input), gate_hash: hashSourceValue(gate),
    original_pid: gate.parent_pid, parent_pid: owner.parent_pid };
  const { record_hash, ...body } = owner ?? {};
  if (!same(body, expected) || !same(loaded.journal?.input, input) || loaded.code !== "OK" ||
      !upgradeProcessAlive(owner?.parent_pid) || ![process.pid, process.ppid].includes(owner.parent_pid) ||
      upgradeProcessAlive(gate.parent_pid) && gate.parent_pid !== owner.parent_pid) throw locked();
  return gate;
}
export function takeUpgradeOwnership(input) {
  const gate = readGate(input);
  const loaded = readUpgradeJournal({ home: input.paths.home, jobRoot: input.job_root });
  if (!same(loaded.journal?.input, input) || loaded.code !== "OK" ||
      loaded.writeIntent.present || loaded.journal.write_intent) throw locked();
  if (gate.parent_pid !== process.pid && upgradeProcessAlive(gate.parent_pid)) throw locked();
  const previous = readOwner(input);
  if (previous) {
    const { record_hash, ...body } = previous;
    const expected = { ...lockOwner(input), gate_hash: hashSourceValue(gate),
      original_pid: gate.parent_pid, parent_pid: previous.parent_pid };
    if (!same(body, expected) || !Number.isSafeInteger(previous.parent_pid) || previous.parent_pid < 1 ||
        previous.parent_pid !== process.pid && upgradeProcessAlive(previous.parent_pid)) throw locked();
  }
  const body = { ...lockOwner(input), gate_hash: hashSourceValue(gate),
    original_pid: gate.parent_pid, parent_pid: process.pid };
  atomicWriteJson(join(input.job_root, "recovery-owner.json"), { ...body, record_hash: hashSourceValue(body) });
  return assertUpgradeOwnership(input);
}

/** Legacy or unbound locks are never reclaimed by the upgrade flow. */
export function createUpgradeLock(input, name) {
  if (!["migration-maintenance.lock", "thread-maintenance.lock"].includes(name)) throw locked();
  const path = join(input.paths.home, "data", name);
  const owner = lockOwner(input);
  const lock = createFileLock(path, { name: "installation-upgrade", owner });
  return {
    acquire() {
      assertManagedPath(input.paths.home, path, { regularFile: true });
      if (existsSync(path)) {
        let pid, actual;
        try {
          const lines = readFileSync(path, "utf8").trim().split("\n");
          if (lines.length !== 3 || !/^[1-9]\d*$/.test(lines[0])) throw locked();
          pid = Number(lines[0]);
          actual = JSON.parse(lines[2]);
        } catch { throw locked(); }
        if (!same(owner, actual) || !Number.isSafeInteger(pid) ||
            pid !== process.pid && upgradeProcessAlive(pid)) throw locked();
      }
      try { return lock.acquire(); } catch (error) {
        if (error.message?.startsWith("[maintenance-lock]")) throw locked();
        throw error;
      }
    },
    release: lock.release,
  };
}
