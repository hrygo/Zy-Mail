import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireMaintenanceLock,
  assertNoMaintenanceLock,
  createFileLock,
  isMaintenanceLocked,
  maintenanceLockPath,
  releaseMaintenanceLock,
} from "../src/services/maintenance-lock.js";

test("maintenance lock is atomic, re-entrant in-process, and released cleanly", () => {
  releaseMaintenanceLock();
  assert.equal(isMaintenanceLocked(), false);
  acquireMaintenanceLock({ label: "test" });
  try {
    assert.equal(isMaintenanceLocked(), true);
    assertNoMaintenanceLock({ label: "same-process writer" });
    assert.ok(existsSync(maintenanceLockPath()));
    assert.match(readFileSync(maintenanceLockPath(), "utf8"), new RegExp(`^${process.pid}\\n`));
    acquireMaintenanceLock({ label: "nested" });
    releaseMaintenanceLock();
    assert.equal(isMaintenanceLocked(), true);
  } finally {
    releaseMaintenanceLock();
  }
  assert.equal(isMaintenanceLocked(), false);
  assert.equal(existsSync(maintenanceLockPath()), false);
});

test("lock ownership transfers atomically and can be reclaimed after its new owner exits", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-lock-transfer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = createFileLock(join(root, "transfer.lock"), { name: "transfer-test" });
  const heir = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { try { heir.kill("SIGKILL"); } catch {} });
  await once(heir, "spawn");
  lock.acquire({ label: "owner" });
  lock.transfer({ fromPid: process.pid, toPid: heir.pid, label: "parent-to-child" });
  assert.equal(lock.read()?.pid, heir.pid);
  assert.throws(() => lock.acquire(), /another process/);

  heir.kill("SIGKILL");
  if (heir.exitCode === null && heir.signalCode === null) await once(heir, "exit");
  lock.reclaim({ label: "owner-reclaim" });
  assert.equal(lock.read()?.pid, process.pid);
  lock.release();
  assert.equal(lock.isLocked(), false);
});
