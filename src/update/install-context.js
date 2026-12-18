import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { packageSha256 } from "../install/integrity.js";
import { assertManagedPath, containsPath } from "../upgrade/input.js";
import { readUpgradeJournal } from "../upgrade/journal.js";
import { ARCHIVE_INSTALL_ROUTE, compareVersions, parseStableVersion } from "../upgrade/policy.js";
import { writePublicUpdateBinding } from "./channel-binding.js";
import { getUpdateConfigProvenance, readManagedUpdateConfig } from "./config.js";
import { inspectRetainedUpdateSwitch, readRetainedUpdate, readUpdateAuthorization,
  requireAuthorizedUpdateConfig, selectAuthorizedUpdateConfig, validateUpdateCutover } from "./transaction.js";
import { readManagedInstallSource } from "./installation.js";
import { readVersionedReleaseRuntime } from "./install-source.js";

const DIGEST = /^[a-f0-9]{64}$/u;
const ENTRY_DIGEST = /^sha256:[a-f0-9]{64}$/u;
const BUILD_ID = /^sha256:[a-f0-9]{32}$/u;
const JOB_ID = /^up_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const CHANNELS = new Set(["development", "production"]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function invalid() {
  return failure("UPDATE_CONTEXT_INVALID", "The managed installation context is invalid.");
}

const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const exactKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function readBinding(contextPath) {
  if (typeof contextPath !== "string" || !isAbsolute(contextPath)) throw invalid();
  let fd;
  try {
    const pathStat = lstatSync(contextPath);
    if (!pathStat.isFile() || pathStat.nlink !== 1) throw invalid();
    fd = openSync(contextPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== pathStat.dev || stat.ino !== pathStat.ino ||
      stat.size < 1 || stat.size > 4096 || (process.geteuid && (stat.uid !== process.geteuid() || (stat.mode & 0o022)))) {
      throw invalid();
    }
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw invalid();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function validateBinding(binding) {
  const keys = ["schema_version", "channel", "index_sha256", "source", "target", "resume"];
  if (binding && Object.hasOwn(binding, "job_id")) keys.push("job_id");
  if (binding && Object.hasOwn(binding, "archive_old_data")) {
    if (binding.archive_old_data !== true || !binding.source) throw invalid();
    keys.push("archive_old_data");
  }
  if (Object.hasOwn(binding ?? {}, "authorization_sha256")) {
    if (!matches(binding.authorization_sha256, ENTRY_DIGEST)) throw invalid();
    keys.push("authorization_sha256");
  }
  if (Object.hasOwn(binding ?? {}, "local_recovery")) {
    if (binding.local_recovery !== true || !binding.resume || !binding.job_id) throw invalid();
    keys.push("local_recovery");
  }
  if (Object.hasOwn(binding ?? {}, "recovery_local_only")) {
    if (binding.recovery_local_only !== true || !binding.local_recovery) throw invalid();
    keys.push("recovery_local_only");
  }
  if (!exactKeys(binding, keys) ||
    binding.schema_version !== 1 || !CHANNELS.has(binding.channel) || !matches(binding.index_sha256, DIGEST) ||
    typeof binding.resume !== "boolean" ||
    (binding.job_id != null && (!binding.resume || !matches(binding.job_id, JOB_ID)))) throw invalid();
  const { source, target } = binding;
  if (!exactKeys(target, ["version", "build_id", "application_sha256"]) || !matches(target.build_id, BUILD_ID) ||
    !matches(target.application_sha256, DIGEST)) throw invalid();
  if (source !== null && (!exactKeys(source, ["version", "build_id", "entry_sha256"]) ||
    (source.build_id !== null && !matches(source.build_id, BUILD_ID)) || !matches(source.entry_sha256, ENTRY_DIGEST))) throw invalid();
  try {
    parseStableVersion(target.version);
    if (source && compareVersions(target.version, source.version) <= 0) throw invalid();
  } catch {
    throw invalid();
  }
  return binding;
}

function requireToolchain(config, nodePath) {
  const accessMode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  try {
    const tools = config.npmPath === null ? [config.nodePath] : [config.nodePath, config.npmPath];
    for (const toolPath of tools) {
      if (typeof toolPath !== "string" || !isAbsolute(toolPath) || !statSync(toolPath).isFile()) throw invalid();
      accessSync(toolPath, accessMode);
    }
    if (realpathSync(config.nodePath) !== realpathSync(nodePath)) throw invalid();
  } catch {
    throw failure("UPDATE_TOOLCHAIN_INVALID", "Run the installer with the approved local Node and npm toolchain.");
  }
  if (config.caFile == null) return;
  try {
    if (!isAbsolute(config.caFile) || !statSync(config.caFile).isFile()) throw invalid();
    accessSync(config.caFile, constants.R_OK);
  } catch {
    throw failure("UPDATE_REGISTRY_CA_INVALID", "The configured managed CA file is unreadable.");
  }
}

/** Recognizes a regular file whose raw bytes are covered by the platform manifest. */
export function isManagedBundleFile({ path, releaseRoot, releaseManifest, expectedSha256 }) {
  if (!path || !isAbsolute(path) || !releaseRoot || !containsPath(releaseRoot, path)) return false;
  const name = relative(releaseRoot, path).split(sep).join("/");
  const entry = releaseManifest?.files?.find((file) => file.path === name);
  if (!matches(entry?.sha256, DIGEST) || (expectedSha256 !== undefined && entry.sha256 !== expectedSha256)) return false;
  try {
    assertManagedPath(releaseRoot, path, { regularFile: true });
    return lstatSync(path).size === entry.bytes && packageSha256(path) === entry.sha256;
  } catch {
    return false;
  }
}

/** Called by the existing full installer while holding install.lock. */
export function readManagedInstallContext({ contextPath, packagePath, releaseRoot, releaseManifest,
  version, bundleBuild, installPaths, nodePath = process.execPath, readConfig = readManagedUpdateConfig,
  standaloneAuthorization = false } = {}) {
  const binding = validateBinding(readBinding(contextPath));
  let authorization;
  let fallback;
  let fallbackCa;
  if (binding.authorization_sha256 || binding.local_recovery) {
    const retained = readRetainedUpdate(installPaths);
    if (!retained || retained.index_sha256 !== binding.index_sha256 || retained.authorization_sha256 !== binding.authorization_sha256 ||
        retained.target.version !== binding.target.version || retained.target.build_id !== binding.target.build_id ||
        retained.target.application_sha256 !== binding.target.application_sha256 ||
        dirname(contextPath) !== join(installPaths.data, "online-update", retained.staging_name)) throw invalid();
    assertManagedPath(installPaths.zymailHome, contextPath, { regularFile: true });
    authorization = readUpdateAuthorization(dirname(contextPath), binding.authorization_sha256);
    if (binding.local_recovery) {
      const recovery = inspectRetainedUpdateSwitch(installPaths, retained);
      if (!recovery || recovery.phase === "blocked" || recovery.jobId !== binding.job_id) throw invalid();
    }
    if (authorization) {
      fallbackCa = authorization.config.caSha256 ? join(dirname(contextPath), "authorization-ca.pem") : null;
      fallback = { ...authorization.config, caFile: null };
    }
  }
  const readFallback = () => {
    if (fallbackCa) {
      assertManagedPath(installPaths.zymailHome, fallbackCa, { regularFile: true });
      if (packageSha256(fallbackCa) !== authorization.config.caSha256) throw invalid();
    }
    return { ...fallback, caFile: fallbackCa };
  };
  const readEffective = () => {
    const current = readConfig({ installPaths, nodePath, ...(standaloneAuthorization && fallback && { readFallback }) });
    return selectAuthorizedUpdateConfig(current, authorization);
  };
  const beforeCutover = async () => {
    const config = readEffective();
    await validateUpdateCutover({ config, authorization, targetSha256: binding.index_sha256 });
    // Carry an opted-in dev install across activation of the shared latest-default package.
    if (config.indexTag === "dev" && getUpdateConfigProvenance(config) !== "device-policy") {
      writePublicUpdateBinding(installPaths, config);
    }
  };
  const localToolchain = { enabled: true, channel: binding.channel, nodePath, npmPath: null };
  const config = binding.recovery_local_only ? localToolchain :
    binding.local_recovery ? fallback ?? localToolchain : readEffective();
  if (config?.enabled !== true || config.channel !== binding.channel) {
    throw failure("UPDATE_CONTEXT_CHANNEL_CHANGED", "The managed release channel no longer matches this installation.");
  }
  if (!binding.local_recovery && authorization) requireAuthorizedUpdateConfig(config, authorization);
  requireToolchain(config, nodePath);
  const target = binding.target;
  if (target.version !== version || target.build_id !== bundleBuild?.build_id || releaseManifest?.schema_version !== 2 ||
    releaseManifest.cli_version !== target.version || releaseManifest.build?.build_id !== target.build_id ||
    typeof releaseRoot !== "string" || packagePath !== join(releaseRoot, "packages", `zymail-${target.version}.tgz`) ||
    !isManagedBundleFile({ path: packagePath, releaseRoot, releaseManifest, expectedSha256: target.application_sha256 })) {
    throw failure("UPDATE_CONTEXT_TARGET_CHANGED", "The extracted release does not match the confirmed online target.");
  }
  return {
    binding, config,
    ...(!binding.local_recovery && authorization && { beforeCutover }),
    ...(binding.local_recovery && {
      authorizeRecovery: () => {
        if (binding.recovery_local_only || !authorization) {
          throw failure("UPDATE_POLICY_CHANGED", "Current online authorization is unavailable for this recovery.");
        }
        return beforeCutover();
      },
    }),
  };
}

function matchesOriginalRecordedSource(recorded, source, target, archiveOldData) {
  if (!recorded || (recorded.route === ARCHIVE_INSTALL_ROUTE) !== (archiveOldData === true)) return false;
  const runtime = recorded.runtime;
  if (source === null) {
    return recorded.route === "fresh" && (recorded.version === null && runtime == null ||
      recorded.version === target.version && matchesTargetRuntime(runtime, target));
  }
  return recorded.version === source.version && runtime?.version === source.version &&
    (runtime.build_id ?? null) === source.build_id &&
    (runtime.entry_sha256 === undefined || runtime.entry_sha256 === source.entry_sha256);
}

function matchesTargetRuntime(runtime, target) {
  return runtime?.version === target.version && runtime.build_id === target.build_id &&
    runtime.package_sha256 === `sha256:${target.application_sha256}`;
}

function matchesTargetBuild(build, target) {
  return build?.target_version === target.version && build.build_id === target.build_id &&
    build.package_sha256 === `sha256:${target.application_sha256}`;
}

function absent(path) {
  try { lstatSync(path); return false; }
  catch (error) { return error?.code === "ENOENT"; }
}

function isFreshStagedTarget(paths, inspection, target) {
  if (inspection.pointers?.current?.exists !== false || inspection.pointers?.previous?.exists !== false ||
    inspection.source?.version !== null || inspection.source?.runtime !== null) return false;
  const { versionsDir, wrapperPath, db } = paths;
  try {
    if (![wrapperPath, db, `${db}-wal`, `${db}-shm`].every(absent)) return false;
    const names = readdirSync(versionsDir);
    if (names.length !== 1 || names[0] !== target.version) return false;
    const runtime = readVersionedReleaseRuntime(join(realpathSync(versionsDir), target.version, "node_modules", "zymail"));
    return matchesTargetRuntime({ ...runtime?.identity, package_sha256: runtime?.package_sha256 }, target);
  } catch {
    return false;
  }
}

export function assertManagedInstallSource({ binding, paths, inspection, readSource = readManagedInstallSource,
  readJournal = readUpgradeJournal } = {}) {
  const { source, target, resume, job_id: jobId, archive_old_data: archiveOldData } = binding;
  const changed = () => failure("UPDATE_CONTEXT_SOURCE_CHANGED", "The active installation or retained upgrade job changed.");
  const { build, recovery_job: recovery, completed_job: completed } = inspection;
  if (!matchesTargetBuild(build, target)) {
    throw failure("UPDATE_CONTEXT_TARGET_CHANGED", "The upgrade preflight does not match the confirmed online target.");
  }
  if (jobId && jobId !== (recovery ?? completed)?.job_id) throw changed();
  if (recovery) {
    // The full installer preflight has already verified the exact target and
    // authorized journal phase. Preserve that decision and bind its source.
    if (resume && matchesTargetBuild(recovery.input?.to, target) &&
      matchesOriginalRecordedSource(recovery.input.from, source, target, archiveOldData)) return;
    throw changed();
  }

  const active = readSource({ paths });
  const runtime = active?.identity;
  if (completed) {
    if (resume && active?.status === "installed" && runtime?.version === target.version && runtime.build_id === target.build_id) {
      const journal = readJournal({ home: paths.zymailHome, jobRoot: completed.job_root });
      if (journal.code === "OK" && journal.journal?.phase === "completed" &&
        matchesTargetBuild(journal.journal.input?.to, target) &&
        matchesOriginalRecordedSource(journal.journal.input.from, source, target, archiveOldData)) return;
    }
    throw changed();
  }
  if (source === null) {
    if (active?.status === "fresh" && inspection.source?.route === "fresh") return;
    // Chromium handoff stages a verified version without publishing current.
    if (resume && active?.status === "unknown" && inspection.source?.route === "fresh" &&
      isFreshStagedTarget(paths, inspection, target)) return;
    // First install may publish the exact runtime for login before a database
    // upgrade job exists. Only the original fresh context may resume it.
    if (resume && active?.status === "installed" && runtime?.version === target.version && runtime.build_id === target.build_id &&
      inspection.source?.route === "fresh" && matchesTargetRuntime(inspection.source.runtime, target)) return;
  } else if (active?.status === "installed" && runtime?.version === source.version &&
    runtime.build_id === source.build_id && runtime.entry_sha256 === source.entry_sha256 &&
    matchesOriginalRecordedSource(inspection.source, source, target, archiveOldData)) return;
  throw changed();
}
