import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Isolate every module that may resolve the real ~/.zymail before importing src/.
const home = mkdtempSync(join(tmpdir(), "zymail-npm-lock-test-"));
process.env.ZYMAIL_HOME = home;
process.env.HOME = home;

const { DEPENDENCY_LOCK_MEMBER, extractNpmPackage, materializeDependencyLock } =
  await import("../src/install/npm-lock.js");
const { writeUpdateArchive } = await import("../src/update/archive.js");

after(() => rmSync(home, { recursive: true, force: true }));

const pkg = Object.freeze({
  name: "fixture-product",
  version: "1.0.0",
  dependencies: { "fixture-dep": "^1.0.0" },
});

function fixtureLock(overrides = {}) {
  return {
    name: "fixture-product",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "fixture-product", version: "1.0.0", dependencies: { "fixture-dep": "^1.0.0" } },
      "node_modules/fixture-dep": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/fixture-dep/-/fixture-dep-1.0.0.tgz",
        integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      },
    },
    ...overrides,
  };
}

async function makeTarball(directory, { packageJson = pkg, lock = fixtureLock(), extra = [] } = {}) {
  mkdirSync(directory, { recursive: true });
  const tarball = join(directory, "product.tgz");
  const entries = [
    { path: "package/package.json", content: Buffer.from(JSON.stringify(packageJson)) },
    ...(lock === null ? [] : [{ path: DEPENDENCY_LOCK_MEMBER, content: Buffer.from(JSON.stringify(lock)) }]),
    ...extra,
  ];
  await writeUpdateArchive(tarball, entries);
  return tarball;
}

test("materializes the carrier lock and rewrites public registry hosts", async () => {
  const directory = mkdtempSync(join(home, "rewrite-"));
  const tarball = await makeTarball(directory);
  const stage = join(directory, "stage");

  const result = materializeDependencyLock({
    packagePath: tarball,
    stageDir: stage,
    version: "1.0.0",
    registry: "https://mirror.example.com/artifactory/npm/",
  });

  assert.equal(result.anchored, true);
  assert.equal(result.rewritten, 1);
  const lock = JSON.parse(readFileSync(join(stage, "package-lock.json"), "utf8"));
  assert.equal(
    lock.packages["node_modules/fixture-dep"].resolved,
    "https://mirror.example.com/artifactory/npm/fixture-dep/-/fixture-dep-1.0.0.tgz",
  );
  assert.equal(lock.packages["node_modules/fixture-dep"].integrity,
    "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==");
  assert.deepEqual(JSON.parse(readFileSync(join(stage, "package.json"), "utf8")), pkg);
});

test("an older package without the carrier keeps the legacy install path", async () => {
  const directory = mkdtempSync(join(home, "legacy-"));
  const tarball = await makeTarball(directory, { lock: null });
  const stage = join(directory, "stage");

  const result = materializeDependencyLock({ packagePath: tarball, stageDir: stage, version: "1.0.0" });

  assert.equal(result.anchored, false);
});

test("a carrier that disagrees with the package version or dependencies is refused", async () => {
  const directory = mkdtempSync(join(home, "mismatch-"));
  const wrongVersion = await makeTarball(join(directory, "version"), {
    lock: fixtureLock({ version: "2.0.0", packages: {
      "": { name: "fixture-product", version: "2.0.0", dependencies: { "fixture-dep": "^1.0.0" } },
    } }),
  });
  assert.throws(() => materializeDependencyLock({
    packagePath: wrongVersion, stageDir: join(directory, "stage-version"), version: "1.0.0",
  }), /不一致/u);

  const drifted = await makeTarball(join(directory, "drift"), {
    lock: fixtureLock({ packages: {
      "": { name: "fixture-product", version: "1.0.0", dependencies: { "fixture-dep": "^2.0.0" } },
    } }),
  });
  assert.throws(() => materializeDependencyLock({
    packagePath: drifted, stageDir: join(directory, "stage-drift"), version: "1.0.0",
  }), /不同步/u);
});

test("a registry entry without an integrity hash is refused", async () => {
  const directory = mkdtempSync(join(home, "integrity-"));
  const lock = fixtureLock();
  delete lock.packages["node_modules/fixture-dep"].integrity;
  const tarball = await makeTarball(directory, { lock });
  assert.throws(() => materializeDependencyLock({
    packagePath: tarball, stageDir: join(directory, "stage"), version: "1.0.0",
  }), /integrity/u);
});

test("a non-public resolved URL is left for npm to handle", async () => {
  const directory = mkdtempSync(join(home, "private-"));
  const lock = fixtureLock();
  lock.packages["node_modules/fixture-dep"].resolved = "https://packages.example.com/fixture-dep/-/fixture-dep-1.0.0.tgz";
  const tarball = await makeTarball(directory, { lock });
  const result = materializeDependencyLock({
    packagePath: tarball,
    stageDir: join(directory, "stage"),
    version: "1.0.0",
    registry: "https://mirror.example.com/",
  });
  assert.equal(result.anchored, true);
  assert.equal(result.rewritten, 0);
  const written = JSON.parse(readFileSync(join(directory, "stage", "package-lock.json"), "utf8"));
  assert.equal(written.packages["node_modules/fixture-dep"].resolved,
    "https://packages.example.com/fixture-dep/-/fixture-dep-1.0.0.tgz");
});

test("extracts the product into the version layout npm ci expects", async () => {
  const directory = mkdtempSync(join(home, "extract-"));
  const tarball = await makeTarball(directory, {
    extra: [{ path: "package/bin/zy-mail.js", content: Buffer.from("console.log('ok')\n") }],
  });
  const destination = join(directory, "stage", "node_modules", "zymail");

  extractNpmPackage({ packagePath: tarball, destination });

  assert.equal(readFileSync(join(destination, "bin", "zy-mail.js"), "utf8"), "console.log('ok')\n");
  assert.equal(JSON.parse(readFileSync(join(destination, "package.json"), "utf8")).name, "fixture-product");
});
