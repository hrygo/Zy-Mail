import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "../src/db/driver.js";
import { initSchema, getWebuiDataVersion, recordVerifiedSessionState } from "../src/db/index.js";
import { syncMailbox } from "../src/services/mailbox-sync.js";
import { ensureBackgroundSession } from "../src/auth/session-maintainer.js";
import {
  CONTACTS_HIERARCHY_BACKFILL_DELAY_MS,
  createSyncScheduler,
  readContactsLastSyncMs,
  readContactsNeedHierarchyBackfill,
} from "../src/webui/services/sync-scheduler.js";
import { resolveStoredAttachmentPath } from "../src/services/attachment-path.js";
function mail(){return{mid:"api-1",messageId:"<api-1@test>",subject:"Sync",from:"Sender <s@test>",fromAddr:"s@test",fromName:"Sender",to:["User <u@test>"],cc:[],date:"2026-08-12T09:00:00+08:00",htmlBody:"<p>Hello</p>",textBody:"Hello",attachments:[{id:"part-1",filename:"a.pdf",contentType:"application/pdf",contentLength:10}],flags:{read:false,attached:true},threadId:null,inReplyTo:null,references:null};}
function session(fail=false){let reads=0;return{async init(){},async getInboxFids(){return{fids:[1],folders:[]};},async scanInboxPages(_o,cb){await cb([{id:"api-1",hmid:"<api-1@test>",receivedDate:"2026-08-12 09:00:00"}],1);},async readMessage(){if(fail&&reads++===0)throw new Error("temporary");reads++;return mail();},get reads(){return reads;}};}
test("background capture is idempotent and never marks remote mail read",async()=>{const db=createDatabase(":memory:");initSchema(db);const s=session();s.updateMessageInfos=()=>{throw new Error("forbidden");};const first=await syncMailbox({db,session:s,now:()=>new Date("2026-08-12T02:00:00Z")});assert.equal(first.inserted,1);assert.equal(first.remoteReadStateChanged,false);assert.equal(db.prepare("SELECT is_read FROM emails").get().is_read,0);assert.equal(getWebuiDataVersion(db),1);const second=await syncMailbox({db,session:s,now:()=>new Date("2026-08-12T02:01:00Z")});assert.equal(second.requested,0);assert.equal(db.prepare("SELECT count(*) c FROM emails").get().c,1);db.close();});
test("message failures queue and retry",async()=>{const db=createDatabase(":memory:");initSchema(db);const s=session(true);assert.equal((await syncMailbox({db,session:s,now:()=>new Date("2026-08-12T02:00:00Z")})).failed,1);assert.equal(db.prepare("SELECT attempts FROM webui_sync_failures").get().attempts,1);assert.equal((await syncMailbox({db,session:s,now:()=>new Date("2026-08-12T02:01:00Z")})).inserted,1);assert.equal(db.prepare("SELECT count(*) c FROM webui_sync_failures").get().c,0);db.close();});
test("queued failures retry outside the current scan window", async () => {
  // Given a durable retry whose remote message is absent from the current scan.
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO webui_sync_failures(kind,api_mid,attempts,last_error,last_seen_at) VALUES('inbound','api-old',1,'temporary','2026-08-01T00:00:00Z')").run();
  const reads = [];
  const s = {
    async init() {},
    async getInboxFids() { return { fids: [1], folders: [] }; },
    async scanInboxPages() {},
    async readMessage(mid) {
      reads.push(mid);
      return { ...mail(), mid, messageId: `<${mid}@test>` };
    },
  };

  // When background synchronization runs with no scan candidates.
  const result = await syncMailbox({ db, session: s, now: () => new Date("2026-08-12T02:00:00Z") });

  // Then the durable retry is read and cleared after successful capture.
  assert.equal(result.requested, 1);
  assert.deepEqual(reads, ["api-old"]);
  assert.equal(db.prepare("SELECT count(*) c FROM webui_sync_failures").get().c, 0);
  db.close();
});

