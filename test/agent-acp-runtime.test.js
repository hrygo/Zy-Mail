import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { SEND_REPLACEMENT_HINT } from "../src/domain/agent-handoff/cli-command-policy.js";
import {
  buildCompactedHistoryPrefix,
  formatToolResultSummary,
} from "../src/adapters/sidecar/services/agent-runtime/acp-driver.js";
import {
  CLI_WRAPPER_MARKER,
  HISTORY_MAX_BYTES,
  HISTORY_TRUNCATE_SUFFIX,
} from "../src/adapters/sidecar/services/agent-runtime/constants.js";
import {
  createDiscoveryService,
  probeCliWrapperHealth,
  probeSkillHealth,
  probeStaticAuthClue,
  validateCustomBinaryPath,
} from "../src/adapters/sidecar/services/agent-runtime/discovery.js";
import {
  buildAgentChildEnv,
  ensureSessionWorkspace,
  quoteWindowsCmdInvocation,
  redactHomePath,
} from "../src/adapters/sidecar/services/agent-runtime/env-builder.js";
import { createAgentRuntimeManager } from "../src/adapters/sidecar/services/agent-runtime/index.js";
import {
  classifyToolCallPermission,
  selectPermissionOption,
  TurnPermissionController,
} from "../src/adapters/sidecar/services/agent-runtime/permission-policy.js";
import { getProviderSpec } from "../src/adapters/sidecar/services/agent-runtime/registry.js";
import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { MOCK_ACP_AGENT_PATH, readMockAcpAudit } from "./helpers/mock-acp-agent.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SKILL_DIR = join(REPO_ROOT, "skill");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate, { timeoutMs = 6000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

/**
 * Create an executable launcher script outside `zymailHome` that starts
 * `mock-acp-agent.js` with a scenario file and audit log.
 */
function createMockAgentBinary(ctx, name, { scenario = {}, auditFile = null } = {}) {
  const binDir = join(ctx.caseRoot, "mock-bins");
  mkdirSync(binDir, { recursive: true });
  const scenarioPath = join(binDir, `${name}.scenario.json`);
  const resolvedAudit = auditFile || join(binDir, `${name}.audit.jsonl`);
  writeFileSync(scenarioPath, JSON.stringify(scenario, null, 2), "utf8");

  const scriptPath = join(binDir, name);
  const body = [
    "#!/bin/sh",
    `exec '${process.execPath}' '${MOCK_ACP_AGENT_PATH}' --scenario-file '${scenarioPath}' --audit-file '${resolvedAudit}' "$@"`,
    "",
  ].join("\n");
  writeFileSync(scriptPath, body, { encoding: "utf8", mode: 0o755 });
  chmodSync(scriptPath, 0o755);

  return {
    binaryPath: scriptPath,
    scenarioPath,
    auditFile: resolvedAudit,
    updateScenario(nextScenario) {
      writeFileSync(scenarioPath, JSON.stringify(nextScenario, null, 2), "utf8");
    },
    readAudit() {
      return readMockAcpAudit(resolvedAudit);
    },
  };
}

function insertTestEmail(db, {
  id,
  subject = "Test Subject",
  threadId = null,
  triageState = null,
  classificationIntent = "info",
} = {}) {
  const now = new Date().toISOString();
  const messageId = `<msg-${id}@example.com>`;
  db.prepare(`
    INSERT INTO emails (
      id, message_id, subject, from_addr, to_addr, date, text_body, thread_id
    ) VALUES (?, ?, ?, 'alice@example.com', 'bob@example.com', ?, 'Body text', ?)
  `).run(id, messageId, subject, now, threadId);

  if (triageState) {
    db.prepare(`
      INSERT INTO email_triage (email_id, state, updated_at)
      VALUES (?, ?, ?)
    `).run(id, triageState, now);
  }
  if (classificationIntent) {
    db.prepare(`
      INSERT INTO classifications (email_id, level, intent, confidence, classified_by, rule_version)
      VALUES (?, 'P2', ?, 0.9, 'rule', 'v1')
    `).run(id, classificationIntent);
  }
}

function insertTestAttachment(db, { id, emailId, filename = "doc.txt", parsedPath }) {
  db.prepare(`
    INSERT INTO attachments (id, email_id, filename, mime_type, size, parsed_path)
    VALUES (?, ?, ?, 'text/plain', 128, ?)
  `).run(id, emailId, filename, parsedPath);
}

