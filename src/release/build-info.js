/**
 * Identity of a shipped build.
 *
 * A version string says which release was intended. It does not say what the
 * bytes actually are: the same `1.17.10` can be built from two commits, and
 * two installs of it can disagree about the database schema they carry. When
 * something goes wrong across an upgrade, "which build is this" is the first
 * question, and today there is no artifact in the bundle that answers it.
 *
 * The identity below answers it from facts the build already knows:
 *
 * - `version` — the single source, from `package.json`.
 * - `source_revision` — the commit the tree was built from.
 * - `schema_max` / `schema_fingerprint` — the frozen V1 migration diagnostics.
 * - `schema_target` — the actual V2 baseline and incremental target.
 * - `upgrade` — the version window, source catalog and runtime byte identity.
 * - `build_kind` — which of the artifacts this is.
 * - `build_id` — a digest of the facts above, deliberately excluding
 *   `build_kind`.
 *
 * That last exclusion is the point. The four artifacts of one release are
 * different files serving different platforms, but they are the same build;
 * a user reporting `build_id` should not have to also say which platform they
 * are on before anyone can look up what they have. `build_kind` is recorded
 * alongside for that, not folded in. It names the staged bundle the identity
 * describes: `user` for the macOS/Linux tarball, `windows` for the Windows
 * zip, and `source` for the source tarball.
 *
 * The identity is a pure function of declared facts, so the same source at
 * the same revision builds the same `build_id` on every machine. A field that
 * changed between two builds of one revision would make the digest useless
 * for the question it exists to answer.
 *
 * Where the file lands: the release build stamps this into the three
 * artifacts a user installs from -- the macOS/Linux tarball, the Windows zip
 * and the source tarball -- and records the release-level summary in
 * `release-manifest.json`. The npm tarball carries no embedded copy on
 * purpose. `npm pack` reads the working tree directly, so stamping it would
 * mean writing this file into the repository for the duration of the pack,
 * where a crash or a concurrent build leaves a stale identity behind while
 * every gate still passes. The manifest is what CI ships next to that
 * artifact, and it names the same build.
 */
import { createHash } from "node:crypto";

import { migrationDefinitions } from "../db/migrations/definitions.js";
import { hashSourceValue } from "../upgrade/hash.js";

export const BUILD_INFO_SCHEMA_VERSION = 2;
export const BUILD_KINDS = Object.freeze(["npm", "user", "windows", "source"]);
export const BUILD_INFO_FILE = "build-info.json";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const REVISION_PATTERN = /^[0-9a-f]{7,64}$/;
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const BUILD_ID_PATTERN = /^sha256:[0-9a-f]{32}$/;
const MIGRATION_PATTERN = /^\d{3}-[a-z0-9-]+$/;
const COMMON_FIELDS = ["schema_version", "product", "version", "build_id",
  "source_revision", "schema_max", "schema_fingerprint", "build_kind"];
export const UPGRADE_FIELDS = ["policy_hash", "catalog_hash", "migration_bundle_hash",
  "minimum_source_version", "source_range"];

export function buildInfoError(message) {
  return new Error(`BUILD_INFO_INVALID: ${message}`);
}

export function requiredString(value, name, pattern) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw buildInfoError(`${name} is required`);
  if (pattern && !pattern.test(text)) throw buildInfoError(`${name} is invalid`);
  return text;
}

function exactFields(value, fields, name) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== [...fields].sort().join(",")) {
    throw buildInfoError(`${name} fields are invalid`);
  }
}

export function digestOf(value) {
  if (value.schema_version === 1) {
    return `sha256:${createHash("sha256")
      .update([value.version, value.source_revision, value.schema_fingerprint].join("\n"))
      .digest("hex").slice(0, 32)}`;
  }
  const { build_id, build_kind, ...facts } = value;
  return hashSourceValue(facts).slice(0, 39);
}

/**
 * What this build can do to a database, derived from declarations only.
 *
 * `migrationDefinitions()` returns frozen descriptors carrying the immutable
 * checksum the runner enforces at apply time. Hashing `id:checksum` in
 * definition order therefore pins the schema contract: editing any migration
 * changes the fingerprint, and appending one changes it too, without reading
 * a row or opening a connection.
 */
