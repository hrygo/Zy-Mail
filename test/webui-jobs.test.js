import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { buildWebuiServer } from "../src/webui/server.js";
import { createJobManager, sanitizeJobText } from "../src/webui/routes/jobs.js";
import { HANDLE_PREFIX, TOKEN_PREFIX } from "../src/security/patterns.js";

const MODULE_ROOT = resolve(import.meta.dirname, "..");

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

test("WebUI inbox and sent sync use side-effect-free incremental capture", () => {
  const calls = [];
  let child;
  const manager = createJobManager({
    spawnProcess: (...args) => {
      calls.push(args);
      child = fakeChild();
      return child;
    },
  });

  manager.start("fetch");
  assert.deepEqual(calls[0][1].slice(-3), ["webui-sync", "--lookback-hours", "72"]);
  child.emit("close", 0);

  manager.start("fetchSent");
  assert.deepEqual(calls[1][1].slice(-4), ["webui-sync", "--outbound", "--lookback-hours", "72"]);
  child.emit("close", 0);
});

test("sync jobs fall back when the resident Node executable was removed", () => {
  const calls = [];
  let child;
  const manager = createJobManager({
    processExecPath: "/opt/homebrew/Cellar/node/26.8.2/bin/node",
    nodePathExists: () => false,
    spawnProcess: (...args) => {
      calls.push(args);
      child = fakeChild();
      return child;
    },
  });

  manager.start("fetch");
  assert.equal(calls[0][0], "node");
  child.emit("close", 0);
});