test("background sync enriches partial existing rows without rereading complete rows", async () => {
  // Given one partial row matching the current remote summary.
  const db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO emails(message_id,api_mid,subject,date,source,direction,text_body) VALUES(?,?,?,?,?,'inbound','')")
    .run("<api-1@test>", "api-1", "Sync", "2026-08-12T09:00:00+08:00", "webui");
  const s = session();

  // When background synchronization evaluates the existing row.
  const first = await syncMailbox({ db, session: s, now: () => new Date("2026-08-12T02:00:00Z") });

  // Then it rereads and enriches the partial row, but the now-complete row deduplicates.
  assert.equal(first.requested, 1);
  assert.equal(first.enriched, 1);
  assert.equal(db.prepare("SELECT text_body FROM emails WHERE api_mid='api-1'").get().text_body, "Hello");
  const second = await syncMailbox({ db, session: s, now: () => new Date("2026-08-12T02:01:00Z") });
  assert.equal(second.requested, 0);
  db.close();
});
test("a transient health-check failure retries once and reuses the saved session", async () => {
  let attempts = 0;
  const result = await ensureBackgroundSession({
    load: () => ({ sid: "x", cookieString: "y" }),
    ping: async () => ++attempts === 1 ? { ok: false, reason: "request-error" } : { ok: true },
    wait: async () => {},
    refresh: async () => assert.fail("a transport failure must not launch a browser"),
  });
  assert.equal(result.status, "alive");
  assert.equal(attempts, 2);
});

test("persistent connection failure is reported after two probes without browser refresh", async () => {
  let attempts = 0;
  const result = await ensureBackgroundSession({
    load: () => ({ sid: "x", cookieString: "y" }),
    ping: async () => {
      attempts++;
      return { ok: false, reason: "request-error" };
    },
    wait: async () => {},
    refresh: async () => assert.fail("a transport failure must not launch a browser"),
  });
  assert.equal(result.status, "network-error");
  assert.equal(attempts, 2);
});
test("invalid server responses never launch browser refresh", async () => {
  // Given a persisted session whose health request receives invalid JSON from a gateway.
  let refreshes = 0;

  // When the background maintainer classifies the failed health check.
  const result = await ensureBackgroundSession({
    load: () => ({ sid: "x", cookieString: "y" }),
    ping: async () => ({ ok: false, reason: "invalid-response", status: 502, errorMessage: "not json" }),
    wait: async () => {},
    refresh: async () => { refreshes++; },
  });

  // Then it reports a network/server error without opening a browser.
  assert.equal(result.status, "network-error");
  assert.equal(refreshes, 0);
});

test("explicit Coremail authentication rejection refreshes once", async () => {
  // Given a persisted session rejected with Coremail's invalid-session code.
  let savedSession = { sid: "x", cookieString: "y" };
  let refreshes = 0;

  // When the background maintainer checks the session.
  const result = await ensureBackgroundSession({
    load: () => savedSession,
    ping: async (session) => session.sid === "fresh"
      ? { ok: true, reason: "ok" }
      : { ok: false, reason: "api-rejected", code: "FA_INVALID_SESSION" },
    refresh: async () => {
      refreshes++;
      savedSession = { sid: "fresh", cookieString: "fresh-cookie" };
      return savedSession;
    },
    lock: async (operation) => operation(),
  });

  // Then browser refresh runs exactly once and the fresh session validates.
  assert.equal(result.status, "refreshed");
  assert.equal(refreshes, 1);
});
test("scheduler serializes due inbox and sent jobs",async()=>{const db=createDatabase(":memory:");initSchema(db);const timers=[],starts=[];const scheduler=createSyncScheduler({db,jobManager:{current:()=>null,start:(...a)=>starts.push(a)},maintainSession:async()=>({ok:true,status:"alive",attemptedAt:"2026-08-12T02:00:00Z"}),clock:()=>Date.parse("2026-08-12T02:00:00Z"),random:()=>0.5,setTimer:(fn)=>{timers.push(fn);return{unref(){}};},clearTimer:()=>{}});scheduler.start();await timers.shift()();await scheduler.tickNow();assert.deepEqual(starts.map((x)=>x[0]),["fetch","fetchSent"]);scheduler.stop();db.close();});

