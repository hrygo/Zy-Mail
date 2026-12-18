import Ajv from "ajv";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { ARCHIVE_INSTALL_ROUTE } from "./policy.js";

const schema = JSON.parse(readFileSync(new URL("./input.schema.json", import.meta.url), "utf8"));
const validate = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true }).compile(schema);
const conflict = () => upgradeError("UPGRADE_JOB_CONFLICT",
  "Upgrade input must match its managed job, canonical paths and package policy");
const canonical = (value) => typeof value === "string" && isAbsolute(value) && resolve(value) === value;
export function containsPath(root, file) {
  const path = relative(root, file);
  return Boolean(path) && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

/** Only current/previous runtime pointers may be links; data paths never are. */
export function assertManagedPath(root, file, { directory = false, regularFile = false } = {}) {
  if (!canonical(root) || !canonical(file) || (file !== root && !containsPath(root, file))) throw conflict();
  let path = root;
  const parts = relative(root, file).split(sep).filter(Boolean);
  for (let i = -1; i < parts.length; i += 1) {
    if (i >= 0) path = join(path, parts[i]);
    if (!existsSync(path)) {
      // existsSync follows links, so check for a dangling link too.
      try { lstatSync(path); throw conflict(); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      continue;
    }
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (i < parts.length - 1 && !stat.isDirectory()) ||
        (i === parts.length - 1 && directory && !stat.isDirectory()) ||
        (i === parts.length - 1 && regularFile && !stat.isFile()) ||
        (stat.isFile() && stat.nlink !== 1)) throw conflict();
    if (path !== root && !containsPath(realpathSync(root), realpathSync(path))) throw conflict();
  }
}

// Windows junctions may report their target with a trailing separator. A
// pointer's identity is its canonical target, not that textual quirk, so trim
// it before it enters intent or receipt hashes.
const linkText = (value) => value.replace(/[\\/]+$/u, "");

export function runtimePointers(appRoot) {
  if (appRoot === null) return { current: null, previous: null };
  assertManagedPath(appRoot, join(appRoot, "versions"), { directory: true });
  const result = {};
  for (const name of ["current", "previous"]) {
    const path = join(appRoot, name);
    let stat;
    try { stat = lstatSync(path); } catch (error) {
      if (error.code !== "ENOENT") throw conflict();
      result[name] = { exists: false, target: null, link_text: null };
      continue;
    }
    if (!stat.isSymbolicLink()) throw conflict();
    let target;
    try { target = realpathSync(path); } catch { throw conflict(); }
    if (!containsPath(realpathSync(join(appRoot, "versions")), target)) throw conflict();
    result[name] = { exists: true, target, link_text: linkText(readlinkSync(path)) };
  }
  return result;
}

export function loadBoundSnapshot({ paths, source, build, jobRoot }) {
  const path = join(jobRoot, "snapshot.json");
  assertManagedPath(paths.home, path, { regularFile: true });
  const snapshot = JSON.parse(readFileSync(path, "utf8"));
  const { manifest_hash: hash, ...body } = snapshot;
  if (hashSourceValue(body) !== hash || body.phase !== "backed_up" || body.job_root !== jobRoot ||
      hashSourceValue(body.from) !== hashSourceValue(source) || hashSourceValue(body.to) !== hashSourceValue(build) ||
      hashSourceValue(body.paths) !== hashSourceValue(paths)) {
    throw upgradeError("UPGRADE_JOB_CONFLICT", "Snapshot is not bound to this installation job");
  }
  if (snapshot.backup) {
    assertManagedPath(paths.home, snapshot.backup.backup_dir, { directory: true });
    assertManagedPath(snapshot.backup.backup_dir, snapshot.backup.database_path, { regularFile: true });
  }
  return snapshot;
}

export function validateUpgradeInput(input, { policy, expectedHome = null } = {}) {
  if (!validate(input)) {
    throw upgradeError("UPGRADE_JOB_CONFLICT", "Upgrade request does not satisfy its closed input contract", {
      invalid_fields: validate.errors.map((error) => ({
        path: error.instancePath, rule: error.keyword, field: error.params.additionalProperty ?? error.params.missingProperty ?? null,
      })),
    });
  }
  const { paths, job_root: jobRoot, to } = input;
  if (!canonical(paths.home) || !existsSync(paths.home) || (expectedHome && paths.home !== expectedHome) ||
      !canonical(jobRoot) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(basename(jobRoot)) ||
      resolve(jobRoot, "..") !== join(paths.home, "data", "upgrade", "jobs")) throw conflict();
  const expected = {
    db: join(paths.home, "data", "mail.db"),
    config: join(paths.home, "config.toml"),
    activation_marker: join(paths.home, "data", "migration", "activation-marker.json"),
    maintenance_marker: join(paths.home, "data", "upgrade", "maintenance.json"),
    backup_root: join(jobRoot, "backups"),
    objects_root: join(jobRoot, "objects"),
  };
  for (const [key, file] of Object.entries(expected)) {
    if (paths[key] !== file) throw conflict();
    assertManagedPath(paths.home, file, { directory: key.endsWith("_root"), regularFile: !key.endsWith("_root") });
  }
  assertManagedPath(paths.home, jobRoot, { directory: true });
  if ((paths.app_root === null) !== (paths.runtime_dir === null)) throw conflict();
  if (paths.app_root !== null) {
    if (!canonical(paths.app_root) || paths.runtime_dir !== join(paths.app_root, "current")) throw conflict();
    const pointers = runtimePointers(paths.app_root);
    if (!pointers.current.exists) throw conflict();
    const runtime = pointers.current.target;
    const packageRoot = existsSync(join(runtime, "package.json")) ? runtime : join(runtime, "node_modules", "zymail");
    for (const file of [join(packageRoot, "package.json"), join(runtime, ".runtime-identity.json"),
      join(packageRoot, "bin", "zy-mail.js")]) assertManagedPath(runtime, file, { regularFile: true });
  }
  const { policy_hash: policyHash, ...policyBody } = policy ?? {};
  if (policy?.schema_version !== 2 || hashSourceValue(policyBody) !== policyHash ||
      input.policy_hash !== policyHash || to.policy_hash !== policyHash ||
      input.package_sha256 !== to.package_sha256 || to.target_version !== policy.target_version ||
      to.migration_bundle_hash !== policy.migration_bundle_hash ||
      hashSourceValue(input.target_schema) !== hashSourceValue(policy.target_schema)) throw conflict();
  if (input.from.route === ARCHIVE_INSTALL_ROUTE &&
      (!paths.runtime_dir || !input.from.version || input.from.epoch < 1 ||
      input.from.runtime?.version !== input.from.version)) throw conflict();
  return input;
}