test("sync API accepts only same-origin allowlisted work and exposes its result", async (t) => {
  let child;
  const calls = [];
  const manager = createJobManager({ spawnProcess: (...args) => { calls.push(args); child = fakeChild(); return child; } });
  const app = await buildWebuiServer({ jobManager: manager });
  t.after(() => app.close());

  const absent = await app.inject({ method: "POST", url: "/api/jobs", payload: { type: "fetch" } });
  assert.equal(absent.statusCode, 403);

  const crossSite = await app.inject({ method: "POST", url: "/api/jobs", headers: { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "https://attacker.invalid" }, payload: { type: "fetch" } });
  assert.equal(crossSite.statusCode, 403);

  const started = await app.inject({ method: "POST", url: "/api/jobs", headers: { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" }, payload: { type: "fetchSent" } });
  assert.equal(started.statusCode, 202);
  assert.equal(started.json().job.status, "running");
  assert.deepEqual(calls[0][1].slice(-4), ["webui-sync", "--outbound", "--lookback-hours", "72"]);

  child.stdout.emit("data", Buffer.from("sync complete"));
  child.emit("close", 0);
  const completed = await app.inject({ method: "GET", url: "/api/jobs" });
  assert.equal(completed.json().running.status, "succeeded");
  assert.equal(completed.json().running.log, "sync complete");
  assert.equal(completed.json().current.status, "succeeded");
  assert.equal(completed.json().history.length, 1);
});

test("sync jobs persist lifecycle, recover orphaned runs, cap logs, and prune terminal history", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO webui_jobs (type, status, started_at, owner_id, owner_pid, heartbeat_at) VALUES (?, 'running', ?, ?, ?, ?)")
    .run("fetch", "2026-08-09T08:00:00.000Z", "dead-owner", 999999, "2026-08-09T08:00:01.000Z");
  for (let index = 0; index < 55; index += 1) {
    db.prepare("INSERT INTO webui_jobs (type, status, started_at, finished_at) VALUES (?, 'succeeded', ?, ?)")
      .run("fetch", `2026-08-08T00:${String(index).padStart(2, "0")}:00.000Z`, "2026-08-08T01:00:00.000Z");
  }

  let child;
  const manager = createJobManager({
    db,
    isProcessAlive: () => false,
    now: (() => {
      let counter = 0;
      return () => `2026-08-09T09:00:0${counter++}.000Z`;
    })(),
    spawnProcess: () => {
      child = fakeChild();
      return child;
    },
  });

  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE id = 1").get().status, "interrupted");
  const started = manager.start("fetchSent");
  assert.equal(typeof started.id, "number");
  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE id = ?").get(started.id).status, "running");
  child.stdout.emit("data", Buffer.from("x".repeat(70_000)));
  child.emit("close", 0);

  const row = db.prepare("SELECT status, length(log) AS log_length FROM webui_jobs WHERE id = ?").get(started.id);
  assert.equal(row.status, "succeeded");
  assert.ok(row.log_length <= 65_536);
  assert.ok(db.prepare("SELECT COUNT(*) AS count FROM webui_jobs WHERE status <> 'running'").get().count <= 50);
  assert.equal(manager.history()[0].id, started.id);
  db.close();
});

test("a second DB-backed manager preserves an active owner and cannot start another sync", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  let firstChild;
  const first = createJobManager({
    db,
    ownerId: "owner-one",
    ownerPid: process.pid,
    isProcessAlive: () => true,
    spawnProcess: () => { firstChild = fakeChild(); return firstChild; },
  });
  const running = first.start("fetch");
  assert.equal(running.status, "running");

  const second = createJobManager({
    db,
    ownerId: "owner-two",
    ownerPid: process.pid,
    isProcessAlive: () => true,
    spawnProcess: () => fakeChild(),
  });
  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE id = ?").get(running.id).status, "running");
  assert.throws(() => second.start("fetchSent"), { code: "JOB_RUNNING" });
  firstChild.emit("close", 0);
  db.close();
});

test("job logs and errors redact credentials and absolute paths before persistence and API output", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  let child;
  const manager = createJobManager({
    db,
    spawnProcess: () => { child = fakeChild(); return child; },
  });
  const app = await buildWebuiServer({ jobManager: manager, db });
  t.after(async () => { await app.close(); db.close(); });

  const started = await app.inject({
    method: "POST",
    url: "/api/jobs",
    headers: { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" },
    payload: { type: "fetch" },
  });
  assert.equal(started.statusCode, 202);
  child.stderr.emit("data", Buffer.from("sid=secret-sid Cookie: session=secret-cookie token=abc password=hunter2 Authorization: Bearer bearer-secret /Users/alice/.zymail/data/mail.db C:\\\\Users\\\\alice\\\\secret.txt"));
  child.emit("error", new Error("failed at /tmp/private.log with sid=error-sid"));

  const response = await app.inject({ method: "GET", url: "/api/jobs" });
  const body = JSON.stringify(response.json());
  assert.doesNotMatch(body, /secret-sid|secret-cookie|bearer-secret|hunter2|error-sid|\/Users\/alice|C:\\\\Users/);
  assert.match(body, /REDACTED|redacted|local path omitted/i);
  const row = db.prepare("SELECT log, error FROM webui_jobs WHERE id = ?").get(started.json().job.id);
  assert.doesNotMatch(`${row.log} ${row.error}`, /secret-sid|secret-cookie|bearer-secret|hunter2|error-sid|\/Users\/alice|C:\\\\Users/);
  assert.match(`${row.log} ${row.error}`, /REDACTED|local path omitted/i);
});

test("sanitizes SID prefix variants, arbitrary POSIX paths, and Windows UNC paths", () => {
  const value = sanitizeJobText("SID prefix: abc123 /usr/local/share/mail.db /Library/Application Support/zymail \\\\server\\share\\secret.txt");
  assert.doesNotMatch(value, /abc123|\/usr\/local|\/Library\/Application|\\\\server\\share/);
  assert.match(value, /REDACTED|local path omitted/);
});

test("a JSON-quoted session id is redacted, not just a bare `sid=`", () => {
  // `{"sid":"…"}` is how a session id actually reaches a log. The key match
  // used to stop at `sid` because of the closing quote, and the value survived
  // into the database untouched.
  const value = sanitizeJobText('{"sid":"secret-session","user":"me"}');
  assert.doesNotMatch(value, /secret-session/);
  assert.match(value, /"user":"me"/);
});

test("this product's own approval credentials are redacted with no key in front", () => {
  // `zat_v1_` / `zah_v1_` authorize a send. A credential that reached a log
  // through an echoed handle or a stack trace has no `token=` in front of it,
  // so a key:value rule alone cannot be the thing that stops it.
  const secret = "9f8e7d6c5b4a3210ffeeddccbbaa9988";
  for (const prefix of [TOKEN_PREFIX, HANDLE_PREFIX]) {
    const credential = `${prefix}${secret}`;
    for (const label of ["bare", "keyed", "json", "truncated"]) {
      const input = {
        bare: `sent with ${credential}`,
        keyed: `approval_token: ${credential}`,
        json: `{"approval_handle":"${credential}"}`,
        // A truncated credential is still a credential.
        truncated: `tail: ${credential.slice(0, 20)}`,
      }[label];
      assert.doesNotMatch(sanitizeJobText(input), new RegExp(secret.slice(0, 20)), `${prefix} ${label}`);
    }
  }
});

test("credential redaction does not eat the diagnostic content around it", () => {
  const benign = "[webui-sync] fetched 42 messages in 1200ms";
  assert.equal(sanitizeJobText(benign), benign);
  assert.equal(sanitizeJobText(undefined), "");
});

test("sanitizes secrets and paths across fragmented child output before persistence", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  let child;
  const manager = createJobManager({
    db,
    spawnProcess: () => { child = fakeChild(); return child; },
  });
  const started = manager.start("fetch");
  child.stderr.emit("data", Buffer.from("sid="));
  child.stderr.emit("data", Buffer.from("split-secret"));
  child.stdout.emit("data", Buffer.from("/Users/example-user"));
  child.stdout.emit("data", Buffer.from("/secret.txt"));
  child.stdout.emit("data", Buffer.from("Authorization: Bearer "));
  child.stdout.emit("data", Buffer.from("cross-chunk-secret"));
  child.emit("close", 0);

  const current = manager.current();
  const row = db.prepare("SELECT log, error FROM webui_jobs WHERE id = ?").get(started.id);
  const publicText = `${JSON.stringify(current)} ${row.log} ${row.error || ""}`;
  assert.doesNotMatch(publicText, /split-secret|cross-chunk-secret|\/Users\/huang|\/secret\.txt/);
  assert.ok(Buffer.byteLength(row.log, "utf8") <= 65_536);
  db.close();
});