test("scheduler records connection failure without overwriting a newer verified session", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const attemptedAt = "2026-08-12T02:00:00.000Z";
  const verifiedAt = "2026-08-12T02:00:01.000Z";
  let verifyDuringProbe = false;
  const starts = [];
  const scheduler = createSyncScheduler({
    db,
    // A failed session probe is reported, but the child sync job resolves its
    // own session and must still run for due mailboxes.
    jobManager: { current: () => null, start: (...args) => starts.push(args) },
    maintainSession: async () => {
      if (verifyDuringProbe) recordVerifiedSessionState(db, { attemptedAt: verifiedAt });
      return { ok: false, status: "network-error", attemptedAt, error: "fetch failed" };
    },
    clock: () => Date.parse(attemptedAt),
  });
  t.after(() => {
    scheduler.stop();
    db.close();
  });
  scheduler.start();
  const sessionRow = () => db.prepare("SELECT * FROM webui_sync_state WHERE kind = 'session'").get();

  await scheduler.tickNow();
  assert.equal(sessionRow().last_error, "network-error");
  assert.equal(sessionRow().consecutive_failures, 1);
  assert.deepEqual(starts.map((args) => args[0]), ["fetch"]);

  verifyDuringProbe = true;
  await scheduler.tickNow();
  assert.equal(sessionRow().last_success_at, verifiedAt);
  assert.equal(sessionRow().last_error, null);
  assert.equal(sessionRow().consecutive_failures, 0);
  assert.equal(sessionRow().next_run_at, "2026-08-12T02:01:00.000Z");
  recordVerifiedSessionState(db, { attemptedAt });
  assert.equal(sessionRow().last_success_at, verifiedAt);
  assert.equal(sessionRow().next_run_at, "2026-08-12T02:01:00.000Z");
});

test("scheduler records an unsuccessful probe started after the refreshed session was published", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const verifiedAt = "2026-08-12T02:00:01.000Z";
  const postRefreshProbeAt = "2026-08-12T02:00:02.000Z";
  let now = "2026-08-12T02:00:00.000Z";
  let saved = { sid: "expired", cookieString: "old-cookie" };
  const starts = [];
  const scheduler = createSyncScheduler({
    db,
    jobManager: { current: () => null, start: (...args) => starts.push(args) },
    clock: () => Date.parse(now),
    maintainSession: () => ensureBackgroundSession({
      load: () => saved,
      now: () => now,
      ping: async (session) => session.sid === "expired"
        ? { ok: false, reason: "api-rejected" }
        : { ok: false, reason: "request-error", status: 429 },
      lock: async (operation) => operation(),
      refresh: async () => {
        saved = { sid: "fresh", cookieString: "fresh-cookie", savedAt: verifiedAt };
        recordVerifiedSessionState(db, { attemptedAt: verifiedAt });
        now = postRefreshProbeAt;
        return saved;
      },
    }),
  });
  t.after(() => {
    scheduler.stop();
    db.close();
  });
  scheduler.start();
  await scheduler.tickNow();

  const readState = () => db.prepare("SELECT * FROM webui_sync_state WHERE kind = 'session'").get();
  assert.equal(readState().last_attempt_at, postRefreshProbeAt);
  assert.equal(readState().last_success_at, verifiedAt);
  assert.equal(readState().last_error, "network-error");
  assert.equal(readState().next_run_at, "2026-08-12T02:01:02.000Z");
  assert.deepEqual(starts.map((args) => args[0]), ["fetch"]);
  recordVerifiedSessionState(db, { attemptedAt: verifiedAt });
  assert.equal(readState().last_error, "network-error");
});

test("a replaced session cannot trigger a browser login from an old probe result", async () => {
  let saved = { sid: "expired", cookieString: "old-cookie" };
  const result = await ensureBackgroundSession({
    load: () => saved,
    ping: async () => {
      saved = { sid: "fresh", cookieString: "fresh-cookie" };
      return { ok: false, reason: "api-rejected" };
    },
    refresh: async () => assert.fail("a replaced session must not trigger browser refresh"),
  });

  assert.equal(result.status, "superseded");
});

