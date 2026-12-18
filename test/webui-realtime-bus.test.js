import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const isolatedHome = mkdtempSync(join(tmpdir(), "zymail-rtbus-home-"));
const originalEnv = {
  HOME: process.env.HOME,
  ZYMAIL_HOME: process.env.ZYMAIL_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};
process.env.HOME = isolatedHome;
process.env.ZYMAIL_HOME = isolatedHome;
process.env.XDG_DATA_HOME = isolatedHome;

const { createDatabase } = await import("../src/db/driver.js");
const { bumpWebuiDataVersion, initSchema } = await import("../src/db/index.js");
const { syncMailbox } = await import("../src/services/mailbox-sync.js");
const { createRealtimeBus } = await import("../src/webui/realtime-bus.js");

test.after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(isolatedHome, { recursive: true, force: true });
});

function createFakeClient() {
  const writes = [];
  const raw = new EventEmitter();
  raw.destroyed = false;
  raw.writableEnded = false;
  raw.writeHead = () => {};
  raw.flushHeaders = () => {};
  raw.write = (chunk) => {
    writes.push(String(chunk));
    return true;
  };
  raw.end = () => {
    raw.writableEnded = true;
  };
  const request = { raw: new EventEmitter() };
  const reply = {
    raw,
    hijack: () => {},
    code: () => ({ send: () => {} }),
  };
  return { request, reply, writes };
}

function parseEvents(writes, type = "change") {
  return writes
    .filter((frame) => frame.startsWith(`event: ${type}\n`))
    .map((frame) => {
      const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
      return dataLine ? JSON.parse(dataLine.slice(5).trim()) : null;
    })
    .filter(Boolean);
}

function writeInOtherProcess(dbPath, script) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, dbPath], {
    encoding: "utf8",
    env: process.env,
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("timed out waiting for condition");
}

async function waitForChangeEvents(client, expectedCount, timeoutMs = 2000) {
  await waitFor(() => parseEvents(client.writes).length >= expectedCount, timeoutMs);
  return parseEvents(client.writes);
}

function setupBusEnv(t, { pollIntervalMs = 20, disableDataVersion = false, onBusinessQuery } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-rtbus-"));
  const dbPath = join(dir, "mailbox.db");
  const readerDb = createDatabase(dbPath);
  readerDb.pragma("journal_mode = WAL");
  initSchema(readerDb);
  const writerDb = createDatabase(dbPath);

  let businessQueryCount = 0;
  let businessPrepareCount = 0;
  let tokenProbeCount = 0;
  const instrumentedDb = {
    ...readerDb,
    prepare(sql) {
      if (disableDataVersion && /pragma_data_version/i.test(sql)) {
        throw new Error("simulated pragma_data_version failure");
      }
      const stmt = readerDb.prepare(sql);
      const isTokenProbe = /pragma_data_version|total_changes/i.test(sql);
      const isBusinessTable = /FROM\s+(?:webui_meta|mail_drafts|mail_approval_requests|action_items|webui_sync_state|agent_query_generation)/i.test(sql);
      if (isBusinessTable) businessPrepareCount += 1;
      if (!isTokenProbe && !isBusinessTable) return stmt;
      return new Proxy(stmt, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...args) => {
            if (isTokenProbe) tokenProbeCount += 1;
            if (isBusinessTable) {
              businessQueryCount += 1;
              onBusinessQuery?.(sql);
            }
            return value.apply(target, args);
          };
        },
      });
    },
  };

  const bus = createRealtimeBus({ db: instrumentedDb, pollIntervalMs, heartbeatMs: 60_000 });
  const client = createFakeClient();
  assert.equal(bus.subscribe(client.request, client.reply), true);
  assert.ok(client.writes.some((frame) => frame.startsWith("event: ready\n")));

  t.after(() => {
    bus.close();
    writerDb.close();
    readerDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    bus,
    client,
    dbPath,
    readerDb,
    writerDb,
    getBusinessQueryCount: () => businessQueryCount,
    getBusinessPrepareCount: () => businessPrepareCount,
    getTokenProbeCount: () => tokenProbeCount,
  };
}

