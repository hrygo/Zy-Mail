import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";

// Point every module at a throwaway ZYMAIL_HOME before src/paths.js is loaded:
// a direct `node --test` run must never touch the operator's real ~/.zymail.
const TEST_HOME = mkdtempSync(join(tmpdir(), "zymail-session-resilience-"));
process.env.ZYMAIL_HOME = TEST_HOME;

const { paths } = await import("../src/paths.js");
assert.ok(paths.session.startsWith(TEST_HOME), "suite must run against its own temporary ZYMAIL_HOME");

const {
  clearSession,
  loadSession,
  saveSession,
} = await import("../src/auth/session-store.js");
const { ensureBackgroundSession } = await import("../src/auth/session-maintainer.js");
const {
  clearRuntimeHandshake,
  readRuntimeStdinHandshake,
  serializeRuntimeHandshake,
  setRuntimeHandshake,
} = await import("../src/auth/runtime-handshake.js");
const { createSyncScheduler } = await import("../src/adapters/sidecar/services/sync-scheduler.js");
const { getSystemStatus } = await import("../src/adapters/sidecar/services/status-service.js");
const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");

const SHELL_ID = "coremail-standalone";
const MANAGED_FILE = join(paths.data, `api-session.${SHELL_ID}.json`);

after(() => {
  clearRuntimeHandshake();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

function resetSessionFiles() {
  for (const file of [MANAGED_FILE, paths.session]) {
    if (existsSync(file)) rmSync(file, { force: true });
  }
}

test("managed session mirrors to the CLI file and survives a lost managed key", () => {
  resetSessionFiles();
  const key = randomBytes(32);
  const wrongKey = randomBytes(32);

  saveSession(
    { sid: "s1", cookieString: "Coremail.sid=s1" },
    { shellId: SHELL_ID, sessionKey: key },
  );

  const managed = JSON.parse(readFileSync(MANAGED_FILE, "utf8"));
  assert.equal(managed.alg, "aes-256-gcm");
  assert.equal(managed.sid, undefined, "managed file must stay encrypted");
  const mirror = JSON.parse(readFileSync(paths.session, "utf8"));
  assert.equal(mirror.sid, "s1", "CLI/doctor contract needs the plaintext mirror");
  if (process.platform !== "win32") {
    assert.equal(statSync(paths.session).mode & 0o777, 0o600);
  }

  // An app update that loses the old KEK must still find the valid session.
  assert.equal(loadSession({ shellId: SHELL_ID, sessionKey: wrongKey })?.sid, "s1");
  assert.equal(loadSession({ shellId: SHELL_ID, sessionKey: null })?.sid, "s1");

  // A newer CLI refresh wins over the older managed ciphertext.
  writeFileSync(paths.session, JSON.stringify({
    sid: "s2",
    cookieString: "Coremail.sid=s2",
    savedAt: new Date(Date.now() + 60_000).toISOString(),
  }));
  assert.equal(loadSession({ shellId: SHELL_ID, sessionKey: key })?.sid, "s2");

  clearSession({ shellId: SHELL_ID, sessionKey: key });
  assert.equal(existsSync(MANAGED_FILE), false);
  assert.equal(existsSync(paths.session), false);
});

test("a 409 silent-refresh rejection is interactive-required, not a per-minute refresh failure", async () => {
  const base = {
    load: () => ({ sid: "expired", cookieString: "Coremail.sid=expired" }),
    ping: async () => ({ ok: false, reason: "api-rejected" }),
    lock: async (operation) => operation(),
  };

  const interactive = await ensureBackgroundSession({
    ...base,
    refresh: async () => {
      const error = new Error("409 AUTH_INTERACTIVE_REQUIRED");
      error.code = "AUTH_INTERACTIVE_REQUIRED";
      error.status = 409;
      throw error;
    },
  });
  assert.equal(interactive.ok, false);
  assert.equal(interactive.status, "interactive-required");

  const transient = await ensureBackgroundSession({
    ...base,
    refresh: async () => {
      const error = new Error("504 AUTH_TIMEOUT");
      error.code = "AUTH_TIMEOUT";
      error.status = 504;
      throw error;
    },
  });
  assert.equal(transient.status, "network-error");

  // A silent refresh that harvested a stale OS WebView cookie fails API
  // verification. That is also a hand-off to interactive login, not a
  // per-minute refresh failure.
  const rejectedCookie = await ensureBackgroundSession({
    ...base,
    refresh: async () => {
      const error = new Error("AUTH_SESSION_API_VERIFY_FAILED: 保存的 Session 未通过 Coremail API 验证");
      error.code = "AUTH_SESSION_API_VERIFY_FAILED";
      throw error;
    },
  });
  assert.equal(rejectedCookie.ok, false);
  assert.equal(rejectedCookie.status, "interactive-required");
});

test("scheduler backs off interactive-required, pauses scheduled sync, and wakes immediately on login recovery", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const now = Date.parse("2026-12-22T02:00:00.000Z");
  const starts = [];
  const scheduledDelays = [];
  let sessionState = {
    ok: false,
    status: "interactive-required",
    attemptedAt: new Date(now).toISOString(),
    error: "409 AUTH_INTERACTIVE_REQUIRED",
  };
  const scheduler = createSyncScheduler({
    db,
    jobManager: { current: () => null, start: (...args) => starts.push(args) },
    maintainSession: async () => sessionState,
    clock: () => now,
    setTimer: (_fn, delay) => {
      scheduledDelays.push(delay);
      return { unref() {} };
    },
    clearTimer: () => {},
  });
  try {
    scheduler.start();
    assert.deepEqual(scheduledDelays, [1000]);

    await scheduler.tickNow();
    const row = db.prepare("SELECT * FROM webui_sync_state WHERE kind = 'session'").get();
    assert.equal(row.last_error, "interactive-required");
    assert.equal(row.consecutive_failures, 1);
    assert.equal(row.next_run_at, new Date(now + 5 * 60 * 1000).toISOString());
    assert.equal(scheduledDelays.at(-1), 5 * 60 * 1000, "timer must actually back off to interactiveRequiredBackoffMs");
    assert.deepEqual(starts, [], "scheduled fetch/fetchSent must pause while interactive re-login is required");

    // Fresh interactive login imports a verified session and immediately wakes the scheduler.
    sessionState = {
      ok: true,
      status: "alive",
      attemptedAt: new Date(now + 1000).toISOString(),
    };
    scheduler.notifySessionUpdated();
    assert.equal(scheduledDelays.at(-1), 0, "fresh login must cancel the 5-minute backoff immediately");

    await scheduler.tickNow();
    assert.deepEqual(starts.map((args) => args[0]), ["fetch"], "due incremental sync must resume immediately after login");
    assert.equal(scheduledDelays.at(-1), 60_000, "healthy heartbeat must return to normal 60s cadence");
  } finally {
    await scheduler.stop();
    db.close();
  }
});

test("scheduler backs off refresh-failed and pauses scheduled sync instead of flooding history", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const now = Date.parse("2026-12-22T02:00:00.000Z");
  const starts = [];
  const scheduledDelays = [];
  const scheduler = createSyncScheduler({
    db,
    jobManager: { current: () => null, start: (...args) => starts.push(args) },
    maintainSession: async () => ({
      ok: false,
      status: "refresh-failed",
      attemptedAt: new Date(now).toISOString(),
      error: "missing session",
    }),
    clock: () => now,
    setTimer: (_fn, delay) => {
      scheduledDelays.push(delay);
      return { unref() {} };
    },
    clearTimer: () => {},
  });
  try {
    scheduler.start();
    await scheduler.tickNow();
    const row = db.prepare("SELECT * FROM webui_sync_state WHERE kind = 'session'").get();
    assert.equal(row.last_error, "refresh-failed");
    assert.equal(row.next_run_at, new Date(now + 5 * 60 * 1000).toISOString());
    assert.equal(scheduledDelays.at(-1), 5 * 60 * 1000);
    assert.deepEqual(starts, [], "scheduled fetch/fetchSent must pause while refresh-failed");
  } finally {
    await scheduler.stop();
    db.close();
  }
});

