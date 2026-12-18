import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bindUpgradeWorkspace } from "../install/store-location.js";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { assertManagedPath, validateUpgradeInput } from "./input.js";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const PHASES = new Set(["prepare", "verify", "db-switch", "verify-cutover", "verify-health", "accept", "open-writes"]);
const conflict = () => upgradeError("UPGRADE_JOB_CONFLICT", "Candidate command is not bound to its installation job");

export function parseUpgradeArguments(args) {
  if (args.length !== 4 || args[0] !== "--phase" || !PHASES.has(args[1]) || args[2] !== "--input") {
    throw upgradeError("UPGRADE_INPUT_INVALID", "An explicit internal phase and managed input are required");
  }
  return { phase: args[1], inputPath: args[3] };
}

function readObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw conflict();
    return value;
  } catch { throw conflict(); }
}

/** The parent installs this identity only after verifying the candidate package. */
async function assertCandidateBuild(input, policy) {
  const versionDir = resolve(ROOT, "../..");
  if (dirname(ROOT) !== join(versionDir, "node_modules")) {
    throw upgradeError("UPGRADE_BUILD_CONFLICT", "An installed candidate runtime is required");
  }
  // No source runtime exists on a fresh installation. The executing package
  // still has to live in its versioned installer directory and match the job.
  const appRoot = input.paths.app_root ?? resolve(versionDir, "../..");
  const expectedDir = join(appRoot, "versions", policy.target_version);
  assertManagedPath(appRoot, expectedDir, { directory: true });
  if (realpathSync(expectedDir) !== realpathSync(versionDir)) {
    throw upgradeError("UPGRADE_BUILD_CONFLICT", "This is not the job's candidate runtime");
  }
  const identityPath = join(expectedDir, ".runtime-identity.json");
  assertManagedPath(appRoot, identityPath, { regularFile: true });
  const installed = readObject(identityPath);
  const { computeBuildIdentity } = await import("../release/build-identity.js");
  const identity = computeBuildIdentity({
    version: policy.target_version, sourceRevision: input.to.source_revision, buildKind: "npm",
  });
  const expected = { schema_version: 1, version: policy.target_version,
    package_sha256: input.to.package_sha256, build_id: identity.build_id,
    source_revision: identity.source_revision, policy_hash: identity.upgrade.policy_hash,
    migration_bundle_hash: identity.upgrade.migration_bundle_hash };
  if (Object.entries(expected).some(([key, value]) => installed[key] !== value) ||
      input.to.build_id !== identity.build_id) {
    throw upgradeError("UPGRADE_BUILD_CONFLICT", "Candidate runtime and job build identities disagree");
  }
}

async function loadInput(inputPath, phase) {
  // No default home: invoking this internal script outside an installer must
  // never discover or initialize a personal application directory.
  const home = process.env.ZYMAIL_HOME;
  if (!home || !isAbsolute(home) || resolve(home) !== home || !isAbsolute(inputPath ?? "")) throw conflict();
  const jobRoot = dirname(inputPath);
  if (inputPath !== join(jobRoot, "input.json") ||
      dirname(jobRoot) !== join(home, "data", "upgrade", "jobs")) throw conflict();
  assertManagedPath(home, inputPath, { regularFile: true });
  const input = readObject(inputPath);
  if (input.job_root !== jobRoot) throw conflict();
  // Each phase is a dedicated candidate process. Frozen V1 definitions have
  // module-level default paths, so load them against the managed snapshot
  // workspace. Explicit source paths still bind inventory and backup checks.
  // In particular, the old attachment repair must not inspect active files.
  if (phase !== "verify-health") {
    bindUpgradeWorkspace(home, jobRoot);
    process.env.ZYMAIL_HOME = jobRoot;
  }
  const { generateSupportedUpgradeSources } = await import("../db/migrations/supported-upgrade-sources.js");
  const policy = generateSupportedUpgradeSources();
  validateUpgradeInput(input, { policy, expectedHome: home });
  const packagedPolicy = readObject(join(ROOT, "src", "db", "migrations", "supported-upgrade-sources.json"));
  if (hashSourceValue(packagedPolicy) !== hashSourceValue(policy)) {
    throw upgradeError("UPGRADE_BUILD_CONFLICT", "Packaged upgrade policy does not match candidate runtime bytes");
  }
  await assertCandidateBuild(input, policy);
  return { input, policy };
}