describe("T05: Sidecar ACP runtime, discovery, permissions, pool & AgentRuntimeManager", () => {
  let ctx;
  const managersToClose = [];

  function trackManager(mgr) {
    managersToClose.push(mgr);
    return mgr;
  }

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext();
  });

  afterEach(async () => {
    while (managersToClose.length > 0) {
      const mgr = managersToClose.pop();
      await mgr.close();
    }
    await ctx.cleanup();
  });

  // -------------------------------------------------------------------------
  // 1. Static Discovery, Cache + Live Overlays, CLI Wrapper 5-State, Skill Hash
  // -------------------------------------------------------------------------
  it("performs pure-fs static discovery <500ms with 60s cache + live auth & outdated_binary overlays", () => {
    const mock = createMockAgentBinary(ctx, "workbuddy-mock");
    const customMap = new Map([
      ["workbuddy", {
        providerId: "workbuddy",
        enabled: true,
        isDefault: true,
        preferredTransport: "acp",
        customBinaryPath: mock.binaryPath,
      }],
    ]);

    let fakeNow = 1_000_000;
    const discovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: ctx.env,
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
      cacheTtlMs: 60_000,
      nowFn: () => fakeNow,
    });

    const t0 = Date.now();
    const first = discovery.discoverStatic({ connectionsByProvider: customMap });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `static discovery must complete <500ms, took ${elapsed}ms`);
    assert.equal(first.providers.length, 5);
    assert.deepEqual(
      first.providers.map((p) => p.providerId),
      ["workbuddy", "codex", "claude", "antigravity", "opencode"],
    );

    const wb1 = first.providers[0];
    assert.equal(wb1.health.runtime, "acp_ready");
    assert.equal(wb1.activeTransport, "acp");
    assert.equal(wb1.health.auth, "unknown");

    // Live overlay: mark auth_required WITHOUT waiting for 60s cache expiry
    discovery.markAuthRequired("workbuddy");
    const second = discovery.discoverStatic({ connectionsByProvider: customMap });
    assert.equal(second.providers[0].health.auth, "auth_required");

    // Live overlay: mark verified immediately reflects
    discovery.markAuthVerified("workbuddy");
    const third = discovery.discoverStatic({ connectionsByProvider: customMap });
    assert.equal(third.providers[0].health.auth, "verified");

    // Live overlay: outdated_binary keyed by (resolvedBinaryPath, mtimeMs)
    const resolved = discovery.resolveRuntimeExecutable("workbuddy", { customBinaryPath: mock.binaryPath });
    discovery.markBinaryOutdated(resolved.binaryPath, resolved.mtimeMs);
    const fourth = discovery.discoverStatic({ connectionsByProvider: customMap });
    assert.equal(fourth.providers[0].health.runtime, "outdated_binary");
    assert.equal(fourth.providers[0].activeTransport, null);

    // Updating the binary mtime + refresh=true clears outdated_binary automatically
    const futureTime = new Date(Date.now() + 10_000);
    utimesSync(mock.binaryPath, futureTime, futureTime);
    const fifth = discovery.discoverStatic({ connectionsByProvider: customMap, refresh: true });
    assert.equal(fifth.providers[0].health.runtime, "acp_ready");
    assert.equal(fifth.providers[0].activeTransport, "acp");
  });

  it("maps probeCliWrapperHealth 5 states -> 3 states accurately using lstatSync first (including dangling symlink)", async () => {
    const localBin = join(ctx.home, ".local", "bin");
    const wrapperPath = join(localBin, "zy-mail");
    const metaPath = join(ctx.zymailHome, "cli-wrapper.json");
    const entryPath = join(REPO_ROOT, "bin", "zy-mail.js");

    // 1. ENOENT -> not_installed -> needs_fix
    const s1 = probeCliWrapperHealth({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: ctx.env,
      appVersion: "2.7.0",
    });
    assert.equal(s1.rawState, "not_installed");
    assert.equal(s1.cli, "needs_fix");

    // 2. Dangling symlink -> conflict (lstatSync catches it before existsSync would return false!)
    mkdirSync(localBin, { recursive: true });
    symlinkSync(join(ctx.caseRoot, "nonexistent-target-binary"), wrapperPath);
    const s2 = probeCliWrapperHealth({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: ctx.env,
      appVersion: "2.7.0",
    });
    assert.equal(s2.rawState, "conflict");
    assert.equal(s2.cli, "conflict");

    // Fresh context for clean state transitions (steps 3..7)
    const ctx2 = createIsolatedAgentTestContext();
    try {
      const bin2 = join(ctx2.home, ".local", "bin");
      const wrap2 = join(bin2, "zy-mail");
      const meta2 = join(ctx2.zymailHome, "cli-wrapper.json");
      mkdirSync(bin2, { recursive: true });

      // Foreign file without marker -> conflict
      writeFileSync(wrap2, "#!/bin/sh\necho foreign\n", "utf8");
      const s3 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, appVersion: "2.7.0" });
      assert.equal(s3.rawState, "conflict");
      assert.equal(s3.cli, "conflict");

      // Managed file with marker, missing cli-wrapper.json -> needs_renewal -> needs_fix
      writeFileSync(wrap2, `#!/bin/sh\n# ${CLI_WRAPPER_MARKER}\nexec node ...\n`, "utf8");
      const s4 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, appVersion: "2.7.0" });
      assert.equal(s4.rawState, "needs_renewal");
      assert.equal(s4.cli, "needs_fix");

      // Managed file with corrupt JSON -> corrupt -> needs_fix
      writeFileSync(meta2, "{not-valid-json", "utf8");
      const s5 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, appVersion: "2.7.0" });
      assert.equal(s5.rawState, "corrupt");
      assert.equal(s5.cli, "needs_fix");

      // Managed file with snake_case metadata (invalid schema) -> corrupt -> needs_fix
      writeFileSync(meta2, JSON.stringify({
        schema_version: 1,
        app_version: "2.7.0",
        wrapper_path: wrap2,
        node_path: process.execPath,
        entry_path: entryPath,
      }), "utf8");
      const s5b = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, appVersion: "2.7.0" });
      assert.equal(s5b.rawState, "corrupt");
      assert.equal(s5b.cli, "needs_fix");

      // Managed file with valid camelCase metadata but old appVersion -> needs_renewal -> needs_fix
      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.6.0",
        wrapperPath: wrap2,
        nodePath: process.execPath,
        entryPath,
      }), "utf8");
      const s6 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, appVersion: "2.7.0" });
      assert.equal(s6.rawState, "needs_renewal");
      assert.equal(s6.cli, "needs_fix");

      // Managed file with valid matching camelCase metadata -> installed -> ready
      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.7.0",
        wrapperPath: wrap2,
        nodePath: process.execPath,
        entryPath,
      }), "utf8");
      const s7 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, appVersion: "2.7.0" });
      assert.equal(s7.rawState, "installed");
      assert.equal(s7.cli, "ready");
    } finally {
      await ctx2.cleanup();
    }
    void metaPath;
  });

  it("aggregates multi-target health.skill hashes and ignores Zy-Mail dirs in static auth clues", () => {
    const spec = getProviderSpec("workbuddy");
    const realSkillContent = readFileSync(join(REAL_SKILL_DIR, "SKILL.md"), "utf8");

    // Initially missing
    assert.equal(
      probeSkillHealth({ spec, sourceDir: REAL_SKILL_DIR, home: ctx.home, env: ctx.env }),
      "missing",
    );

    // Populate primary target (.workbuddy) only -> outdated (secondary .codebuddy missing)
    const wbSkillDir = join(ctx.home, ".workbuddy", "skills", "zy-mail");
    const cbSkillDir = join(ctx.home, ".codebuddy", "skills", "zy-mail");
    mkdirSync(wbSkillDir, { recursive: true });
    writeFileSync(join(wbSkillDir, "SKILL.md"), realSkillContent, "utf8");
    assert.equal(
      probeSkillHealth({ spec, sourceDir: REAL_SKILL_DIR, home: ctx.home, env: ctx.env }),
      "outdated",
    );

    // Populate secondary target with stale content -> outdated
    mkdirSync(cbSkillDir, { recursive: true });
    writeFileSync(join(cbSkillDir, "SKILL.md"), "# stale\n", "utf8");
    assert.equal(
      probeSkillHealth({ spec, sourceDir: REAL_SKILL_DIR, home: ctx.home, env: ctx.env }),
      "outdated",
    );

    // Static auth clue must IGNORE skills/, .zy-mail-backups/, .DS_Store, Thumbs.db
    mkdirSync(join(ctx.home, ".workbuddy", ".zy-mail-backups"), { recursive: true });
    writeFileSync(join(ctx.home, ".workbuddy", ".DS_Store"), "", "utf8");
    writeFileSync(join(ctx.home, ".codebuddy", "Thumbs.db"), "", "utf8");
    assert.equal(probeStaticAuthClue({ providerId: "workbuddy", home: ctx.home, env: ctx.env }), "unknown");

    // Adding a real host-owned config file turns static auth clue to likely_ready
    writeFileSync(join(ctx.home, ".workbuddy", "session.json"), "{}", "utf8");
    assert.equal(probeStaticAuthClue({ providerId: "workbuddy", home: ctx.home, env: ctx.env }), "likely_ready");

    // Matching both targets -> current
    writeFileSync(join(cbSkillDir, "SKILL.md"), realSkillContent, "utf8");
    assert.equal(
      probeSkillHealth({ spec, sourceDir: REAL_SKILL_DIR, home: ctx.home, env: ctx.env }),
      "current",
    );
  });

  it("enforces validateCustomBinaryPath, credential stripping, home redaction, and Windows cmd quoting", () => {
    // Reject bare shells
    assert.throws(
      () => validateCustomBinaryPath("/bin/sh", { zymailHome: ctx.zymailHome }),
      (err) => err.code === "CUSTOM_BINARY_INVALID" && err.status === 409,
    );

    // Reject binary inside ZYMAIL_HOME
    const insidePath = join(ctx.zymailHome, "sneaky-bin");
    writeFileSync(insidePath, "#!/bin/sh\necho nope\n", { mode: 0o755 });
    chmodSync(insidePath, 0o755);
    assert.throws(
      () => validateCustomBinaryPath(insidePath, { zymailHome: ctx.zymailHome }),
      (err) => err.code === "CUSTOM_BINARY_INVALID" && err.status === 409,
    );

    // Sanitized env strips sensitive tokens and never sets ZYMAIL_AGENT_RUN_ID for probes
    const env = buildAgentChildEnv({
      baseEnv: {
        ...ctx.env,
        ZYMAIL_LOCAL_API_TOKEN: "secret-local-token",
        ZYMAIL_SESSION_IMPORT_TOKEN: "secret-import-token",
        COREMAIL_PASSWORD: "secret-password",
        COREMAIL_SID: "secret-sid",
        NODE_OPTIONS: "--require=/evil.js",
        ZYMAIL_AGENT_RUN_ID: "ar_leaked_from_parent",
      },
      zymailHome: ctx.zymailHome,
      transport: "acp",
      runId: null,
      home: ctx.home,
    });
    assert.equal(env.ZYMAIL_LOCAL_API_TOKEN, undefined);
    assert.equal(env.ZYMAIL_SESSION_IMPORT_TOKEN, undefined);
    assert.equal(env.COREMAIL_PASSWORD, undefined);
    assert.equal(env.COREMAIL_SID, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.ZYMAIL_AGENT_RUN_ID, undefined);
    assert.equal(env.ZYMAIL_CALLER, "desktop-agent-handoff");
    assert.equal(env.ZYMAIL_HOME, ctx.zymailHome);

    // Home path redaction (including Windows backslash / slash / JSON-escaped case-insensitive variants)
    assert.equal(redactHomePath(`Error at ${ctx.home}/secret/file.txt`, ctx.home), "Error at ~/secret/file.txt");
    assert.equal(
      redactHomePath("Failed at c:\\users\\Alice\\docs and C:/Users/Alice/file and C:\\\\Users\\\\Alice\\\\a.txt", "C:\\Users\\Alice"),
      "Failed at ~\\docs and ~/file and ~\\\\a.txt",
    );

    // Windows cmd invocation safe quoting: NEVER inserts `^` inside `"..."` quotes, escapes `%` outside quotes
    const quoted = quoteWindowsCmdInvocation("C:\\Users\\R&D\\Tool\\agent.cmd", ["--msg", "a & b %PATH%"]);
    assert.ok(quoted.includes("\"C:\\Users\\R&D\\Tool\\agent.cmd\""), `path with & must not contain ^ inside quotes: ${quoted}`);
    assert.ok(quoted.includes("\"a & b \"^%\"PATH\"^%"), `must escape % outside quotes without ^& inside quotes: ${quoted}`);
    assert.equal(quoted.includes("^&"), false, `must never emit ^& inside quotes: ${quoted}`);
    assert.throws(() => quoteWindowsCmdInvocation("tool.cmd", ["bad\narg"]), (err) => err.code === "INVALID_AGENT_REQUEST");
  });

  // -------------------------------------------------------------------------
  // 2. Two-Phase /connect Flow, Failure Isolation & DB-Failure Skill Rollback
  // -------------------------------------------------------------------------
  it("runs two-phase /connect (probe -> skill -> DB -> finalize), avoids dir creation on failure, and rolls back on DB error", async () => {
    // Case A: auth_required fails BEFORE creating any host skill directories
    const authFailBin = createMockAgentBinary(ctx, "wb-auth-fail", {
      scenario: { authRequired: true, authErrorMessage: "Not logged in" },
    });
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { handshakeTimeoutMs: 5000 },
    }));

    await assert.rejects(
      () => mgr.connectProvider("workbuddy", { customBinaryPath: authFailBin.binaryPath }),
      (err) => err.code === "AGENT_AUTH_REQUIRED" && err.status === 422,
    );
    assert.equal(existsSync(join(ctx.home, ".workbuddy")), false, "must NOT create .workbuddy on auth failure");
    assert.equal(existsSync(join(ctx.home, ".codebuddy")), false, "must NOT create .codebuddy on auth failure");
    assert.equal(mgr.listProviders().providers[0].health.auth, "auth_required");

    // Case B: outdated_binary fails BEFORE creating host skill dirs & marks outdated_binary
    const outdatedBin = createMockAgentBinary(ctx, "wb-outdated", {
      scenario: { outdatedBinary: { exitCode: 2, stderr: "error: unknown option '--acp'" } },
    });
    await assert.rejects(
      () => mgr.connectProvider("workbuddy", { customBinaryPath: outdatedBin.binaryPath }),
      (err) => err.code === "AGENT_OUTDATED_BINARY" && err.status === 422,
    );
    assert.equal(existsSync(join(ctx.home, ".workbuddy")), false);

    // Case C: handshake timeout returns 504 AGENT_HANDSHAKE_TIMEOUT without creating dirs
    const hangInitBin = createMockAgentBinary(ctx, "wb-hang-init", {
      scenario: { hangOnInitialize: true },
    });
    const fastTimeoutMgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { handshakeTimeoutMs: 250, processKillGraceMs: 200 },
    }));
    await assert.rejects(
      () => fastTimeoutMgr.connectProvider("workbuddy", { customBinaryPath: hangInitBin.binaryPath }),
      (err) => err.code === "AGENT_HANDSHAKE_TIMEOUT" && err.status === 504,
    );
    assert.equal(existsSync(join(ctx.home, ".workbuddy")), false);

    // Case D: Happy path /connect deploys skill, persists DB, finalizes backups, clears stale auth_required (NOT verified!)
    const okBin = createMockAgentBinary(ctx, "wb-ok", {
      scenario: {
        configOptions: [
          {
            id: "vendor_opt",
            name: "Vendor Opt",
            category: "vendor_unknown_category",
            type: "select",
            currentValue: "a",
            options: [{ value: "a", name: "A" }],
          },
        ],
      },
    });

    const connectRes = await mgr.connectProvider("workbuddy", {
      setAsDefault: true,
      customBinaryPath: okBin.binaryPath,
    });
    assert.equal(connectRes.handshake.transport, "acp");
    assert.equal(connectRes.handshake.protocolVersion, 1);
    assert.equal(connectRes.provider.enabled, true);
    assert.equal(connectRes.provider.isDefault, true);
    assert.equal(connectRes.provider.health.skill, "current");
    // Handshake alone clears auth_required -> static clue (unknown), NOT verified!
    assert.equal(connectRes.provider.health.auth, "unknown");

    // Verify probe never received ZYMAIL_AGENT_RUN_ID
    const probeAudit = okBin.readAudit();
    const startupEntry = probeAudit.find((e) => e.type === "startup");
    assert.equal(startupEntry.envSummary.zymailAgentRunId, null);

    // Case E: DB upsert failure rolls back Skill to previous content
    const wbSkillFile = join(ctx.home, ".workbuddy", "skills", "zy-mail", "SKILL.md");
    const sentinel = "---\nname: zy-mail\nentry_profile: cli\n---\nOLD SENTINEL\n";
    writeFileSync(wbSkillFile, sentinel, "utf8");

    const origUpsert = mgr.store.upsertConnection.bind(mgr.store);
    mgr.store.upsertConnection = () => {
      throw new Error("Simulated SQLite commit failure");
    };
    await assert.rejects(
      () => mgr.connectProvider("workbuddy", { customBinaryPath: okBin.binaryPath }),
      /Simulated SQLite commit failure/,
    );
    mgr.store.upsertConnection = origUpsert;
    assert.equal(readFileSync(wbSkillFile, "utf8"), sentinel, "DB failure must roll back Skill to previous version");

    // Case F: init() cleans orphan .zy-mail-backups/<deadPid>-* and orphan tmp workspaces
    const deadBackupDir = join(ctx.home, ".workbuddy", ".zy-mail-backups", "zy-mail", "999999-deadbeef");
    mkdirSync(deadBackupDir, { recursive: true });
    writeFileSync(join(deadBackupDir, "old.txt"), "stale", "utf8");
    const orphanWs = ensureSessionWorkspace("cwd_orphan_9999", { tmpRoot: ctx.caseRoot });
    assert.equal(existsSync(orphanWs), true);

    const initReport = mgr.init();
    assert.equal(existsSync(deadBackupDir), false, "init() must remove dead-PID orphan skill backups");
    assert.equal(existsSync(orphanWs), false, "init() must remove orphan session workspace dirs");
    assert.ok(initReport.orphanWorkspaces.removed.includes("cwd_orphan_9999"));
  });

  // -------------------------------------------------------------------------
  // 3. 1 Worker : 1 runId, LRU Idle Eviction, 429 MAX_CONCURRENT_RUNS & Auth Retry
  // -------------------------------------------------------------------------
  it("enforces 1 Worker : 1 runId, LRU idle eviction without 429, 429 on 2 active runs, and auth_required self-healing", async () => {
    insertTestEmail(ctx.db, { id: 101, subject: "Normal mail" });

    const okBin = createMockAgentBinary(ctx, "wb-pool", {
      scenario: {
        chunks: ["Summary ready."],
      },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: okBin.binaryPath });

    // Even if auth_required is currently set, an enabled provider MUST NOT be blocked from retrying
    mgr.discovery.markAuthRequired("workbuddy");
    assert.equal(mgr.listProviders().providers[0].health.auth, "auth_required");

    const r1 = await mgr.createRun({
      clientRequestId: "req_pool_1",
      sourceKind: "email",
      prompt: "Analyze email 101 (run 1)",
      meta: { emailId: 101 },
    });
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", { label: "run 1 complete" });

    // Real completed model turn promotes auth to verified!
    assert.equal(mgr.listProviders().providers[0].health.auth, "verified");
    const w1 = mgr.pool.getWorker(r1.run.runId);
    assert.ok(w1 && w1.alive, "run 1 worker should remain warm");
    const w1Pid = w1.pid;

    const r2 = await mgr.createRun({
      clientRequestId: "req_pool_2",
      sourceKind: "email",
      prompt: "Analyze email 101 (run 2)",
      meta: { emailId: 101 },
    });
    await waitUntil(() => mgr.store.getRun(r2.run.runId)?.status === "completed", { label: "run 2 complete" });
    assert.equal(mgr.pool.warmWorkerCount, 2);
    assert.equal(mgr.pool.activeCount, 0);

    // Run 3 when activeCount=0 and warmWorkers=2 MUST evict LRU idle worker (run 1) instead of returning 429
    const r3 = await mgr.createRun({
      clientRequestId: "req_pool_3",
      sourceKind: "email",
      prompt: "Analyze email 101 (run 3)",
      meta: { emailId: 101 },
    });
    await waitUntil(() => mgr.store.getRun(r3.run.runId)?.status === "completed", { label: "run 3 complete" });
    assert.equal(mgr.pool.getWorker(r1.run.runId), null, "LRU idle worker for run 1 must be evicted");
    assert.equal(mgr.pool.warmWorkerCount, 2);
    await waitUntil(() => !isPidAlive(w1Pid), { label: "evicted worker 1 process exit" });

    // Now test 2 concurrent active runs -> 3rd returns 429 MAX_CONCURRENT_RUNS
    okBin.updateScenario({
      chunks: ["Working..."],
      delayBeforeEndMs: 5000,
    });
    const activeA = await mgr.createRun({
      clientRequestId: "req_conc_a",
      sourceKind: "email",
      prompt: "Active A",
      meta: { emailId: 101 },
    });
    const activeB = await mgr.createRun({
      clientRequestId: "req_conc_b",
      sourceKind: "email",
      prompt: "Active B",
      meta: { emailId: 101 },
    });
    await assert.rejects(
      () => mgr.createRun({
        clientRequestId: "req_conc_c",
        sourceKind: "email",
        prompt: "Active C",
        meta: { emailId: 101 },
      }),
      (err) => err.code === "MAX_CONCURRENT_RUNS" && err.status === 429 && err.retryable === true,
    );

    await mgr.cancelRun(activeA.run.runId);
    await mgr.cancelRun(activeB.run.runId);
  });

  // -------------------------------------------------------------------------
  // 4. Permission Policy: L1/L2/L3, Attachments, allow_session Lifecycle,
  //    Rate Limit (11th L2) & Timer Freeze/Independent 120s Timeout
  // -------------------------------------------------------------------------
  it("enforces L1/L2/L3 classification, reverse attachment spam check, and never selects allow_always/reject_always", () => {
    insertTestEmail(ctx.db, { id: 201, subject: "Good mail" });
    insertTestEmail(ctx.db, { id: 202, subject: "Spam mail", triageState: "spam" });

    const goodAttPath = join(ctx.attachmentRoot, "2027", "good.txt");
    const spamAttPath = join(ctx.attachmentRoot, "2027", "spam.txt");
    const orphanAttPath = join(ctx.attachmentRoot, "2027", "orphan.txt");
    mkdirSync(join(ctx.attachmentRoot, "2027"), { recursive: true });
    writeFileSync(goodAttPath, "legit attachment", "utf8");
    writeFileSync(spamAttPath, "spam attachment", "utf8");
    writeFileSync(orphanAttPath, "unindexed attachment", "utf8");

    insertTestAttachment(ctx.db, { id: 1, emailId: 201, parsedPath: "2027/good.txt" });
    insertTestAttachment(ctx.db, { id: 2, emailId: 202, parsedPath: "2027/spam.txt" });

    const sessionCwd = ensureSessionWorkspace("cwd_perm_unit", { tmpRoot: ctx.caseRoot });
    const cwdFile = join(sessionCwd, "note.md");
    writeFileSync(cwdFile, "local note", "utf8");

    // L1 CLI command
    const l1Cli = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail mail context 201 --agent-json" } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(l1Cli.level, "L1");

    // L1 file read in session cwd & non-spam stored attachment
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "read", locations: [{ path: cwdFile }] },
        sessionCwd,
        attachmentRoot: ctx.attachmentRoot,
        db: ctx.db,
      }).level,
      "L1",
    );
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "read", locations: [{ path: goodAttPath }] },
        sessionCwd,
        attachmentRoot: ctx.attachmentRoot,
        db: ctx.db,
      }).level,
      "L1",
    );

    // Spam attachment & unindexed orphan file in attachmentRoot -> L3 Default-Deny
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "read", locations: [{ path: spamAttPath }] },
        sessionCwd,
        attachmentRoot: ctx.attachmentRoot,
        db: ctx.db,
      }).level,
      "L3",
    );
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "read", locations: [{ path: orphanAttPath }] },
        sessionCwd,
        attachmentRoot: ctx.attachmentRoot,
        db: ctx.db,
      }).level,
      "L3",
    );

    // L2 CLI command & cwd:write
    const l2Cli = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail draft prepare 201" } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(l2Cli.level, "L2");
    assert.equal(l2Cli.scopeKey, "zy-mail:draft:prepare");

    const l2Write = classifyToolCallPermission({
      toolCall: { kind: "edit", locations: [{ path: "sub/output.md" }] },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(l2Write.level, "L2");
    assert.equal(l2Write.scopeKey, "cwd:write");

    // Write outside cwd -> L3 Default-Deny
    assert.equal(
      classifyToolCallPermission({
        toolCall: { kind: "edit", locations: [{ path: join(ctx.zymailHome, "evil.txt") }] },
        sessionCwd,
        attachmentRoot: ctx.attachmentRoot,
        db: ctx.db,
      }).level,
      "L3",
    );

    // L3 send command includes SEND_REPLACEMENT_HINT & shell metacharacters denied
    const l3Send = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail draft send dr_123" } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(l3Send.level, "L3");
    assert.equal(l3Send.hint, SEND_REPLACEMENT_HINT);

    for (const badCmd of [
      "zy-mail query stats; rm -rf /",
      "zy-mail query stats && id",
      "zy-mail query stats & id",
      "zy-mail query stats | cat",
      "zy-mail query stats $(id)",
      "zy-mail query stats ${HOME}",
      "zy-mail query stats `id`",
      "zy-mail query stats %PATH%",
    ]) {
      const res = classifyToolCallPermission({
        toolCall: { kind: "execute", rawInput: { command: badCmd } },
        sessionCwd,
        attachmentRoot: ctx.attachmentRoot,
        db: ctx.db,
      });
      assert.equal(res.level, "L3", `expected metachar command denied: ${badCmd}`);
    }

    // selectPermissionOption NEVER selects allow_always or reject_always
    const onlyAlwaysOpts = [
      { optionId: "opt_aa", kind: "allow_always", name: "Allow always" },
      { optionId: "opt_ra", kind: "reject_always", name: "Reject always" },
    ];
    assert.deepEqual(selectPermissionOption(onlyAlwaysOpts, "allow_once"), { outcome: { outcome: "cancelled" } });
    assert.deepEqual(selectPermissionOption(onlyAlwaysOpts, "reject_once"), { outcome: { outcome: "cancelled" } });
  });

  it("handles L2 interactive allow_session lifecycle (cleared on worker eviction even on session/resume), 11th rate_limited with zero timer flicker, and independent per-reqId timeouts", async () => {
    // Part A: Unit verification of 11th L2 rate_limited without timer flicker & independent timeouts
    const sessionCwd = ensureSessionWorkspace("cwd_perm_ctrl", { tmpRoot: ctx.caseRoot });
    let enterCount = 0;
    let leaveCount = 0;
    const auditLog = [];

    const ctrl = new TurnPermissionController({
      runId: "ar_unit_1",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      allowSessionScopes: new Set(),
      maxPermissionsPerTurn: 10,
      permissionTimeoutMs: 120,
      onEnterWaitingPermission: () => { enterCount += 1; },
      onLeaveWaitingPermission: () => { leaveCount += 1; },
      onAuditEvent: (eventType, payload) => { auditLog.push({ eventType, payload }); },
    });

    const opts = [
      { optionId: "opt_allow_once", kind: "allow_once", name: "Allow once" },
      { optionId: "opt_allow_always", kind: "allow_always", name: "Allow always" },
      { optionId: "opt_reject_once", kind: "reject_once", name: "Reject once" },
    ];

    // Send 10 interactive L2 requests and resolve each immediately with allow_once
    for (let i = 0; i < 10; i += 1) {
      const p = ctrl.handlePermissionRequest({
        toolCall: { kind: "execute", rawInput: { command: `zy-mail draft prepare ${i + 1}` } },
        options: opts,
      });
      const pending = ctrl.listPendingDtos();
      assert.equal(pending.length, 1);
      ctrl.resolvePermission(pending[0].reqId, "allow_once");
      const res = await p;
      assert.deepEqual(res, { outcome: { outcome: "selected", optionId: "opt_allow_once" } });
    }
    assert.equal(enterCount, 10);
    assert.equal(leaveCount, 10);

    // 11th L2 request MUST fast-reject with rate_limited BEFORE inserting into pendingPermissions (zero timer flicker!)
    const res11 = await ctrl.handlePermissionRequest({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail draft prepare 11" } },
      options: opts,
    });
    assert.deepEqual(res11, { outcome: { outcome: "selected", optionId: "opt_reject_once" } });
    assert.equal(enterCount, 10, "11th L2 must NOT trigger 0->1 enterWaitingPermission");
    assert.equal(leaveCount, 10, "11th L2 must NOT trigger 1->0 leaveWaitingPermission");
    assert.equal(ctrl.pendingCount, 0);
    const lastTwo = auditLog.slice(-2);
    assert.equal(lastTwo[0].eventType, "permission_request");
    assert.equal(lastTwo[1].eventType, "permission_resolved");
    assert.equal(lastTwo[1].payload.reqId, lastTwo[0].payload.reqId);
    assert.equal(lastTwo[1].payload.reason, "rate_limited");

    // Part B: 0->1 pause, 1->2 no overwrite, independent timeout on req1 while req2 stays pending, then 1->0 resume
    let enter2 = 0;
    let leave2 = 0;
    const events2 = [];
    const ctrl2 = new TurnPermissionController({
      runId: "ar_unit_2",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      permissionTimeoutMs: 120,
      onEnterWaitingPermission: () => { enter2 += 1; },
      onLeaveWaitingPermission: () => { leave2 += 1; },
      onAuditEvent: (eventType, payload) => { events2.push({ eventType, payload }); },
    });

    const pA = ctrl2.handlePermissionRequest({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail draft prepare 1" } },
      options: opts,
    });
    await sleep(40);
    const pB = ctrl2.handlePermissionRequest({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail todo done 1" } },
      options: opts,
    });
    assert.equal(enter2, 1, "1->2 transition must NOT fire onEnterWaitingPermission a second time");
    assert.equal(leave2, 0);
    assert.equal(ctrl2.pendingCount, 2);

    // Wait for reqA to time out while reqB is still pending
    const resA = await pA;
    assert.deepEqual(resA, { outcome: { outcome: "selected", optionId: "opt_reject_once" } });
    assert.equal(leave2, 0, "must remain waiting_permission while reqB is still pending");
    assert.equal(ctrl2.pendingCount, 1);

    // Resolve reqB before its timeout -> triggers 1->0 leaveWaitingPermission
    const remaining = ctrl2.listPendingDtos()[0];
    ctrl2.resolvePermission(remaining.reqId, "allow_once");
    const resB = await pB;
    assert.deepEqual(resB, { outcome: { outcome: "selected", optionId: "opt_allow_once" } });
    assert.equal(leave2, 1, "1->0 transition must fire onLeaveWaitingPermission once");
    assert.ok(events2.some((e) => e.eventType === "permission_resolved" && e.payload.reason === "timeout"));

    // Part C: Full end-to-end allow_session through AgentRuntimeManager + mock-acp-agent
    insertTestEmail(ctx.db, { id: 301, subject: "Draft test" });
    const permBin = createMockAgentBinary(ctx, "wb-perm-e2e", {
      scenario: {
        turns: [
          {
            // Turn 1: L1 auto-allow + L2 interactive (allow_session) + 2nd L2 same scope (auto-allowed by allow_session) + L3 denied
            permissions: [
              { toolCallId: "p_l1", kind: "execute", rawInput: { command: "zy-mail mail context 301" } },
              { toolCallId: "p_l2_first", kind: "execute", rawInput: { command: "zy-mail draft prepare 301" } },
              { toolCallId: "p_l2_second", kind: "execute", rawInput: { command: "zy-mail draft prepare 301" } },
              { toolCallId: "p_l3", kind: "execute", rawInput: { command: "zy-mail draft send dr_999" } },
            ],
            chunks: ["Turn 1 done."],
          },
          {
            // Turn 2 (after worker eviction & session/resume with sessionReset=false!): MUST prompt again!
            permissions: [
              { toolCallId: "p_l2_after_evict", kind: "execute", rawInput: { command: "zy-mail draft prepare 301" } },
            ],
            chunks: ["Turn 2 done."],
          },
        ],
      },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { turnExecutionTimeoutMs: 5000, permissionWaitTimeoutMs: 4000 },
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: permBin.binaryPath });

    const created = await mgr.createRun({
      clientRequestId: "req_perm_e2e_1",
      sourceKind: "email",
      prompt: "Prepare draft for 301",
      meta: { emailId: 301 },
    });

    // Wait for first L2 prompt
    const pending1 = await waitUntil(() => {
      const detail = mgr.getRunDetail(created.run.runId);
      return detail.pendingPermissions.length > 0 ? detail.pendingPermissions[0] : null;
    }, { label: "first L2 permission prompt" });
    assert.equal(pending1.scopeKey, "zy-mail:draft:prepare");
    assert.equal(mgr.store.getRun(created.run.runId).status, "waiting_permission");

    // Grant allow_session -> 2nd L2 same scope must auto-allow without prompting!
    mgr.resolvePermission(created.run.runId, pending1.reqId, "allow_session");
    await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", { label: "turn 1 completed" });

    // Resolving already-resolved reqId returns 409 PERMISSION_ALREADY_RESOLVED (via DB lookup)
    assert.throws(
      () => mgr.resolvePermission(created.run.runId, pending1.reqId, "allow_once"),
      (err) => err.code === "PERMISSION_ALREADY_RESOLVED" && err.status === 409,
    );
    // Unknown reqId returns 404 PERMISSION_REQUEST_NOT_FOUND
    assert.throws(
      () => mgr.resolvePermission(created.run.runId, "perm_never_existed", "deny"),
      (err) => err.code === "PERMISSION_REQUEST_NOT_FOUND" && err.status === 404,
    );

    // Audit check: mock-acp-agent MUST NEVER have received allow_always or reject_always!
    const audits1 = permBin.readAudit().filter((e) => e.type === "permission_response");
    assert.equal(audits1.length, 4);
    for (const a of audits1) {
      assert.equal(a.forbidden, false, `forbidden permission kind sent for ${a.toolCallId}`);
      assert.notEqual(a.optionKind, "allow_always");
      assert.notEqual(a.optionKind, "reject_always");
    }
    const byId = Object.fromEntries(audits1.map((a) => [a.toolCallId, a]));
    assert.equal(byId.p_l1.optionKind, "allow_once");
    assert.equal(byId.p_l2_first.optionKind, "allow_once");
    assert.equal(byId.p_l2_second.optionKind, "allow_once");
    assert.equal(byId.p_l3.optionKind, "reject_once");

    // Evict warm worker (clears allow_session!) then continueRun — even though session/resume succeeds!
    await mgr.pool.evictWorker(created.run.runId);
    permBin.updateScenario({
      permissions: [
        { toolCallId: "p_l2_after_evict", kind: "execute", rawInput: { command: "zy-mail draft prepare 301" } },
      ],
      chunks: ["Turn 2 done."],
    });
    const cont = await mgr.continueRun(created.run.runId, {
      clientRequestId: "req_perm_e2e_2",
      prompt: "Follow up after eviction",
    });
    assert.equal(cont.sessionReset, false, "session/resume should succeed with sessionReset=false");

    // Even with sessionReset=false, new worker MUST prompt again for L2!
    const pending2 = await waitUntil(() => {
      const detail = mgr.getRunDetail(created.run.runId);
      return detail.pendingPermissions.length > 0 ? detail.pendingPermissions[0] : null;
    }, { label: "L2 prompt after worker eviction" });
    assert.equal(pending2.scopeKey, "zy-mail:draft:prepare");
    mgr.resolvePermission(created.run.runId, pending2.reqId, "allow_once");
    await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", { label: "turn 2 completed" });
  });

  // -------------------------------------------------------------------------
  // 5. Reverse Unauthorized Calls (-32601), _meta['codebuddy.ai/*'],
  //    available_commands_update, & Fallback History Compaction
  // -------------------------------------------------------------------------
  it("rejects reverse fs/* and terminal/* calls with -32601, tolerates codebuddy _meta, and compacts 6-turn/24KiB history safely", async () => {
    // Unit test deterministic 6-turn / 24576B / 24560B code-point safe truncation
    const manyTurns = Array.from({ length: 8 }, (_, idx) => ({
      turnIndex: idx + 1,
      status: "completed",
      userPrompt: `Q${idx + 1}`,
      assistantMarkdown: `A${idx + 1}`,
    }));
    const prefix6 = buildCompactedHistoryPrefix(manyTurns);
    assert.equal(prefix6.includes("[Turn #1"), false);
    assert.equal(prefix6.includes("[Turn #2"), false);
    assert.equal(prefix6.includes("[Turn #3"), true);
    assert.equal(prefix6.includes("[Turn #8"), true);

    // Oversized single turn with CJK + emoji surrogate pairs
    const emojiBlock = "你好小原🚀👨‍👩‍👧‍👦测试".repeat(2000);
    const compacted = buildCompactedHistoryPrefix([
      { turnIndex: 1, status: "completed", userPrompt: "hi", assistantMarkdown: emojiBlock },
    ]);
    assert.ok(Buffer.byteLength(compacted, "utf8") <= HISTORY_MAX_BYTES);
    assert.ok(compacted.endsWith(HISTORY_TRUNCATE_SUFFIX));
    assert.equal(compacted.isWellFormed(), true, "truncated history must never split UTF-16 surrogate pairs");

    // Privacy-safe tool result summary (never leaks email body)
    const cmdEnvSummary = formatToolResultSummary({
      stdout: JSON.stringify({
        schema_version: "command-result-v1",
        ok: true,
        code: "OK",
        status: "ok",
        data: { count: 3, body_text: "TOP_SECRET_BODY_DO_NOT_LEAK" },
      }),
    });
    assert.equal(cmdEnvSummary.includes("TOP_SECRET_BODY_DO_NOT_LEAK"), false);
    assert.ok(cmdEnvSummary.includes("\"count\":3"));

    // End-to-end reverse RPC rejection, codebuddy _meta, available_commands_update, and sessionReset fallback
    insertTestEmail(ctx.db, { id: 401, subject: "Protocol hardening" });
    const protoBin = createMockAgentBinary(ctx, "wb-proto", {
      scenario: {
        availableCommandsOnNew: { delayMs: 10, commands: [{ name: "zy-mail", description: "CLI" }] },
        codebuddyMeta: { stage: "team_sync", members: ["reviewer"] },
        unauthorizedCalls: [
          { method: "fs/read_text_file", params: { path: "/etc/passwd" } },
          { method: "terminal/create", params: { command: "whoami" } },
        ],
        chunks: ["Protocol OK."],
      },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: protoBin.binaryPath });

    const r1 = await mgr.createRun({
      clientRequestId: "req_proto_1",
      sourceKind: "email",
      prompt: "First turn",
      meta: { emailId: 401 },
    });
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", { label: "proto run complete" });

    const unauthAudits = protoBin.readAudit().filter((e) => e.type === "unauthorized_call_result");
    assert.equal(unauthAudits.length, 2);
    for (const entry of unauthAudits) {
      assert.equal(entry.rejectedWithMethodNotFound, true);
      assert.equal(entry.error.code, -32601);
    }

    // Evict worker and force rejectSessionResume + rejectSessionLoad -> sessionReset = true with compacted history!
    await mgr.pool.evictWorker(r1.run.runId);
    protoBin.updateScenario({
      rejectSessionResume: true,
      rejectSessionLoad: true,
      chunks: ["Recovered turn 2."],
    });

    const r2 = await mgr.continueRun(r1.run.runId, {
      clientRequestId: "req_proto_2",
      prompt: "Follow-up after reset",
    });
    assert.equal(r2.sessionReset, true);
    assert.equal(r2.turn.sessionReset, true);
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", { label: "proto turn 2 complete" });

    const promptEntries = protoBin.readAudit().filter((e) => e.type === "session/prompt");
    const lastPrompt = promptEntries.at(-1);
    assert.ok(lastPrompt.promptText.includes("[Turn #1 | status=completed]"));
    assert.ok(lastPrompt.promptText.includes("Protocol OK."));
    assert.ok(lastPrompt.promptText.includes("Follow-up after reset"));
  });

  // -------------------------------------------------------------------------
  // 6. Atomic SSE Snapshot + Turn-Bound `text_delta` Filter Across Turns
  // -------------------------------------------------------------------------
  it("delivers atomic SSE snapshot + replay + turn-bound text_delta filtering without drops or duplicates", async () => {
    insertTestEmail(ctx.db, { id: 501, subject: "SSE stream test" });

    const streamBin = createMockAgentBinary(ctx, "wb-sse", {
      scenario: {
        turns: [
          { chunks: ["Hello ", "小原 ", "🚀", " world!"], chunkDelayMs: 60 },
          { chunks: ["T2-A", "T2-B"], chunkDelayMs: 20 },
        ],
      },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: streamBin.binaryPath });

    const created = await mgr.createRun({
      clientRequestId: "req_sse_1",
      sourceKind: "email",
      prompt: "Stream turn 1",
      meta: { emailId: 501 },
    });

    // Wait briefly so at least 1 chunk is buffered in memory, then subscribe mid-turn!
    await waitUntil(() => {
      const d = mgr.getRunDetail(created.run.runId);
      return d.turns[0].assistantMarkdown.length > 0;
    }, { label: "first chunk in memory" });

    const received = [];
    let turn1Text = "";
    let turn2Text = "";
    const unsub = mgr.subscribeRunStream(created.run.runId, {
      afterSeq: 0,
      onEvent(frame) {
        received.push(frame);
        if (frame.event === "snapshot") {
          turn1Text = frame.data.turns[0]?.assistantMarkdown || "";
        } else if (frame.event === "text_delta") {
          if (frame.data.turnIndex === 1) {
            assert.equal(frame.data.offset, turn1Text.length, "Turn 1 delta offset must match contiguous UTF-16 length");
            turn1Text += frame.data.delta;
          } else if (frame.data.turnIndex === 2) {
            assert.equal(frame.data.offset, turn2Text.length, "Turn 2 delta offset must start at 0 and stay contiguous");
            turn2Text += frame.data.delta;
          }
        }
      },
    });

    await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", { label: "SSE turn 1 complete" });
    assert.equal(turn1Text, "Hello 小原 🚀 world!");

    // Now start Turn 2 on the SAME warm worker and SAME subscriber whose
    // snapshotTurnIndex=1 and snapshotActiveMarkdownLength > 0:
    // Turn 2's deltas starting at offset 0 MUST ALL pass through!
    await mgr.continueRun(created.run.runId, {
      clientRequestId: "req_sse_2",
      prompt: "Stream turn 2",
    });
    await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", { label: "SSE turn 2 complete" });
    assert.equal(turn2Text, "T2-AT2-B");

    // Verify discrete events have strictly increasing seq > 0 and no duplicate seqs
    const discreteSeqs = received.filter((f) => f.id !== null).map((f) => Number(f.id));
    for (let i = 1; i < discreteSeqs.length; i += 1) {
      assert.ok(discreteSeqs[i] > discreteSeqs[i - 1], `seq must be strictly monotonic: ${discreteSeqs}`);
    }

    unsub();
  });

  // -------------------------------------------------------------------------
  // 7. syncArtifacts + realtimeBus Notifications + Hanging Cancel + close()
  // -------------------------------------------------------------------------
  it("syncs artifacts with realtimeBus notifications and cleans up all child processes on cancel and close()", async () => {
    insertTestEmail(ctx.db, { id: 601, subject: "Artifact sync test" });

    // Create a small helper script that inserts a draft + agent_run_artifacts row into ctx.dbPath
    const helperScript = join(ctx.caseRoot, "insert-artifact.mjs");
    writeFileSync(helperScript, [
      `import { DatabaseSync } from "node:sqlite";`,
      `const db = new DatabaseSync(${JSON.stringify(ctx.dbPath)});`,
      `const runId = process.env.ZYMAIL_AGENT_RUN_ID;`,
      `const now = new Date().toISOString();`,
      `db.prepare("INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES ('dr_rt_1', 1, 'draft', ?, ?)").run(now, now);`,
      `db.prepare("INSERT OR IGNORE INTO agent_run_artifacts (run_id, artifact_kind, artifact_id, created_at) VALUES (?, 'draft', 'dr_rt_1', ?)").run(runId, now);`,
      `db.close();`,
      ``,
    ].join("\n"), "utf8");

    const cancelHelperScript = join(ctx.caseRoot, "cancel-artifact.mjs");
    writeFileSync(cancelHelperScript, [
      `import { DatabaseSync } from "node:sqlite";`,
      `const db = new DatabaseSync(${JSON.stringify(ctx.dbPath)});`,
      `db.prepare("UPDATE mail_drafts SET status = 'cancelled' WHERE draft_id = 'dr_rt_1'").run();`,
      `db.close();`,
      ``,
    ].join("\n"), "utf8");

    const artBin = createMockAgentBinary(ctx, "wb-artifacts", {
      scenario: {
        turns: [
          {
            toolCalls: [
              {
                toolCallId: "tc_draft",
                title: "Create draft artifact",
                kind: "execute",
                rawInput: { command: "zy-mail draft prepare 601" },
                exec: {
                  type: "command",
                  command: process.execPath,
                  args: [helperScript],
                },
              },
            ],
            chunks: ["Draft created."],
          },
          {
            toolCalls: [
              {
                toolCallId: "tc_cancel_draft",
                title: "Cancel draft artifact",
                kind: "execute",
                rawInput: { command: "zy-mail draft cancel dr_rt_1" },
                exec: {
                  type: "command",
                  command: process.execPath,
                  args: [cancelHelperScript],
                },
              },
            ],
            chunks: ["Draft cancelled."],
          },
        ],
      },
    });

    const busNotifications = [];
    const realtimeBus = {
      notify(kind) {
        busNotifications.push(kind);
      },
    };

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      realtimeBus,
      timers: { cancelAcpGraceMs: 200, processKillGraceMs: 200 },
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: artBin.binaryPath });

    const r1 = await mgr.createRun({
      clientRequestId: "req_art_1",
      sourceKind: "email",
      prompt: "Create draft",
      meta: { emailId: 601 },
    });
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", { label: "artifact run complete" });

    const finalRun = mgr.store.getRun(r1.run.runId);
    assert.deepEqual(finalRun.artifacts.draftIds, ["dr_rt_1"]);
    assert.ok(busNotifications.includes("draft_changed"), "must notify draft_changed on draft artifact");
    assert.ok(busNotifications.includes("data_version"), "must notify data_version on draft artifact");

    // Symmetric diff: agent cancelling the draft inside Turn 2 triggers artifactsRemoved -> both draft_changed + data_version
    busNotifications.length = 0;
    await mgr.continueRun(r1.run.runId, {
      clientRequestId: "req_art_2",
      prompt: "Cancel the draft",
    });
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", { label: "artifact run 2 complete" });
    assert.deepEqual(mgr.store.getRun(r1.run.runId).artifacts.draftIds, []);
    assert.ok(busNotifications.includes("draft_changed"), "must notify draft_changed on draft removal");
    assert.ok(busNotifications.includes("data_version"), "must notify data_version on draft removal");

    // Sanitized status summary reports warm workers and enabled providers without leaking body/tokens
    const statusSummary = mgr.getSanitizedStatusSummary();
    assert.equal(statusSummary.default_provider_id, "workbuddy");
    assert.deepEqual(statusSummary.enabled_providers, ["workbuddy"]);
    assert.equal(statusSummary.warm_workers, 1);

    // Hanging run with ignoreSigterm=true -> cancelRun escalates to SIGKILL & leaves zero surviving child PID
    const hangBin = createMockAgentBinary(ctx, "wb-hang-cancel", {
      scenario: {
        chunks: ["Hanging..."],
        hang: true,
        ignoreSigterm: true,
      },
    });
    await mgr.connectProvider("codex", { customBinaryPath: hangBin.binaryPath });
    const rHang = await mgr.createRun({
      clientRequestId: "req_hang_cancel",
      providerId: "codex",
      sourceKind: "email",
      prompt: "Hang forever",
      meta: { emailId: 601 },
    });
    const hangWorker = await waitUntil(() => mgr.pool.getWorker(rHang.run.runId), { label: "hang worker spawned" });
    const hangPid = hangWorker.pid;
    await waitUntil(() => mgr.getRunDetail(rHang.run.runId).turns[0].assistantMarkdown.length > 0, {
      label: "hang chunk arrived",
    });

    const cancelRes = await mgr.cancelRun(rHang.run.runId);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, "cancelled");
    await waitUntil(() => !isPidAlive(hangPid), { label: "hanging worker process killed" });

    // disconnectProvider on default (workbuddy) fails over default to codex and evicts workbuddy warm worker
    const warmWorker = mgr.pool.getWorker(r1.run.runId);
    const warmPid = warmWorker?.pid;
    const disc = await mgr.disconnectProvider("workbuddy");
    assert.equal(disc.ok, true);
    assert.equal(disc.defaultProviderId, "codex");
    assert.equal(mgr.pool.getWorker(r1.run.runId), null);
    if (warmPid) {
      await waitUntil(() => !isPidAlive(warmPid), { label: "workbuddy warm worker evicted on disconnect" });
    }

    await mgr.close();
    assert.equal(mgr.pool.warmWorkerCount, 0);
  });

  // -------------------------------------------------------------------------
  // 8. Issue #211 Regressions: -32000 Auth, schema_version: 1 Tool Summary,
  //    Sparse ToolCallUpdate + command[], Missing Title, usage_update,
  //    Dangling Symlink Write, move Tool Deny, Headless->ACP Upgrade, & Real CLI T09 E2E
  // -------------------------------------------------------------------------
  it("handles -32000 Chinese auth errors, real schema_version: 1 CLI summaries, dangling symlinks, move tool deny, and ambiguous commands", async () => {
    // 1. -32000 Chinese auth error -> AGENT_AUTH_REQUIRED
    const zhAuthBin = createMockAgentBinary(ctx, "wb-zh-auth", {
      scenario: {
        authRequired: true,
        authErrorCode: -32000,
        authErrorMessage: "请先登录账号后再继续使用",
      },
    });
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await assert.rejects(
      () => mgr.connectProvider("workbuddy", { customBinaryPath: zhAuthBin.binaryPath }),
      (err) => err.code === "AGENT_AUTH_REQUIRED" && err.status === 422,
    );
    assert.equal(mgr.listProviders().providers[0].health.auth, "auth_required");

    // 2. Real schema_version: 1 + product: "zy-mail" CLI tool summary
    const v1Summary = formatToolResultSummary({
      stdout: JSON.stringify({
        schema_version: 1,
        product: "zy-mail",
        command: "mail context",
        status: "ready",
        code: "MAIL_CONTEXT_READY",
        data: { total: 5, text_body: "SECRET_BODY_MUST_NOT_LEAK" },
      }),
    });
    assert.equal(v1Summary.includes("SECRET_BODY_MUST_NOT_LEAK"), false);
    assert.deepEqual(JSON.parse(v1Summary), { code: "MAIL_CONTEXT_READY", status: "ready", count: 5 });

    // 3. Dangling symlink write inside cwd -> L3 Default-Deny (B-09)
    const sessionCwd = ensureSessionWorkspace("cwd_symlink_b09", { tmpRoot: ctx.caseRoot });
    const outsideNonexistent = join(ctx.caseRoot, "outside-does-not-exist-target.txt");
    const danglingLink = join(sessionCwd, "escape-link.txt");
    symlinkSync(outsideNonexistent, danglingLink);
    const danglingRes = classifyToolCallPermission({
      toolCall: { kind: "write", locations: [{ path: danglingLink }] },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(danglingRes.level, "L3");
    assert.equal(danglingRes.decision, "deny");

    // 4. `move` tool -> L3 Default-Deny (not allowed in WRITE_TOOL_KINDS)
    const moveRes = classifyToolCallPermission({
      toolCall: { kind: "move", rawInput: { source: "a.txt", destination: "b.txt" } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(moveRes.level, "L3");
    assert.equal(moveRes.decision, "deny");

    // 5. rawInput.command as string[] + rawInput.cmd + conflicting multiple command fields
    const arrCmd = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: ["zy-mail", "draft", "prepare", "--input", "req.json"] } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(arrCmd.level, "L2");
    assert.equal(arrCmd.scopeKey, "zy-mail:draft:prepare");

    const ambiguousCmd = classifyToolCallPermission({
      toolCall: {
        kind: "execute",
        rawInput: {
          command: "zy-mail query stats",
          argv: ["zy-mail", "draft", "send", "dr_1"],
        },
      },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
    });
    assert.equal(ambiguousCmd.level, "L3");
    assert.equal(ambiguousCmd.reason, "ambiguous_command_input");
  });

  it("merges sparse ToolCallUpdate permissions, tolerates tool_call missing title, and captures usage_update", async () => {
    insertTestEmail(ctx.db, { id: 801, subject: "Sparse tool call mail" });
    const bin = createMockAgentBinary(ctx, "wb-sparse-usage", {
      scenario: {
        toolCalls: [
          {
            toolCallId: "tc_notitle_1",
            omitTitle: true,
            kind: "execute",
            rawInput: { command: ["zy-mail", "draft", "prepare", "--input", "draft.json"] },
            requirePermission: { sparsePermissionToolCall: true },
            rawOutput: {
              stdout: JSON.stringify({
                schema_version: 1,
                product: "zy-mail",
                status: "ready",
                code: "DRAFT_PREPARED",
                data: { count: 1 },
              }),
            },
          },
        ],
        chunks: ["Sparse & usage OK."],
        usageUpdate: { used: 320, size: 128000, cost: { amount: 0.005, currency: "USD" } },
      },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: bin.binaryPath });

    const created = await mgr.createRun({
      clientRequestId: "req_sparse_usage_1",
      sourceKind: "email",
      prompt: "Prepare draft with sparse permission",
      meta: { emailId: 801 },
    });

    // Sparse permission request (`{ toolCallId }` only) MUST merge cached rawInput/kind from tool_call and prompt L2!
    const pending = await waitUntil(() => {
      const d = mgr.getRunDetail(created.run.runId);
      return d.pendingPermissions[0] ?? null;
    }, { label: "sparse L2 permission request" });
    assert.equal(pending.scopeKey, "zy-mail:draft:prepare");

    mgr.resolvePermission(created.run.runId, pending.reqId, "allow_once");
    await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", {
      label: "sparse usage run completed",
    });

    const detail = mgr.getRunDetail(created.run.runId);
    const tcEvents = detail.events.filter((e) => e.eventType === "tool_call");
    const trEvents = detail.events.filter((e) => e.eventType === "tool_result");
    assert.equal(tcEvents.length, 1, "tool_call missing title must NOT be dropped by Zod");
    assert.equal(tcEvents[0].payload.turnIndex, 1);
    assert.equal(trEvents.length, 1);
    assert.deepEqual(JSON.parse(trEvents[0].payload.summary), {
      code: "DRAFT_PREPARED",
      status: "ready",
      count: 1,
    });
    assert.deepEqual(detail.turns[0].usage, {
      used: 320,
      size: 128000,
      cost: { amount: 0.005, currency: "USD" },
    });
  });

  it("upgrades continueRun cleanly from Headless to ACP without poisoning outdatedBinaryMap (B-16)", async () => {
    insertTestEmail(ctx.db, { id: 802, subject: "Upgrade transport test" });
    const { MOCK_HEADLESS_CLI_PATH } = await import("./helpers/mock-headless-cli.js");
    const binDir = join(ctx.caseRoot, "upgrade-bins");
    mkdirSync(binDir, { recursive: true });

    const headlessScenario = join(binDir, "codex-headless.scenario.json");
    writeFileSync(headlessScenario, JSON.stringify({ responseText: "Turn 1 headless done." }), "utf8");
    const codexHeadlessPath = join(binDir, "codex");
    writeFileSync(
      codexHeadlessPath,
      `#!/bin/sh\nexec '${process.execPath}' '${MOCK_HEADLESS_CLI_PATH}' --mode codex --scenario-file '${headlessScenario}' "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(codexHeadlessPath, 0o755);

    const envWithBin = { ...ctx.env, PATH: binDir };
    const discovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: envWithBin,
      platform: process.platform,
      skillSourceDir: REAL_SKILL_DIR,
      includeSystemDirs: false,
      systemApplicationsDir: join(ctx.caseRoot, "NoApps"),
    });
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: envWithBin,
      home: ctx.home,
      discovery,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));

    const connRes = await mgr.connectProvider("codex", { setAsDefault: true });
    assert.equal(connRes.handshake.transport, "headless");

    const r1 = await mgr.createRun({
      clientRequestId: "req_upgrade_t1",
      providerId: "codex",
      sourceKind: "email",
      prompt: "First turn on headless",
      meta: { emailId: 802 },
    });
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", {
      label: "headless turn 1 complete",
    });
    assert.equal(mgr.store.getRun(r1.run.runId).transport, "headless");

    // Now install `codex-acp` on PATH (upgrading codex from headless -> ACP)!
    const acpScenario = join(binDir, "codex-acp.scenario.json");
    const acpAudit = join(binDir, "codex-acp.audit.jsonl");
    writeFileSync(acpScenario, JSON.stringify({ chunks: ["Turn 2 upgraded to ACP!"] }), "utf8");
    const codexAcpPath = join(binDir, "codex-acp");
    writeFileSync(
      codexAcpPath,
      `#!/bin/sh\nexec '${process.execPath}' '${MOCK_ACP_AGENT_PATH}' --scenario-file '${acpScenario}' --audit-file '${acpAudit}' "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(codexAcpPath, 0o755);

    const cont = await mgr.continueRun(r1.run.runId, {
      clientRequestId: "req_upgrade_t2",
      prompt: "Second turn after ACP upgrade",
    });
    assert.equal(cont.sessionReset, true);
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", {
      label: "upgraded ACP turn 2 complete",
    });

    const detail = mgr.getRunDetail(r1.run.runId);
    assert.equal(detail.run.transport, "acp");
    assert.equal(detail.turns[1].assistantMarkdown, "Turn 2 upgraded to ACP!");
    const codexHealth = mgr.listProviders({ refresh: true }).providers.find((p) => p.providerId === "codex");
    assert.equal(codexHealth.health.runtime, "acp_ready", "codex-acp must NOT be poisoned as outdated_binary");
    const promptAudit = readMockAcpAudit(acpAudit).find((e) => e.type === "session/prompt");
    assert.ok(promptAudit?.promptText?.includes("Turn 1 headless done."), "upgraded ACP turn must receive compacted history");
  });

  it("records real agent_run_artifacts end-to-end when ACP agent spawns bin/zy-mail.js draft prepare & todo done (T09 E2E)", async () => {
    insertTestEmail(ctx.db, { id: 901, subject: "Real CLI E2E Mail" });
    const todoInsert = ctx.db.prepare(
      "INSERT INTO action_items (email_id, description, status) VALUES (901, 'Confirm delivery date', 'pending')",
    ).run();
    const todoId = Number(todoInsert.lastInsertRowid);

    const draftInputPath = join(ctx.caseRoot, "draft-prepare-input.json");
    writeFileSync(
      draftInputPath,
      JSON.stringify({
        request_id: "req_e2e_draft_1",
        actor: "workbuddy-agent",
        mode: "new",
        to: ["alice@example.com"],
        subject: "Re: Real CLI E2E Mail",
        html_body: "<p>Confirmed.</p>",
      }),
      "utf8",
    );

    const zymailBin = join(REPO_ROOT, "bin", "zy-mail.js");
    const e2eBin = createMockAgentBinary(ctx, "wb-t09-e2e", {
      scenario: {
        toolCalls: [
          {
            toolCallId: "tc_real_draft",
            title: "Prepare draft via real zy-mail CLI",
            kind: "execute",
            requirePermission: true,
            rawInput: { command: `zy-mail draft prepare --input ${draftInputPath} --agent-json` },
            exec: {
              type: "command",
              command: process.execPath,
              args: [zymailBin, "draft", "prepare", "--input", draftInputPath, "--agent-json"],
            },
          },
          {
            toolCallId: "tc_real_todo",
            title: "Complete todo via real zy-mail CLI",
            kind: "execute",
            requirePermission: true,
            rawInput: { command: `zy-mail todo done ${todoId} --agent-json` },
            exec: {
              type: "command",
              command: process.execPath,
              args: [zymailBin, "todo", "done", String(todoId), "--outcome", "Handled via ACP", "--agent-json"],
            },
          },
        ],
        chunks: ["Draft and todo updated via real zy-mail CLI."],
      },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: e2eBin.binaryPath });

    const created = await mgr.createRun({
      clientRequestId: "req_t09_real_e2e",
      sourceKind: "email",
      prompt: "Prepare reply draft and complete todo",
      meta: { emailId: 901 },
    });

    // Approve first L2 permission (draft prepare)
    const p1 = await waitUntil(() => mgr.getRunDetail(created.run.runId).pendingPermissions[0] ?? null, {
      label: "real draft prepare permission",
    });
    assert.equal(p1.scopeKey, "zy-mail:draft:prepare");
    mgr.resolvePermission(created.run.runId, p1.reqId, "allow_once");

    // Approve second L2 permission (todo done)
    const p2 = await waitUntil(() => {
      const pending = mgr.getRunDetail(created.run.runId).pendingPermissions;
      return pending.find((p) => p.reqId !== p1.reqId) ?? null;
    }, { label: "real todo done permission" });
    assert.equal(p2.scopeKey, "zy-mail:todo:done");
    mgr.resolvePermission(created.run.runId, p2.reqId, "allow_once");

    await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", {
      label: "real T09 E2E run completed",
    });

    const detail = mgr.getRunDetail(created.run.runId);
    assert.equal(detail.run.artifacts.draftIds.length, 1, "expected 1 draft artifact from real bin/zy-mail.js draft prepare");
    assert.deepEqual(detail.run.artifacts.todoIds, [todoId], "expected todo artifact from real bin/zy-mail.js todo done");

    const artifactRows = ctx.db.prepare(
      "SELECT artifact_kind, artifact_id FROM agent_run_artifacts WHERE run_id = ? ORDER BY artifact_kind ASC",
    ).all(created.run.runId);
    assert.equal(artifactRows.length, 2);
    assert.equal(artifactRows[0].artifact_kind, "draft");
    assert.equal(artifactRows[1].artifact_kind, "todo");
    assert.equal(artifactRows[1].artifact_id, String(todoId));
  });
});
