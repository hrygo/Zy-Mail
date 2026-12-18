import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema, SEARCH_INDEX_VERSION } from "../src/db/index.js";
import { buildWebuiServer } from "../src/webui/server.js";
import { createSearchIndexScheduler } from "../src/webui/services/search-index-scheduler.js";

function fakeChild() {
  const child = new EventEmitter();
  child.unref = () => {};
  child.kill = () => { child.emit("close", 0, "SIGTERM"); };
  return child;
}

test("WebUI search-index scheduler rebuilds only when the database is idle", async () => {
  const timers = [];
  const spawned = [];
  const children = [];
  let status = { status: "missing", ready: false };
  let idle = true;
  const scheduler = createSearchIndexScheduler({
    dbPath: "/tmp/zymail-test-mail.db",
    getStatus: () => status,
    isIdle: () => idle,
    initialDelayMs: 0,
    retryDelayMs: 1000,
    setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimer: () => {},
    spawnProcess: (...args) => {
      spawned.push(args);
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });

  scheduler.start();
  await timers.shift()();
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0][1].slice(-3), ["rebuild", "--background", "--json"]);

  children[0].emit("close", 0, null);
  status = { status: "disabled", ready: false };
  idle = false;
  await timers.shift()();
  assert.equal(spawned.length, 1);
  scheduler.stop();
});

test("WebUI search-index scheduler rebuilds a stale index version", async () => {
  const timers = [];
  const spawned = [];
  const staleVersion = SEARCH_INDEX_VERSION === "1" ? "legacy" : "1";
  const scheduler = createSearchIndexScheduler({
    dbPath: "/tmp/zymail-test-mail.db",
    getStatus: () => ({
      status: "ready",
      ready: false,
      version: staleVersion,
      support: { supported: true },
    }),
    isIdle: () => true,
    initialDelayMs: 0,
    retryDelayMs: 1000,
    setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimer: () => {},
    spawnProcess: (...args) => {
      spawned.push(args);
      return fakeChild();
    },
  });

  scheduler.start();
  await timers.shift()();
  assert.equal(spawned.length, 1);
  scheduler.stop();
});

test("WebUI search-index scheduler falls back when the resident Node executable was removed", async () => {
  const timers = [];
  const spawned = [];
  const scheduler = createSearchIndexScheduler({
    dbPath: "/tmp/zymail-test-mail.db",
    getStatus: () => ({ status: "missing", ready: false }),
    isIdle: () => true,
    processExecPath: "/opt/homebrew/Cellar/node/26.8.2/bin/node",
    nodePathExists: () => false,
    initialDelayMs: 0,
    setTimer: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimer: () => {},
    spawnProcess: (...args) => {
      spawned.push(args);
      return fakeChild();
    },
  });

  scheduler.start();
  await timers.shift()();
  assert.equal(spawned[0][0], "node");
  scheduler.stop();
});

test("WebUI owns the search-index scheduler lifecycle", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  let starts = 0;
  let stops = 0;
  const app = await buildWebuiServer({
    db,
    backgroundSync: true,
    schedulerFactory: () => ({ start() {}, stop() {} }),
    searchIndexSchedulerFactory: () => ({
      start() { starts += 1; },
      stop() { stops += 1; },
    }),
  });
  try {
    assert.equal(starts, 1);
  } finally {
    await app.close();
    db.close();
  }
  assert.equal(stops, 1);
});
