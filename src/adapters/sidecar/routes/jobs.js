import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { getDb, initSchema } from "../../../db/index.js";
import { config } from "../../../config.js";
import { requireSameOriginMutation } from "../request-security.js";
import { sanitizeSummary } from "../services/attachment-reader.js";
import { resolveNodeExecutable } from "../services/node-runtime.js";
import { serializeRuntimeHandshake } from "../../../auth/runtime-handshake.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ALLOWED_JOBS = {
  fetch: ["webui-sync", "--lookback-hours", String(config.webui.syncLookbackHours)],
  fetchSent: ["webui-sync", "--outbound", "--lookback-hours", String(config.webui.syncLookbackHours)],
};
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "interrupted"]);
const MAX_LOG_BYTES = 65_536;
const MAX_RAW_LOG_TAIL_BYTES = MAX_LOG_BYTES + 8_192;
const LIST_LOG_MAX_BYTES = 2_000;
const MAX_HISTORY = 50;

function processIsAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return true;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Redact credentials from persisted job output, then apply the shared path
 * redaction from attachment-reader.js. Keeping one copy of the path rules
 * prevents the two redaction surfaces (job logs vs content_summary) from
 * drifting apart.
 */
export function sanitizeJobText(value) {
  let text = String(value ?? "");
  text = text.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]");
  // The key may be JSON-quoted. `{"sid":"…"}` is how a session id actually
  // reaches a log, and without the optional quote the key match stopped at
  // `sid` and the value survived untouched.
  text = text.replace(/((?:sid(?:\s+prefix)?|cookie|token|password|authorization|api[_-]?key|session(?:[_-]?id)?)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]");
  // This product's own send credentials. `patterns.js` is the authority for
  // the format; matching the prefixes directly is what catches a credential
  // that reached a log without a `token=` in front of it — which is exactly
  // what an echoed handle or a stack trace looks like. The tail is matched
  // loosely on purpose: a truncated credential is still a credential, and
  // over-redacting is the safe direction for a redaction rule.
  text = text.replace(/\b(?:zat|zah)_v1_[A-Za-z0-9_-]{8,}/g, "[REDACTED_APPROVAL_CREDENTIAL]");
  return sanitizeSummary(text);
}

const SQLITE_READONLY = 8;

function isReadOnlyDatabaseError(error) {
  if (!error) return false;
  if (error.code === "DB_WRITES_BLOCKED" || error.code === "DB_READONLY") return true;
  if (error.code === "ERR_SQLITE_ERROR" && (Number(error.errcode) & 0xff) === SQLITE_READONLY) return true;
  return /readonly database/i.test(String(error.message || ""));
}

export function summarizeJobFailure(log, exitCode = null) {
  const text = sanitizeJobText(log || "").trim();
  if (/readonly database/i.test(text)) {
    return "本地邮件数据库当前为只读，无法写入同步结果，请检查数据目录权限或迁移状态";
  }
  if (/Session unavailable:|Validated session was not persisted/i.test(text)) {
    return "登录会话已失效，请重新登录后再同步";
  }
  if (/Maintenance lock/i.test(text)) {
    return "本地数据库正在维护中，请稍后再试";
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("at ") && !/^Node\.js v\d+/i.test(line));
  const tail = lines[lines.length - 1];
  if (tail) return tail.length > 200 ? `${tail.slice(0, 199)}…` : tail;
  return exitCode !== null && exitCode !== undefined
    ? `同步任务异常退出 (exit ${exitCode})`
    : "同步任务执行失败";
}

function tailByBytes(value, maxBytes = MAX_LOG_BYTES) {
  const buffer = Buffer.from(String(value));
  if (buffer.length <= maxBytes) return buffer.toString();
  return buffer.subarray(buffer.length - maxBytes).toString();
}

function publicJob(row, { truncateLog = false } = {}) {
  if (!row) return null;
  const log = truncateLog ? tailByBytes(sanitizeJobText(row.log || ""), LIST_LOG_MAX_BYTES) : sanitizeJobText(row.log || "");
  return {
    id: Number(row.id),
    type: row.type,
    status: row.status,
    trigger: row.trigger || "manual",
    startedAt: row.started_at,
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
    ...(row.exit_code !== undefined ? { exitCode: row.exit_code } : {}),
    log,
    ...(row.error ? { error: sanitizeJobText(row.error) } : {}),
  };
}