test("background sync downloads attachment binaries so WebUI can serve them", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const dir = mkdtempSync(join(tmpdir(), "zymail-sync-att-"));
  try {
    const s = session();
    s.downloadAttachment = async () => ({ buffer: Buffer.from("pdf-bytes"), contentType: "application/pdf" });
    const result = await syncMailbox({ db, session: s, now: () => new Date("2026-08-12T02:00:00Z"), attachmentRoot: dir });
    assert.equal(result.attachmentsDownloaded, 1);
    const row = db.prepare("SELECT parsed_path FROM attachments WHERE email_id = (SELECT id FROM emails LIMIT 1)").get();
    assert.ok(row.parsed_path, "attachment binary must be persisted after capture");
    assert.ok(existsSync(resolveStoredAttachmentPath(row.parsed_path, { root: dir })), "file must exist on disk");
    const meta = db.prepare("SELECT size FROM attachments WHERE email_id = (SELECT id FROM emails LIMIT 1)").get();
    assert.equal(meta.size, 9, "row size must reflect the actual downloaded bytes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

// ── 通讯簿子任务（每 6 小时一次，服务启动后 30 分钟首次）────────────

const flushTasks = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 通讯簿子任务脚手架：固定时钟 + 假计时器 + 假子进程。
 * 收件/发件间隔默认放到一天之外，避免它们抢占 tick（三者共用同一个 tick，按 else-if 排序）。
 */
function contactsHarness({
  startMs = Date.parse("2026-09-18T00:00:00Z"),
  lastSyncMs = null,
  runResult = { ok: true, code: 0, tail: "[sync] Done!" },
  sessionRef = { ok: true },
  jobRef = { current: null },
  ...overrides
} = {}) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const clockRef = { value: startMs };
  const timers = [];
  const starts = [];
  const runs = [];
  const logs = [];
  const scheduler = createSyncScheduler({
    db,
    jobManager: { current: () => jobRef.current, start: (...args) => starts.push(args) },
    maintainSession: async () => ({
      ok: sessionRef.ok,
      status: sessionRef.ok ? "alive" : "network-error",
      attemptedAt: new Date(clockRef.value).toISOString(),
    }),
    contactsLastSyncMs: () => lastSyncMs,
    runContactsSync: async () => {
      runs.push(clockRef.value);
      return runResult;
    },
    clock: () => clockRef.value,
    setTimer: (fn) => {
      timers.push(fn);
      return { unref() {} };
    },
    clearTimer: () => {},
    logger: { log: (message) => logs.push(String(message)), warn: (message) => logs.push(String(message)) },
    // 收件/发件同步的节奏由别的用例覆盖；这里放到无穷远，settle 之后就不再抢占 tick。
    inboxIntervalMs: Infinity,
    sentIntervalMs: Infinity,
    random: () => 0.5,
    ...overrides,
  });
  return { db, scheduler, clockRef, timers, starts, runs, logs, sessionRef, jobRef };
}

/**
 * 启动调度器后，让收件/发件同步先占掉它们"启动即到期"的两个 tick；
 * 之后只剩通讯簿到期，便于单独验证它的节奏与门控。
 */
async function settleMailboxSyncs(h) {
  await h.scheduler.tickNow();
  await flushTasks();
  await h.scheduler.tickNow();
  await flushTasks();
  h.starts.length = 0;
}

test("readContactsLastSyncMs reads the stored UTC datetime as epoch milliseconds", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  try {
    assert.equal(readContactsLastSyncMs(db), null, "表不存在时按从未同步处理");
    db.exec("CREATE TABLE oab_contacts (email TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))");
    assert.equal(readContactsLastSyncMs(db), null, "空表按从未同步处理");
    db.prepare("INSERT INTO oab_contacts (email, updated_at) VALUES (?, ?)").run("a@test", "2026-06-16 11:39:20");
    assert.equal(readContactsLastSyncMs(db), Date.UTC(2026, 5, 16, 11, 39, 20));
  } finally {
    db.close();
  }
});

test("contacts subtask waits for the initial delay, then repeats every six hours", async () => {
  const h = contactsHarness();
  h.scheduler.start();
  await settleMailboxSyncs(h);

  h.clockRef.value += 29 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 0, "首次同步不应早于服务启动后 30 分钟");

  h.clockRef.value += 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "启动后 30 分钟触发首次同步");

  h.clockRef.value += 5 * 60 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "6 小时周期未到不应重复同步");

  h.clockRef.value += 60 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 2, "距上次成功 6 小时后再次同步");
  assert.ok(h.logs.some((line) => line.includes("contacts synced")), "每轮只留一行有界日志");
  h.scheduler.stop();
  h.db.close();
});

test("contacts subtask defers the first run when the address book was refreshed recently", async () => {
  const startMs = Date.parse("2026-09-18T00:00:00Z");
  const h = contactsHarness({ startMs, lastSyncMs: startMs - 60 * 60 * 1000 });
  h.scheduler.start();
  await settleMailboxSyncs(h);

  h.clockRef.value = startMs + 30 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 0, "服务重启不应把刚同步过的通讯簿重拉一遍");

  h.clockRef.value = startMs - 60 * 60 * 1000 + 6 * 60 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "距上次同步满 6 小时后照常执行");
  h.scheduler.stop();
  h.db.close();
});

