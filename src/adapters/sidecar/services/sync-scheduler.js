import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBackgroundSession } from "../../../auth/session-maintainer.js";
import { serializeRuntimeHandshake } from "../../../auth/runtime-handshake.js";
import { sanitizeJobText } from "../routes/jobs.js";
import { resolveNodeExecutable } from "./node-runtime.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const CONTACTS_LOG_TAIL_CHARS = 240;
export const CONTACTS_HIERARCHY_BACKFILL_DELAY_MS = 2 * 60 * 1000;
const AUTH_BLOCKED_SESSION_STATUSES = new Set(["interactive-required", "refresh-failed", "refresh-invalid"]);

/**
 * 本地通讯簿最后一次成功写入的时间（epoch 毫秒）。
 *
 * `datetime('now')` 写入的是 UTC，SQLite 的 `strftime('%s', ...)` 会在库内按同一
 * 时区基准换算成秒，避免 JS 把 "YYYY-MM-DD HH:MM:SS" 当本地时间解析产生时区偏差。
 * oab_contacts 尚未建立（旧库/未同步过）时返回 null，调用方按"从未同步"处理。
 */
export function readContactsLastSyncMs(db) {
  try {
    const row = db.prepare("SELECT CAST(strftime('%s', MAX(updated_at)) AS INTEGER) AS seconds FROM oab_contacts").get();
    const seconds = Number(row?.seconds);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * 检测本地通讯簿是否仍停留在仅存末级部门名的旧格式（dept 非空但全都不含 `/`）。
 * 用于升级后在首次启动短延迟内自动回填完整组织路径，无需等待 6 小时周期。
 */
export function readContactsNeedHierarchyBackfill(db) {
  try {
    const row = db.prepare(`
      SELECT
        SUM(CASE WHEN TRIM(COALESCE(dept, '')) != '' THEN 1 ELSE 0 END) AS with_dept,
        SUM(CASE WHEN INSTR(COALESCE(dept, ''), '/') > 0 THEN 1 ELSE 0 END) AS with_slash
      FROM oab_contacts
    `).get();
    const withDept = Number(row?.with_dept);
    const withSlash = Number(row?.with_slash);
    return Number.isFinite(withDept) && withDept > 0 && (!Number.isFinite(withSlash) || withSlash === 0);
  } catch {
    return false;
  }
}

/**
 * 默认的通讯簿同步实现：交给现成的 CLI（bin/zy-mail.js sync-contacts），
 * 子进程输出只在内存里保留尾部，用于回写一行有界日志。
 */
export function spawnContactsSync({ spawnProcess = spawn, repoRoot = REPO_ROOT, processExecPath = process.execPath, nodePathExists, signal } = {}) {
  return new Promise((resolveRun) => {
    let tail = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveRun(result);
    };

    let child;
    try {
      const nodeExecutable = resolveNodeExecutable({ processExecPath, nodePathExists });
      const handshakeLine = serializeRuntimeHandshake();
      child = spawnProcess(nodeExecutable, [resolve(repoRoot, "bin/zy-mail.js"), "sync-contacts"], {
        cwd: repoRoot,
        shell: false,
        windowsHide: true,
        signal,
        ...(handshakeLine ? { env: { ...process.env, ZYMAIL_STDIN_HANDSHAKE: "1" } } : {}),
      });
      if (handshakeLine) {
        try {
          child.stdin?.on?.("error", () => {});
          child.stdin?.end?.(`${handshakeLine}\n`);
        } catch { /* child fell back to the CLI session store */ }
      }
    } catch (error) {
      finish({ ok: false, tail: error instanceof Error ? error.message : String(error) });
      return;
    }

    const collect = (data) => {
      tail = (tail + String(data)).slice(-CONTACTS_LOG_TAIL_CHARS);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (error) => collect(error instanceof Error ? error.message : String(error)));
    child.on("close", (code) => finish({ ok: code === 0, code, tail }));
    child.unref?.();
  });
}

function jitter(ms, random) { return Math.max(1000, Math.round(ms * (0.9 + random() * 0.2))); }
function persistSessionObservation(db, { attemptedAt, ok, status }, nextRunAt) {
  // Login and mailbox sync also write verified evidence, possibly while this probe is in flight.
  return db.prepare(`
    INSERT INTO webui_sync_state (
      kind, last_attempt_at, last_success_at, next_run_at,
      consecutive_failures, last_error, last_inserted_count, updated_at
    ) VALUES ('session', ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(kind) DO UPDATE SET
      last_attempt_at = excluded.last_attempt_at,
      last_success_at = COALESCE(excluded.last_success_at, webui_sync_state.last_success_at),
      next_run_at = excluded.next_run_at,
      consecutive_failures = CASE
        WHEN excluded.consecutive_failures = 0 THEN 0
        ELSE webui_sync_state.consecutive_failures + 1
      END,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
    WHERE julianday(excluded.last_attempt_at) >= COALESCE(julianday(webui_sync_state.last_attempt_at), 0)
      AND (excluded.consecutive_failures = 0
        OR julianday(excluded.last_attempt_at) > COALESCE(julianday(webui_sync_state.last_success_at), 0))
  `).run(attemptedAt, ok ? attemptedAt : null, nextRunAt, ok ? 0 : 1, ok ? null : status, attemptedAt).changes > 0;
}

function persistSessionCheck(db, result, nextRunAt) {
  if (result.status !== "superseded" && persistSessionObservation(db, result, nextRunAt)) return;
  // The heartbeat schedule is independent of whether its observation is current.
  db.prepare(`
    INSERT INTO webui_sync_state (kind, next_run_at) VALUES ('session', ?)
    ON CONFLICT(kind) DO UPDATE SET next_run_at = excluded.next_run_at
  `).run(nextRunAt);
}
// 通讯簿默认实现必须惰性求值：参数写成函数本身，由 runContacts 在真正到期时调用。
// 早期写法 `runContactsSync=spawnContactsSync()` 会在构造调度器时就 spawn 一次
// （服务启动即整库重拉全部联系人），而到期时 `runContactsSync()` 拿到的是 Promise，
// 调用直接抛 TypeError，周期同步因此永远不生效、只剩每轮一条告警。
export function createSyncScheduler({db,jobManager,maintainSession=ensureBackgroundSession,heartbeatMs=60000,interactiveRequiredBackoffMs=5*60*1000,wakeJumpThresholdMs=30000,inboxIntervalMs=120000,sentIntervalMs=300000,contactsEnabled=true,contactsIntervalMs=6*60*60*1000,contactsInitialDelayMs=30*60*1000,contactsRetryDelayMs=30*60*1000,contactsLastSyncMs=readContactsLastSyncMs,contactsNeedsHierarchyBackfill=readContactsNeedHierarchyBackfill,runContactsSync=spawnContactsSync,random=Math.random,clock=()=>Date.now(),setTimer=setTimeout,clearTimer=clearTimeout,logger=console}={}){
  if (!db || !jobManager) throw new Error("sync scheduler requires db and jobManager");
  let stopped = true;
  let timer = null;
  let inboxDue = 0;
  let sentDue = 0;
  let contactsDue = Infinity;
  let activeTick;
  let contactsRun;
  let lifecycle;
  let wakePending = false;
  let pendingWakeRecovery = false;
  let scheduledAtMs = null;
  let scheduledDelayMs = 0;
  // Migration激活把数据库开成只读；此时心跳没有可写的落点，定时同步既刷新不了
  // 会话状态也无法入库。保持停机而不是每轮刷一条失败日志，等 enable-writes 后
  // 由服务重启重新调度。
  const writesBlocked=Boolean(db?.writesBlockedBy);
  const schedule=(delay=heartbeatMs)=>{if(stopped)return;if(timer)clearTimer(timer);scheduledAtMs=clock();scheduledDelayMs=delay;timer=setTimer(tick,delay);timer?.unref?.();};
  /** 通讯簿首次到期时间：若仍为旧版单段 dept 则在短延迟内自动回填；否则按服务启动 + 初始延迟，近期已同步过则顺延到"上次同步 + 间隔"。 */
  const computeContactsDue=(fromMs)=>{if(!contactsEnabled)return Infinity;if(contactsNeedsHierarchyBackfill(db))return fromMs+Math.min(contactsInitialDelayMs,CONTACTS_HIERARCHY_BACKFILL_DELAY_MS);const base=fromMs+contactsInitialDelayMs;const last=contactsLastSyncMs(db);return Number.isFinite(last)&&last+contactsIntervalMs>base?last+contactsIntervalMs:base;};
  function runContacts(signal) {
    const startedAt = clock();
    contactsRun = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return runContactsSync({ signal });
    }).then(result => {
      if (signal.aborted) return;
      const ok = result?.ok !== false;
      const lastLine = String(sanitizeJobText(result?.tail || "")).trim().split("\n").filter(Boolean).pop();
      logger.log?.(`[webui-contacts] ${ok ? "contacts synced" : "contacts sync failed"} in ${clock() - startedAt}ms${result?.code !== undefined ? ` (exit ${result.code})` : ""}${lastLine ? ` :: ${lastLine.slice(0, 200)}` : ""}`);
      contactsDue = clock() + (ok ? contactsIntervalMs : contactsRetryDelayMs);
    }).catch(error => {
      if (signal.aborted) return;
      logger.warn?.("[webui-contacts] contacts sync failed:", error instanceof Error ? error.message : String(error));
      contactsDue = clock() + contactsRetryDelayMs;
    }).finally(() => { contactsRun = undefined; });
  }

  async function runTick(signal) {
    let nextHeartbeatMs = heartbeatMs;
    const tickStartedMs = clock();
    const wakeJump = scheduledAtMs !== null
      && Number.isFinite(wakeJumpThresholdMs)
      && wakeJumpThresholdMs > 0
      && tickStartedMs - (scheduledAtMs + scheduledDelayMs) >= wakeJumpThresholdMs;
    const wakeRecovery = pendingWakeRecovery || wakeJump;
    pendingWakeRecovery = false;
    try {
      const session = await maintainSession({
        signal,
        ...(wakeRecovery ? { wakeRecovery: true } : {}),
      });
      if (signal.aborted) return nextHeartbeatMs;
      const nowMs = clock();
      if (session.status === "refreshed" || session.status === "initial-refresh") {
        inboxDue = Math.min(inboxDue, nowMs);
        sentDue = Math.min(sentDue, nowMs);
      }
      const authBlocked = AUTH_BLOCKED_SESSION_STATUSES.has(session.status);
      // An interactive-required or refresh-failed hand-off cannot succeed on a
      // one-minute heartbeat; back off so the status stays honest without
      // hammering the AuthBroker or flooding sync history with auth errors.
      // A fresh login clears the row through recordVerifiedSessionState and
      // wakes the scheduler immediately via notifySessionUpdated().
      nextHeartbeatMs = authBlocked ? interactiveRequiredBackoffMs : heartbeatMs;
      persistSessionCheck(db, session, new Date(nowMs + nextHeartbeatMs).toISOString());
      // When the session requires re-login (or refresh definitively failed),
      // pause scheduled mail sync so background fetch/fetchSent jobs do not
      // flood the sync history with auth errors. Transient probe errors
      // (e.g. network-error) still allow due sync to run.
      if (authBlocked) return nextHeartbeatMs;
      if (jobManager.current()?.status === "running") return nextHeartbeatMs;
      if (nowMs >= inboxDue) {
        jobManager.start("fetch", { trigger: "schedule" });
        inboxDue = nowMs + jitter(inboxIntervalMs, random);
      } else if (nowMs >= sentDue) {
        jobManager.start("fetchSent", { trigger: "schedule" });
        sentDue = nowMs + jitter(sentIntervalMs, random);
      } else if (session.ok && contactsEnabled && !contactsRun && nowMs >= contactsDue) {
        runContacts(signal);
      }
    } catch (error) {
      if (!signal.aborted) logger.warn?.("[webui-sync] scheduler tick failed:", error instanceof Error ? error.message : String(error));
    }
    return nextHeartbeatMs;
  }

  function tick() {
    if (stopped || activeTick) return activeTick;
    let nextDelay = heartbeatMs;
    activeTick = runTick(lifecycle.signal)
      .then((delay) => {
        if (Number.isFinite(delay) && delay > 0) nextDelay = delay;
      })
      .finally(() => {
        activeTick = undefined;
        if (wakePending) {
          wakePending = false;
          schedule(0);
          return;
        }
        schedule(nextDelay);
      });
    return activeTick;
  }

  return {
    start() {
      if (!stopped) return;
      if (writesBlocked) {
        logger.warn?.("[webui-sync] scheduler disabled: database writes are closed by the migration marker");
        return;
      }
      stopped = false;
      wakePending = false;
      lifecycle = new AbortController();
      const nowMs = clock();
      inboxDue = nowMs;
      sentDue = nowMs;
      contactsDue = computeContactsDue(nowMs);
      schedule(1000);
    },
    async stop() {
      stopped = true;
      wakePending = false;
      pendingWakeRecovery = false;
      scheduledAtMs = null;
      scheduledDelayMs = 0;
      lifecycle?.abort();
      if (timer) clearTimer(timer);
      timer = null;
      contactsDue = Infinity;
      await Promise.all([activeTick, contactsRun]);
    },
    notifySessionUpdated() {
      if (stopped) return;
      const nowMs = clock();
      inboxDue = Math.min(inboxDue, nowMs);
      sentDue = Math.min(sentDue, nowMs);
      if (activeTick) {
        wakePending = true;
        return;
      }
      schedule(0);
    },
    wakeForRecovery() {
      if (stopped) return;
      pendingWakeRecovery = true;
      if (activeTick) {
        wakePending = true;
        return;
      }
      schedule(0);
    },
    tickNow: tick,
  };
}
