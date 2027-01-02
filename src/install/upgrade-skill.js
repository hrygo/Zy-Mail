/**
 * Synchronous Skill cutover inside the enclosing installation upgrade lock.
 * Persist the entire host set before moving any original. A retry recognises
 * filesystem states left between renames and returns the original receipts.
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, readlinkSync, renameSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { hashSourceValue, upgradeError } from "../upgrade/catalog.js";
import { assertManagedPath, validateUpgradeInput } from "../upgrade/input.js";
import { readUpgradeJournal } from "../upgrade/journal.js";
import { hashSkillDirectory, readBundleProfile, stageSkillBundle,
  stateRootFor, verifySkillBundle } from "../platform/skills/installer.js";

const fail = () => upgradeError("UPGRADE_SKILL_CONFLICT",
  "Skill cutover does not match its original copies, job, bundle or entry profile");
const same = (left, right) => hashSourceValue(left) === hashSourceValue(right);
const seal = body => ({ ...body, checksum: hashSourceValue(body) });
const present = path => {
  try { lstatSync(path); return true; } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
};
function readSealed(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    const { checksum, ...body } = value;
    if (checksum !== hashSourceValue(body)) throw fail();
    return value;
  } catch { throw fail(); }
}
function artifact(path, { link = false } = {}) {
  if (!present(path)) return { type: "absent" };
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    if (!link) throw fail();
    // Never follow a historical link into a repository or another host.
    return { type: "symlink", link: readlinkSync(path) };
  }
  if (!stat.isDirectory()) throw fail();
  try { return { type: "directory", sha256: hashSkillDirectory(path, { strict: true }) }; }
  catch { throw fail(); }
}
function metadata(path) {
  if (!present(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw fail();
  return readFileSync(path).toString("base64");
}
function syncPath(path, directory = false) {
  const windows = process.platform === "win32";
  // FlushFileBuffers requires a handle with write access on Windows.
  let fd;
  try { fd = openSync(path, windows && !directory ? "r+" : "r"); fsyncSync(fd); } catch (error) {
    if (!directory || !windows || !["EPERM", "EACCES", "EINVAL"].includes(error.code)) throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}
function move(from, to) {
  if (present(to)) throw fail();
  renameSync(from, to);
  syncPath(dirname(from), true);
  if (dirname(from) !== dirname(to)) syncPath(dirname(to), true);
}
function receiptFor({ host, target, root, original }, source, profile, previousProfile, platform) {
  const backup = join(root, "original");
  return {
    schema_version: 1, host: host.id, target,
    backup_path: original.type === "absent" ? null : backup,
    previous: original.type === "directory" ? { type: "directory", backupPath: backup }
      : original.type === "symlink" ? { ...original, link_type: platform === "win32" ? "junction" : "dir" } : null,
    activated_sha256: source.sha256, receipt_path: join(stateRootFor(host, target), "receipt.json"),
    entry_profile: profile, replaced_profile: previousProfile,
  };
}

function completionPathFor(jobRoot, host, idCounts) {
  if ((idCounts.get(host.id) || 0) <= 1) {
    return join(jobRoot, `skill-${host.id}.json`);
  }
  return join(
    jobRoot,
    `skill-${host.id}-${hashSourceValue(host.path).replace(/^sha256:/u, "").slice(0, 12)}.json`,
  );
}

export function installUpgradeSkill({ sourceDir, home, platform, manifest, validate,
  profile, replaceProfile, hosts, upgrade }) {
  const { input, policy } = upgrade;
  const verifyOnly = upgrade.verify_only === true;
  validateUpgradeInput(input, { policy });
  const loaded = readUpgradeJournal({ home: input.paths.home, jobRoot: input.job_root });
  const writablePhase = loaded.journal?.phase === "db_switched" &&
    loaded.journal.intent?.phase === "runtime_switched";
  const completedPhase = loaded.journal?.phase === "runtime_switched" &&
    (loaded.journal.intent === null || loaded.journal.intent?.phase === "accepted") ||
    loaded.journal?.phase === "accepted" && loaded.journal.intent === null;
  if (!loaded.journal || loaded.code !== "OK" || !same(loaded.journal.input, input) ||
      (verifyOnly ? !completedPhase : !writablePhase) ||
      loaded.writeIntent.present) throw fail();
  if (profile !== "cli" || resolve(home) !== home) throw fail();
  const idCounts = new Map();
  for (const host of hosts) {
    idCounts.set(host.id, (idCounts.get(host.id) || 0) + 1);
  }
  const intentPath = join(input.job_root, "skill-intent.json");
  assertManagedPath(input.paths.home, intentPath, { regularFile: true });
  const source = artifact(sourceDir);
  if (source.type !== "directory" || readBundleProfile(sourceDir) !== profile) throw fail();
  const binding = { schema_version: 1, job_id: basename(input.job_root),
    input_hash: loaded.journal.input_hash, home, source,
    profile, replace_profile: replaceProfile, platform, validate, manifest_hash: hashSourceValue(manifest),
    hosts: hosts.map(host => ({ id: host.id, parent: host.parent, path: host.path })) };
  let transaction;
  if (present(intentPath)) {
    transaction = readSealed(intentPath);
    if (!same(transaction.binding, binding) || !Array.isArray(transaction.entries) ||
        transaction.entries.length !== hosts.length) throw fail();
  } else {
    if (verifyOnly) throw fail();
    const entries = hosts.map(host => {
      assertManagedPath(home, dirname(host.path), { directory: true });
      const root = join(stateRootFor(host, host.path), `upgrade-${binding.job_id}`);
      assertManagedPath(home, root, { directory: true });
      if (present(root)) throw fail();
      const original = artifact(host.path, { link: true });
      // Linked historical bundles are backed up as links without reading their profile.
      const previousProfile = original.type === "directory"
        ? readBundleProfile(host.path, { allowLegacyMcp: true }) : null;
      // A retired MCP copy is an expected upgrade source, never a new target.
      // Its exact bytes and profile remain bound to the journal and backup.
      const retiringMcp = previousProfile === "mcp" && profile === "cli";
      if (previousProfile && previousProfile !== profile && !replaceProfile && !retiringMcp) throw fail();
      const backup = join(root, "original");
      const receipt = receiptFor({ host, target: host.path, root, original },
        source, profile, previousProfile, platform);
      assertManagedPath(home, receipt.receipt_path, { regularFile: true });
      return { host: host.id, target: host.path, root, staged: join(root, "staged"),
        backup, original, previous_profile: previousProfile, receipt,
        original_receipt: metadata(receipt.receipt_path),
        completion: completionPathFor(input.job_root, host, idCounts) };
    });
    transaction = seal({ binding, entries });
    atomicWriteJson(intentPath, transaction);
  }

  function observe(entry, index) {
    const host = hosts[index];
    const expectedRoot = join(stateRootFor(host, host.path), `upgrade-${binding.job_id}`);
    if (entry.host !== host.id || entry.target !== host.path || entry.root !== expectedRoot ||
        entry.staged !== join(expectedRoot, "staged") || entry.backup !== join(expectedRoot, "original") ||
        entry.completion !== completionPathFor(input.job_root, host, idCounts) ||
        !["absent", "directory", "symlink"].includes(entry.original?.type) ||
        !same(entry.receipt, receiptFor({ host, target: host.path, root: expectedRoot, original: entry.original },
          source, profile, entry.previous_profile, platform))) throw fail();
    assertManagedPath(home, dirname(entry.target), { directory: true });
    assertManagedPath(home, entry.root, { directory: true });
    assertManagedPath(home, entry.staged, { directory: true });
    assertManagedPath(home, entry.receipt.receipt_path, { regularFile: true });
    assertManagedPath(input.paths.home, entry.completion, { regularFile: true });
    if (present(entry.root) && readdirSync(entry.root).some(name => !["original", "staged"].includes(name))) throw fail();
    const active = artifact(entry.target, { link: true });
    const backup = artifact(entry.backup, { link: true });
    const staged = artifact(entry.staged);
    if (staged.type !== "absent" && !same(staged, source)) throw fail();
    let phase;
    if (backup.type === "absent" && same(active, entry.original)) phase = "original";
    else if (entry.original.type !== "absent" && same(backup, entry.original) && active.type === "absent") phase = "backed_up";
    else if (same(active, source) && staged.type === "absent" &&
        (entry.original.type === "absent" ? backup.type === "absent" : same(backup, entry.original))) phase = "published";
    else throw fail();
    if (present(entry.completion)) {
      if (phase !== "published" || !same(readSealed(entry.completion),
          seal({ input_hash: binding.input_hash, receipt: entry.receipt }))) throw fail();
    }
    const onDiskReceipt = metadata(entry.receipt.receipt_path);
    const expectedReceipt = Buffer.from(`${JSON.stringify(entry.receipt, null, 2)}\n`).toString("base64");
    if (onDiskReceipt !== entry.original_receipt &&
        !(phase === "published" && (onDiskReceipt === expectedReceipt ||
          onDiskReceipt === null && present(entry.completion)))) throw fail();
    return { phase, staged, onDiskReceipt, expectedReceipt };
  }
  const result = { status: hosts.length ? "installed" : "skipped",
    ...(hosts.length ? {} : { code: "SKILL_HOST_NOT_FOUND" }),
    entry_profile: profile, hosts: hosts.map(host => host.id),
    canonical: hosts.find(host => host.id === "agents")?.path || null,
    targets: hosts.map(host => host.path), receipts: transaction.entries.map(entry => entry.receipt),
    relocated_legacy: [] };
  // Inspect every host first: a conflict must not modify any remaining host.
  transaction.entries.forEach(observe);
  if (verifyOnly) {
    for (const [index, entry] of transaction.entries.entries()) {
      const observed = observe(entry, index);
      if (observed.phase !== "published" || !present(entry.completion) ||
          observed.onDiskReceipt !== observed.expectedReceipt ||
          validate && !verifySkillBundle({ host: hosts[index], manifest, profile }).ok) throw fail();
    }
    return result;
  }
  for (const [index, entry] of transaction.entries.entries()) {
    const host = hosts[index];
    let observed = observe(entry, index);
    if (observed.phase !== "published") {
      mkdirSync(entry.root, { recursive: true, mode: 0o700 });
      if (observed.staged.type === "absent") {
        stageSkillBundle({ host, bundlePath: sourceDir, manifest, validate, profile, stagedPath: entry.staged });
        observed = observe(entry, index);
      }
      for (const name of Object.keys(source.sha256)) syncPath(join(entry.staged, name));
      syncPath(entry.staged, true);
      syncPath(entry.root, true);
      if (observed.phase === "original" && entry.original.type !== "absent") {
        move(entry.target, entry.backup);
      }
      move(entry.staged, entry.target);
    }
    if (validate && !verifySkillBundle({ host, manifest, profile }).ok) throw fail();
    if (readBundleProfile(entry.target) !== profile) throw fail();
    if (!present(entry.completion)) {
      atomicWriteJson(entry.completion, seal({ input_hash: binding.input_hash, receipt: entry.receipt }));
    }
    atomicWriteJson(entry.receipt.receipt_path, entry.receipt);
  }
  return result;
}
