/**
 * Decoupled concurrency & warm ACP worker pool (02 §3.2 #1):
 * - `MAX_CONCURRENT_RUNS = 2` (active executing turns across ACP + Headless).
 * - `MAX_WARM_WORKERS = 2` (warm in-memory ACP subprocesses).
 * - Strict `1 Worker : 1 runId` binding; LRU eviction of oldest idle worker
 *   when `activeCount < MAX_CONCURRENT_RUNS` and warm pool is full.
 * - Worker exit / eviction / idle TTL clears worker-bound `allow_session`
 *   while leaving disk session `cwd` intact for subsequent `session/resume`.
 */
import { WorkspaceError } from "../../../../domain/errors.js";
import {
  MAX_CONCURRENT_RUNS,
  MAX_WARM_WORKERS,
  PROCESS_KILL_GRACE_MS,
  WORKER_IDLE_TTL_MS,
} from "./constants.js";

export class AcpSessionPool {
  #maxConcurrentRuns;
  #maxWarmWorkers;
  #workerIdleTtlMs;
  #processKillGraceMs;
  #nowFn;
  #activeRuns = new Set();
  #workersByRunId = new Map();
  #inFlightEvictions = new Set();
  #closed = false;

  constructor({
    maxConcurrentRuns = MAX_CONCURRENT_RUNS,
    maxWarmWorkers = MAX_WARM_WORKERS,
    workerIdleTtlMs = WORKER_IDLE_TTL_MS,
    processKillGraceMs = PROCESS_KILL_GRACE_MS,
    nowFn = () => Date.now(),
  } = {}) {
    this.#maxConcurrentRuns = maxConcurrentRuns;
    this.#maxWarmWorkers = maxWarmWorkers;
    this.#workerIdleTtlMs = workerIdleTtlMs;
    this.#processKillGraceMs = processKillGraceMs;
    this.#nowFn = nowFn;
  }

  get maxConcurrentRuns() {
    return this.#maxConcurrentRuns;
  }

  get maxWarmWorkers() {
    return this.#maxWarmWorkers;
  }

  get activeCount() {
    return this.#activeRuns.size;
  }

  get warmWorkerCount() {
    return this.#workersByRunId.size;
  }

  canAcceptNewRun() {
    return this.#activeRuns.size < this.#maxConcurrentRuns;
  }

  isRunActive(runId) {
    return this.#activeRuns.has(runId);
  }

  acquireActiveSlot(runId) {
    if (this.#activeRuns.has(runId)) {
      throw new WorkspaceError(
        "RUN_BUSY",
        `Agent run ${runId} is already active`,
        { status: 409, retryable: true },
      );
    }
    if (this.#activeRuns.size >= this.#maxConcurrentRuns) {
      throw new WorkspaceError(
        "MAX_CONCURRENT_RUNS",
        `Maximum concurrent agent runs (${this.#maxConcurrentRuns}) reached`,
        { status: 429, retryable: true },
      );
    }
    this.#activeRuns.add(runId);
  }

  releaseActiveSlot(runId) {
    this.#activeRuns.delete(runId);
  }

  /**
   * Retrieve the live worker exclusively bound to `runId`, or `null`.
   */
  getWorker(runId) {
    const entry = this.#workersByRunId.get(runId);
    if (!entry) return null;
    if (!entry.worker?.alive) {
      this.#removeEntry(runId);
      return null;
    }
    return entry.worker;
  }

  getWorkerBinaryMtimeMs(runId) {
    const entry = this.#workersByRunId.get(runId);
    if (!entry) return null;
    return entry.binaryMtimeMs ?? entry.worker?.binaryMtimeMs ?? null;
  }

  /**
   * Register a newly spawned worker for `runId`, evicting the oldest idle
   * worker (LRU) first if the warm pool is at `MAX_WARM_WORKERS`.
   */
  async registerWorker(runId, providerId, worker, { binaryMtimeMs = null } = {}) {
    const closeWorkerBestEffort = async () => {
      try {
        await worker?.close?.({ graceMs: this.#processKillGraceMs });
      } catch {
        // Best-effort worker cleanup.
      }
    };

    const hasInFlightEvictionsForRun = () => {
      for (const record of this.#inFlightEvictions) {
        if (record.runId === runId) return true;
      }
      return false;
    };

    while (true) {
      if (this.#closed) {
        await closeWorkerBestEffort();
        throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent session pool is closed", {
          status: 503,
          retryable: false,
        });
      }
      if (!worker?.alive) {
        throw new WorkspaceError("AGENT_EXECUTION_FAILED", "ACP worker exited before registration completed", {
          status: 500,
          retryable: true,
        });
      }

      const existing = this.#workersByRunId.get(runId);
      if (existing) {
        if (existing.worker === worker) return worker;
        await this.evictWorker(runId);
        continue;
      }

      if (hasInFlightEvictionsForRun()) {
        await this.#awaitInFlightEvictionsForRun(runId);
        continue;
      }

      if (this.#workersByRunId.size >= this.#maxWarmWorkers) {
        const victim = this.#findLruIdleEntry();
        if (!victim) {
          throw new WorkspaceError(
            "MAX_CONCURRENT_RUNS",
            `No idle warm worker available to evict (limit=${this.#maxWarmWorkers})`,
            { status: 429, retryable: true },
          );
        }
        await this.evictWorker(victim.runId);
        continue;
      }

      break;
    }

    const entry = {
      runId,
      providerId,
      worker,
      binaryMtimeMs: binaryMtimeMs ?? worker?.binaryMtimeMs ?? null,
      busy: true,
      retireWhenIdle: false,
      lastUsedAt: this.#nowFn(),
      idleTimer: null,
    };
    this.#workersByRunId.set(runId, entry);
    return worker;
  }