test("status separates interactive re-login from background retry and flags stale sync without next_run_at", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const sessionPath = join(TEST_HOME, "data", "status-session.json");
  writeFileSync(sessionPath, JSON.stringify({
    sid: "stored",
    cookieString: "Coremail.sid=stored",
    savedAt: "2026-08-25T08:00:00+08:00",
  }));
  try {
    db.prepare(`
      INSERT INTO webui_sync_state
        (kind, last_attempt_at, last_success_at, consecutive_failures, last_error)
      VALUES ('session', '2026-08-25T09:00:00+08:00', '2026-08-25T08:59:00+08:00', 1, 'interactive-required')
    `).run();
    // Legacy inbound row with no next_run_at at all.
    db.prepare(`
      INSERT INTO webui_sync_state
        (kind, last_attempt_at, last_success_at, consecutive_failures)
      VALUES ('inbound', '2026-08-25T08:00:00+08:00', '2026-08-25T08:00:00+08:00', 0)
    `).run();
    const now = () => new Date("2026-08-25T09:00:30+08:00");
    const status = getSystemStatus({ db, sessionPath, now });
    const session = status.components.find((component) => component.id === "coremail.session");
    assert.equal(session.state, "needs_action");
    assert.equal(session.action, "login");
    assert.match(session.message, /静默续期/);
    const inbound = status.components.find((component) => component.id === "sync.inbound");
    assert.equal(inbound.state, "stale");

    db.prepare("UPDATE webui_sync_state SET last_error = 'network-error', last_attempt_at = '2026-08-25T09:00:10+08:00' WHERE kind = 'session'").run();
    const retrying = getSystemStatus({ db, sessionPath, now }).components
      .find((component) => component.id === "coremail.session");
    assert.equal(retrying.state, "failed");
    assert.equal(retrying.action, null);
    assert.match(retrying.message, /后台将重试/);
  } finally {
    db.close();
    rmSync(sessionPath, { force: true });
  }
});

