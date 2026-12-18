/**
 * Release-time build identity: the part that has to look at a real schema.
 *
 * Producing an identity means deriving the target schema from the migration
 * definitions, and that derivation opens an in-memory SQLite database. Loading
 * `node:sqlite` makes Node print an ExperimentalWarning on first evaluation,
 * so this module is kept apart from `build-info.js`: parsing and verifying the
 * metadata that ships inside a bundle (`parseBuildInfo`, `parseBuildSummary`)
 * must stay importable by the standalone installer without pulling the
 * database layer into a run whose stdout is a single JSON line.
 *
 * Callers that need to *produce* an identity — the release builder and
 * `zy-mail upgrade` — import from here.
 */
import { generateSupportedUpgradeSources } from "../db/migrations/supported-upgrade-sources.js";
import { migrationDefinitions } from "../db/migrations/definitions.js";
import { hashSourceValue } from "../upgrade/hash.js";
import {
  BUILD_INFO_SCHEMA_VERSION,
  BUILD_KINDS,
  UPGRADE_FIELDS,
  buildInfoError,
  digestOf,
  parseBuildInfo,
  requiredString,
  schemaIdentity,
  summarize,
  summaryIdentity,
} from "./build-info.js";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const REVISION_PATTERN = /^[0-9a-f]{7,64}$/;

/**
 * The identity of one artifact.
 *
 * `sourceRevision` is the commit. Builds from an unpacked tree that is not a
 * checkout have no commit to name, and are refused rather than given a
 * placeholder: a build whose identity silently degrades is worse than one
 * that refuses, because it looks answerable.
 */
export function computeBuildIdentity({
  version,
  sourceRevision,
  buildKind,
  definitions = migrationDefinitions(),
  runtimeRoot,
} = {}) {
  const safeVersion = requiredString(version, "version", VERSION_PATTERN);
  const safeRevision = requiredString(sourceRevision, "source revision", REVISION_PATTERN);
  if (!BUILD_KINDS.includes(buildKind)) {
    throw buildInfoError(`build kind must be one of ${BUILD_KINDS.join(", ")}`);
  }
  const schema = schemaIdentity(definitions);
  let policy;
  try {
    policy = generateSupportedUpgradeSources({ targetVersion: safeVersion, runtimeRoot });
  } catch (error) {
    throw buildInfoError(`upgrade capability cannot be verified (${error.code ?? "unknown"})`);
  }
  const facts = {
    schema_version: BUILD_INFO_SCHEMA_VERSION,
    product: "zy-mail",
    version: safeVersion,
    source_revision: safeRevision,
    schema_max: schema.schema_max,
    schema_fingerprint: schema.schema_fingerprint,
    schema_target: Object.freeze({ ...policy.target_schema }),
    upgrade: Object.freeze(Object.fromEntries(UPGRADE_FIELDS.map((key) => [key, policy[key]]))),
  };
  return Object.freeze({
    ...facts, build_id: digestOf(facts),
    build_kind: buildKind,
  });
}

/** A historical identity is source evidence, never a new target certificate. */
export function verifyBuildInfo(value, { runtimeRoot } = {}) {
  const parsed = parseBuildInfo(value);
  if (parsed.schema_version !== BUILD_INFO_SCHEMA_VERSION) {
    throw buildInfoError("historical build info cannot certify a target");
  }
  const expected = computeBuildIdentity({
    version: parsed.version,
    sourceRevision: parsed.source_revision,
    buildKind: parsed.build_kind,
    runtimeRoot,
  });
  if (parsed.schema_fingerprint !== expected.schema_fingerprint
    || parsed.schema_max !== expected.schema_max) {
    throw buildInfoError("build info schema identity does not match this build");
  }
  if (hashSourceValue(parsed.schema_target) !== hashSourceValue(expected.schema_target) ||
      hashSourceValue(parsed.upgrade) !== hashSourceValue(expected.upgrade) ||
      parsed.build_id !== expected.build_id) {
    throw buildInfoError("target schema or upgrade identity does not match this runtime");
  }
  return expected;
}

export function releaseBuildSummary(identity) {
  return summarize(verifyBuildInfo(identity));
}

/** Release tooling additionally checks the compiling runtime's capabilities. */
export function verifyBuildSummary(build, { version, runtimeRoot } = {}) {
  return summarize(verifyBuildInfo(summaryIdentity(build, version), { runtimeRoot }));
}
