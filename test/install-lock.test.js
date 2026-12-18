import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { acquireInstallLock, withInstallLock } from "../src/install/lock.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zymail-install-lock-"));
  return { root, lockPath: join(root, "install.lock") };
}

test("install lock atomically records ownership and releases only its own token", () => {
  const { root, lockPath } = fixture();
  try {
    const first = acquireInstallLock({ lockPath, pid: 101, now: () => 1_000 });
    assert.equal(first.acquired, true);
    const stored = JSON.parse(readFileSync(lockPath, "utf8"));
    assert.equal(stored.pid, 101);
    assert.equal(typeof stored.token, "string");

    const second = acquireInstallLock({ lockPath, pid: 202, isProcessAlive: () => true });
    assert.equal(second.acquired, false);
    assert.equal(second.holder.pid, 101);

    first.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install lock reclaims a lock whose process is no longer alive", () => {
  const { root, lockPath } = fixture();
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: 303, token: "stale", started_at: "2020-01-01T00:00:00.000Z" }));
    const lock = acquireInstallLock({ lockPath, pid: 404, isProcessAlive: () => false });
    assert.equal(lock.acquired, true);
    lock.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("withInstallLock releases the lock when the protected operation throws", async () => {
  const { root, lockPath } = fixture();
  try {
    await assert.rejects(
      withInstallLock(async () => {
        assert.equal(existsSync(lockPath), true);
        throw new Error("installer failed");
      }, { lockPath, pid: 505 }),
      /installer failed/,
    );
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