test("a webui restart reclaims a pre-lease ownerless lease so a new job can start", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  // A row written before leases existed: nothing owns it, nothing can ever
  // heartbeat it, and the single-running unique index turns it into a
  // permanent block on every future sync. The V1 chain reclaimed these in a
  // migration step; epoch 2 has no repair chain, so the reclaim belongs where
  // leases are reconciled.
  db.prepare("INSERT INTO webui_jobs (type, status, started_at) VALUES (?, 'running', ?)")
    .run("fetch", "2026-08-09T08:00:00.000Z");
  assert.throws(
    () => db.prepare("INSERT INTO webui_jobs (type, status, started_at) VALUES ('fetchSent', 'running', '2026-08-09T08:01:00.000Z')").run(),
    /UNIQUE/,
  );

  let child;
  const manager = createJobManager({
    db,
    ownerId: "new-owner",
    ownerPid: process.pid,
    now: () => "2026-08-09T08:03:00.000Z",
    heartbeatTtlMs: 120_000,
    isProcessAlive: () => true,
    spawnProcess: () => { child = fakeChild(); return child; },
  });

  const reclaimed = db.prepare("SELECT status, error, owner_id, owner_pid FROM webui_jobs WHERE type = 'fetch'").get();
  assert.equal(reclaimed.status, "interrupted");
  assert.match(reclaimed.error, /owner/i);
  assert.equal(reclaimed.owner_id, null);
  assert.equal(reclaimed.owner_pid, null);

  // The active-lease case is covered by "a second DB-backed manager preserves
  // an active owner and cannot start another sync"; here the point is that the
  // reclaimed row no longer blocks a new sync.
  const started = manager.start("fetchSent");
  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE id = ?").get(started.id).status, "running");
  child.emit("close", 0);
  db.close();
});