function appendLog(job, data, rawLogs) {
  const previous = rawLogs.get(job.id) || "";
  const rawTail = tailByBytes(previous + String(data ?? ""), MAX_RAW_LOG_TAIL_BYTES);
  rawLogs.set(job.id, rawTail);
  job.log = tailByBytes(sanitizeJobText(rawTail), MAX_LOG_BYTES);
}

export function createJobManager({
  db = null,
  spawnProcess = spawn,
  now = () => new Date().toISOString(),
  ownerId = `webui-${process.pid}-${randomUUID()}`,
  ownerPid = process.pid,
  isProcessAlive = processIsAlive,
  heartbeatMs = 15_000,
  heartbeatTtlMs = Math.max(heartbeatMs * 3, 60_000),
  processExecPath = process.execPath,
  nodePathExists,
  onJobSettled = null,
} = {}) {
  if (db) initSchema(db);
  const memory = [];
  // A database the migration opened read-only cannot record lease state. The
  // startup reconciliation below (reclaiming interrupted rows, pruning
  // history) is a write; running it there would abort the whole server before
  // it could serve the read-only review the activation step asks for. The
  // marker stays the authority for why those rows cannot be written.
  const writesBlocked = Boolean(db?.writesBlockedBy);
  // Raw output is retained only in a bounded in-memory tail so credentials
  // split across child-process chunks can be redacted as one value. It is
  // never returned or persisted; only `job.log` is public/persisted.
  const rawLogs = new Map();
  let active = null;
  let activeChild;

  const markInterrupted = () => {
    const timestamp = now();
    if (db) {
      const running = db.prepare("SELECT id, owner_id, owner_pid, heartbeat_at FROM webui_jobs WHERE status = 'running'").all();
      for (const row of running) {
        // A row with neither owner field predates leases: nothing owns it, so
        // nothing can ever heartbeat it, and the single-running unique index
        // would block every future sync for good. The V1 chain reclaimed these
        // in a migration step; epoch 2 has no repair chain, so the reclaim has
        // to happen here, where every lease is already being reconciled.
        //
        // An owned row is only a live lease when the heartbeat is fresh AND the
        // PID is alive: an alive PID with a stale heartbeat is treated as dead,
        // because the OS may have recycled the PID to an unrelated process.
        if (!row.owner_id && !row.owner_pid) {
          db.prepare("UPDATE webui_jobs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, ?), heartbeat_at = ? WHERE id = ? AND status = 'running'")
            .run(timestamp, sanitizeJobText("WebUI lease has no owner, so it cannot be honoured"), timestamp, row.id);
          continue;
        }
        const heartbeatAt = Date.parse(row.heartbeat_at || "");
        const nowMs = Date.parse(timestamp);
        const heartbeatStale = heartbeatTtlMs > 0
          && Number.isFinite(nowMs)
          && (!Number.isFinite(heartbeatAt) || nowMs - heartbeatAt > heartbeatTtlMs);
        const numericPid = Number(row.owner_pid);
        const hasValidPid = Number.isInteger(numericPid) && numericPid > 0;
        const ownerAlive = hasValidPid && isProcessAlive(numericPid);
        const ownerDead = hasValidPid && !ownerAlive;
        // This instance's own active row is managed by finish()/heartbeat().
        if (row.owner_id === ownerId) continue;
        if (ownerAlive && !heartbeatStale) continue;
        if (!ownerDead && !heartbeatStale) continue;
        const reason = ownerDead ? "WebUI lease owner is no longer alive" : "WebUI lease heartbeat expired";
        db.prepare("UPDATE webui_jobs SET status = 'interrupted', finished_at = ?, error = COALESCE(error, ?), heartbeat_at = ? WHERE id = ? AND status = 'running'")
          .run(timestamp, sanitizeJobText(reason), timestamp, row.id);
      }
      return;
    }
    for (const job of memory) {
      if (job.status === "running") {
        job.status = "interrupted";
        job.finishedAt = timestamp;
        job.error = job.error || "WebUI restarted before job completed";
      }
    }
  };

  const pruneHistory = () => {
    if (db) {
      db.prepare(`
        DELETE FROM webui_jobs
        WHERE status <> 'running'
          AND id NOT IN (
            SELECT id FROM webui_jobs
            WHERE status <> 'running'
            ORDER BY started_at DESC, id DESC
            LIMIT ?
          )
      `).run(MAX_HISTORY);
      return;
    }
    const terminal = memory.filter((job) => TERMINAL_STATUSES.has(job.status));
    const keep = new Set(terminal.slice(-MAX_HISTORY).map((job) => job.id));
    for (let index = memory.length - 1; index >= 0; index -= 1) {
      const job = memory[index];
      if (TERMINAL_STATUSES.has(job.status) && !keep.has(job.id)) memory.splice(index, 1);
    }
  };

  const listHistory = () => {
    if (db) {
      // History rows only need a log preview — the UI polls this endpoint
      // every 2s while a job runs, and 50 full 64KB logs would saturate the
      // local connection for content the UI never renders.
      return db.prepare(`
        SELECT * FROM webui_jobs
        WHERE status <> 'running'
        ORDER BY started_at DESC, id DESC
        LIMIT ?
      `).all(MAX_HISTORY).map((row) => publicJob(row, { truncateLog: true }));
    }
    return memory
      .filter((job) => TERMINAL_STATUSES.has(job.status))
      .map((job) => ({ ...job, log: job.log ? tailByBytes(String(job.log), LIST_LOG_MAX_BYTES) : "" }))
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)) || b.id - a.id)
      .slice(0, MAX_HISTORY);
  };

  if (!writesBlocked) {
    markInterrupted();
    pruneHistory();
  }

  const manager = {
    current() {
      if (active?.status === "running") return { ...active };
      if (db) return publicJob(db.prepare("SELECT * FROM webui_jobs ORDER BY started_at DESC, id DESC LIMIT 1").get());
      const latest = memory.slice().sort((a, b) => b.id - a.id)[0];
      return latest ? { ...latest } : null;
    },
    history() {
      return listHistory();
    },
    async stop({ scheduledOnly = false } = {}) {
      if (!activeChild?.child.pid || (scheduledOnly && active?.trigger !== "schedule")) return;
      const { child, closed } = activeChild;
      child.kill?.("SIGTERM");
      await closed;
    },
    start(type, { trigger = "manual" } = {}) {
      if (!ALLOWED_JOBS[type]) {
        const error = new Error("Only fetch and fetchSent are available");
        error.code = "UNSUPPORTED_JOB";
        throw error;
      }
      if (writesBlocked) {
        const error = new Error("The database is read-only until migration writes are enabled");
        error.code = "DB_WRITES_BLOCKED";
        throw error;
      }
      if (active?.status === "running") {
        const error = new Error("A sync is already running");
        error.code = "JOB_RUNNING";
        throw error;
      }

      if (db) {
        const existing = db.prepare("SELECT id FROM webui_jobs WHERE status = 'running' LIMIT 1").get();
        if (existing) {
          const error = new Error("A sync is already running");
          error.code = "JOB_RUNNING";
          throw error;
        }
      }

      const startedAt = now();
      let job;
      if (db) {
        let result;
        try {
          result = db.prepare("INSERT INTO webui_jobs (type, status, started_at, log, owner_id, owner_pid, heartbeat_at, trigger) VALUES (?, 'running', ?, '', ?, ?, ?, ?)")
            .run(type, startedAt, ownerId, ownerPid, startedAt, trigger);
        } catch (error) {
          if (/unique|constraint/i.test(error?.message || "")) {
            const runningError = new Error("A sync is already running");
            runningError.code = "JOB_RUNNING";
            throw runningError;
          }
          if (isReadOnlyDatabaseError(error)) {
            const roError = new Error("本地邮件数据库当前为只读，无法启动同步，请检查数据目录权限或迁移状态");
            roError.code = "DB_READONLY";
            throw roError;
          }
          throw error;
        }
        job = publicJob(db.prepare("SELECT * FROM webui_jobs WHERE id = ?").get(Number(result.lastInsertRowid)));
      } else {
        job = { id: memory.length ? Math.max(...memory.map((item) => item.id)) + 1 : 1, type, status: "running", trigger, startedAt, log: "" };
        memory.push(job);
      }
      active = job;
      rawLogs.set(job.id, "");

      const persistLog = () => {
        if (db) db.prepare("UPDATE webui_jobs SET log = ?, heartbeat_at = ? WHERE id = ? AND owner_id = ? AND status = 'running'")
          .run(sanitizeJobText(job.log), now(), job.id, ownerId);
      };
      const heartbeat = () => {
        if (active?.id !== job.id || job.status !== "running" || !db) return;
        db.prepare("UPDATE webui_jobs SET heartbeat_at = ? WHERE id = ? AND owner_id = ? AND status = 'running'")
          .run(now(), job.id, ownerId);
      };
      const heartbeatTimer = db && heartbeatMs > 0 ? setInterval(heartbeat, heartbeatMs) : null;
      heartbeatTimer?.unref?.();
      const finish = (status, exitCode, errorMessage = null) => {
        if (active?.id !== job.id || job.status !== "running") return;
        heartbeatTimer && clearInterval(heartbeatTimer);
        job.status = status;
        job.exitCode = exitCode;
        job.finishedAt = now();
        const resolvedError = errorMessage || (status === "failed" ? summarizeJobFailure(job.log, exitCode) : null);
        if (resolvedError) job.error = sanitizeJobText(resolvedError);
        if (db) {
          db.prepare("UPDATE webui_jobs SET status = ?, finished_at = ?, exit_code = ?, log = ?, error = ?, heartbeat_at = ? WHERE id = ? AND owner_id = ?")
            .run(status, job.finishedAt, exitCode, sanitizeJobText(job.log || ""), job.error || null, job.finishedAt, job.id, ownerId);
        }
        rawLogs.delete(job.id);
        active = { ...job };
        pruneHistory();
        try {
          onJobSettled?.(active);
        } catch {
          // Best-effort realtime notification.
        }
      };
      const onOutput = (data) => {
        appendLog(job, data, rawLogs);
        persistLog();
      };

      let child;
      try {
        const nodeExecutable = resolveNodeExecutable({ processExecPath, nodePathExists });
        const handshakeLine = serializeRuntimeHandshake();
        child = spawnProcess(nodeExecutable, [resolve(root, "bin/zy-mail.js"), ...ALLOWED_JOBS[type]], {
          cwd: root,
          shell: false,
          ...(handshakeLine ? { env: { ...process.env, ZYMAIL_STDIN_HANDSHAKE: "1" } } : {}),
        });
        if (handshakeLine) {
          try {
            child.stdin?.on?.("error", () => {});
            child.stdin?.end?.(`${handshakeLine}\n`);
          } catch { /* child fell back to the CLI session store */ }
        }
        child.stdout?.on("data", onOutput);
        child.stderr?.on("data", onOutput);
        child.on("error", (error) => finish("failed", null, error?.message || "Unable to start sync"));
        const closed = new Promise(resolveClose => {
          child.on("close", (code, signal) => {
            if (activeChild?.child === child) activeChild = undefined;
            try { finish(signal ? "interrupted" : code === 0 ? "succeeded" : "failed", code); }
            finally { resolveClose(); }
          });
        });
        activeChild = { child, closed };
      } catch (error) {
        finish("failed", null, error?.message || "Unable to start sync");
      }
      return { ...job };
    },
  };
  return manager;
}

export async function jobRoutes(app, { jobManager, db: providedDb } = {}) {
  const manager = jobManager || createJobManager({ db: providedDb || getDb() });
  app.get("/api/jobs", () => {
    const current = manager.current();
    return { current, history: manager.history(), running: current };
  });
  app.post("/api/jobs", (request, reply) => {
    if (!requireSameOriginMutation(request, reply)) return;
    try {
      return reply.code(202).send({ job: manager.start(request.body?.type) });
    } catch (error) {
      const code = error?.code || "JOB_ERROR";
      const status = code === "JOB_RUNNING"
        ? 409
        : code === "UNSUPPORTED_JOB"
          ? 400
          : code === "DB_WRITES_BLOCKED" || code === "DB_READONLY"
            ? 503
            : 500;
      return reply.code(status).send({ code, message: error?.message || "Unable to start sync" });
    }
  });
}