test("sidecar child jobs inherit the managed session handshake instead of the plaintext file", async () => {
  resetSessionFiles();
  const key = randomBytes(32);
  const handshake = {
    shellId: SHELL_ID,
    canonicalAccountEmail: "alice@example.com",
    authBroker: { transport: "uds", socketPath: "/tmp/zm-test.sock", brokerToken: "b".repeat(64) },
    sessionImportToken: "i".repeat(64),
    localApiToken: "l".repeat(64),
    sessionKey: key.toString("base64"),
  };
  setRuntimeHandshake(handshake);
  saveSession({ sid: "managed-only", cookieString: "Coremail.sid=managed-only" });
  const serialized = serializeRuntimeHandshake();
  // App-only install: no CLI plaintext mirror exists for the child to read.
  rmSync(paths.session, { force: true });
  assert.equal(loadSession()?.sid, "managed-only");
  clearRuntimeHandshake();

  const stream = new PassThrough();
  const pending = readRuntimeStdinHandshake(stream, { timeoutMs: 2000 });
  stream.end(`${serialized}\n`);
  await pending;
  assert.equal(loadSession()?.sid, "managed-only", "child must decrypt the managed store via the handshake");

  clearSession();
  clearRuntimeHandshake();
  assert.equal(existsSync(MANAGED_FILE), false);
});

test("CoremailGateway reuses a newer persisted session before launching refreshSession", async () => {
  resetSessionFiles();
  const { CoremailGateway, configureCoremailGatewayDependencies } = await import("../src/infrastructure/coremail/coremail-gateway.js");
  let refreshCalls = 0;
  let diskSession = { sid: "fresh-sid", cookieString: "Coremail.sid=fresh-sid" };

  configureCoremailGatewayDependencies({
    getApiBase: () => "https://example.test/coremail",
    loadSession: () => diskSession,
    saveSession: (next) => { diskSession = next; },
    refreshSession: async () => {
      refreshCalls++;
      throw new Error("should not call refreshSession when persisted session is valid");
    },
    pingSession: async (candidate) => candidate.sid === "fresh-sid"
      ? { ok: true, reason: "ok", code: "S_OK", status: 200 }
      : { ok: false, reason: "api-rejected", code: "FA_INVALID_SESSION", status: 200 },
    coremailFetch: async () => new Response(JSON.stringify({ code: "S_OK" }), { status: 200 }),
    htmlToText: (s) => s,
    findHeader: () => null,
    normalizeRecipientAddress: (a) => a,
    resolveSingleMessageThread: async () => null,
    analyzeReferenceQuotes: () => ({}),
    authoredSignatureBlocks: () => [],
    composeReplyContent: (h) => h,
  });

  const gw = new CoremailGateway();
  gw.sid = "stale-sid";
  gw.cookieString = "Coremail.sid=stale-sid";
  const recovered = await gw._safeRefresh();
  assert.equal(refreshCalls, 0);
  assert.equal(recovered.sid, "fresh-sid");
  assert.equal(gw.sid, "fresh-sid");
});