export function schemaIdentity(definitions = migrationDefinitions()) {
  if (!Array.isArray(definitions) || definitions.length === 0) {
    throw buildInfoError("migration definitions are missing");
  }
  const parts = [];
  let max = null;
  for (const definition of definitions) {
    const id = requiredString(definition?.id, "migration id");
    const checksum = requiredString(definition?.checksum, `migration checksum for ${id}`);
    // Definition order is the apply order; the fingerprint must change if two
    // migrations are ever reordered, so position is hashed rather than sorted.
    parts.push(`${id}:${checksum}`);
    if (max === null || id.localeCompare(max) > 0) max = id;
  }
  return {
    schema_max: max,
    schema_fingerprint: `sha256:${createHash("sha256").update(parts.join("\n")).digest("hex")}`,
    migration_count: definitions.length,
  };
}

/**
 * Check a build identity read back off disk.
 *
 * Verification reads bytes someone else wrote, so it re-derives `build_id`
 * from the other fields instead of trusting the stored one. A mismatch means
 * the file was edited, truncated, or stitched together from two builds, and
 * the answer to "which build is this" is then unknown rather than whatever
 * the field claims.
 */
export function parseBuildInfo(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw buildInfoError("build info is not an object");
  }
  if (![1, BUILD_INFO_SCHEMA_VERSION].includes(value.schema_version)) {
    throw buildInfoError("build info schema version is not supported");
  }
  if (value.product !== "zy-mail") throw buildInfoError("build info product is not zy-mail");
  if (!BUILD_KINDS.includes(value.build_kind)) throw buildInfoError("build info build kind is invalid");
  exactFields(value, value.schema_version === 1 ? COMMON_FIELDS :
    [...COMMON_FIELDS, "schema_target", "upgrade"], "build info");
  requiredString(value.version, "version", VERSION_PATTERN);
  requiredString(value.source_revision, "source revision", REVISION_PATTERN);
  requiredString(value.build_id, "build id", BUILD_ID_PATTERN);
  requiredString(value.schema_max, "legacy schema watermark", MIGRATION_PATTERN);
  requiredString(value.schema_fingerprint, "legacy schema fingerprint", HASH_PATTERN);
  if (value.schema_version === BUILD_INFO_SCHEMA_VERSION) {
    const target = value.schema_target;
    const allowed = new Set(["epoch", "migration_head", "schema_hash", "schema_fingerprint", "checksum"]);
    if (!target || typeof target !== "object" || Array.isArray(target) ||
        Object.keys(target).some((key) => !allowed.has(key)) ||
        !Number.isSafeInteger(target.epoch) || target.epoch < 1) {
      throw buildInfoError("target schema is invalid");
    }
    requiredString(target.migration_head, "target migration head");
    for (const key of ["schema_hash", "schema_fingerprint", "checksum"]) {
      requiredString(target[key], `target ${key}`, HASH_PATTERN);
    }
    exactFields(value.upgrade, UPGRADE_FIELDS, "upgrade");
    for (const key of ["policy_hash", "catalog_hash", "migration_bundle_hash"]) {
      requiredString(value.upgrade[key], `upgrade ${key}`, HASH_PATTERN);
    }
    requiredString(value.upgrade.minimum_source_version, "minimum source version", VERSION_PATTERN);
    requiredString(value.upgrade.source_range, "source range");
  }
  if (value.build_id !== digestOf(value)) {
    throw buildInfoError("build info digest does not match its own fields");
  }
  return Object.freeze({ ...value,
    ...(value.schema_version === BUILD_INFO_SCHEMA_VERSION ? {
      schema_target: Object.freeze({ ...value.schema_target }),
      upgrade: Object.freeze({ ...value.upgrade }),
    } : {}),
  });
}
/**
 * The subset of the identity that belongs in the release manifest.
 *
 * `build_kind` is dropped: the manifest describes the release as a whole, and
 * the per-artifact file inside each bundle is where the kind is recorded.
 */
export function summarize(checked) {
  return Object.freeze({
    build_id: checked.build_id,
    source_revision: checked.source_revision,
    schema_max: checked.schema_max,
    schema_fingerprint: checked.schema_fingerprint,
    schema_target: checked.schema_target,
    upgrade: checked.upgrade,
  });
}

export function summaryIdentity(build, version) {
  exactFields(build, ["build_id", "source_revision", "schema_max",
    "schema_fingerprint", "schema_target", "upgrade"], "build summary");
  return { schema_version: BUILD_INFO_SCHEMA_VERSION, product: "zy-mail",
    version, build_kind: "user", ...build };
}

/** Metadata parsing is usable by the standalone installer before runtime setup. */
export function parseBuildSummary(build, { version } = {}) {
  return summarize(parseBuildInfo(summaryIdentity(build, version)));
}