test("a marker-closed database still boots the job manager and refuses work by name", () => {
  // The activation step opens the live database read-only and asks the app to
  // start anyway; a startup reconciliation that writes would abort the server
  // before the operator could review it. This runs in a separate process so the
  // canonical marker path (`paths.migrationMarker`) is the one the product
  // reads, exactly as in a real activation.
  const home = mkdtempSync(join(tmpdir(), "zymail-readonly-boot-"));
  const databasePath = join(home, "data", "mail.db");
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const seed = createDatabase(databasePath);
    initSchema(seed);
    seed.prepare("INSERT INTO webui_jobs (type, status, started_at, log) VALUES (?, 'succeeded', ?, '')")
      .run("fetch", "2026-10-05T00:00:00.000Z");
    seed.close();
    mkdirSync(join(home, "data", "migration"), { recursive: true });
    writeFileSync(
      join(home, "data", "migration", "activation-marker.json"),
      `${JSON.stringify({ schema_version: 1, status: "activated_readonly" })}\n`,
    );

    const code = [
      `import { getDb } from ${JSON.stringify(join(MODULE_ROOT, "src/db/index.js"))};`,
      `import { createJobManager } from ${JSON.stringify(join(MODULE_ROOT, "src/webui/routes/jobs.js"))};`,
      `const db = getDb(${JSON.stringify(databasePath)});`,
      `const result = { writes_blocked_by: db.writesBlockedBy ?? null, constructed: false, rows_after: null, start_code: null, spawns: 0 };`,
      `const manager = createJobManager({ db, spawnProcess: () => { result.spawns += 1; throw new Error("must not spawn while writes are closed"); } });`,
      `result.constructed = true;`,
      `result.rows_after = db.prepare("SELECT COUNT(*) AS total FROM webui_jobs").get().total;`,
      `try { manager.start("fetch"); } catch (error) { result.start_code = error.code ?? null; }`,
      `process.stdout.write(JSON.stringify(result));`,
    ].join("\n");
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ZYMAIL_HOME: home },
      encoding: "utf8",
    });
    const result = JSON.parse(output);

    assert.equal(result.writes_blocked_by, "MIGRATION_MARKER_ACTIVATED_READONLY");
    assert.equal(result.constructed, true, "the job manager must build against a read-only database");
    assert.equal(result.rows_after, 1, "startup maintenance must not touch job rows while writes are closed");
    assert.equal(result.start_code, "DB_WRITES_BLOCKED");
    assert.equal(result.spawns, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("lease recovery reclaims a live-PID owner whose heartbeat is stale (PID may have been recycled)", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  // PID reports alive (the OS may have recycled it to an unrelated process),
  // but the heartbeat is an hour old — the lease must be reclaimed or the
  // single-running unique index blocks every future sync forever.
  db.prepare("INSERT INTO webui_jobs (type, status, started_at, owner_id, owner_pid, heartbeat_at) VALUES (?, 'running', ?, ?, ?, ?)")
    .run("fetch", "2026-08-09T08:00:00.000Z", "stale-owner", process.pid, "2026-08-09T07:00:00.000Z");

  let spawned = false;
  const manager = createJobManager({
    db,
    ownerId: "new-owner",
    ownerPid: process.pid,
    now: () => "2026-08-09T08:01:00.000Z",
    heartbeatTtlMs: 1_000,
    isProcessAlive: () => true,
    spawnProcess: () => { spawned = true; return fakeChild(); },
  });
  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE owner_id = 'stale-owner'").get().status, "interrupted");

  const started = manager.start("fetchSent");
  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE id = ?").get(started.id).status, "running");
  assert.equal(spawned, true);
  db.close();
});

test("lease recovery reclaims a dead owner and allows a new job", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO webui_jobs (type, status, started_at, owner_id, owner_pid, heartbeat_at) VALUES (?, 'running', ?, ?, ?, ?)")
    .run("fetch", "2026-08-09T08:00:00.000Z", "dead-owner", process.pid, "2026-08-09T08:00:00.000Z");

  let child;
  const manager = createJobManager({
    db,
    ownerId: "new-owner",
    ownerPid: process.pid,
    now: () => "2026-08-09T08:01:00.000Z",
    heartbeatTtlMs: 120_000,
    isProcessAlive: () => false,
    spawnProcess: () => { child = fakeChild(); return child; },
  });
  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE owner_id = 'dead-owner'").get().status, "interrupted");
  const started = manager.start("fetchSent");
  assert.equal(db.prepare("SELECT status FROM webui_jobs WHERE id = ?").get(started.id).status, "running");
  child.emit("close", 0);
  db.close();
});

test("failed sync jobs populate actionable job.error from child stderr (readonly database and expired session)", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  let child;
  const manager = createJobManager({
    db,
    spawnProcess: () => { child = fakeChild(); return child; },
  });

  manager.start("fetch");
  child.stderr.emit("data", "Error: attempt to write a readonly database\n    at DatabaseSync.prepare (node:sqlite)\n");
  child.emit("close", 1);
  assert.equal(manager.current().status, "failed");
  assert.match(manager.current().error, /只读/);

  manager.start("fetch");
  child.stderr.emit("data", "Error: Session unavailable: interactive-required\n");
  child.emit("close", 1);
  assert.equal(manager.current().status, "failed");
  assert.match(manager.current().error, /会话已失效/);
  db.close();
});

test("POST /api/jobs returns 503 DB_READONLY with an actionable message when SQLite rejects writes as readonly", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (/INSERT INTO webui_jobs/i.test(sql)) {
      return {
        run() {
          const err = new Error("attempt to write a readonly database");
          err.code = "ERR_SQLITE_ERROR";
          err.errcode = 8;
          throw err;
        },
      };
    }
    return originalPrepare(sql);
  };

  const distDir = mkdtempSync(join(tmpdir(), "zymail-webui-jobs-ro-"));
  writeFileSync(join(distDir, "index.html"), "<!doctype html><title>ZyMail</title>");
  const app = await buildWebuiServer({ distDir, db, backgroundSync: false });
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(distDir, { recursive: true, force: true });
  });

  const res = await app.inject({
    method: "POST",
    url: "/api/jobs",
    headers: { "x-zymail-ui": "1", "content-type": "application/json" },
    payload: { type: "fetch" },
  });
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, "DB_READONLY");
  assert.match(res.json().message, /只读/);
});
