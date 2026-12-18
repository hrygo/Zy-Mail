import assert from "node:assert/strict";
import test from "node:test";

import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import {
  BUILD_INFO_SCHEMA_VERSION,
  BUILD_KINDS,
  schemaIdentity,
} from "../src/release/build-info.js";
import {
  computeBuildIdentity,
  releaseBuildSummary,
  verifyBuildInfo,
} from "../src/release/build-identity.js";

const REVISION = "e509c2d7b654e3241d44d490594f027675fd9397";

function identity(overrides = {}) {
  return computeBuildIdentity({
    version: "1.17.10",
    sourceRevision: REVISION,
    buildKind: "user",
    ...overrides,
  });
}

test("schema identity is derived from declared checksums, in definition order", () => {
  const schema = schemaIdentity();
  assert.equal(schema.migration_count, migrationDefinitions().length);
  assert.equal(schema.schema_max, "031-cli-ui-approval");
  assert.match(schema.schema_fingerprint, /^sha256:[0-9a-f]{64}$/);
  // Same declarations in, same digest out: this runs on every build and on
  // every verification, so it must not depend on anything ambient.
  assert.deepEqual(schemaIdentity(), schema);
});

test("schema fingerprint changes when a migration is edited in place", () => {
  const original = schemaIdentity();
  const edited = migrationDefinitions();
  const tampered = edited.map((definition, index) => (
    index === 0 ? { ...definition, checksum: "sha256:0000000000000000000000000000000000000000000000000000000000000000" } : definition
  ));
  assert.notEqual(schemaIdentity(tampered).schema_fingerprint, original.schema_fingerprint);
  // The count and the watermark are unchanged, so a fingerprint check is what
  // catches this rather than either of the two easier signals.
  assert.equal(schemaIdentity(tampered).schema_max, original.schema_max);
  assert.equal(schemaIdentity(tampered).migration_count, original.migration_count);
});

test("schema fingerprint changes when two migrations are reordered", () => {
  const original = schemaIdentity();
  const definitions = migrationDefinitions();
  const swapped = [definitions[1], definitions[0], ...definitions.slice(2)];
  assert.notEqual(schemaIdentity(swapped).schema_fingerprint, original.schema_fingerprint);
});

test("build id is stable across calls and independent of the artifact kind", () => {
  const first = identity();
  assert.equal(first.build_id, identity().build_id);
  for (const kind of BUILD_KINDS) {
    // The four artifacts of one release are one build. Folding the platform
    // into the digest would make a support question unanswerable without also
    // asking which machine it came from.
    assert.equal(identity({ buildKind: kind }).build_id, first.build_id);
    assert.equal(identity({ buildKind: kind }).build_kind, kind);
  }
});

test("build id changes when the revision changes, and keeps the same schema", () => {
  const first = identity();
  const other = identity({ sourceRevision: "0000000000000000000000000000000000000000" });
  assert.notEqual(other.build_id, first.build_id);
  assert.equal(other.schema_fingerprint, first.schema_fingerprint);
  assert.equal(other.schema_max, first.schema_max);
});

test("build id changes when the schema changes under one revision", () => {
  const definitions = migrationDefinitions();
  const appended = [...definitions, { id: "031-hypothetical", checksum: "sha256:abc" }];
  const before = computeBuildIdentity({
    version: "1.17.10",
    sourceRevision: REVISION,
    buildKind: "user",
  });
  const after = computeBuildIdentity({
    version: "1.17.10",
    sourceRevision: REVISION,
    buildKind: "user",
    definitions: appended,
  });
  assert.notEqual(after.build_id, before.build_id);
  assert.equal(after.schema_max, "031-hypothetical");
});

test("identity refuses input it cannot stand behind", () => {
  const cases = [
    [{ version: "1.17" }, "version is invalid"],
    [{ sourceRevision: "main" }, "source revision is invalid"],
    [{ buildKind: "deb" }, "build kind must be one of"],
    [{ version: "" }, "version is required"],
    [{ sourceRevision: "   " }, "source revision is required"],
    [{ buildKind: undefined }, "build kind must be one of"],
  ];
  for (const [overrides, message] of cases) {
    assert.throws(() => identity(overrides), (error) => (
      error.code === undefined
      && error.message.startsWith("BUILD_INFO_INVALID:")
      && error.message.includes(message)
    ), `expected ${message} for ${JSON.stringify(overrides)}`);
  }
});

test("schema identity refuses an empty or malformed definition list", () => {
  assert.throws(() => schemaIdentity([]), /migration definitions are missing/);
  assert.throws(() => schemaIdentity([{ id: "001-x" }]), /migration checksum for 001-x is required/);
});

test("verify accepts an identity it produced and reports the same facts", () => {
  const built = identity();
  const verified = verifyBuildInfo(JSON.parse(JSON.stringify(built)));
  assert.deepEqual(verified, built);
  assert.equal(verified.schema_version, BUILD_INFO_SCHEMA_VERSION);
  assert.equal(verified.product, "zy-mail");
});

test("verify rejects an identity whose digest was edited", () => {
  const forged = { ...identity(), build_id: `sha256:${"0".repeat(32)}` };
  assert.throws(() => verifyBuildInfo(forged), /digest does not match its own fields/);
});

test("verify rejects a schema claim that belongs to another build", () => {
  const wrongSchema = {
    ...identity(),
    schema_fingerprint: `sha256:${"1".repeat(64)}`,
  };
  assert.throws(() => verifyBuildInfo(wrongSchema), /does not match/);

  const wrongMax = { ...identity(), schema_max: "999-imaginary" };
  assert.throws(() => verifyBuildInfo(wrongMax), /does not match/);
});

test("verify refuses malformed input instead of guessing", () => {
  assert.throws(() => verifyBuildInfo(null), /not an object/);
  assert.throws(() => verifyBuildInfo([]), /not an object/);
  assert.throws(() => verifyBuildInfo({ ...identity(), schema_version: 99 }), /schema version is not supported/);
  assert.throws(() => verifyBuildInfo({ ...identity(), product: "other" }), /product is not zy-mail/);
  assert.throws(() => verifyBuildInfo({ ...identity(), build_kind: "deb" }), /build kind is invalid/);
});

test("release summary carries the identity without the per-artifact kind", () => {
  const summary = releaseBuildSummary(identity({ buildKind: "windows" }));
  assert.deepEqual(Object.keys(summary).sort(), [
    "build_id",
    "schema_fingerprint",
    "schema_max",
    "schema_target",
    "source_revision",
    "upgrade",
  ]);
  assert.equal(summary.build_id, identity().build_id);
  // A summary read back off disk must not be accepted as a full identity.
  assert.throws(() => verifyBuildInfo(summary), /build info schema version is not supported/);
});
