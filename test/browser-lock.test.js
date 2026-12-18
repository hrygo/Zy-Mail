import { describe, it, beforeEach, afterEach, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, unlinkSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";

// The lock lives under $ZYMAIL_HOME, and these tests write PIDs that are deliberately alive.
// Point the module at a throwaway home BEFORE src/paths.js is imported: a direct
// `node --test test/browser-lock.test.js` must never touch the operator's own ~/.zymail. A
// lock leaked there names a live pid, never looks stale, and blocks login, keepalive and WebUI
// sync until someone deletes the file by hand. Static imports are hoisted, so paths.js and
// browser-lock.js are loaded dynamically after ZYMAIL_HOME is set.
const TEST_HOME = mkdtempSync(join(tmpdir(), "zymail-browser-lock-"));
process.env.ZYMAIL_HOME = TEST_HOME;

const { paths } = await import("../src/paths.js");
assert.equal(paths.home, TEST_HOME, "the suite must run against its own temporary ZYMAIL_HOME");

// Re-create the same lock file path the module uses internally.
const LOCK_FILE = resolve(dirname(paths.session), "browser.lock");
assert.ok(LOCK_FILE.startsWith(TEST_HOME), "the lock file must live inside the isolated test home");

// Import after defining LOCK_FILE so we can inspect/modify the file between tests.
const { acquireLock, releaseLock, waitForLock, withBrowserLock } = await import("../src/auth/browser-lock.js");

function writeLock(pid, ts) {
  writeFileSync(LOCK_FILE, pid + "\n" + (ts || new Date().toISOString()), "utf-8");
}

// Spawn a long-lived child process so we have a portable, guaranteed-alive PID
// that works on all platforms (macOS, Linux, Windows). PID 1 is not reliable on
// Windows and is semantically wrong to depend on. The stub expires on its own so a
// SIGKILLed runner cannot leave an immortal process behind.
let liveProc;
before(() => {
  liveProc = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 300000); setInterval(()=>{},86400000)"], { stdio: "ignore" });
});
after(() => {
  if (liveProc) liveProc.kill();
  try { rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
});

// A hard-killed runner skips after()/afterEach(); this covers the normal exit paths so a
// failed assertion cannot leave the stub child or the temporary home behind.
process.on("exit", () => {
  try { liveProc?.kill(); } catch {}
  try { unlinkSync(LOCK_FILE); } catch {}
  try { rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
});

beforeEach(() => { try { unlinkSync(LOCK_FILE); } catch {} });
afterEach(() => { try { unlinkSync(LOCK_FILE); } catch {} });

describe("browser-lock", () => {
  it("refuses the default real home when ZYMAIL_HOME is unset under the test runner", () => {
    const savedZymail = process.env.ZYMAIL_HOME;
    const savedContext = process.env.NODE_TEST_CONTEXT;
    delete process.env.ZYMAIL_HOME;
    process.env.NODE_TEST_CONTEXT = "child-v8";
    try {
      assert.throws(() => acquireLock({ quiet: true }), /refuses the default/);
    } finally {
      process.env.ZYMAIL_HOME = savedZymail;
      if (savedContext === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = savedContext;
    }
  });

  it("acquires when no lock exists", () => {
    assert.equal(acquireLock(), true);
    assert.ok(existsSync(LOCK_FILE));
    const content = readFileSync(LOCK_FILE, "utf-8").trim().split("\n");
    assert.equal(parseInt(content[0], 10), process.pid);
  });

  it("is idempotent — re-acquire by same process succeeds", () => {
    assert.equal(acquireLock(), true);
    assert.equal(acquireLock(), true); // second call OK
  });

  it("releaseLock only removes if owned by this process", () => {
    writeLock(liveProc.pid); // different PID (the spawned child)
    releaseLock(); // should NOT remove
    assert.ok(existsSync(LOCK_FILE));

    writeLock(process.pid);
    releaseLock();
    assert.ok(!existsSync(LOCK_FILE));
  });

  it("reclaims a stale lock (dead PID)", () => {
    writeLock(999999, "2020-01-01T00:00:00Z"); // dead PID + ancient timestamp
    assert.equal(acquireLock(), true);
  });

  it("does NOT reclaim a lock held by a LIVE process, even if old (C1 regression guard)", () => {
    // Use the spawned child's PID — guaranteed alive on all platforms.
    // Old timestamp should NOT cause reclaim because the PID is alive.
    // This is the critical test: `zy-mail login` holds the lock for up to 10
    // minutes during 2FA. If the age threshold reclaims it mid-session,
    // keepalive launches a second browser → SingletonLock crash.
    writeLock(liveProc.pid, "2020-01-01T00:00:00Z"); // alive PID + ancient timestamp
    assert.equal(acquireLock(), false);
    // Lock file should still belong to the child PID
    const content = readFileSync(LOCK_FILE, "utf-8").trim().split("\n");
    assert.equal(parseInt(content[0], 10), liveProc.pid);
  });

  it("handles malformed lock file (empty / non-numeric PID)", () => {
    writeFileSync(LOCK_FILE, "not-a-pid\n", "utf-8");
    assert.equal(acquireLock(), true); // malformed → treated as missing → acquire
  });

  it("withBrowserLock runs fn and releases on success", async () => {
    const result = await withBrowserLock(async () => {
      assert.ok(existsSync(LOCK_FILE)); // held during fn
      return "done";
    }, { label: "test" });
    assert.equal(result, "done");
    assert.ok(!existsSync(LOCK_FILE)); // released after
  });

  it("withBrowserLock releases on error", async () => {
    await assert.rejects(
      withBrowserLock(async () => { throw new Error("boom"); }, { label: "test" }),
      /boom/,
    );
    assert.ok(!existsSync(LOCK_FILE));
  });

  it("waitForLock returns true immediately when free", async () => {
    const got = await waitForLock(1000, "test");
    assert.equal(got, true);
    releaseLock();
  });

  it("waitForLock times out when held by a living other process", async () => {
    writeLock(liveProc.pid, new Date().toISOString());
    const got = await waitForLock(500, "test");
    assert.equal(got, false);
  });

  it("atomic create prevents double-acquire (TOCTOU guard)", () => {
    // Simulate: lock file exists with a live PID, then try acquire.
    // acquireLock should fail, not overwrite.
    writeLock(liveProc.pid, new Date().toISOString()); // live holder
    assert.equal(acquireLock(), false);
    // Verify the lock file was NOT overwritten with our PID
    const content = readFileSync(LOCK_FILE, "utf-8").trim().split("\n");
    assert.equal(parseInt(content[0], 10), liveProc.pid);
  });

  it("empty lock file is treated as malformed and reclaimable", () => {
    // If a previous process crashed mid-write and left an empty file,
    // acquireLock should treat it as malformed and reclaim.
    writeFileSync(LOCK_FILE, "", "utf-8");
    assert.equal(acquireLock(), true);
    const content = readFileSync(LOCK_FILE, "utf-8").trim().split("\n");
    assert.equal(parseInt(content[0], 10), process.pid);
  });
});
