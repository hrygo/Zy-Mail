/**
 * `AgentRuntimeManager` — Sidecar-First orchestration facade for multi-provider
 * Agent discovery, two-phase `/connect` onboarding, ACP/Headless run execution,
 * interactive permissions, atomic SSE streaming, artifact sync, and teardown
 * (01 §2.1, 02 §3.2, 03 §4.2, 04 §5.3–5.5, 05 §6.2–6.3).
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { WorkspaceError } from "../../../../domain/errors.js";
import {
  finalizeAgentSkill,
  installAgentSkill,
  rollbackAgentSkill,
} from "../../../../install/skill.js";
import { detectSkillHosts } from "../../../../platform/skills/hosts.js";
import { cleanupOrphanSkillBackups } from "../../../../platform/skills/installer.js";
import { assertAgentRunSourceAllowed } from "../../../../services/agent-spam-guard.js";
import {
  buildCompactedHistoryPrefix,
  classifyAcpError,
  createAcpWorker,
  probeAcpHandshake,
} from "./acp-driver.js";
import { createAcpSessionPool } from "./acp-session-pool.js";
import {
  ACTIVE_RUN_STATUSES,
  CANCEL_ACP_GRACE_MS,
  HANDSHAKE_TIMEOUT_MS,
  MARKDOWN_FLUSH_INTERVAL_MS,
  MAX_CONCURRENT_RUNS,
  MAX_PERMISSIONS_PER_TURN,
  MAX_WARM_WORKERS,
  PERMISSION_WAIT_TIMEOUT_MS,
  PROCESS_KILL_GRACE_MS,
  PROMPT_MAX_BYTES,
  RETENTION_PRUNE_INTERVAL_MS,
  RUN_RETENTION_DAYS,
  RUN_RETENTION_MAX_TERMINAL,
  STATIC_DISCOVERY_CACHE_TTL_MS,
  TURN_EXECUTION_TIMEOUT_MS,
  WORKER_IDLE_TTL_MS,
} from "./constants.js";
import {
  createDiscoveryService,
  probeSkillHealth,
  validateCustomBinaryPath,
} from "./discovery.js";
import {
  buildAgentChildEnv,
  cleanupOrphanWorkspaces,
  createProbeWorkspace,
  ensureManagedCliShimDir,
  ensureSessionWorkspace,
  removeSessionWorkspace,
  resolveRuntimeContext,
} from "./env-builder.js";
import { sanitizeDisplayText } from "./utils.js";
import {
  createHeadlessDriver,
  probeHeadlessHandshake,
} from "./headless-driver.js";
import {
  classifyToolCallPermission,
  TurnPermissionController,
} from "./permission-policy.js";
import { getProviderSpec, listProviderSpecs } from "./registry.js";
import {
  computeRequestFingerprint,
  createRunStore,
  ENDPOINT_CREATE_MESSAGE,
  ENDPOINT_CREATE_RUN,
  generateRunId,
  generateTurnId,
} from "./run-store.js";

const DEFAULT_SKILL_SOURCE_DIR = resolve(
  fileURLToPath(new URL("../../../../../skill", import.meta.url)),
);
const DEFAULT_PACKAGE_JSON_PATH = resolve(
  fileURLToPath(new URL("../../../../../package.json", import.meta.url)),
);

function readDefaultAppVersion() {
  try {
    const pkg = JSON.parse(readFileSync(DEFAULT_PACKAGE_JSON_PATH, "utf8"));
    return typeof pkg?.version === "string" && pkg.version ? pkg.version : "2.7.0";
  } catch {
    return "2.7.0";
  }
}

function createSerialMutex() {
  let chain = Promise.resolve();
  return async function runExclusive(fn) {
    const prev = chain;
    let release;
    chain = new Promise((resolveNext) => {
      release = resolveNext;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

function combineAbortSignals(primary, secondary) {
  if (!primary) return { signal: secondary ?? null, cleanup: () => {} };
  if (!secondary) return { signal: primary, cleanup: () => {} };
  const controller = new AbortController();
  const onAbort = (event) => {
    if (!controller.signal.aborted) {
      controller.abort(event?.target?.reason);
    }
  };
  if (primary.aborted) {
    controller.abort(primary.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (secondary.aborted) {
    controller.abort(secondary.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  primary.addEventListener("abort", onAbort, { once: true });
  secondary.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener("abort", onAbort);
      secondary.removeEventListener("abort", onAbort);
    },
  };
}

function assertValidPrompt(prompt) {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "prompt must be a non-empty string", { status: 400 });
  }
  if (Buffer.byteLength(prompt, "utf8") > PROMPT_MAX_BYTES) {
    throw new WorkspaceError(
      "INVALID_AGENT_REQUEST",
      `prompt exceeds maximum allowed size of ${PROMPT_MAX_BYTES} bytes`,
      { status: 400 },
    );
  }
}

function assertValidClientRequestId(clientRequestId) {
  if (typeof clientRequestId !== "string" || clientRequestId.trim().length === 0 || clientRequestId.length > 128) {
    throw new WorkspaceError("INVALID_AGENT_REQUEST", "clientRequestId must be a non-empty string (<= 128 chars)", {
      status: 400,
    });
  }
}

export class AgentRuntimeManager {
  #db;
  #ctx;
  #realtimeBus;
  #isDesktopShell;
  #skillSourceDir;
  #appVersion;
  #cliEntryPath;
  #store;
  #discovery;
  #pool;
  #headlessDriver;
  #timers;
  #nowFn;
  #validateSkillOnConnect;
  #connectMutex = createSerialMutex();
  #inFlightByClientRequestId = new Map();
  #inFlightContinueRunIds = new Set();
  #activeExecutions = new Map();
  #subscribers = new Map();
  #retentionTimer = null;
  #shutdownController = new AbortController();
  #inFlightLifecycle = new Set();
  #closePromise = null;
  #closed = false;

  constructor({
    db,
    zymailHome = null,
    attachmentRoot = null,
    env = null,
    home = null,
    realtimeBus = null,
    isDesktopShell = false,
    skillSourceDir = DEFAULT_SKILL_SOURCE_DIR,
    appVersion = readDefaultAppVersion(),
    cliEntryPath = undefined,
    platform = process.platform,
    tmpRoot = tmpdir(),
    timers = {},
    headlessDriver = null,
    discovery = null,
    store = null,
    pool = null,
    nowFn = () => Date.now(),
    validateSkillOnConnect = true,
  } = {}) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("AgentRuntimeManager requires an explicit SQLite db handle");
    }
    this.#db = db;
    this.#ctx = resolveRuntimeContext({ zymailHome, attachmentRoot, env, home, tmpRoot, platform });
    this.#realtimeBus = realtimeBus;
    this.#isDesktopShell = Boolean(isDesktopShell);
    this.#skillSourceDir = skillSourceDir;
    this.#appVersion = appVersion;
    this.#cliEntryPath = cliEntryPath;
    this.#nowFn = nowFn;
    this.#validateSkillOnConnect = Boolean(validateSkillOnConnect);

    this.#timers = {
      staticDiscoveryCacheTtlMs: timers.staticDiscoveryCacheTtlMs ?? STATIC_DISCOVERY_CACHE_TTL_MS,
      handshakeTimeoutMs: timers.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      markdownFlushIntervalMs: timers.markdownFlushIntervalMs ?? MARKDOWN_FLUSH_INTERVAL_MS,
      permissionWaitTimeoutMs: timers.permissionWaitTimeoutMs ?? PERMISSION_WAIT_TIMEOUT_MS,
      maxPermissionsPerTurn: timers.maxPermissionsPerTurn ?? MAX_PERMISSIONS_PER_TURN,
      turnExecutionTimeoutMs: timers.turnExecutionTimeoutMs ?? TURN_EXECUTION_TIMEOUT_MS,
      cancelAcpGraceMs: timers.cancelAcpGraceMs ?? CANCEL_ACP_GRACE_MS,
      processKillGraceMs: timers.processKillGraceMs ?? PROCESS_KILL_GRACE_MS,
      workerIdleTtlMs: timers.workerIdleTtlMs ?? WORKER_IDLE_TTL_MS,
      maxConcurrentRuns: timers.maxConcurrentRuns ?? MAX_CONCURRENT_RUNS,
      maxWarmWorkers: timers.maxWarmWorkers ?? MAX_WARM_WORKERS,
      retentionPruneIntervalMs: timers.retentionPruneIntervalMs ?? RETENTION_PRUNE_INTERVAL_MS,
    };

    this.#store = store ?? createRunStore({
      db: this.#db,
      zymailHome: this.#ctx.zymailHome,
      attachmentRoot: this.#ctx.attachmentRoot,
    });

    this.#discovery = discovery ?? createDiscoveryService({
      zymailHome: this.#ctx.zymailHome,
      home: this.#ctx.home,
      env: this.#ctx.env,
      platform: this.#ctx.platform,
      skillSourceDir: this.#skillSourceDir,
      appVersion: this.#appVersion,
      nodePath: process.execPath,
      cliEntryPath: this.#cliEntryPath,
      cacheTtlMs: this.#timers.staticDiscoveryCacheTtlMs,
      nowFn: this.#nowFn,
    });

    this.#pool = pool ?? createAcpSessionPool({
      maxConcurrentRuns: this.#timers.maxConcurrentRuns,
      maxWarmWorkers: this.#timers.maxWarmWorkers,
      workerIdleTtlMs: this.#timers.workerIdleTtlMs,
      processKillGraceMs: this.#timers.processKillGraceMs,
      nowFn: this.#nowFn,
    });

    this.#headlessDriver = headlessDriver ?? createHeadlessDriver({
      platform: this.#ctx.platform,
      zymailHome: this.#ctx.zymailHome,
      processKillGraceMs: this.#timers.processKillGraceMs,
    });
  }

  get store() {
    return this.#store;
  }

  get discovery() {
    return this.#discovery;
  }

  get pool() {
    return this.#pool;
  }

  get context() {
    return this.#ctx;
  }

  /**
   * Pluggable headless driver setter (used by T08 `headless-driver.js`).
   */
  setHeadlessDriver(driver) {
    this.#headlessDriver = driver;
  }

  /**
   * Startup recovery, expired terminal pruning, orphan workspace cleanup,
   * orphan `.zy-mail-backups` cleanup, and periodic 24h maintenance.
   */
  init() {
    const recovered = this.#store.recoverInterruptedRuns();
    const pruned = this.#pruneExpiredAndRemoveWorkspaces();
    const orphanWorkspaces = cleanupOrphanWorkspaces(new Set(this.#store.listSessionCwdKeys()), {
      tmpRoot: this.#ctx.tmpRoot,
      platform: this.#ctx.platform,
    });
    const orphanSkillBackups = this.#cleanupAllOrphanSkillBackups();

    if (this.#retentionTimer) {
      clearInterval(this.#retentionTimer);
    }
    this.#retentionTimer = setInterval(() => {
      try {
        this.#pruneExpiredAndRemoveWorkspaces();
      } catch {
        // Best-effort periodic pruning.
      }
    }, this.#timers.retentionPruneIntervalMs);
    this.#retentionTimer.unref?.();

    return {
      recovered,
      pruned,
      orphanWorkspaces,
      orphanSkillBackups,
    };
  }

  #pruneExpiredAndRemoveWorkspaces() {
    const pruned = this.#store.pruneExpiredRuns({
      retentionDays: RUN_RETENTION_DAYS,
      maxTerminal: RUN_RETENTION_MAX_TERMINAL,
    });
    for (const runId of pruned.deletedRunIds) {
      if (this.#pool.getWorker(runId)) {
        void this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
      }
    }
    for (const cwdKey of pruned.deletedSessionCwdKeys) {
      removeSessionWorkspace(cwdKey, { tmpRoot: this.#ctx.tmpRoot, platform: this.#ctx.platform });
    }
    return pruned;
  }

  #cleanupAllOrphanSkillBackups() {
    const results = [];
    const seenParents = new Set();
    const hosts = detectSkillHosts({
      home: this.#ctx.home,
      env: this.#ctx.env,
      platform: this.#ctx.platform,
    });
    for (const host of hosts) {
      if (!host?.parent || seenParents.has(host.parent)) continue;
      seenParents.add(host.parent);
      try {
        results.push(cleanupOrphanSkillBackups(host.parent, { lockTimeoutMs: 0 }));
      } catch {
        // Ignore transient lock or fs errors on startup sweep.
      }
    }
    return results;
  }

  #connectionsByProviderMap() {
    const map = new Map();
    for (const conn of this.#store.listConnections()) {
      map.set(conn.providerId, conn);
    }
    return map;
  }

  // ---------------------------------------------------------------------------
  // Provider Discovery & Onboarding
  // ---------------------------------------------------------------------------

  listProviders({ refresh = false } = {}) {
    const connectionsByProvider = this.#connectionsByProviderMap();
    const { providers } = this.#discovery.discoverStatic({
      connectionsByProvider,
      refresh: Boolean(refresh),
    });
    return {
      defaultProviderId: this.#store.getDefaultProviderId(),
      isDesktopShell: this.#isDesktopShell,
      providers,
    };
  }

  async connectProvider(providerId, {
    setAsDefault,
    customBinaryPath,
    hasCustomBinaryPath,
  } = {}) {
    if (this.#closed) {
      throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
        status: 503,
        retryable: true,
      });
    }
    return this.#connectMutex(async () => {
      if (this.#closed) {
        throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
          status: 503,
          retryable: true,
        });
      }
      const spec = getProviderSpec(providerId);
      if (!spec) {
        throw new WorkspaceError("AGENT_PROVIDER_NOT_FOUND", `Unknown agent provider: ${String(providerId)}`, {
          status: 404,
        });
      }

      const existingConn = this.#store.getConnection(providerId);
      const shouldUpdateBinary = hasCustomBinaryPath === true
        || (hasCustomBinaryPath === undefined && customBinaryPath !== undefined);

      let effectiveCustomBinaryPath;
      if (shouldUpdateBinary) {
        if (customBinaryPath === null || customBinaryPath === "") {
          effectiveCustomBinaryPath = null;
        } else {
          // Step A: strict customBinaryPath validation -> 409 CUSTOM_BINARY_INVALID.
          // Persist normalized user-supplied entry path (still re-validated with
          // realpathSync on every probe/spawn) so symlink basenames like `codex`
          // remain recognizable.
          validateCustomBinaryPath(customBinaryPath, {
            zymailHome: this.#ctx.zymailHome,
            platform: this.#ctx.platform,
          });
          effectiveCustomBinaryPath = resolve(customBinaryPath.trim());
        }
      } else {
        effectiveCustomBinaryPath = existingConn?.customBinaryPath ?? null;
        if (effectiveCustomBinaryPath) {
          validateCustomBinaryPath(effectiveCustomBinaryPath, {
            zymailHome: this.#ctx.zymailHome,
            platform: this.#ctx.platform,
          });
        }
      }

      const resolved = this.#discovery.resolveRuntimeExecutable(providerId, {
        customBinaryPath: effectiveCustomBinaryPath,
      });

      if (!resolved || !resolved.binaryPath || !resolved.transport) {
        throw new WorkspaceError("AGENT_NOT_INSTALLED", `Agent provider '${providerId}' is not installed`, {
          status: 422,
          retryable: false,
        });
      }

      // Step B: Handshake probe FIRST (before creating any Skill dirs or writing DB).
      const handshake = await this.#runHandshakeProbe(providerId, resolved);
      if (this.#closed) {
        throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
          status: 503,
          retryable: true,
        });
      }

      // Step C: Deploy/converge multi-host Skill under cross-process lock.
      let skillReceipt;
      try {
        skillReceipt = installAgentSkill({
          sourceDir: this.#skillSourceDir,
          home: this.#ctx.home,
          env: this.#ctx.env,
          platform: this.#ctx.platform,
          onlyHosts: spec.hostIds,
          ensureHostParents: true,
          skipUnchanged: true,
          validate: this.#validateSkillOnConnect,
        });
      } catch (error) {
        throw new WorkspaceError(
          "SKILL_INSTALL_FAILED",
          `Failed to install zy-mail skill for ${providerId}: ${sanitizeDisplayText(error?.message || String(error), { home: this.#ctx.home, maxChars: 1024 })}`,
          { status: 500, retryable: true, cause: error },
        );
      }

      // Step D: Evict idle workers for this provider, then upsert DB connection.
      await this.#pool.evictIdleWorkersByProvider(providerId);
      if (this.#closed) {
        try {
          if (skillReceipt?.status === "installed") {
            rollbackAgentSkill({ skill: skillReceipt, platform: this.#ctx.platform });
          }
        } catch {
          // Best-effort rollback on shutdown.
        }
        throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
          status: 503,
          retryable: true,
        });
      }

      try {
        this.#store.upsertConnection({
          providerId,
          enabled: true,
          setAsDefault,
          preferredTransport: handshake.transport,
          customBinaryPath: effectiveCustomBinaryPath,
          hasCustomBinaryPath: shouldUpdateBinary,
        });
      } catch (dbError) {
        try {
          if (skillReceipt?.status === "installed") {
            rollbackAgentSkill({ skill: skillReceipt, platform: this.#ctx.platform });
          }
        } catch {
          // Best-effort rollback on DB failure.
        }
        throw dbError;
      }

      // Step E: Post-commit best-effort finalize (never rollback committed DB).
      if (skillReceipt?.status === "installed") {
        try {
          const fin = finalizeAgentSkill({ skill: skillReceipt });
          if (!fin?.ok) {
            console.warn(
              `[agent-runtime] WARN finalizeAgentSkill partial failure for ${providerId}: ${JSON.stringify(fin?.results ?? [])}`,
            );
          }
        } catch (finError) {
          console.warn(
            `[agent-runtime] WARN finalizeAgentSkill threw for ${providerId}: ${sanitizeDisplayText(finError?.message || String(finError), { home: this.#ctx.home, maxChars: 1024 })}`,
          );
        }
      }

      this.#discovery.invalidateStaticCache();
      const { providers } = this.listProviders({ refresh: true });
      const provider = providers.find((p) => p.providerId === providerId);

      return {
        provider,
        handshake,
      };
    });
  }

  #trackLifecycle(promise) {
    this.#inFlightLifecycle.add(promise);
    promise.finally(() => {
      this.#inFlightLifecycle.delete(promise);
    }).catch(() => {});
    return promise;
  }

  #runHandshakeProbe(providerId, resolved) {
    const work = (async () => {
      const probeWs = createProbeWorkspace({
        tmpRoot: this.#ctx.tmpRoot,
        platform: this.#ctx.platform,
      });
      try {
        const { shimDir, shimPath } = ensureManagedCliShimDir({
          transport: resolved.transport,
          cliEntryPath: this.#cliEntryPath,
          platform: this.#ctx.platform,
          tmpRoot: this.#ctx.tmpRoot,
        });

        // Probe env MUST NOT carry ZYMAIL_AGENT_RUN_ID.
        const childEnv = buildAgentChildEnv({
          baseEnv: this.#ctx.env,
          zymailHome: this.#ctx.zymailHome,
          transport: resolved.transport,
          runId: null,
          shimDir,
          sessionCwd: probeWs.cwd,
          home: this.#ctx.home,
          platform: this.#ctx.platform,
        });

        if (resolved.transport === "acp") {
          try {
            const result = await probeAcpHandshake({
              binary: resolved.binaryPath,
              args: resolved.args,
              cwd: probeWs.cwd,
              env: childEnv,
              home: this.#ctx.home,
              timeoutMs: this.#timers.handshakeTimeoutMs,
              appVersion: this.#appVersion,
              platform: this.#ctx.platform,
              zymailHome: this.#ctx.zymailHome,
              processKillGraceMs: this.#timers.processKillGraceMs,
              signal: this.#shutdownController.signal,
            });
            // Clean handshake clears stale auth_required and outdated binary marker, does NOT set verified.
            this.#discovery.clearAuthRequiredIfStale(providerId);
            this.#discovery.clearBinaryOutdated(resolved.binaryPath, resolved.mtimeMs);
            return {
              transport: "acp",
              protocolVersion: result.protocolVersion,
              latencyMs: result.latencyMs,
            };
          } catch (error) {
            if (error instanceof WorkspaceError) {
              if (error.code === "AGENT_OUTDATED_BINARY") {
                this.#discovery.markBinaryOutdated(resolved.binaryPath, resolved.mtimeMs);
              } else if (error.code === "AGENT_AUTH_REQUIRED") {
                this.#discovery.markAuthRequired(providerId);
              }
            }
            throw error;
          }
        }

        // Headless probe: `<binary> --version` exit 0 AND readonly shim `zy-mail capabilities --agent-json`.
        try {
          const result = await probeHeadlessHandshake({
            providerId,
            binary: resolved.binaryPath,
            shimPath,
            cwd: probeWs.cwd,
            env: childEnv,
            timeoutMs: this.#timers.handshakeTimeoutMs,
            platform: this.#ctx.platform,
            zymailHome: this.#ctx.zymailHome,
            processKillGraceMs: this.#timers.processKillGraceMs,
            signal: this.#shutdownController.signal,
          });
          // Clean headless probe clears stale auth_required and outdated binary marker, MUST NOT promote to verified.
          this.#discovery.clearAuthRequiredIfStale(providerId);
          this.#discovery.clearBinaryOutdated(resolved.binaryPath, resolved.mtimeMs);
          return {
            transport: "headless",
            latencyMs: result.latencyMs,
          };
        } catch (error) {
          if (error instanceof WorkspaceError) {
            if (error.code === "AGENT_OUTDATED_BINARY") {
              this.#discovery.markBinaryOutdated(resolved.binaryPath, resolved.mtimeMs);
            } else if (error.code === "AGENT_AUTH_REQUIRED") {
              this.#discovery.markAuthRequired(providerId);
            }
          }
          throw error;
        }
      } finally {
        probeWs.cleanup();
      }
    })();
    return this.#trackLifecycle(work);
  }

  async disconnectProvider(providerId) {
    if (this.#closed) {
      throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
        status: 503,
        retryable: true,
      });
    }
    return this.#connectMutex(async () => {
      if (this.#closed) {
        throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
          status: 503,
          retryable: true,
        });
      }
      const spec = getProviderSpec(providerId);
      if (!spec) {
        throw new WorkspaceError("AGENT_PROVIDER_NOT_FOUND", `Unknown agent provider: ${String(providerId)}`, {
          status: 404,
        });
      }

      // Disable provider in DB FIRST so no new runs can start while disconnecting.
      const res = this.#store.disconnectProvider(providerId);
      this.#discovery.invalidateStaticCache();

      // Cancel all active runs belonging to this provider.
      const activeRuns = this.#store.listActiveRuns({ providerId });
      for (const run of activeRuns) {
        await this.cancelRun(run.runId, { cancelledBy: "provider_disconnect" });
      }

      // Evict all warm workers for this provider (clears allow_session).
      await this.#pool.evictAllWorkersByProvider(providerId);

      return {
        ok: true,
        defaultProviderId: res.defaultProviderId,
      };
    });
  }

  setDefaultProvider(providerId) {
    const updated = this.#store.setDefaultProvider(providerId);
    this.#discovery.invalidateStaticCache();
    return {
      ok: true,
      defaultProviderId: updated.providerId,
    };
  }

  // ---------------------------------------------------------------------------
  // Run Creation, Follow-Up, Queries & Streaming
  // ---------------------------------------------------------------------------

  async createRun({
    clientRequestId,
    providerId,
    sourceKind,
    prompt,
    meta = null,
  } = {}) {
    if (this.#closed) {
      throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
        status: 503,
        retryable: true,
      });
    }
    assertValidClientRequestId(clientRequestId);
    assertValidPrompt(prompt);

    // Step 1: Pre-check idempotency FIRST (before default provider, concurrency, enabled, or spam checks).
    const requestFingerprint = computeRequestFingerprint({
      endpointRouteTemplate: ENDPOINT_CREATE_RUN,
      providerId: providerId ?? null,
      sourceKind,
      meta,
      prompt,
    });

    const inFlight = this.#inFlightByClientRequestId.get(clientRequestId);
    if (inFlight) {
      if (inFlight.endpoint !== ENDPOINT_CREATE_RUN || inFlight.requestFingerprint !== requestFingerprint) {
        throw new WorkspaceError(
          "CLIENT_REQUEST_ID_CONFLICT",
          "clientRequestId already used with a different request payload",
          { status: 409, retryable: false },
        );
      }
      const res = await inFlight.promise;
      return {
        run: this.#store.getRun(res.run.runId) ?? res.run,
        turn: this.#overlayLiveTurnMarkdown(res.run.runId, this.#store.getTurn(res.run.runId, res.turn.turnIndex) ?? res.turn),
        deduplicated: true,
      };
    }

    const lookup = this.#store.lookupIdempotentTurn({
      clientRequestId,
      requestFingerprint,
      endpointRouteTemplate: ENDPOINT_CREATE_RUN,
    });
    if (lookup.kind === "conflict") {
      throw new WorkspaceError(
        "CLIENT_REQUEST_ID_CONFLICT",
        "clientRequestId already used with a different request payload",
        { status: 409, retryable: false },
      );
    }
    if (lookup.kind === "hit") {
      return {
        run: lookup.run,
        turn: this.#overlayLiveTurnMarkdown(lookup.run.runId, lookup.turn),
        deduplicated: true,
      };
    }

    const workPromise = (async () => {
      // Step 2: Resolve provider & check enabled.
      const targetProviderId = providerId ?? this.#store.getDefaultProviderId();
      if (!targetProviderId) {
        throw new WorkspaceError("PROVIDER_NOT_ENABLED", "No enabled default agent provider configured", {
          status: 409,
          retryable: false,
        });
      }
      const spec = getProviderSpec(targetProviderId);
      if (!spec) {
        throw new WorkspaceError("AGENT_PROVIDER_NOT_FOUND", `Unknown agent provider: ${String(targetProviderId)}`, {
          status: 404,
        });
      }
      const conn = this.#store.getConnection(targetProviderId);
      if (!conn || !conn.enabled) {
        throw new WorkspaceError("PROVIDER_NOT_ENABLED", `Agent provider '${targetProviderId}' is not enabled`, {
          status: 409,
          retryable: false,
        });
      }

      // Step 3: Check active concurrency cap.
      if (!this.#pool.canAcceptNewRun()) {
        throw new WorkspaceError(
          "MAX_CONCURRENT_RUNS",
          `Maximum concurrent agent runs (${this.#pool.maxConcurrentRuns}) reached`,
          { status: 429, retryable: true },
        );
      }

      // Step 4: Dual-mode spam guard (`create`).
      const resolvedSource = assertAgentRunSourceAllowed(this.#db, {
        mode: "create",
        sourceKind,
        meta,
      });

      // Step 5: Re-validate executable binary (anti-TOCTOU).
      if (conn.customBinaryPath) {
        validateCustomBinaryPath(conn.customBinaryPath, {
          zymailHome: this.#ctx.zymailHome,
          platform: this.#ctx.platform,
        });
      }
      const executable = this.#discovery.resolveRuntimeExecutable(targetProviderId, {
        customBinaryPath: conn.customBinaryPath,
      });
      if (!executable || !executable.binaryPath || !executable.transport) {
        throw new WorkspaceError("AGENT_NOT_INSTALLED", `Agent provider '${targetProviderId}' binary is not installed`, {
          status: 422,
          retryable: false,
        });
      }
      if (executable.outdated) {
        throw new WorkspaceError("AGENT_OUTDATED_BINARY", `Agent provider '${targetProviderId}' binary is outdated`, {
          status: 422,
          retryable: false,
        });
      }

      const skillHealth = probeSkillHealth({
        spec,
        sourceDir: this.#skillSourceDir,
        home: this.#ctx.home,
        env: this.#ctx.env,
        platform: this.#ctx.platform,
      });

      const runId = generateRunId();
      const turnId = generateTurnId();
      const sessionCwdKey = `cwd_${randomBytes(12).toString("hex")}`;
      const sessionCwd = ensureSessionWorkspace(sessionCwdKey, {
        tmpRoot: this.#ctx.tmpRoot,
        platform: this.#ctx.platform,
      });

      const title = typeof meta?.title === "string" ? meta.title.trim().slice(0, 200) : "";

      let slotAcquired = false;
      let created;
      try {
        this.#pool.acquireActiveSlot(runId);
        slotAcquired = true;
        created = this.#store.createRunWithInitialTurn({
          runId,
          turnId,
          clientRequestId,
          requestFingerprint,
          providerId: targetProviderId,
          transport: executable.transport,
          sessionCwdKey,
          skillReady: skillHealth === "current",
          sourceKind,
          emailId: resolvedSource.emailId,
          emailIds: resolvedSource.emailIds,
          threadId: resolvedSource.threadId,
          attachmentId: resolvedSource.attachmentId,
          title,
          prompt,
        });
      } catch (err) {
        if (slotAcquired) this.#pool.releaseActiveSlot(runId);
        throw err;
      }

      this.#startBackgroundTurn({
        runId,
        turnId,
        turnIndex: 1,
        providerId: targetProviderId,
        transport: executable.transport,
        executable,
        sessionCwd,
        existingAcpSessionId: null,
        promptText: prompt,
        previousTurns: [],
        preBoundWorker: null,
        sessionResetAlreadyResolved: false,
      });

      return {
        run: created.run,
        turn: created.turn,
        deduplicated: false,
      };
    })();

    this.#inFlightByClientRequestId.set(clientRequestId, {
      endpoint: ENDPOINT_CREATE_RUN,
      runId: null,
      requestFingerprint,
      promise: workPromise,
    });
    try {
      return await workPromise;
    } finally {
      this.#inFlightByClientRequestId.delete(clientRequestId);
    }
  }

  async continueRun(runId, { clientRequestId, prompt } = {}) {
    if (this.#closed) {
      throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
        status: 503,
        retryable: true,
      });
    }
    assertValidClientRequestId(clientRequestId);
    assertValidPrompt(prompt);

    // Step 1: Pre-check idempotency FIRST (including concurrent in-flight calls).
    const requestFingerprint = computeRequestFingerprint({
      endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
      runId,
      prompt,
    });

    const inFlight = this.#inFlightByClientRequestId.get(clientRequestId);
    if (inFlight) {
      if (
        inFlight.endpoint !== ENDPOINT_CREATE_MESSAGE
        || inFlight.runId !== runId
        || inFlight.requestFingerprint !== requestFingerprint
      ) {
        throw new WorkspaceError(
          "CLIENT_REQUEST_ID_CONFLICT",
          "clientRequestId already used with a different request payload or run",
          { status: 409, retryable: false },
        );
      }
      const res = await inFlight.promise;
      return {
        run: this.#store.getRun(res.run.runId) ?? res.run,
        turn: this.#overlayLiveTurnMarkdown(res.run.runId, this.#store.getTurn(res.run.runId, res.turn.turnIndex) ?? res.turn),
        sessionReset: res.sessionReset,
        deduplicated: true,
      };
    }

    const lookup = this.#store.lookupIdempotentTurn({
      clientRequestId,
      requestFingerprint,
      endpointRouteTemplate: ENDPOINT_CREATE_MESSAGE,
      runId,
    });
    if (lookup.kind === "conflict") {
      throw new WorkspaceError(
        "CLIENT_REQUEST_ID_CONFLICT",
        "clientRequestId already used with a different request payload or run",
        { status: 409, retryable: false },
      );
    }
    if (lookup.kind === "hit") {
      return {
        run: lookup.run,
        turn: this.#overlayLiveTurnMarkdown(lookup.run.runId, lookup.turn),
        sessionReset: lookup.sessionReset,
        deduplicated: true,
      };
    }

    // Step 2: Check run exists, not busy (including concurrent continueRun), concurrency cap, provider still enabled.
    const runInternal = this.#store.getRunInternal(runId);
    if (!runInternal) {
      throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
    }
    if (
      ACTIVE_RUN_STATUSES.has(runInternal.status)
      || this.#activeExecutions.has(runId)
      || this.#inFlightContinueRunIds.has(runId)
    ) {
      throw new WorkspaceError("RUN_BUSY", `Agent run ${runId} is currently ${runInternal.status}`, {
        status: 409,
        retryable: true,
      });
    }
    if (!this.#pool.canAcceptNewRun()) {
      throw new WorkspaceError(
        "MAX_CONCURRENT_RUNS",
        `Maximum concurrent agent runs (${this.#pool.maxConcurrentRuns}) reached`,
        { status: 429, retryable: true },
      );
    }

    const conn = this.#store.getConnection(runInternal.providerId);
    if (!conn || !conn.enabled) {
      throw new WorkspaceError("PROVIDER_NOT_ENABLED", `Agent provider '${runInternal.providerId}' is not enabled`, {
        status: 409,
        retryable: false,
      });
    }

    // Step 3: Re-check spam guard (`continue` mode).
    assertAgentRunSourceAllowed(this.#db, {
      mode: "continue",
      run: runInternal,
    });

    // Step 4: Re-validate executable binary.
    if (conn.customBinaryPath) {
      validateCustomBinaryPath(conn.customBinaryPath, {
        zymailHome: this.#ctx.zymailHome,
        platform: this.#ctx.platform,
      });
    }
    const executable = this.#discovery.resolveRuntimeExecutable(runInternal.providerId, {
      customBinaryPath: conn.customBinaryPath,
    });
    if (!executable || !executable.binaryPath || !executable.transport) {
      throw new WorkspaceError("AGENT_NOT_INSTALLED", `Agent provider '${runInternal.providerId}' binary is not installed`, {
        status: 422,
        retryable: false,
      });
    }
    if (executable.outdated) {
      throw new WorkspaceError("AGENT_OUTDATED_BINARY", `Agent provider '${runInternal.providerId}' binary is outdated`, {
        status: 422,
        retryable: false,
      });
    }

    const sessionCwd = ensureSessionWorkspace(runInternal.sessionCwdKey, {
      tmpRoot: this.#ctx.tmpRoot,
      platform: this.#ctx.platform,
    });
    const previousTurns = this.#store.getTurns(runId);

    this.#inFlightContinueRunIds.add(runId);
    const workPromise = (async () => {
      let slotAcquired = false;
      let sessionReset = false;
      let preBoundWorker = null;
      let preBoundShimPath = null;
      let nextAcpSessionId = undefined;
      let spawnedFreshSession = false;
      const effectiveTransport = executable.transport;

      const evictPreBoundWorker = async () => {
        const evicted = await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
        if (!evicted && preBoundWorker?.alive) {
          try {
            await preBoundWorker.close({ graceMs: this.#timers.processKillGraceMs });
          } catch {
            // Best-effort worker cleanup.
          }
        }
        preBoundWorker = null;
      };

      try {
        this.#pool.acquireActiveSlot(runId);
        slotAcquired = true;

        if (effectiveTransport === "headless") {
          sessionReset = true;
          if (runInternal.transport === "acp") {
            // ACP -> Headless downgrade: evict any warm ACP worker and clear acp_session_id atomically.
            await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
            nextAcpSessionId = null;
          }
        } else if (runInternal.transport === "headless") {
          // B-16: Upgrading a previously headless run to ACP starts a fresh ACP
          // session (`session/new`) with `sessionReset = true` + compacted history.
          const prepared = await this.#prepareAcpWorkerAndSession({
            runId,
            providerId: runInternal.providerId,
            executable,
            sessionCwd,
            existingAcpSessionId: null,
            persistSessionId: false,
          });
          preBoundWorker = prepared.worker;
          preBoundShimPath = prepared.shimPath;
          nextAcpSessionId = prepared.sessionId;
          spawnedFreshSession = true;
          sessionReset = true;
        } else {
          const warmWorker = this.#pool.getWorker(runId);
          const warmBinaryMtimeMs = this.#pool.getWorkerBinaryMtimeMs?.(runId)
            ?? warmWorker?.binaryMtimeMs
            ?? null;
          if (
            warmWorker
            && warmWorker.acpSessionId
            && warmWorker.binaryPath === executable.binaryPath
            && warmBinaryMtimeMs === (executable.mtimeMs ?? null)
          ) {
            this.#pool.markWorkerBusy(runId);
            preBoundWorker = warmWorker;
            preBoundShimPath = warmWorker.shimPath ?? null;
            sessionReset = false;
          } else {
            if (warmWorker) {
              await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
            }
            // Spawn a fresh worker and resolve resume/load/new now so `session_reset`
            // is deterministically persisted and returned in the HTTP response.
            const prepared = await this.#prepareAcpWorkerAndSession({
              runId,
              providerId: runInternal.providerId,
              executable,
              sessionCwd,
              existingAcpSessionId: runInternal.acpSessionId,
              persistSessionId: false,
            });
            preBoundWorker = prepared.worker;
            preBoundShimPath = prepared.shimPath;
            nextAcpSessionId = prepared.sessionId;
            spawnedFreshSession = true;
            sessionReset = prepared.sessionReset;
          }
        }

        // R2-B10: Re-verify runtime open & provider still enabled right before DB commit.
        if (this.#closed) {
          if (preBoundWorker) await evictPreBoundWorker();
          throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
            status: 503,
            retryable: true,
          });
        }
        if (!this.#store.getConnection(runInternal.providerId)?.enabled) {
          if (preBoundWorker) await evictPreBoundWorker();
          throw new WorkspaceError("PROVIDER_NOT_ENABLED", `Agent provider '${runInternal.providerId}' is not enabled`, {
            status: 409,
            retryable: false,
          });
        }

        const turnId = generateTurnId();
        const created = this.#store.createFollowUpTurn({
          runId,
          turnId,
          clientRequestId,
          requestFingerprint,
          prompt,
          sessionReset,
          transport: effectiveTransport !== runInternal.transport ? effectiveTransport : null,
          acpSessionId: nextAcpSessionId,
        });

        if (created.deduplicated) {
          if (slotAcquired) this.#pool.releaseActiveSlot(runId);
          if (spawnedFreshSession) {
            await evictPreBoundWorker();
          } else if (preBoundWorker && preBoundWorker.alive) {
            this.#pool.markWorkerIdle(runId);
          }
          return {
            run: created.run,
            turn: this.#overlayLiveTurnMarkdown(runId, created.turn),
            sessionReset: created.sessionReset,
            deduplicated: true,
          };
        }

        // Broadcast the persisted `turn_started` event to any already-connected SSE clients.
        this.#broadcastDiscreteEvent(runId, created.event);

        // Headless driver prepends `<zymail_readonly_cli_guide>` + deterministic compacted history itself;
        // only pre-prepend compacted history here for ACP `session/new` fallback / upgrade turns.
        const effectivePrompt = (effectiveTransport !== "headless" && sessionReset)
          ? this.#prependCompactedHistory(previousTurns, prompt)
          : prompt;

        this.#startBackgroundTurn({
          runId,
          turnId,
          turnIndex: created.turn.turnIndex,
          providerId: runInternal.providerId,
          transport: effectiveTransport,
          executable,
          sessionCwd,
          existingAcpSessionId: effectiveTransport === "acp"
            ? (nextAcpSessionId ?? (runInternal.transport === "acp" ? runInternal.acpSessionId : null))
            : null,
          promptText: effectivePrompt,
          previousTurns,
          preBoundWorker,
          preBoundShimPath,
          sessionResetAlreadyResolved: true,
        });

        return {
          run: created.run,
          turn: created.turn,
          sessionReset,
          deduplicated: false,
        };
      } catch (error) {
        if (slotAcquired) {
          this.#pool.releaseActiveSlot(runId);
        }
        let classified = null;
        if (effectiveTransport === "acp") {
          classified = classifyAcpError(error, preBoundWorker?.stderr || "", { home: this.#ctx.home });
          if (classified.code === "AGENT_AUTH_REQUIRED") {
            this.#discovery.markAuthRequired(runInternal.providerId);
          } else if (classified.code === "AGENT_OUTDATED_BINARY") {
            this.#discovery.markBinaryOutdated(executable.binaryPath, executable.mtimeMs);
          }
        }
        const shouldEvict = spawnedFreshSession
          || this.#closed
          || classified?.code === "AGENT_AUTH_REQUIRED"
          || classified?.code === "AGENT_OUTDATED_BINARY";
        if (shouldEvict) {
          await evictPreBoundWorker();
        } else if (preBoundWorker && preBoundWorker.alive) {
          this.#pool.markWorkerIdle(runId);
        }
        throw error;
      }
    })();

    this.#inFlightByClientRequestId.set(clientRequestId, {
      endpoint: ENDPOINT_CREATE_MESSAGE,
      runId,
      requestFingerprint,
      promise: workPromise,
    });
    try {
      return await workPromise;
    } finally {
      this.#inFlightByClientRequestId.delete(clientRequestId);
      this.#inFlightContinueRunIds.delete(runId);
    }
  }

  listRuns(query = {}) {
    return this.#store.listRuns(query);
  }

  getRunDetail(runId, query = {}) {
    const detail = this.#store.getRunDetail(runId, query);
    if (!detail) {
      throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
    }
    const active = this.#activeExecutions.get(runId);
    const turns = detail.turns.map((turn) => this.#overlayLiveTurnMarkdown(runId, turn));
    const pendingPermissions = active?.permissionController?.listPendingDtos() ?? [];
    return {
      ...detail,
      turns,
      pendingPermissions,
    };
  }

  /**
   * Subscribe to a run's SSE stream with synchronous atomic snapshot capture
   * `(snapshotSeq, snapshotTurnIndex, snapshotActiveMarkdownLength)` and
   * turn-bound `text_delta` filtering (04 §5.3 #2).
   */
  subscribeRunStream(runId, { afterSeq = 0, onEvent, onClose = null } = {}) {
    if (this.#closed) {
      throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
        status: 503,
        retryable: false,
      });
    }
    if (typeof onEvent !== "function") {
      throw new TypeError("subscribeRunStream requires an onEvent callback");
    }
    const parsedAfterSeq = Number(afterSeq);
    if (!Number.isInteger(parsedAfterSeq) || parsedAfterSeq < 0) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", "afterSeq must be a non-negative integer", { status: 400 });
    }
    const run = this.#store.getRun(runId);
    if (!run) {
      throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
    }

    // ── Synchronous atomic critical section (NO await!) ─────────────────────
    const snapshotSeq = this.#store.getLatestEventSeq(runId);
    const active = this.#activeExecutions.get(runId) ?? null;
    const snapshotTurnIndex = active ? active.turnIndex : 0;
    const snapshotActiveMarkdownLength = active ? active.assistantMarkdown.length : 0;
    const turns = this.#store.getTurns(runId).map((turn) => this.#overlayLiveTurnMarkdown(runId, turn));
    const pendingPermissions = active?.permissionController?.listPendingDtos() ?? [];
    // Fetch missed events BEFORE invoking `onEvent` so any DB error throws pre-hijack.
    const missedEvents = this.#store.getEventsAfter(runId, parsedAfterSeq, snapshotSeq);

    // 1. Emit initial `snapshot` frame (no SSE id).
    onEvent({
      event: "snapshot",
      id: null,
      data: {
        snapshotSeq,
        run,
        turns,
        pendingPermissions,
      },
    });

    // 2. Replay discrete persisted events in (afterSeq, snapshotSeq].
    for (const ev of missedEvents) {
      onEvent({
        event: ev.eventType,
        id: String(ev.seq),
        data: ev.payload,
      });
    }

    // 3. Register subscriber synchronously so zero live events or deltas are lost.
    const subscriber = {
      snapshotSeq,
      snapshotTurnIndex,
      snapshotActiveMarkdownLength,
      onEvent,
      onClose,
    };
    let set = this.#subscribers.get(runId);
    if (!set) {
      set = new Set();
      this.#subscribers.set(runId, set);
    }
    set.add(subscriber);
    // ────────────────────────────────────────────────────────────────────────

    return () => {
      const current = this.#subscribers.get(runId);
      if (!current) return;
      current.delete(subscriber);
      if (current.size === 0) {
        this.#subscribers.delete(runId);
      }
    };
  }

  resolvePermission(runId, reqId, decision) {
    if (this.#closed) {
      throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
        status: 503,
        retryable: true,
      });
    }
    if (!["allow_once", "allow_session", "deny"].includes(decision)) {
      throw new WorkspaceError("INVALID_AGENT_REQUEST", `Invalid permission decision: ${String(decision)}`, {
        status: 400,
      });
    }
    const run = this.#store.getRun(runId);
    if (!run) {
      throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
    }

    const active = this.#activeExecutions.get(runId);
    if (active?.permissionController) {
      const res = active.permissionController.resolvePermission(reqId, decision);
      if (res.ok) {
        const latestRun = this.#store.getRun(runId);
        return { ok: true, status: latestRun.status };
      }
      if (res.alreadyResolved) {
        throw new WorkspaceError("PERMISSION_ALREADY_RESOLVED", `Permission ${reqId} was already resolved`, {
          status: 409,
          retryable: false,
        });
      }
    }

    // Fall back to persisted `agent_run_events` lookup (no unbounded in-memory set).
    if (this.#store.hasPermissionRequestEvent(runId, reqId)) {
      throw new WorkspaceError("PERMISSION_ALREADY_RESOLVED", `Permission ${reqId} was already resolved`, {
        status: 409,
        retryable: false,
      });
    }

    throw new WorkspaceError("PERMISSION_REQUEST_NOT_FOUND", `Permission request not found: ${reqId}`, {
      status: 404,
      retryable: false,
    });
  }

  async cancelRun(runId, { cancelledBy = "user" } = {}) {
    if (this.#closed) {
      throw new WorkspaceError("AGENT_RUNTIME_CLOSED", "Agent runtime is shutting down", {
        status: 503,
        retryable: true,
      });
    }
    const run = this.#store.getRun(runId);
    if (!run) {
      throw new WorkspaceError("AGENT_RUN_NOT_FOUND", `Agent run not found: ${runId}`, { status: 404 });
    }
    if (!ACTIVE_RUN_STATUSES.has(run.status)) {
      return { ok: true, status: run.status };
    }

    const active = this.#activeExecutions.get(runId);
    if (!active) {
      const res = this.#store.cancelTurnAndRun(runId, null, { cancelledBy });
      if (res.event) this.#broadcastDiscreteEvent(runId, res.event);
      this.#notifyRealtimeForArtifacts({
        artifactsAdded: res.artifactsAdded,
        artifactsRemoved: res.artifactsRemoved,
      });
      return { ok: true, status: res.run.status };
    }

    if (active.cancelPromise) {
      return active.cancelPromise;
    }

    active.cancelling = true;
    active.cancelledBy = cancelledBy;
    active.clearTurnTimer();

    // 1. Immediately resolve all pending permission requests with `cancelled`.
    active.permissionController?.cancelAllPending();

    const cancelWork = (async () => {
      // 2. Abort FIRST, then fire-and-forget graceful cancel so a blocked pipe
      // cannot deadlock before CANCEL_ACP_GRACE_MS.
      active.abortController?.abort?.();
      if (active.worker?.alive) {
        try {
          void Promise.resolve(active.worker.sendCancel()).catch(() => {});
        } catch {
          // Ignore synchronous cancel send errors.
        }
      }

      // 3. Wait up to CANCEL_ACP_GRACE_MS (3000ms) for clean turn settlement.
      let graceTimer = null;
      const settledInGrace = await Promise.race([
        active.donePromise.then(() => true),
        new Promise((r) => {
          graceTimer = setTimeout(() => r(false), Math.max(1, this.#timers.cancelAcpGraceMs));
          graceTimer.unref?.();
        }),
      ]).finally(() => {
        if (graceTimer) clearTimeout(graceTimer);
      });

      // 4. Escalate to process tree termination if agent ignored cancel / hung,
      // and always await donePromise before finalizing/returning.
      if (!settledInGrace) {
        if (!active.settled) {
          if (active.transport === "headless") {
            await this.#headlessDriver?.cancelRun?.(runId, { graceMs: this.#timers.processKillGraceMs });
          } else {
            await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
          }
        }
        await active.donePromise;
      }

      // 5. Ensure terminal DB state is committed atomically.
      this.#finalizeCancelled(active, cancelledBy);

      const latest = this.#store.getRun(runId);
      return { ok: true, status: latest.status };
    })();

    active.cancelPromise = cancelWork;
    return cancelWork;
  }

  /**
   * Synchronous sanitized status summary for `status-service.js` (06 §7.2).
   */
  getSanitizedStatusSummary() {
    const totals = this.#store.getStatusTotals();
    return {
      default_provider_id: totals.default_provider_id,
      enabled_providers: totals.enabled_providers,
      active_runs: totals.active_runs,
      warm_workers: this.#pool.warmWorkerCount,
      totals_by_status: totals.totals_by_status,
      last_error_code: totals.last_error_code,
    };
  }

  async close({ graceMs = this.#timers.processKillGraceMs } = {}) {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#shutdownController.abort();

    this.#closePromise = (async () => {
      if (this.#retentionTimer) {
        clearInterval(this.#retentionTimer);
        this.#retentionTimer = null;
      }

      const activeDonePromises = [];
      for (const active of this.#activeExecutions.values()) {
        active.cancelling = true;
        active.clearTurnTimer();
        active.permissionController?.cancelAllPending();
        active.abortController?.abort?.();
        if (active.donePromise) {
          activeDonePromises.push(active.donePromise);
        }
      }

      for (const set of this.#subscribers.values()) {
        for (const sub of set) {
          try {
            sub.onClose?.();
          } catch {
            // Ignore subscriber close errors.
          }
        }
      }
      this.#subscribers.clear();

      await Promise.allSettled([
        this.#pool.close({ graceMs }),
        this.#headlessDriver?.close?.({ graceMs }),
        ...activeDonePromises,
        ...this.#inFlightLifecycle,
      ]);
      this.#store.clearMarkdownFlushes({ flush: true });
      this.#activeExecutions.clear();
    })();
    return this.#closePromise;
  }

  // ---------------------------------------------------------------------------
  // Internal Execution Engine
  // ---------------------------------------------------------------------------

  #overlayLiveTurnMarkdown(runId, turn) {
    if (!turn) return turn;
    const active = this.#activeExecutions.get(runId);
    if (active && active.turnIndex === turn.turnIndex) {
      return { ...turn, assistantMarkdown: active.assistantMarkdown };
    }
    return turn;
  }

  #prependCompactedHistory(previousTurns, prompt) {
    const prefix = buildCompactedHistoryPrefix(previousTurns);
    if (!prefix) return prompt;
    return `${prefix}\nCurrent user request:\n${prompt}`;
  }

  #prepareAcpWorkerAndSession({
    runId,
    providerId,
    executable,
    sessionCwd,
    existingAcpSessionId,
    persistSessionId = true,
    signal = null,
  }) {
    const work = (async () => {
      const { signal: combinedSignal, cleanup: cleanupCombined } = combineAbortSignals(
        this.#shutdownController.signal,
        signal,
      );
      const assertNotAborted = () => {
        if (combinedSignal?.aborted || this.#closed) {
          throw new WorkspaceError("AGENT_RUN_CANCELLED", "Agent run was cancelled during worker setup", {
            status: 499,
            retryable: false,
          });
        }
      };

      let onPrepareAbort = null;
      let worker = null;
      try {
        assertNotAborted();

        const { shimDir, shimPath } = ensureManagedCliShimDir({
          transport: "acp",
          cliEntryPath: this.#cliEntryPath,
          platform: this.#ctx.platform,
          tmpRoot: this.#ctx.tmpRoot,
        });
        const childEnv = buildAgentChildEnv({
          baseEnv: this.#ctx.env,
          zymailHome: this.#ctx.zymailHome,
          transport: "acp",
          runId,
          shimDir,
          sessionCwd,
          home: this.#ctx.home,
          platform: this.#ctx.platform,
        });

        assertNotAborted();

        worker = createAcpWorker({
          runId,
          providerId,
          binary: executable.binaryPath,
          binaryMtimeMs: executable.mtimeMs ?? null,
          args: executable.args,
          cwd: sessionCwd,
          env: childEnv,
          debug: this.#ctx.env?.ZYMAIL_DEBUG_AGENT === "1",
          home: this.#ctx.home,
          appVersion: this.#appVersion,
          platform: this.#ctx.platform,
          zymailHome: this.#ctx.zymailHome,
          processKillGraceMs: this.#timers.processKillGraceMs,
          onExit: () => {
            this.#pool.handleWorkerExited(runId, worker);
          },
          onAvailableCommandsUpdate: (commands) => {
            const ready = Array.isArray(commands) && commands.some((c) => c?.name === "zy-mail");
            if (ready) {
              this.#handleSkillReadyFromCommands(runId);
            }
          },
        });
        worker.shimPath = shimPath;
        if (!("binaryPath" in worker)) {
          worker.binaryPath = executable.binaryPath;
        }

        if (combinedSignal) {
          onPrepareAbort = () => {
            void this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs })
              .then((evicted) => {
                if (!evicted && worker.alive) {
                  return worker.close({ graceMs: this.#timers.processKillGraceMs }).catch(() => {});
                }
                return undefined;
              })
              .catch(() => {});
          };
          combinedSignal.addEventListener("abort", onPrepareAbort, { once: true });
        }

        assertNotAborted();
        await this.#pool.registerWorker(runId, providerId, worker, {
          binaryMtimeMs: executable.mtimeMs ?? null,
        });
        assertNotAborted();
        await worker.initialize({ timeoutMs: this.#timers.handshakeTimeoutMs, signal: combinedSignal });
        assertNotAborted();
        const { sessionId, sessionReset } = await worker.ensureSession({
          existingSessionId: existingAcpSessionId,
          timeoutMs: this.#timers.handshakeTimeoutMs,
          signal: combinedSignal,
        });
        assertNotAborted();
        if (persistSessionId) {
          this.#store.setRunAcpSessionId(runId, sessionId);
        }
        return { worker, sessionId, sessionReset, shimPath };
      } catch (error) {
        if (worker) {
          const evicted = await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
          if (!evicted && worker.alive) {
            try {
              await worker.close({ graceMs: this.#timers.processKillGraceMs });
            } catch {
              // Best-effort worker cleanup.
            }
          }
        }
        throw error;
      } finally {
        if (combinedSignal && onPrepareAbort) {
          combinedSignal.removeEventListener("abort", onPrepareAbort);
        }
        cleanupCombined();
      }
    })();
    return this.#trackLifecycle(work);
  }

  #handleSkillReadyFromCommands(runId) {
    if (this.#closed) return;
    try {
      const run = this.#store.getRun(runId);
      if (!run || run.skillReady) return;
      this.#store.setRunSkillReady(runId, true);
      const active = this.#activeExecutions.get(runId);
      const turnIndex = active?.turnIndex ?? run.latestTurnIndex;
      const ev = this.#store.appendEvent(runId, turnIndex, "skill_status_updated", {
        skillReady: true,
        source: "available_commands_update",
      });
      this.#broadcastDiscreteEvent(runId, ev);
    } catch {
      // Ignore late async notifications after teardown.
    }
  }

  #startBackgroundTurn({
    runId,
    turnId,
    turnIndex,
    providerId,
    transport,
    executable,
    sessionCwd,
    existingAcpSessionId,
    promptText,
    previousTurns,
    preBoundWorker,
    preBoundShimPath = null,
    sessionResetAlreadyResolved,
  }) {
    let resolveDone;
    const donePromise = new Promise((resolveFn) => {
      resolveDone = resolveFn;
    });

    const active = {
      runId,
      turnId,
      turnIndex,
      providerId,
      transport,
      assistantMarkdown: "",
      worker: preBoundWorker ?? null,
      shimPath: preBoundShimPath ?? preBoundWorker?.shimPath ?? null,
      permissionController: null,
      abortController: new AbortController(),
      settled: false,
      cancelling: false,
      cancelledBy: "user",
      timedOut: false,
      timeoutCleanupPromise: null,
      cancelPromise: null,
      donePromise,
      remainingTurnBudgetMs: this.#timers.turnExecutionTimeoutMs,
      turnTimer: null,
      turnTimerStartedAt: null,
      turnTimerPaused: false,
      startTurnTimer: null,
      pauseTurnTimer: null,
      resumeTurnTimer: null,
      clearTurnTimer: null,
    };

    const onTurnTimeout = () => {
      if (active.settled || active.cancelling || this.#closed) return;
      active.timedOut = true;
      active.clearTurnTimer();
      active.permissionController?.cancelAllPending();
      active.abortController.abort();
      active.timeoutCleanupPromise = (async () => {
        try {
          if (active.transport === "headless") {
            await this.#headlessDriver?.cancelRun?.(runId, { graceMs: this.#timers.processKillGraceMs });
          } else {
            await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
          }
        } catch {
          // Best-effort process cleanup.
        }
        try {
          this.#finalizeFailed(active, {
            errorCode: "AGENT_TURN_TIMEOUT",
            errorMessage: "Agent turn execution timed out",
            retryable: true,
          });
        } catch (err) {
          console.warn(
            `[agent-runtime] WARN finalizeFailed on timeout threw for ${runId}: ${sanitizeDisplayText(err?.message || String(err), { home: this.#ctx.home, maxChars: 1024 })}`,
          );
        }
      })();
    };

    active.startTurnTimer = () => {
      if (active.settled || active.cancelling) return;
      active.turnTimerPaused = false;
      active.turnTimerStartedAt = this.#nowFn();
      active.turnTimer = setTimeout(onTurnTimeout, Math.max(1, active.remainingTurnBudgetMs));
      active.turnTimer.unref?.();
    };

    active.pauseTurnTimer = () => {
      if (active.turnTimerPaused || !active.turnTimer) return;
      active.turnTimerPaused = true;
      clearTimeout(active.turnTimer);
      active.turnTimer = null;
      const elapsed = Math.max(0, this.#nowFn() - (active.turnTimerStartedAt ?? this.#nowFn()));
      active.remainingTurnBudgetMs = Math.max(1, active.remainingTurnBudgetMs - elapsed);
    };

    active.resumeTurnTimer = () => {
      if (!active.turnTimerPaused || active.settled || active.cancelling) return;
      active.turnTimerPaused = false;
      active.turnTimerStartedAt = this.#nowFn();
      active.turnTimer = setTimeout(onTurnTimeout, Math.max(1, active.remainingTurnBudgetMs));
      active.turnTimer.unref?.();
    };

    active.clearTurnTimer = () => {
      if (active.turnTimer) {
        clearTimeout(active.turnTimer);
        active.turnTimer = null;
      }
      active.turnTimerPaused = false;
    };

    this.#activeExecutions.set(runId, active);

    const runAsync = async () => {
      try {
        if (transport === "headless") {
          await this.#runHeadlessTurn(active, { executable, sessionCwd, promptText, previousTurns });
          return;
        }

        // ACP turn execution.
        let worker = preBoundWorker ?? this.#pool.getWorker(runId);
        let shimPath = active.shimPath ?? worker?.shimPath ?? null;
        let effectivePrompt = promptText;

        if (!worker) {
          const prepared = await this.#prepareAcpWorkerAndSession({
            runId,
            providerId,
            executable,
            sessionCwd,
            existingAcpSessionId,
            persistSessionId: true,
            signal: active.abortController.signal,
          });
          worker = prepared.worker;
          shimPath = prepared.shimPath;
          if (!sessionResetAlreadyResolved && prepared.sessionReset) {
            effectivePrompt = this.#prependCompactedHistory(previousTurns, promptText);
          }
        } else {
          this.#pool.markWorkerBusy(runId);
          if (!shimPath) {
            const ensured = ensureManagedCliShimDir({
              transport: "acp",
              cliEntryPath: this.#cliEntryPath,
              platform: this.#ctx.platform,
              tmpRoot: this.#ctx.tmpRoot,
            });
            shimPath = ensured.shimPath;
            worker.shimPath = shimPath;
          }
          if (!worker.acpSessionId) {
            const { sessionId, sessionReset } = await worker.ensureSession({
              existingSessionId: existingAcpSessionId,
              timeoutMs: this.#timers.handshakeTimeoutMs,
              signal: active.abortController.signal,
            });
            this.#store.setRunAcpSessionId(runId, sessionId);
            if (!sessionResetAlreadyResolved && sessionReset) {
              effectivePrompt = this.#prependCompactedHistory(previousTurns, promptText);
            }
          }
        }

        active.worker = worker;
        active.shimPath = shimPath;

        if (active.cancelling) {
          this.#finalizeCancelled(active, active.cancelledBy);
          return;
        }
        if (active.timedOut || active.abortController.signal.aborted) return;

        const allowedExecutablePaths = shimPath ? [shimPath] : [];

        active.permissionController = new TurnPermissionController({
          runId,
          turnIndex,
          sessionCwd,
          attachmentRoot: this.#ctx.attachmentRoot,
          db: this.#db,
          home: this.#ctx.home,
          platform: this.#ctx.platform,
          allowedExecutablePaths,
          allowSessionScopes: worker.allowSessionScopes,
          maxPermissionsPerTurn: this.#timers.maxPermissionsPerTurn,
          permissionTimeoutMs: this.#timers.permissionWaitTimeoutMs,
          nowFn: this.#nowFn,
          onEnterWaitingPermission: () => {
            if (this.#closed || active.settled) return;
            active.pauseTurnTimer();
            this.#store.setWaitingPermission(runId, turnIndex);
          },
          onLeaveWaitingPermission: () => {
            if (this.#closed || active.settled) return;
            try {
              this.#store.setRunningFromPermission(runId, turnIndex);
            } finally {
              active.resumeTurnTimer();
            }
          },
          onAuditEvent: (eventType, payload) => {
            if (this.#closed || active.settled) return;
            const ev = this.#store.appendEvent(runId, turnIndex, eventType, payload);
            this.#broadcastDiscreteEvent(runId, ev);
          },
        });

        active.startTurnTimer();

        const turnResult = await worker.runPromptTurn({
          promptText: effectivePrompt,
          turnIndex,
          signal: active.abortController.signal,
          onTextDelta: ({ turnIndex: ti, offset, delta, assistantMarkdown }) => {
            if (this.#closed || active.settled) return;
            active.assistantMarkdown = assistantMarkdown;
            this.#store.scheduleMarkdownFlush(runId, ti, assistantMarkdown, this.#timers.markdownFlushIntervalMs);
            this.#broadcastTextDelta(runId, { turnIndex: ti, offset, delta });
          },
          onToolCall: (info) => {
            if (this.#closed || active.settled) return;
            const classified = classifyToolCallPermission({
              toolCall: info,
              sessionCwd,
              attachmentRoot: this.#ctx.attachmentRoot,
              db: this.#db,
              home: this.#ctx.home,
              platform: this.#ctx.platform,
              allowedExecutablePaths,
            });
            info.policyLevel = classified.level;
            info.scopeKey = classified.scopeKey;
            const level = classified.level === "L1" ? "L1" : "L2";
            const ev = this.#store.appendEvent(runId, turnIndex, "tool_call", {
              turnIndex,
              callId: info.callId,
              title: info.title,
              commandDisplay: info.commandDisplay,
              level,
            });
            this.#broadcastDiscreteEvent(runId, ev);
          },
          onToolResult: ({ callId, ok, durationMs, summary, toolInfo }) => {
            if (this.#closed || active.settled) return;
            if (toolInfo) {
              const reclassified = classifyToolCallPermission({
                toolCall: toolInfo,
                sessionCwd,
                attachmentRoot: this.#ctx.attachmentRoot,
                db: this.#db,
                home: this.#ctx.home,
                platform: this.#ctx.platform,
                allowedExecutablePaths,
              });
              toolInfo.policyLevel = reclassified.level;
              toolInfo.scopeKey = reclassified.scopeKey;
            }
            const syncResult = this.#store.syncArtifacts(runId);
            const payload = {
              turnIndex,
              callId,
              ok,
              durationMs,
              summary,
            };
            const addedDrafts = syncResult.artifactsAdded.draftIds;
            const addedTodos = syncResult.artifactsAdded.todoIds;
            if (addedDrafts.length > 0 || addedTodos.length > 0) {
              payload.artifactsAdded = {};
              if (addedDrafts.length > 0) payload.artifactsAdded.draftIds = addedDrafts;
              if (addedTodos.length > 0) payload.artifactsAdded.todoIds = addedTodos;
            }
            const ev = this.#store.appendEvent(runId, turnIndex, "tool_result", payload);
            this.#broadcastDiscreteEvent(runId, ev);
            this.#notifyRealtimeForArtifacts({
              artifactsAdded: syncResult.artifactsAdded,
              artifactsRemoved: syncResult.artifactsRemoved,
              l2ScopeKey: toolInfo?.policyLevel === "L2" ? toolInfo?.scopeKey : null,
              toolOk: ok,
            });
          },
          onPermissionRequest: (params) => {
            if (this.#closed || active.settled) {
              return Promise.resolve({ outcome: { outcome: "cancelled" } });
            }
            return active.permissionController.handlePermissionRequest(params);
          },
          onUnauthorizedReverseCall: (method) => {
            console.warn(
              `[agent-runtime] WARN rejected unauthorized reverse RPC '${method}' from ${providerId} (runId=${runId})`,
            );
          },
        });

        active.clearTurnTimer();

        if (active.cancelling || turnResult.stopReason === "cancelled") {
          this.#finalizeCancelled(active, active.cancelledBy);
          return;
        }
        if (active.timedOut) return;

        // Real model turn completed -> promote provider auth state to `verified`.
        this.#discovery.markAuthVerified(providerId);
        this.#finalizeCompleted(active, {
          stopReason: turnResult.stopReason,
          usage: turnResult.usage,
        });
      } catch (error) {
        active.clearTurnTimer();
        active.permissionController?.cancelAllPending();
        if (active.timeoutCleanupPromise) {
          await active.timeoutCleanupPromise;
        }
        if (active.cancelling) {
          try {
            this.#finalizeCancelled(active, active.cancelledBy);
          } catch (finalizeError) {
            console.warn(
              `[agent-runtime] WARN finalizeCancelled threw for ${runId}: ${sanitizeDisplayText(finalizeError?.message || String(finalizeError), { home: this.#ctx.home, maxChars: 1024 })}`,
            );
          }
          return;
        }
        if (active.timedOut) return;

        const classified = classifyAcpError(error, active.worker?.stderr || "", { home: this.#ctx.home });
        if (classified.code === "AGENT_AUTH_REQUIRED") {
          this.#discovery.markAuthRequired(providerId);
          if (active.worker) {
            await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
            active.worker = null;
          }
        } else if (classified.code === "AGENT_OUTDATED_BINARY") {
          this.#discovery.markBinaryOutdated(executable.binaryPath, executable.mtimeMs);
          if (active.worker) {
            await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
            active.worker = null;
          }
        }

        // Evict broken worker on unhandled failure so next retry starts fresh.
        if (active.worker && !active.worker.alive) {
          this.#pool.handleWorkerExited(runId, active.worker);
        }

        try {
          this.#finalizeFailed(active, {
            errorCode: classified.code || "AGENT_EXECUTION_FAILED",
            errorMessage: sanitizeDisplayText(classified.message || "Agent turn failed", { home: this.#ctx.home, maxChars: 1024 }),
            retryable: Boolean(classified.retryable),
          });
        } catch (finalizeError) {
          console.warn(
            `[agent-runtime] WARN finalizeFailed threw for ${runId}: ${sanitizeDisplayText(finalizeError?.message || String(finalizeError), { home: this.#ctx.home, maxChars: 1024 })}`,
          );
        }
      } finally {
        try {
          active.clearTurnTimer();
          active.permissionController?.cancelAllPending();
          if (active.timeoutCleanupPromise) {
            try {
              await active.timeoutCleanupPromise;
            } catch (err) {
              console.warn(
                `[agent-runtime] WARN timeout cleanup failed for ${runId}: ${sanitizeDisplayText(err?.message || String(err), { home: this.#ctx.home, maxChars: 1024 })}`,
              );
            }
          }
          if (active.worker?.alive && active.worker.acpSessionId && !active.timedOut && !this.#closed) {
            this.#pool.markWorkerIdle(runId);
          } else if (active.worker && !active.worker.acpSessionId) {
            try {
              await this.#pool.evictWorker(runId, { graceMs: this.#timers.processKillGraceMs });
            } catch (err) {
              console.warn(
                `[agent-runtime] WARN worker eviction failed for ${runId}: ${sanitizeDisplayText(err?.message || String(err), { home: this.#ctx.home, maxChars: 1024 })}`,
              );
            }
          }
        } finally {
          this.#activeExecutions.delete(runId);
          this.#pool.releaseActiveSlot(runId);
          resolveDone();
        }
      }
    };

    void runAsync().catch(() => {});
  }

  async #runHeadlessTurn(active, { executable, sessionCwd, promptText, previousTurns }) {
    if (!this.#headlessDriver || typeof this.#headlessDriver.runTurn !== "function") {
      throw new WorkspaceError(
        "AGENT_EXECUTION_FAILED",
        "Headless CLI driver is not configured on this runtime instance",
        { status: 500, retryable: false },
      );
    }

    const { shimDir, shimPath } = ensureManagedCliShimDir({
      transport: "headless",
      cliEntryPath: this.#cliEntryPath,
      platform: this.#ctx.platform,
      tmpRoot: this.#ctx.tmpRoot,
    });
    active.shimPath = shimPath;
    const childEnv = buildAgentChildEnv({
      baseEnv: this.#ctx.env,
      zymailHome: this.#ctx.zymailHome,
      transport: "headless",
      runId: active.runId,
      shimDir,
      sessionCwd,
      home: this.#ctx.home,
      platform: this.#ctx.platform,
    });

    active.startTurnTimer();

    const result = await this.#headlessDriver.runTurn({
      runId: active.runId,
      turnIndex: active.turnIndex,
      providerId: active.providerId,
      binary: executable.binaryPath,
      args: executable.args,
      cwd: sessionCwd,
      env: childEnv,
      home: this.#ctx.home,
      platform: this.#ctx.platform,
      zymailHome: this.#ctx.zymailHome,
      promptText,
      previousTurns,
      signal: active.abortController.signal,
      processKillGraceMs: this.#timers.processKillGraceMs,
      onTextDelta: ({ turnIndex: ti, offset, delta, assistantMarkdown }) => {
        if (this.#closed || active.settled) return;
        active.assistantMarkdown = assistantMarkdown;
        this.#store.scheduleMarkdownFlush(active.runId, ti, assistantMarkdown, this.#timers.markdownFlushIntervalMs);
        this.#broadcastTextDelta(active.runId, { turnIndex: ti, offset, delta });
      },
      onToolCall: (payload) => {
        if (this.#closed || active.settled) return;
        const ev = this.#store.appendEvent(active.runId, active.turnIndex, "tool_call", {
          turnIndex: active.turnIndex,
          ...payload,
        });
        this.#broadcastDiscreteEvent(active.runId, ev);
      },
      onToolResult: ({ callId, ok, durationMs, summary }) => {
        if (this.#closed || active.settled) return;
        const syncResult = this.#store.syncArtifacts(active.runId);
        const payload = { turnIndex: active.turnIndex, callId, ok, durationMs, summary };
        if (syncResult.artifactsAdded.draftIds.length > 0 || syncResult.artifactsAdded.todoIds.length > 0) {
          payload.artifactsAdded = {};
          if (syncResult.artifactsAdded.draftIds.length > 0) {
            payload.artifactsAdded.draftIds = syncResult.artifactsAdded.draftIds;
          }
          if (syncResult.artifactsAdded.todoIds.length > 0) {
            payload.artifactsAdded.todoIds = syncResult.artifactsAdded.todoIds;
          }
        }
        const ev = this.#store.appendEvent(active.runId, active.turnIndex, "tool_result", payload);
        this.#broadcastDiscreteEvent(active.runId, ev);
        this.#notifyRealtimeForArtifacts({
          artifactsAdded: syncResult.artifactsAdded,
          artifactsRemoved: syncResult.artifactsRemoved,
        });
      },
    });

    active.clearTurnTimer();
    if (typeof result?.assistantMarkdown === "string") {
      active.assistantMarkdown = result.assistantMarkdown;
    }
    if (active.timedOut) return;
    if (active.cancelling || result?.cancelled) {
      this.#finalizeCancelled(active, active.cancelledBy);
      return;
    }

    this.#discovery.markAuthVerified(active.providerId);
    this.#finalizeCompleted(active, {
      stopReason: result?.stopReason ?? "end_turn",
      usage: result?.usage ?? null,
    });
  }

  #finalizeCompleted(active, { stopReason = "end_turn", usage = null } = {}) {
    if (active.settled || this.#closed) return false;
    const res = this.#store.completeTurnAndRun(active.runId, active.turnIndex, {
      stopReason,
      usage,
      assistantMarkdown: active.assistantMarkdown,
    });
    active.settled = true;
    for (const ev of res.events) {
      this.#broadcastDiscreteEvent(active.runId, ev);
    }
    this.#notifyRealtimeForArtifacts({
      artifactsAdded: res.artifactsAdded,
      artifactsRemoved: res.artifactsRemoved,
    });
    return true;
  }

  #finalizeFailed(active, { errorCode, errorMessage, retryable }) {
    if (active.settled || this.#closed) return false;
    const res = this.#store.failTurnAndRun(active.runId, active.turnIndex, {
      errorCode,
      errorMessage,
      retryable,
      assistantMarkdown: active.assistantMarkdown,
    });
    active.settled = true;
    if (res.event) {
      this.#broadcastDiscreteEvent(active.runId, res.event);
    }
    this.#notifyRealtimeForArtifacts({
      artifactsAdded: res.artifactsAdded,
      artifactsRemoved: res.artifactsRemoved,
    });
    return true;
  }

  #finalizeCancelled(active, cancelledBy = "user") {
    if (active.settled || this.#closed) return false;
    const res = this.#store.cancelTurnAndRun(active.runId, active.turnIndex, {
      cancelledBy,
      assistantMarkdown: active.assistantMarkdown,
    });
    active.settled = true;
    if (res.event) {
      this.#broadcastDiscreteEvent(active.runId, res.event);
    }
    this.#notifyRealtimeForArtifacts({
      artifactsAdded: res.artifactsAdded,
      artifactsRemoved: res.artifactsRemoved,
    });
    return true;
  }

  #notifyRealtimeForArtifacts({
    artifactsAdded = { draftIds: [], todoIds: [] },
    artifactsRemoved = { draftIds: [], todoIds: [] },
    l2ScopeKey = null,
    toolOk = false,
  } = {}) {
    if (!this.#realtimeBus?.notify) return;
    const draftChanged = (artifactsAdded?.draftIds?.length ?? 0) > 0
      || (artifactsRemoved?.draftIds?.length ?? 0) > 0
      || (toolOk && typeof l2ScopeKey === "string" && l2ScopeKey.startsWith("zy-mail:draft:"));
    const todoOrLocalWriteChanged = (artifactsAdded?.todoIds?.length ?? 0) > 0
      || (artifactsRemoved?.todoIds?.length ?? 0) > 0
      || (toolOk && typeof l2ScopeKey === "string" && l2ScopeKey.startsWith("zy-mail:"));

    if (draftChanged) {
      this.#realtimeBus.notify("draft_changed");
      this.#realtimeBus.notify("data_version");
    } else if (todoOrLocalWriteChanged) {
      this.#realtimeBus.notify("data_version");
    }
  }

  #broadcastDiscreteEvent(runId, event) {
    const subs = this.#subscribers.get(runId);
    if (!subs || subs.size === 0 || !event) return;
    for (const sub of [...subs]) {
      if (event.seq <= sub.snapshotSeq) continue;
      try {
        sub.onEvent({
          event: event.eventType,
          id: String(event.seq),
          data: event.payload,
        });
      } catch {
        // Ignore broken subscriber callback.
      }
    }
  }

  #broadcastTextDelta(runId, delta) {
    const subs = this.#subscribers.get(runId);
    if (!subs || subs.size === 0) return;
    for (const sub of [...subs]) {
      // Turn-bound watermark predicate (04 §5.3 #2):
      if (delta.turnIndex < sub.snapshotTurnIndex) continue;
      if (delta.turnIndex === sub.snapshotTurnIndex && delta.offset < sub.snapshotActiveMarkdownLength) {
        continue;
      }
      try {
        sub.onEvent({
          event: "text_delta",
          id: null,
          data: delta,
        });
      } catch {
        // Ignore broken subscriber callback.
      }
    }
  }
}

export function createAgentRuntimeManager(options) {
  return new AgentRuntimeManager(options);
}

export {
  buildCompactedHistoryPrefix,
  classifyToolCallPermission,
  createAcpSessionPool,
  createDiscoveryService,
  createHeadlessDriver,
  createRunStore,
  getProviderSpec,
  listProviderSpecs,
  probeHeadlessHandshake,
};