async function verifyReadonlyHealth(input) {
  const { assertUpgradeOwnership } = await import("./ownership.js");
  assertUpgradeOwnership(input);
  const { readVersionedReleaseRuntime } = await import("../update/install-source.js");
  const runtime = readVersionedReleaseRuntime(ROOT);
  if (!input.paths.runtime_dir || realpathSync(input.paths.runtime_dir) !== runtime?.versionDir) throw conflict();
  const { default: Fastify } = await import("fastify");
  const { createDatabase } = await import("../db/driver.js");
  const { healthRoutes } = await import("../webui/routes/health.js");
  const db = createDatabase(input.paths.db, { readonly: true });
  const app = Fastify();
  try {
    await app.register(healthRoutes, { db, runtimeIdentity: runtime.identity });
    const response = await app.inject({ method: "GET", url: "/api/health" });
    const { status, service, version, build_id } = response.json();
    if (response.statusCode !== 200 || status !== "ok" || service !== "zy-mail-webui" ||
        version !== input.to.target_version || build_id !== input.to.build_id) {
      throw upgradeError("UPGRADE_SERVICE_UNAVAILABLE", "The candidate Coremail health route could not be verified");
    }
    return { phase: "health_verified" };
  } finally {
    try { await app.close(); } finally { db.close(); }
  }
}

function receiptData(input, phase, result = null) {
  const data = { phase };
  if (!input) return data;
  data.job_id = basename(input.job_root);
  const reportPath = join(input.job_root, "verification.json");
  assertManagedPath(input.paths.home, reportPath, { regularFile: true });
  if (existsSync(reportPath)) {
    data.report_path = reportPath;
    const report = readObject(reportPath);
    const pages = report.checks?.find(check => check.id === "document_pages");
    data.counts = { external_writes: report.external_writes === 0 ? 0 : null };
    for (const key of ["checked", "pages", "blocks_checked", "shortened_blocks", "failed_entries"]) {
      if (Number.isSafeInteger(pages?.[key]) && pages[key] >= 0) data.counts[key] = pages[key];
    }
  }
  if (result?.acceptance_hash) data.acceptance_hash = result.acceptance_hash;
  if (result?.activation_hash) data.activation_hash = result.activation_hash;
  if (typeof result?.already_open === "boolean") data.already_open = result.already_open;
  return data;
}

/** Only allowlisted control fields cross the candidate/installer boundary. */
export async function runUpgradeCommand(args) {
  let input;
  let phase = "rejected";
  try {
    const parsed = parseUpgradeArguments(args);
    phase = parsed.phase;
    const loaded = await loadInput(parsed.inputPath, phase);
    input = loaded.input;
    const options = { paths: input.paths, source: input.from, policy: loaded.policy,
      build: input.to, jobRoot: input.job_root };
    let result;
    if (phase === "verify-health") result = await verifyReadonlyHealth(input);
    else if (phase === "prepare" || phase === "verify") {
      const { prepareUpgrade, verifyPreparedUpgrade } = await import("./service.js");
      result = await (phase === "prepare" ? prepareUpgrade : verifyPreparedUpgrade)(options);
    } else {
      const { switchUpgradeDatabase, verifyUpgradeCutover, acceptUpgradeDatabase, openUpgradeWrites } = await import("./activate.js");
      result = await ({ "db-switch": switchUpgradeDatabase, accept: acceptUpgradeDatabase,
        "verify-cutover": verifyUpgradeCutover, "open-writes": openUpgradeWrites })[phase](options);
    }
    if (result.ok === false) throw upgradeError("UPGRADE_CANDIDATE_CONFLICT", "Candidate verification failed");
    return { schema_version: 1, status: "ready", code: "OK",
      data: receiptData(input, result.phase, result), next_actions: [], retryable: false, exit_code: 0 };
  } catch (error) {
    const code = /^(?:UPGRADE|MIGRATION)_[A-Z0-9_]{1,64}$/.test(error?.code ?? "")
      ? error.code : "UPGRADE_JOB_CONFLICT";
    let data = { phase };
    try { data = receiptData(input, phase); } catch { /* a corrupt report is not safe response data */ }
    return { schema_version: 1, status: "failed", code, data,
      next_actions: [{ code: "INSPECT_UPGRADE_REPORT", interactive: false, secret: false }],
      retryable: false, exit_code: 23 };
  }
}