test("contacts subtask never starts without a live session", async () => {
  const h = contactsHarness({ sessionRef: { ok: false } });
  h.scheduler.start();
  await settleMailboxSyncs(h);

  h.clockRef.value += 30 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 0, "会话不可用时不得启动可能拉起浏览器的子进程");

  h.clockRef.value += 6 * 60 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 0);

  h.sessionRef.ok = true;
  await settleMailboxSyncs(h);
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "会话恢复后，等邮件同步补跑完再按原到期时间补跑");
  h.scheduler.stop();
  h.db.close();
});

test("contacts subtask retries sooner after a failure", async () => {
  const h = contactsHarness({ runResult: { ok: false, code: 1, tail: "[sync] Error: session network-error" } });
  h.scheduler.start();
  await settleMailboxSyncs(h);

  h.clockRef.value += 30 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1);
  assert.ok(h.logs.some((line) => line.includes("contacts sync failed")));

  h.clockRef.value += 29 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "失败重试间隔未到");

  h.clockRef.value += 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 2, "失败后按较短间隔重试，而不是等满 6 小时");
  h.scheduler.stop();
  h.db.close();
});

test("contacts subtask never shares a tick with mailbox sync and skips while a job runs", async () => {
  const h = contactsHarness();
  h.scheduler.start();

  h.clockRef.value += 30 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.deepEqual(h.starts.map((args) => args[0]), ["fetch"], "收件同步优先占用本 tick");
  assert.equal(h.runs.length, 0, "通讯簿不在同一个 tick 里并发启动");

  await h.scheduler.tickNow();
  await flushTasks();
  assert.deepEqual(h.starts.map((args) => args[0]), ["fetch", "fetchSent"]);
  assert.equal(h.runs.length, 0);

  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "邮件同步不再到期时，通讯簿在下一个 tick 补跑");

  h.jobRef.current = { id: 3, type: "fetch", status: "running" };
  h.clockRef.value += 6 * 60 * 60 * 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "有邮件同步在跑时不并发拉取通讯簿");
  h.scheduler.stop();
  h.db.close();
});

test("contacts subtask respects the disable switch and stop()", async () => {
  const disabled = contactsHarness({ contactsEnabled: false });
  disabled.scheduler.start();
  disabled.clockRef.value += 24 * 60 * 60 * 1000;
  await disabled.scheduler.tickNow();
  await flushTasks();
  assert.equal(disabled.runs.length, 0);
  disabled.scheduler.stop();
  disabled.db.close();

  const stopped = contactsHarness();
  stopped.scheduler.start();
  stopped.scheduler.stop();
  stopped.clockRef.value += 30 * 60 * 1000;
  await stopped.scheduler.tickNow();
  await flushTasks();
  assert.equal(stopped.runs.length, 0, "stop() 之后不再发起同步");
  stopped.db.close();
});

test("scheduler stays stopped while the migration marker closes writes", async () => {
  // The activation step starts the server read-only. Ticking then would refresh
  // the remote session for a state it cannot persist and log a failure every
  // minute, so the scheduler has to stay down until writes are enabled and the
  // service restarts.
  const db = createDatabase(":memory:");
  initSchema(db);
  db.writesBlockedBy = "MIGRATION_MARKER_ACTIVATED_READONLY";
  const timers = [];
  const starts = [];
  const warnings = [];
  const scheduler = createSyncScheduler({
    db,
    jobManager: { current: () => null, start: (...args) => starts.push(args) },
    maintainSession: async () => ({ ok: true, status: "alive", attemptedAt: "2026-10-05T00:00:00Z" }),
    setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimer: () => {},
    logger: { warn: (...args) => warnings.push(args.join(" ")), log: () => {} },
  });

  scheduler.start();
  await scheduler.tickNow();
  const syncState = db.prepare("SELECT COUNT(*) AS total FROM webui_sync_state").get().total;
  scheduler.stop();
  db.close();

  assert.deepEqual(timers, [], "写入关闭时不得安排心跳");
  assert.deepEqual(starts, [], "写入关闭时不得发起同步任务");
  assert.equal(syncState, 0, "read-only 心跳不得写 webui_sync_state");
  assert.match(warnings.join("\n"), /writes are closed/);
});

