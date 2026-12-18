import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Keep any module that consults the user's home away from the real ~/.zymail.
const home = mkdtempSync(join(tmpdir(), "zymail-release-lock-test-"));
process.env.ZYMAIL_HOME = home;
process.env.HOME = home;
const { DEPENDENCY_LOCK_FILE, writeDependencyLock } = await import("../scripts/build-release.js");

after(() => rmSync(home, { recursive: true, force: true }));

const pkg = { name: "fixture-product", version: "1.0.0", dependencies: { "fixture-dep": "^1.0.0" } };

function lock(overrides = {}) {
  return {
    name: "fixture-product",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture-product", version: "1.0.0", dependencies: { "fixture-dep": "^1.0.0" } },
      "node_modules/fixture-dep": { version: "1.0.0", resolved: "https://registry.npmjs.org/fixture-dep/-/fixture-dep-1.0.0.tgz", integrity: "sha512-AAAA" },
    },
    ...overrides,
  };
}

function fixture(lockValue) {
  const directory = mkdtempSync(join(home, "build-"));
  const packageRoot = join(directory, "package");
  const lockPath = join(directory, "package-lock.json");
  writeFileSync(lockPath, JSON.stringify(lockValue));
  return { packageRoot, lockPath };
}

test("the release package carries its own resolved lock", () => {
  const { packageRoot, lockPath } = fixture(lock());
  writeDependencyLock(packageRoot, lockPath, pkg);
  const written = JSON.parse(readFileSync(join(packageRoot, DEPENDENCY_LOCK_FILE), "utf8"));
  assert.equal(written.name, pkg.name);
  assert.equal(written.packages["node_modules/fixture-dep"].version, "1.0.0");
});

test("a lock that disagrees with package.json refuses the build", () => {
  const version = fixture(lock({ version: "2.0.0" }));
  assert.throws(() => writeDependencyLock(version.packageRoot, version.lockPath, pkg), /name\/version/u);

  const drifted = fixture(lock({
    packages: { "": { name: "fixture-product", version: "1.0.0", dependencies: { "fixture-dep": "^2.0.0" } } },
  }));
  assert.throws(() => writeDependencyLock(drifted.packageRoot, drifted.lockPath, pkg), /out of sync/u);
});
