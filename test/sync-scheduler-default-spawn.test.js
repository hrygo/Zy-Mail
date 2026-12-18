import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

// 回归覆盖：createSyncScheduler 的默认通讯簿实现必须惰性求值。
//
// 早期写法把 `runContactsSync=spawnContactsSync()` 直接放进默认参数，
// 构造调度器时就会拉起一次 CLI 子进程（服务启动后几秒内整库重拉
// 全部联系人），而真正到期时 `runContactsSync()` 又会因为拿到的是
// Promise 而抛错，于是周期同步永远不生效，只剩每 30 分钟一条告警。
//
// 假的 child_process.spawn 必须在动态 import 之前注册（namedExports 形式）。
// 真实模块的其余导出要原样带过去：mock 会整体替换该内建模块，漏掉
// execFileSync 之类的命名导出会让同进程内其它模块的静态 import 直接报错。
const spawnCalls = [];
const children = [];
const realChildProcess = await import("node:child_process");

mock.module("node:child_process", {
  namedExports: {
    ...realChildProcess,
    spawn: (...args) => {
      const handlers = new Map();
      const child = {
        stdout: { on() {} },
        stderr: { on() {} },
        on(event, handler) {
          handlers.set(event, handler);
          return child;
        },
        once(event, handler) {
          handlers.set(event, handler);
          return child;
        },
        unref() {},
        emit(event, ...rest) {
          handlers.get(event)?.(...rest);
        },
      };
      spawnCalls.push(args);
      children.push(child);
      return child;
    },
  },
});

const { createSyncScheduler, spawnContactsSync } = await import("../src/webui/services/sync-scheduler.js");

const START = Date.parse("2026-09-18T00:00:00Z");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness({ lastSyncMs = null } = {}) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const clockRef = { value: START };
  const timers = [];
  const logs = [];
  const scheduler = createSyncScheduler({
    db,
    jobManager: { current: () => null, start() {} },
    maintainSession: async () => ({ ok: true, status: "alive", attemptedAt: new Date(clockRef.value).toISOString() }),
    contactsLastSyncMs: () => lastSyncMs,
    clock: () => clockRef.value,
    setTimer: (fn) => {
      timers.push(fn);
      return { unref() {} };
    },
    clearTimer: () => {},
    logger: { log: (message) => logs.push(String(message)), warn: (message) => logs.push(String(message)) },
    // 收件/发件同步的节奏由别的用例覆盖；这里放到无穷远，避免抢占 tick。
    inboxIntervalMs: Infinity,
    sentIntervalMs: Infinity,
    random: () => 0.5,
  });
  return { db, scheduler, clockRef, timers, logs };
}

test("构造调度器不会立刻拉起通讯簿子进程", () => {
  const before = spawnCalls.length;
  const h = harness();
  assert.equal(spawnCalls.length, before, "构造阶段不得 spawn 通讯簿子进程");
  h.scheduler.start();
  assert.equal(spawnCalls.length, before, "start() 只排定时器，初始延迟未到不得 spawn");
  h.scheduler.stop();
  h.db.close();
});

test("通讯簿同步在驻留 Node 路径失效时回退到 PATH", async () => {
  const before = spawnCalls.length;
  const run = spawnContactsSync({
    processExecPath: "/opt/homebrew/Cellar/node/26.8.2/bin/node",
    nodePathExists: () => false,
  });
  assert.equal(spawnCalls.length, before + 1);
  assert.equal(spawnCalls.at(-1)[0], "node");
  children.at(-1).emit("close", 0);
  await run;
  spawnCalls.length = 0;
  children.length = 0;
});

test("初始延迟到期后，默认实现真的拉起 sync-contacts 并写回一行日志", async () => {
  const h = harness();
  h.scheduler.start();
  // 启动即到期的收件、发件同步先各占一个 tick，之后只剩通讯簿到期。
  await h.scheduler.tickNow();
  await flush();
  await h.scheduler.tickNow();
  await flush();
  assert.equal(spawnCalls.length, 0, "初始延迟内不得 spawn");
  assert.equal(h.logs.length, 0, "初始延迟内不应产生通讯簿日志");

  h.clockRef.value += 30 * 60 * 1000;
  await h.scheduler.tickNow();
  await flush();
  assert.equal(spawnCalls.length, 1, "启动 30 分钟后应拉起一次 sync-contacts");
  const argv = spawnCalls[0][1];
  assert.equal(argv.at(-1), "sync-contacts", "默认实现调用的是 sync-contacts 子命令");

  // 子进程正常退出后，必须留下一条有界的成功日志（而不是把异常吞成告警）。
  children.at(-1).emit("close", 0);
  await flush();
  await flush();
  assert.ok(h.logs.some((line) => line.includes("[webui-contacts] contacts synced")), `缺少成功日志: ${JSON.stringify(h.logs)}`);

  // 之后的 6 小时周期照常：未到期不重复拉起，到期再拉一次。
  h.clockRef.value += 5 * 60 * 60 * 1000;
  await h.scheduler.tickNow();
  await flush();
  assert.equal(spawnCalls.length, 1, "周期未到不得重复同步");
  h.clockRef.value += 60 * 60 * 1000;
  await h.scheduler.tickNow();
  await flush();
  assert.equal(spawnCalls.length, 2, "距上次成功 6 小时后再次同步");
  h.scheduler.stop();
  h.db.close();
});