  markWorkerBusy(runId) {
    const entry = this.#workersByRunId.get(runId);
    if (!entry) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.busy = true;
    entry.lastUsedAt = this.#nowFn();
  }

  markWorkerIdle(runId) {
    const entry = this.#workersByRunId.get(runId);
    if (!entry) return;
    if (!entry.worker?.alive) {
      this.#removeEntry(runId);
      return;
    }
    if (entry.retireWhenIdle) {
      void this.evictWorker(runId);
      return;
    }
    entry.busy = false;
    entry.lastUsedAt = this.#nowFn();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      void this.evictWorker(runId);
    }, Math.max(1, this.#workerIdleTtlMs));
    entry.idleTimer.unref?.();
  }

  handleWorkerExited(runId, worker) {
    const entry = this.#workersByRunId.get(runId);
    if (!entry) return;
    if (worker && entry.worker !== worker) return;
    this.#removeEntry(runId);
  }

  async evictWorker(runId, { graceMs = this.#processKillGraceMs } = {}) {
    const entry = this.#removeEntry(runId);
    if (!entry) {
      return this.#awaitInFlightEvictionsForRun(runId);
    }
    entry.worker?.allowSessionScopes?.clear?.();
    const closePromise = (async () => {
      try {
        await entry.worker?.close?.({ graceMs });
      } catch {
        // Best-effort worker termination.
      }
    })();
    const record = {
      runId: entry.runId,
      providerId: entry.providerId,
      promise: closePromise,
    };
    this.#inFlightEvictions.add(record);
    try {
      await closePromise;
    } finally {
      this.#inFlightEvictions.delete(record);
    }
    return true;
  }

  async evictIdleWorkersByProvider(providerId) {
    const victims = [];
    for (const entry of this.#workersByRunId.values()) {
      if (entry.providerId !== providerId) continue;
      if (entry.busy) {
        entry.retireWhenIdle = true;
      } else {
        victims.push(entry.runId);
      }
    }
    const inFlightPromises = [];
    for (const record of this.#inFlightEvictions) {
      if (record.providerId === providerId) {
        inFlightPromises.push(record.promise);
      }
    }
    await Promise.allSettled([
      ...victims.map((runId) => this.evictWorker(runId)),
      ...inFlightPromises,
    ]);
    return victims;
  }

  async evictAllWorkersByProvider(providerId) {
    const victims = [];
    for (const entry of this.#workersByRunId.values()) {
      if (entry.providerId === providerId) {
        victims.push(entry.runId);
      }
    }
    const inFlightPromises = [];
    for (const record of this.#inFlightEvictions) {
      if (record.providerId === providerId) {
        inFlightPromises.push(record.promise);
      }
    }
    await Promise.allSettled([
      ...victims.map((runId) => this.evictWorker(runId)),
      ...inFlightPromises,
    ]);
    return victims;
  }

  async close({ graceMs = this.#processKillGraceMs } = {}) {
    this.#closed = true;
    const runIds = [...this.#workersByRunId.keys()];
    const inFlightPromises = [...this.#inFlightEvictions].map((record) => record.promise);
    await Promise.allSettled([
      ...runIds.map((runId) => this.evictWorker(runId, { graceMs })),
      ...inFlightPromises,
    ]);
    this.#activeRuns.clear();
  }

  async #awaitInFlightEvictionsForRun(runId) {
    const pending = [];
    for (const record of this.#inFlightEvictions) {
      if (record.runId === runId) {
        pending.push(record.promise);
      }
    }
    if (pending.length === 0) return false;
    await Promise.allSettled(pending);
    return true;
  }

  #findLruIdleEntry() {
    let oldest = null;
    for (const entry of this.#workersByRunId.values()) {
      if (entry.busy) continue;
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
        oldest = entry;
      }
    }
    return oldest;
  }

  #removeEntry(runId) {
    const entry = this.#workersByRunId.get(runId);
    if (!entry) return null;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    this.#workersByRunId.delete(runId);
    entry.worker?.allowSessionScopes?.clear?.();
    return entry;
  }
}

export function createAcpSessionPool(options) {
  return new AcpSessionPool(options);
}