test("createRealtimeBus skips idle scans and reuses business statements across external change types", async (t) => {
  const { client, writerDb, getBusinessQueryCount, getBusinessPrepareCount, getTokenProbeCount } =
    setupBusEnv(t, { pollIntervalMs: 20 });

  const queriesAfterSubscribe = getBusinessQueryCount();
  const preparesAfterSubscribe = getBusinessPrepareCount();
  assert.equal(preparesAfterSubscribe, 6);
  const probesAfterSubscribe = getTokenProbeCount();
  await waitFor(() => getTokenProbeCount() >= probesAfterSubscribe + 3);
  assert.equal(getBusinessQueryCount(), queriesAfterSubscribe, "idle ticks should short-circuit without scanning business tables");
  assert.equal(parseEvents(client.writes).length, 0);

  // 1) webui_meta -> data_version
  bumpWebuiDataVersion(writerDb);
  let events = await waitForChangeEvents(client, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "data_version");
  assert.equal(events[0].refreshMailbox, undefined);

  // 2) mail_drafts -> draft_changed
  writerDb.prepare(
    "INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("draft-rt-1", 1, "draft", "2026-12-01T01:00:00Z", "2026-12-01T01:00:00Z");
  events = await waitForChangeEvents(client, 2);
  assert.equal(events.length, 2);
  assert.equal(events[1].type, "draft_changed");
  assert.equal(events[1].refreshMailbox, undefined);

  // 3) mail_approval_requests -> draft_changed (keep mail_drafts COUNT/updated_at unchanged so only approval requests stamp changes)
  writerDb.prepare(`
    INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, subject, html_body, mode, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("rev-rt-1", "draft-rt-1", 1, "sha256:rt-1", "Subject", "<p>Body</p>", "new", "agent", "2026-12-01T01:01:00Z");
  writerDb.prepare(
    "UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?",
  ).run("rev-rt-1", "draft-rt-1");
  writerDb.prepare(`
    INSERT INTO mail_approval_requests (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run("req-rt-1", "draft-rt-1", "rev-rt-1", "sha256:rt-1", "fp-1", "agent", "mcp_send", "pending", "2026-12-01T01:01:00Z", "2026-12-02T01:01:00Z");
  events = await waitForChangeEvents(client, 3);
  assert.equal(events.length, 3);
  assert.equal(events[2].type, "draft_changed");

  // 4) action_items -> data_version. Wait for the email event separately.
  writerDb.prepare(
    "INSERT INTO emails (id, message_id, subject) VALUES (?, ?, ?)",
  ).run(1, "<rt-1@test>", "Realtime action email");
  events = await waitForChangeEvents(client, 4);
  assert.equal(events[3].type, "data_version");
  writerDb.prepare(
    "INSERT INTO action_items (email_id, description, status, version) VALUES (?, ?, ?, ?)",
  ).run(1, "Verify realtime bus action detection", "pending", 1);
  events = await waitForChangeEvents(client, 5);
  assert.equal(events.length, 5);
  assert.equal(events[4].type, "data_version");
  assert.equal(events[4].dataVersion, events[0].dataVersion);
  assert.equal(events[4].refreshMailbox, true);

  // 5) webui_sync_state -> sync_status
  writerDb.prepare(
    "INSERT INTO webui_sync_state (kind, last_inserted_count, updated_at) VALUES (?, ?, ?)",
  ).run("inbound", 3, "2026-12-01T02:00:00Z");
  events = await waitForChangeEvents(client, 6);
  assert.equal(events.length, 6);
  assert.equal(events[5].type, "sync_status");
  assert.equal(events[5].refreshMailbox, undefined);
  assert.equal(getBusinessPrepareCount(), preparesAfterSubscribe, "changes must reuse the snapshot statements");
});

test("createRealtimeBus observes a raw email insert and a normal capture in another process", async (t) => {
  const { client, dbPath, getTokenProbeCount } = setupBusEnv(t);
  let before = getTokenProbeCount();
  writeInOtherProcess(dbPath, `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("INSERT INTO emails (message_id, subject) VALUES ('<external@test>', 'External fixture')");
    db.close();
  `);
  await waitFor(() => getTokenProbeCount() > before);
  let events = parseEvents(client.writes);
  assert.equal(events.length, 1);
  assert.deepEqual(
    { type: events[0].type, dataVersion: events[0].dataVersion, refreshMailbox: events[0].refreshMailbox },
    { type: "data_version", dataVersion: 0, refreshMailbox: true },
  );

  before = getTokenProbeCount();
  writeInOtherProcess(dbPath, `
    import { buildEmailRecord, closeDb, getDb } from ${JSON.stringify(new URL("../src/db/index.js", import.meta.url).href)};
    import { persistEmailAndSenderExactlyOnce } from ${JSON.stringify(new URL("../src/services/mail-capture-store.js", import.meta.url).href)};
    const db = getDb(process.argv[1]);
    const messageId = "<captured@test>";
    const record = buildEmailRecord({
      messageId, subject: "Captured sent fixture", from: "sender@example.invalid",
      to: ["reader@example.invalid"], date: "2026-12-01T01:01:00Z", textBody: "Fixture",
    }, { message_id: messageId, source: "sent", direction: "outbound", isRead: 1 });
    const result = persistEmailAndSenderExactlyOnce(db, { record, messageId, direction: "outbound", level: "P2" });
    if (!result.inserted) throw new Error("capture did not persist the fixture");
    closeDb();
  `);
  await waitFor(() => getTokenProbeCount() > before);
  events = parseEvents(client.writes);
  assert.equal(events.length, 2);
  assert.deepEqual(
    { type: events[1].type, dataVersion: events[1].dataVersion, refreshMailbox: events[1].refreshMailbox },
    { type: "data_version", dataVersion: 0, refreshMailbox: true },
  );
});

test("createRealtimeBus reports supported read and triage changes from another process", async (t) => {
  const { client, dbPath, writerDb } = setupBusEnv(t);
  writerDb.exec("INSERT INTO emails (id, message_id, subject, is_read) VALUES (89, '<read-triage@test>', 'Fixture', 0)");
  const [created] = await waitForChangeEvents(client, 1);
  const generation = () => writerDb.prepare("SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'").get().generation;
  const baselineGeneration = generation();
  const runChange = (change) => writeInOtherProcess(dbPath, `
    import { createDatabase } from ${JSON.stringify(new URL("../src/db/driver.js", import.meta.url).href)};
    import { setEmailReadState, setTriageState } from ${JSON.stringify(new URL("../src/webui/services/email-query.js", import.meta.url).href)};
    const db = createDatabase(process.argv[1]);
    try { ${change}; } finally { db.close(); }
  `);

  runChange("setEmailReadState(db, 89, 1)");
  const [, read] = await waitForChangeEvents(client, 2);
  assert.equal(read.type, "data_version");
  assert.equal(read.dataVersion, created.dataVersion + 1);
  assert.equal(writerDb.prepare("SELECT is_read FROM emails WHERE id = 89").get().is_read, 1);

  runChange("setTriageState(db, { emailId: 89, state: 'handled' })");
  const [, , triage] = await waitForChangeEvents(client, 3);
  assert.equal(triage.type, "data_version");
  assert.equal(triage.dataVersion, read.dataVersion + 1);
  assert.equal(writerDb.prepare("SELECT state FROM email_triage WHERE email_id = 89").get().state, "handled");
  assert.equal(generation(), baselineGeneration);
});

test("createRealtimeBus reports a later failure of an in-flight sync on another connection", async (t) => {
  const { client, writerDb, getTokenProbeCount } = setupBusEnv(t);
  const attemptedAt = "2026-12-01T03:00:00.000Z";
  let rejectScan;
  const scan = new Promise((_, reject) => { rejectScan = reject; });
  const failure = assert.rejects(syncMailbox({
    db: writerDb,
    kind: "outbound",
    session: { scanInboxPages: () => scan },
    initializeSession: false,
    now: () => new Date(attemptedAt),
  }), { message: "synthetic sync failure" });

  const [started] = await waitForChangeEvents(client, 1);
  assert.equal(started.type, "sync_status");
  const probesBeforeFailure = getTokenProbeCount();
  rejectScan(new Error("synthetic sync failure"));
  await failure;

  const state = writerDb.prepare("SELECT * FROM webui_sync_state WHERE kind = 'outbound'").get();
  assert.equal(state.updated_at, attemptedAt);
  assert.equal(state.last_inserted_count, 0);
  assert.equal(state.consecutive_failures, 1);
  await waitFor(() => getTokenProbeCount() > probesBeforeFailure);

  const events = parseEvents(client.writes);
  assert.deepEqual(events.map(({ type, dataVersion }) => [type, dataVersion]), [
    ["sync_status", 0],
    ["sync_status", 0],
  ]);
  assert.ok(!client.writes.join("").includes("synthetic sync failure"));
});

test("createRealtimeBus preserves an external mailbox refresh when notify or subscribe reads the snapshot first", (t) => {
  const { bus, client, writerDb } = setupBusEnv(t, { pollIntervalMs: 60_000 });
  writerDb.exec("INSERT INTO emails (message_id, subject) VALUES ('<before-notify@test>', 'Fixture')");
  bus.notify("sync_status");
  const [notification] = parseEvents(client.writes);
  assert.equal(notification.type, "sync_status");
  assert.equal(notification.refreshMailbox, true);

  writerDb.exec("INSERT INTO emails (message_id, subject) VALUES ('<before-subscribe@test>', 'Fixture')");
  const next = createFakeClient();
  assert.equal(bus.subscribe(next.request, next.reply), true);
  const [, external] = parseEvents(client.writes);
  assert.equal(external.type, "data_version");
  assert.equal(external.refreshMailbox, true);
  assert.equal(parseEvents(next.writes, "ready")[0].refreshMailbox, true);
});

test("createRealtimeBus prepares a new snapshot statement when a table returns", async (t) => {
  const { client, writerDb, getBusinessPrepareCount } = setupBusEnv(t);
  writerDb.exec("DROP TABLE webui_sync_state");
  let events = await waitForChangeEvents(client, 1);
  assert.equal(events[0].type, "sync_status");

  writerDb.exec(`
    CREATE TABLE webui_sync_state (kind TEXT PRIMARY KEY, last_inserted_count INTEGER, updated_at TEXT);
    INSERT INTO webui_sync_state VALUES ('inbound', 1, '2026-12-01T04:00:00Z');
  `);
  events = await waitForChangeEvents(client, 2);
  assert.equal(events[1].type, "sync_status");
  assert.equal(getBusinessPrepareCount(), 7, "only the restored table statement should be replaced");
});

test("createRealtimeBus retains version events without the mail generation table", async (t) => {
  const { client, writerDb } = setupBusEnv(t);
  writerDb.exec("DROP TABLE agent_query_generation");
  bumpWebuiDataVersion(writerDb);
  const [event] = await waitForChangeEvents(client, 1);
  assert.equal(event.type, "data_version");
  assert.equal(event.dataVersion, 1);
  assert.equal(event.refreshMailbox, undefined);
});

test("createRealtimeBus keeps local version-advancing changes as ordinary version echoes", (t) => {
  const { bus, client, readerDb } = setupBusEnv(t, { pollIntervalMs: 60_000 });
  readerDb.transaction(() => {
    readerDb.exec("INSERT INTO emails (message_id, subject) VALUES ('<local-version@test>', 'Fixture')");
    bumpWebuiDataVersion(readerDb);
  })();
  bus.notify("data_version");
  const [event] = parseEvents(client.writes);
  assert.equal(event.type, "data_version");
  assert.equal(event.dataVersion, 1);
  assert.equal(event.refreshMailbox, undefined);
});

test("createRealtimeBus keeps an external mailbox write when a local notification advances the version", (t) => {
  let commitDuringSnapshot = null;
  const { bus, client, readerDb, writerDb } = setupBusEnv(t, {
    pollIntervalMs: 60_000,
    onBusinessQuery(sql) {
      if (!sql.includes("FROM webui_meta")) return;
      const commit = commitDuringSnapshot;
      commitDuringSnapshot = null;
      commit?.();
    },
  });
  const insert = writerDb.prepare("INSERT INTO emails (message_id, subject) VALUES (?, 'Fixture')");
  insert.run("<external-before-notify@test>");
  bumpWebuiDataVersion(readerDb);
  bus.notify("data_version");

  bumpWebuiDataVersion(readerDb);
  commitDuringSnapshot = () => insert.run("<external-during-notify@test>");
  bus.notify("data_version");

  assert.deepEqual(parseEvents(client.writes).map(({ type, dataVersion, refreshMailbox }) => ({
    type, dataVersion, refreshMailbox,
  })), [
    { type: "data_version", dataVersion: 1, refreshMailbox: true },
    { type: "data_version", dataVersion: 2, refreshMailbox: true },
  ]);
});

test("createRealtimeBus notify() emits immediately and total_changes() detects same-connection writes", async (t) => {
  const { bus, client, readerDb, getBusinessQueryCount, getTokenProbeCount } = setupBusEnv(t, { pollIntervalMs: 20 });

  // Same-connection write + notify() updates snapshots and token immediately.
  readerDb.prepare(
    "INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("draft-local-1", 1, "draft", "2026-12-01T03:00:00Z", "2026-12-01T03:00:00Z");
  bus.notify("draft_changed");

  let events = parseEvents(client.writes);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "draft_changed");

  const queriesAfterNotify = getBusinessQueryCount();
  const probesAfterNotify = getTokenProbeCount();
  await waitFor(() => getTokenProbeCount() >= probesAfterNotify + 3);
  assert.equal(
    getBusinessQueryCount(),
    queriesAfterNotify,
    "subsequent idle ticks should not rescan business tables after notify()",
  );
  assert.equal(parseEvents(client.writes).length, 1, "should not re-broadcast after notify()");

  // Same-connection write WITHOUT notify() must still be detected via total_changes().
  readerDb.prepare(
    "INSERT INTO webui_sync_state (kind, last_inserted_count, updated_at) VALUES (?, ?, ?)",
  ).run("inbound", 4, "2026-12-01T03:30:00Z");
  events = await waitForChangeEvents(client, 2);
  assert.equal(events.length, 2);
  assert.equal(events[1].type, "sync_status");
});

test("createRealtimeBus subscribe() from a second client does not swallow external changes for existing clients", async (t) => {
  // Long poll interval ensures pollTimer does not fire before the second client subscribes.
  const { bus, client: clientA, writerDb } = setupBusEnv(t, { pollIntervalMs: 60_000 });

  bumpWebuiDataVersion(writerDb);
  const clientB = createFakeClient();
  assert.equal(bus.subscribe(clientB.request, clientB.reply), true);

  assert.ok(clientB.writes.some((frame) => frame.startsWith("event: ready\n")));
  assert.equal(parseEvents(clientB.writes).length, 0);

  const clientAEvents = parseEvents(clientA.writes);
  assert.equal(clientAEvents.length, 1);
  assert.equal(clientAEvents[0].type, "data_version");
});

test("createRealtimeBus falls back to snapshot comparison when pragma_data_version is unavailable", async (t) => {
  const { client, writerDb } = setupBusEnv(t, { pollIntervalMs: 20, disableDataVersion: true });

  writerDb.prepare(
    "INSERT INTO webui_sync_state (kind, last_inserted_count, updated_at) VALUES (?, ?, ?)",
  ).run("outbound", 2, "2026-12-01T04:00:00Z");
  const events = await waitForChangeEvents(client, 1);
  assert.equal(events[0].type, "sync_status");
});
