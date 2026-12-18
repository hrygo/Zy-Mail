import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { offlinePackagePath } from "../src/offline.mjs";

const ROOT = "/opt/dsh/node_modules/dsh-coremail";

test("an embedded bundle is resolved only at the exact version-locked name", () => {
  const seen = [];
  const path = offlinePackagePath({
    packageDirectory: ROOT,
    version: "1.18.19",
    fileExists: (candidate) => { seen.push(candidate); return true; },
    fileStat: () => ({ isFile: () => true }),
  });
  assert.equal(path, join(ROOT, "offline", "zymail-1.18.19-offline.tgz"));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].startsWith(ROOT), true);
});

test("a bundle built for another version is not selected", () => {
  const path = offlinePackagePath({
    packageDirectory: ROOT,
    version: "1.18.19",
    fileExists: (candidate) => candidate.includes("zymail-9.9.9-offline.tgz"),
    fileStat: () => ({ isFile: () => true }),
  });
  assert.equal(path, null);
});

test("a missing bundle degrades to the registry-backed prepare path", () => {
  assert.equal(offlinePackagePath({
    packageDirectory: ROOT,
    version: "1.18.19",
    fileExists: () => false,
  }), null);
  assert.equal(offlinePackagePath({
    packageDirectory: ROOT,
    version: "1.18.19",
    fileExists: () => true,
    fileStat: () => ({ isFile: () => false }),
  }), null);
  assert.equal(offlinePackagePath({
    packageDirectory: ROOT,
    version: "1.18.19",
    fileExists: () => { throw new Error("unreadable"); },
  }), null);
});

test("malformed inputs never widen the search", () => {
  for (const packageDirectory of [null, "", "relative/path"]) {
    assert.equal(offlinePackagePath({ packageDirectory, version: "1.18.19", fileExists: () => true }), null);
  }
  for (const version of [null, "", "../../etc/passwd", "1.18.19/../evil", "latest"]) {
    assert.equal(offlinePackagePath({ packageDirectory: ROOT, version, fileExists: () => true }), null);
  }
});