test("readContactsNeedHierarchyBackfill detects legacy single-segment oab_contacts and triggers prompt backfill", async () => {
  const startMs = Date.parse("2026-11-19T10:00:00Z");
  const h = contactsHarness({
    startMs,
    lastSyncMs: startMs - 60 * 60 * 1000,
    contactsNeedsHierarchyBackfill: readContactsNeedHierarchyBackfill,
  });
  h.db.exec("CREATE TABLE oab_contacts (email TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', dept TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))");
  assert.equal(readContactsNeedHierarchyBackfill(h.db), false, "空表无需按旧格式回填");

  h.db.prepare("INSERT INTO oab_contacts (email, name, dept) VALUES (?, ?, ?)").run("a@test", "甲", "平台组");
  assert.equal(readContactsNeedHierarchyBackfill(h.db), true, "有 dept 但全不含斜杠的旧格式应触发短延迟回填");

  h.scheduler.start();
  await settleMailboxSyncs(h);

  h.clockRef.value = startMs + CONTACTS_HIERARCHY_BACKFILL_DELAY_MS - 1000;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 0);

  h.clockRef.value = startMs + CONTACTS_HIERARCHY_BACKFILL_DELAY_MS;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1, "即使近期刚同步过旧格式，也应在 2 分钟窗口触发完整路径回填");

  // 完成后恢复 6 小时正常周期，不会因扁平部门每 2 分钟循环触发
  h.clockRef.value += CONTACTS_HIERARCHY_BACKFILL_DELAY_MS;
  await h.scheduler.tickNow();
  await flushTasks();
  assert.equal(h.runs.length, 1);

  h.scheduler.stop();
  h.db.prepare("UPDATE oab_contacts SET dept = ? WHERE email = ?").run("总部/研发中心/平台组", "a@test");
  assert.equal(readContactsNeedHierarchyBackfill(h.db), false, "包含斜杠路径后不再标记为需要回填");
  h.db.close();
});

test("ensureBackgroundSession retries multiple times on wakeRecovery and persists rolling cookies", async () => {
  const delays = [];
  let attempts = 0;
  let saved = { sid: "sid-1", cookieString: "Coremail.sid=sid-1; Coremail=old", savedAt: "2026-12-31T00:00:00.000Z" };
  let persisted = null;

  const result = await ensureBackgroundSession({
    load: () => saved,
    persist: (record) => {
      persisted = record;
      saved = { ...record, savedAt: "2026-12-31T00:00:05.000Z" };
    },
    wait: async (ms) => { delays.push(ms); },
    wakeRecovery: true,
    ping: async (_session, options) => {
      attempts++;
      if (attempts < 4) return { ok: false, reason: "request-error", errorMessage: "offline" };
      options?.onCookiesUpdated?.({
        sid: "sid-2",
        cookieString: "Coremail.sid=sid-2; Coremail=new",
      });
      return { ok: true, reason: "ok", code: "S_OK", status: 200 };
    },
    refresh: async () => assert.fail("must not refresh when wake retry succeeds"),
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "alive");
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [1500, 3000, 5000]);
  assert.equal(persisted?.sid, "sid-2");
  assert.equal(persisted?.cookieString, "Coremail.sid=sid-2; Coremail=new");
});

test("scheduler detects OS sleep clock jump and wakeForRecovery cancels interactive backoff", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  let now = Date.parse("2026-12-31T02:00:00.000Z");
  const wakeFlags = [];
  const timers = [];
  const delays = [];
  const starts = [];
  let sessionResult = { ok: false, status: "interactive-required", attemptedAt: new Date(now).toISOString(), error: "409" };

  const scheduler = createSyncScheduler({
    db,
    jobManager: { current: () => null, start: (...args) => starts.push(args) },
    maintainSession: async ({ wakeRecovery = false } = {}) => {
      wakeFlags.push(wakeRecovery);
      return sessionResult;
    },
    clock: () => now,
    setTimer: (fn, delay) => {
      timers.push(fn);
      delays.push(delay);
      return { unref() {} };
    },
    clearTimer: () => {},
  });

  try {
    scheduler.start();
    // Simulate a 2-hour sleep jump before the 1s timer fires.
    now += 2 * 60 * 60 * 1000;
    await timers.shift()();
    assert.deepEqual(wakeFlags, [true]);
    assert.equal(delays.at(-1), 5 * 60 * 1000);

    // Focus/reopen wake cancels the 5-minute backoff and recovers immediately.
    sessionResult = { ok: true, status: "refreshed", attemptedAt: new Date(now + 1000).toISOString() };
    scheduler.wakeForRecovery();
    assert.equal(delays.at(-1), 0);
    await timers.shift()();
    assert.deepEqual(wakeFlags, [true, true]);
    assert.deepEqual(starts.map((args) => args[0]), ["fetch"]);
  } finally {
    await scheduler.stop();
    db.close();
  }
});
