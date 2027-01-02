import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { WorkspaceError } from "../src/domain/errors.js";
import { SEND_REPLACEMENT_HINT } from "../src/domain/agent-handoff/cli-command-policy.js";
import {
  buildCompactedHistoryPrefix,
  classifyAcpError,
  createAcpWorker,
  formatToolResultSummary,
} from "../src/adapters/sidecar/services/agent-runtime/acp-driver.js";
import { createAcpSessionPool } from "../src/adapters/sidecar/services/agent-runtime/acp-session-pool.js";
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
  ensureManagedCliShimDir,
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
import { normalizeUsage, sanitizeDisplayText } from "../src/adapters/sidecar/services/agent-runtime/utils.js";
import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { MOCK_ACP_AGENT_PATH, readMockAcpAudit } from "./helpers/mock-acp-agent.js";
import {
  writeMockAgentLauncher,
  writeMockNodeInlineLauncher,
} from "./helpers/mock-agent-launcher.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SKILL_DIR = join(REPO_ROOT, "skill");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate, { timeoutMs = 10_000, intervalMs = 20, label = "condition" } = {}) {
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

function deadPid() {
  // Find an unused high PID that fails process.kill(pid, 0) with ESRCH.
  for (let candidate = 999_991; candidate > 900_000; candidate -= 7) {
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if (error?.code === "ESRCH") return candidate;
    }
  }
  return 999_999;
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

  const scriptPath = writeMockAgentLauncher(binDir, name, {
    scriptPath: MOCK_ACP_AGENT_PATH,
    extraArgs: ["--scenario-file", scenarioPath, "--audit-file", resolvedAudit],
  });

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
      env: { ...ctx.env, PATH: "" },
      includeSystemDirs: false,
      systemApplicationsDir: join(ctx.caseRoot, "EmptyApplications"),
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

  it("maps probeCliWrapperHealth 5 states -> 3 states accurately using lstatSync first (including dangling symlink & win32 parity)", async () => {
    const localBin = join(ctx.home, ".local", "bin");
    const wrapperPath = join(localBin, "zy-mail");
    const metaPath = join(ctx.zymailHome, "cli-wrapper.json");
    const entryPath = join(REPO_ROOT, "bin", "zy-mail.js");

    // 1. ENOENT -> not_installed -> needs_fix (explicit POSIX platform)
    const s1 = probeCliWrapperHealth({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: ctx.env,
      platform: "darwin",
      appVersion: "2.7.0",
    });
    assert.equal(s1.wrapperPath, wrapperPath);
    assert.equal(s1.rawState, "not_installed");
    assert.equal(s1.cli, "needs_fix");

    // 2. Dangling symlink -> conflict (lstatSync catches it before existsSync would return false!)
    if (process.platform !== "win32") {
      mkdirSync(localBin, { recursive: true });
      try {
        symlinkSync(join(ctx.caseRoot, "nonexistent-target-binary"), wrapperPath);
        const s2 = probeCliWrapperHealth({
          zymailHome: ctx.zymailHome,
          home: ctx.home,
          env: ctx.env,
          platform: "darwin",
          appVersion: "2.7.0",
        });
        assert.equal(s2.rawState, "conflict");
        assert.equal(s2.cli, "conflict");
      } catch (err) {
        if (err?.code !== "EPERM") throw err;
      }
    }

    // Fresh context for clean state transitions (steps 3..7)
    const ctx2 = createIsolatedAgentTestContext();
    try {
      const bin2 = join(ctx2.home, ".local", "bin");
      const wrap2 = join(bin2, "zy-mail");
      const meta2 = join(ctx2.zymailHome, "cli-wrapper.json");
      mkdirSync(bin2, { recursive: true });

      // Foreign file without marker -> conflict
      writeFileSync(wrap2, "#!/bin/sh\necho foreign\n", "utf8");
      const s3 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, platform: "darwin", appVersion: "2.7.0" });
      assert.equal(s3.rawState, "conflict");
      assert.equal(s3.cli, "conflict");

      // Managed file with marker, missing cli-wrapper.json -> needs_renewal -> needs_fix
      writeFileSync(wrap2, `#!/bin/sh\n# ${CLI_WRAPPER_MARKER}\nexec node ...\n`, "utf8");
      const s4 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, platform: "darwin", appVersion: "2.7.0" });
      assert.equal(s4.rawState, "needs_renewal");
      assert.equal(s4.cli, "needs_fix");

      // Managed file with corrupt JSON -> corrupt -> needs_fix
      writeFileSync(meta2, "{not-valid-json", "utf8");
      const s5 = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, platform: "darwin", appVersion: "2.7.0" });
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
      const s5b = probeCliWrapperHealth({ zymailHome: ctx2.zymailHome, home: ctx2.home, env: ctx2.env, platform: "darwin", appVersion: "2.7.0" });
      assert.equal(s5b.rawState, "corrupt");
      assert.equal(s5b.cli, "needs_fix");

      // Managed file with valid camelCase metadata but old appVersion -> needs_renewal -> needs_fix
      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.6.0",
        wrapperPath: wrap2,
        nodePath: process.execPath,
        entryPath,
        appExecutablePath: "/Applications/Zy-Mail.app/Contents/MacOS/Zy-Mail",
        installedAtEpochSeconds: 1_700_000_000,
      }), "utf8");
      const s6 = probeCliWrapperHealth({
        zymailHome: ctx2.zymailHome,
        home: ctx2.home,
        env: ctx2.env,
        platform: "darwin",
        appVersion: "2.7.0",
        nodePath: process.execPath,
        cliEntryPath: entryPath,
      });
      assert.equal(s6.rawState, "needs_renewal");
      assert.equal(s6.cli, "needs_fix");

      // R2-M05: missing/invalid installedAtEpochSeconds -> corrupt -> needs_fix
      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.7.0",
        wrapperPath: wrap2,
        nodePath: process.execPath,
        entryPath,
        appExecutablePath: "/Applications/Zy-Mail.app/Contents/MacOS/Zy-Mail",
      }), "utf8");
      const s6MissingTs = probeCliWrapperHealth({
        zymailHome: ctx2.zymailHome,
        home: ctx2.home,
        env: ctx2.env,
        platform: "darwin",
        appVersion: "2.7.0",
        nodePath: process.execPath,
        cliEntryPath: entryPath,
      });
      assert.equal(s6MissingTs.rawState, "corrupt");
      assert.equal(s6MissingTs.cli, "needs_fix");

      // R3-M15: cli_installer.rs accepts empty appExecutablePath and installedAtEpochSeconds: 0
      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.7.0",
        wrapperPath: wrap2,
        nodePath: process.execPath,
        entryPath,
        appExecutablePath: "",
        installedAtEpochSeconds: 0,
      }), "utf8");
      const s6EmptyExeZeroTs = probeCliWrapperHealth({
        zymailHome: ctx2.zymailHome,
        home: ctx2.home,
        env: ctx2.env,
        platform: "darwin",
        appVersion: "2.7.0",
        nodePath: process.execPath,
        cliEntryPath: entryPath,
      });
      assert.equal(s6EmptyExeZeroTs.rawState, "installed");
      assert.equal(s6EmptyExeZeroTs.cli, "ready");

      // R2-M05: mismatched nodePath or entryPath -> needs_renewal -> needs_fix
      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.7.0",
        wrapperPath: wrap2,
        nodePath: entryPath,
        entryPath,
        appExecutablePath: "/Applications/Zy-Mail.app/Contents/MacOS/Zy-Mail",
        installedAtEpochSeconds: 1_700_000_000,
      }), "utf8");
      const s6MismatchNode = probeCliWrapperHealth({
        zymailHome: ctx2.zymailHome,
        home: ctx2.home,
        env: ctx2.env,
        platform: "darwin",
        appVersion: "2.7.0",
        nodePath: process.execPath,
        cliEntryPath: entryPath,
      });
      assert.equal(s6MismatchNode.rawState, "needs_renewal");
      assert.equal(s6MismatchNode.cli, "needs_fix");

      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.7.0",
        wrapperPath: wrap2,
        nodePath: process.execPath,
        entryPath: process.execPath,
        appExecutablePath: "/Applications/Zy-Mail.app/Contents/MacOS/Zy-Mail",
        installedAtEpochSeconds: 1_700_000_000,
      }), "utf8");
      const s6MismatchEntry = probeCliWrapperHealth({
        zymailHome: ctx2.zymailHome,
        home: ctx2.home,
        env: ctx2.env,
        platform: "darwin",
        appVersion: "2.7.0",
        nodePath: process.execPath,
        cliEntryPath: entryPath,
      });
      assert.equal(s6MismatchEntry.rawState, "needs_renewal");
      assert.equal(s6MismatchEntry.cli, "needs_fix");

      // Managed file with valid matching camelCase metadata -> installed -> ready
      writeFileSync(meta2, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.7.0",
        wrapperPath: wrap2,
        nodePath: process.execPath,
        entryPath,
        appExecutablePath: "/Applications/Zy-Mail.app/Contents/MacOS/Zy-Mail",
        installedAtEpochSeconds: 1_700_000_000,
      }), "utf8");
      const s7 = probeCliWrapperHealth({
        zymailHome: ctx2.zymailHome,
        home: ctx2.home,
        env: ctx2.env,
        platform: "darwin",
        appVersion: "2.7.0",
        nodePath: process.execPath,
        cliEntryPath: entryPath,
      });
      assert.equal(s7.rawState, "installed");
      assert.equal(s7.cli, "ready");
    } finally {
      await ctx2.cleanup();
    }

    // R3-B13 & R3-M15: dedicated win32 check verifying %APPDATA%\npm\zy-mail.cmd
    // plus empty appExecutablePath, installedAtEpochSeconds: 0, and \\?\ prefix parity
    const ctxWin = createIsolatedAgentTestContext();
    try {
      const appDataDir = join(ctxWin.caseRoot, "roaming-appdata");
      const winBin = join(appDataDir, "npm");
      const winWrapper = join(winBin, "zy-mail.cmd");
      const winMeta = join(ctxWin.zymailHome, "cli-wrapper.json");
      const winEnv = { ...ctxWin.env, APPDATA: appDataDir };

      const w1 = probeCliWrapperHealth({
        zymailHome: ctxWin.zymailHome,
        home: ctxWin.home,
        env: winEnv,
        platform: "win32",
        appVersion: "2.7.0",
      });
      assert.equal(w1.wrapperPath, winWrapper);
      assert.equal(w1.rawState, "not_installed");
      assert.equal(w1.cli, "needs_fix");

      mkdirSync(winBin, { recursive: true });
      writeFileSync(winWrapper, `@echo off\r\nREM ${CLI_WRAPPER_MARKER}\r\n`, "utf8");
      const w2 = probeCliWrapperHealth({
        zymailHome: ctxWin.zymailHome,
        home: ctxWin.home,
        env: winEnv,
        platform: "win32",
        appVersion: "2.7.0",
      });
      assert.equal(w2.rawState, "needs_renewal");
      assert.equal(w2.cli, "needs_fix");

      // Test \\?\ extended-length prefix parity with cli_installer.rs on wrapperPath
      // (and on nodePath/entryPath when running on native win32 where existsSync supports \\?\).
      const prefixWin = (p) => (process.platform === "win32" ? `\\\\?\\${p}` : p);
      writeFileSync(winMeta, JSON.stringify({
        schemaVersion: 1,
        appVersion: "2.7.0",
        wrapperPath: `\\\\?\\${winWrapper}`,
        nodePath: prefixWin(process.execPath),
        entryPath: prefixWin(entryPath),
        appExecutablePath: "",
        installedAtEpochSeconds: 0,
      }), "utf8");
      const w3 = probeCliWrapperHealth({
        zymailHome: ctxWin.zymailHome,
        home: ctxWin.home,
        env: winEnv,
        platform: "win32",
        appVersion: "2.7.0",
        nodePath: process.execPath,
        cliEntryPath: entryPath,
      });
      assert.equal(w3.rawState, "installed");
      assert.equal(w3.cli, "ready");
    } finally {
      await ctxWin.cleanup();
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
    const insidePath = writeMockNodeInlineLauncher(ctx.zymailHome, "sneaky-bin", "console.log('nope');\n");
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

    // Windows cmd invocation safe quoting (R2-M09): NEVER inserts `^` inside `"..."` quotes,
    // doubles trailing backslashes, and fail-closed rejects %, !, ", \r, \n, \0.
    const quoted = quoteWindowsCmdInvocation("C:\\Users\\R&D\\Tool\\agent.cmd", [
      "--msg",
      "a & b | c",
      "C:\\trailing\\",
    ]);
    assert.ok(quoted.includes("\"C:\\Users\\R&D\\Tool\\agent.cmd\""), `path with & must not contain ^ inside quotes: ${quoted}`);
    assert.ok(quoted.includes("\"a & b | c\""), `safe arg with & and | must stay cleanly quoted: ${quoted}`);
    assert.ok(quoted.includes("\"C:\\trailing\\\\\""), `trailing backslash must be doubled: ${quoted}`);
    assert.equal(quoted.includes("^&"), false, `must never emit ^& inside quotes: ${quoted}`);

    for (const unsafeArg of [
      "a %PATH% b",
      "!DELAYED_VAR!",
      "quoted \"value\"",
      "bad\rarg",
      "bad\narg",
      "bad\0arg",
    ]) {
      assert.throws(
        () => quoteWindowsCmdInvocation("C:\\Tools\\agent.cmd", [unsafeArg]),
        (err) => err instanceof WorkspaceError && err.code === "INVALID_AGENT_REQUEST" && err.status === 400,
        `expected rejection for unsafe Windows cmd arg: ${JSON.stringify(unsafeArg)}`,
      );
    }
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
      timers: { handshakeTimeoutMs: 600, processKillGraceMs: 500 },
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
    const deadBackupDir = join(ctx.home, ".workbuddy", ".zy-mail-backups", "zy-mail", `${deadPid()}-deadbeef`);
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
      permissionTimeoutMs: 1000,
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
      permissionTimeoutMs: 450,
      onEnterWaitingPermission: () => { enter2 += 1; },
      onLeaveWaitingPermission: () => { leave2 += 1; },
      onAuditEvent: (eventType, payload) => { events2.push({ eventType, payload }); },
    });

    const pA = ctrl2.handlePermissionRequest({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail draft prepare 1" } },
      options: opts,
    });
    await sleep(200);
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
      timers: { cancelAcpGraceMs: 400, processKillGraceMs: 400 },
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
    let danglingSymlinkCreated = false;
    try {
      symlinkSync(outsideNonexistent, danglingLink);
      danglingSymlinkCreated = true;
    } catch (err) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
        danglingSymlinkCreated = false;
      } else {
        throw err;
      }
    }
    if (danglingSymlinkCreated) {
      const danglingRes = classifyToolCallPermission({
        toolCall: { kind: "write", locations: [{ path: danglingLink }] },
        sessionCwd,
        attachmentRoot: ctx.attachmentRoot,
        db: ctx.db,
      });
      assert.equal(danglingRes.level, "L3");
      assert.equal(danglingRes.decision, "deny");
    }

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
      totalTokens: 320,
    });
  });

  it("upgrades continueRun cleanly from Headless to ACP without poisoning outdatedBinaryMap (B-16)", async () => {
    insertTestEmail(ctx.db, { id: 802, subject: "Upgrade transport test" });
    const { MOCK_HEADLESS_CLI_PATH } = await import("./helpers/mock-headless-cli.js");
    const binDir = join(ctx.caseRoot, "upgrade-bins");
    mkdirSync(binDir, { recursive: true });

    const headlessScenario = join(binDir, "codex-headless.scenario.json");
    writeFileSync(headlessScenario, JSON.stringify({ responseText: "Turn 1 headless done." }), "utf8");
    writeMockAgentLauncher(binDir, "codex", {
      scriptPath: MOCK_HEADLESS_CLI_PATH,
      extraArgs: ["--mode", "codex", "--scenario-file", headlessScenario],
    });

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
    writeMockAgentLauncher(binDir, "codex-acp", {
      scriptPath: MOCK_ACP_AGENT_PATH,
      extraArgs: ["--scenario-file", acpScenario, "--audit-file", acpAudit],
    });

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

    const draftInputJson = JSON.stringify({
      request_id: "req_e2e_draft_1",
      actor: "workbuddy-agent",
      mode: "new",
      to: ["alice@example.com"],
      subject: "Re: Real CLI E2E Mail",
      html_body: "<p>Confirmed.</p>",
    });

    const zymailBin = join(REPO_ROOT, "bin", "zy-mail.js");
    const e2eBin = createMockAgentBinary(ctx, "wb-t09-e2e", {
      scenario: {
        toolCalls: [
          {
            // Write draft-prepare-input.json strictly inside the run's sessionCwd so real CLI complies with ZYMAIL_AGENT_WORKSPACE_CWD (R2-B03 / R2-M02)
            toolCallId: "tc_write_draft_input",
            title: "Write draft input JSON inside session workspace",
            kind: "edit",
            locations: [{ path: "draft-prepare-input.json" }],
            exec: {
              type: "writeFile",
              path: "draft-prepare-input.json",
              content: draftInputJson,
            },
          },
          {
            toolCallId: "tc_real_draft",
            title: "Prepare draft via real zy-mail CLI",
            kind: "execute",
            requirePermission: true,
            rawInput: { command: "zy-mail draft prepare --input draft-prepare-input.json --agent-json" },
            exec: {
              type: "command",
              command: process.execPath,
              args: [zymailBin, "draft", "prepare", "--input", "draft-prepare-input.json", "--agent-json"],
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

  // -------------------------------------------------------------------------
  // 9. Round 2 Regressions: R2-B09, R2-B10, R2-M02, R2-M03, R2-M13, R2-M14, R2-M21
  // -------------------------------------------------------------------------
  it("preserves DB session/transport on failed createFollowUpTurn and evicts ACP worker + nulls acp_session_id on ACP->Headless downgrade (R2-B09)", async () => {
    insertTestEmail(ctx.db, { id: 910, subject: "R2-B09 test mail" });

    // Part A: failed createFollowUpTurn must NOT corrupt acp_session_id/transport or leak warm worker
    const wbBin = createMockAgentBinary(ctx, "wb-r2-b09", {
      scenario: {
        sessionId: "sess_b09_original",
        chunks: ["Turn 1 complete."],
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
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: wbBin.binaryPath });

    const r1 = await mgr.createRun({
      clientRequestId: "req_b09_t1",
      sourceKind: "email",
      prompt: "Initial turn",
      meta: { emailId: 910 },
    });
    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", { label: "b09 turn 1 complete" });

    const beforeInternal = mgr.store.getRunInternal(r1.run.runId);
    assert.equal(beforeInternal.acpSessionId, "sess_b09_original");
    assert.equal(beforeInternal.transport, "acp");

    // Evict warm worker and force a fresh sessionId on the follow-up worker, then fail createFollowUpTurn
    await mgr.pool.evictWorker(r1.run.runId);
    wbBin.updateScenario({
      sessionId: "sess_b09_should_not_persist",
      rejectSessionResume: true,
      rejectSessionLoad: true,
      chunks: ["Should never run"],
    });

    const origCreateFollowUp = mgr.store.createFollowUpTurn.bind(mgr.store);
    mgr.store.createFollowUpTurn = () => {
      throw new Error("Simulated createFollowUpTurn DB failure");
    };
    try {
      await assert.rejects(
        () => mgr.continueRun(r1.run.runId, {
          clientRequestId: "req_b09_t2_fail",
          prompt: "Follow up fails at DB commit",
        }),
        /Simulated createFollowUpTurn DB failure/,
      );
    } finally {
      mgr.store.createFollowUpTurn = origCreateFollowUp;
    }

    const afterFailInternal = mgr.store.getRunInternal(r1.run.runId);
    assert.equal(afterFailInternal.acpSessionId, "sess_b09_original", "failed createFollowUpTurn must NOT corrupt acp_session_id");
    assert.equal(afterFailInternal.transport, "acp", "failed createFollowUpTurn must NOT corrupt transport");
    assert.equal(mgr.pool.getWorker(r1.run.runId), null, "failed continueRun must NOT leave an unseeded/leaked warm worker");
    assert.equal(mgr.pool.warmWorkerCount, 0);
    assert.equal(mgr.pool.activeCount, 0);

    // Part B: ACP -> Headless downgrade evicts warm ACP worker and nulls acp_session_id
    const { MOCK_HEADLESS_CLI_PATH } = await import("./helpers/mock-headless-cli.js");
    const downgradeBinDir = join(ctx.caseRoot, "downgrade-bins");
    mkdirSync(downgradeBinDir, { recursive: true });
    const acpScenario = join(downgradeBinDir, "codex-acp.scenario.json");
    writeFileSync(acpScenario, JSON.stringify({ sessionId: "sess_downgrade_acp", chunks: ["ACP Turn 1."] }), "utf8");
    const acpLauncherPath = writeMockAgentLauncher(downgradeBinDir, "codex-acp", {
      scriptPath: MOCK_ACP_AGENT_PATH,
      extraArgs: ["--scenario-file", acpScenario],
    });

    const envDowngrade = { ...ctx.env, PATH: downgradeBinDir };
    const discoveryDowngrade = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: envDowngrade,
      platform: process.platform,
      skillSourceDir: REAL_SKILL_DIR,
      includeSystemDirs: false,
      systemApplicationsDir: join(ctx.caseRoot, "NoApps"),
    });
    const mgrDown = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: envDowngrade,
      home: ctx.home,
      discovery: discoveryDowngrade,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));

    const connDown = await mgrDown.connectProvider("codex", { setAsDefault: true });
    assert.equal(connDown.handshake.transport, "acp");

    const rDown = await mgrDown.createRun({
      clientRequestId: "req_downgrade_t1",
      providerId: "codex",
      sourceKind: "email",
      prompt: "ACP turn 1",
      meta: { emailId: 910 },
    });
    await waitUntil(() => mgrDown.store.getRun(rDown.run.runId)?.status === "completed", { label: "downgrade ACP turn 1" });
    const warmAcpWorker = mgrDown.pool.getWorker(rDown.run.runId);
    assert.ok(warmAcpWorker && warmAcpWorker.alive);
    const warmAcpPid = warmAcpWorker.pid;
    assert.equal(mgrDown.store.getRunInternal(rDown.run.runId).acpSessionId, "sess_downgrade_acp");

    // Remove `codex-acp` and install `codex` headless binary on PATH -> forces ACP -> Headless downgrade
    rmSync(acpLauncherPath, { force: true });
    const hlScenario = join(downgradeBinDir, "codex-hl.scenario.json");
    writeFileSync(hlScenario, JSON.stringify({ responseText: "Downgraded Headless Turn 2." }), "utf8");
    writeMockAgentLauncher(downgradeBinDir, "codex", {
      scriptPath: MOCK_HEADLESS_CLI_PATH,
      extraArgs: ["--mode", "codex", "--scenario-file", hlScenario],
    });

    const contDown = await mgrDown.continueRun(rDown.run.runId, {
      clientRequestId: "req_downgrade_t2",
      prompt: "Headless turn 2",
    });
    assert.equal(contDown.sessionReset, true);
    await waitUntil(() => mgrDown.store.getRun(rDown.run.runId)?.status === "completed", { label: "downgrade headless turn 2" });

    assert.equal(mgrDown.pool.getWorker(rDown.run.runId), null, "ACP->Headless downgrade must evict warm ACP worker");
    await waitUntil(() => !isPidAlive(warmAcpPid), { label: "evicted ACP worker exited" });
    const finalDownInternal = mgrDown.store.getRunInternal(rDown.run.runId);
    assert.equal(finalDownInternal.transport, "headless");
    assert.equal(finalDownInternal.acpSessionId, null, "ACP->Headless downgrade must null acp_session_id in DB");
  });

  it("handles disconnectProvider/close() racing with continueRun and closes workers registered after pool.close() (R2-B10)", async () => {
    insertTestEmail(ctx.db, { id: 911, subject: "R2-B10 race test" });

    // Part A: disconnectProvider racing with continueRun
    const binA = createMockAgentBinary(ctx, "wb-r2-b10-disc", {
      scenario: { chunks: ["Turn 1 ok."] },
    });
    const mgrA = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgrA.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: binA.binaryPath });
    const rA = await mgrA.createRun({
      clientRequestId: "req_b10_disc_t1",
      sourceKind: "email",
      prompt: "Turn 1",
      meta: { emailId: 911 },
    });
    await waitUntil(() => mgrA.store.getRun(rA.run.runId)?.status === "completed", { label: "b10 disc turn 1" });
    await mgrA.pool.evictWorker(rA.run.runId);

    const startupsBeforeA = binA.readAudit().filter((e) => e.type === "startup").length;
    binA.updateScenario({ startupDelayMs: 1500, chunks: ["Should not run"] });
    const contA = mgrA.continueRun(rA.run.runId, {
      clientRequestId: "req_b10_disc_t2",
      prompt: "Racing continueRun",
    });
    const startupA = await waitUntil(
      () => {
        const startups = binA.readAudit().filter((e) => e.type === "startup");
        return startups.length > startupsBeforeA ? startups.at(-1) : null;
      },
      { label: "b10 disc racing worker startup" },
    );
    await mgrA.disconnectProvider("workbuddy");
    await assert.rejects(
      () => contA,
      (err) => err instanceof WorkspaceError
        && (err.code === "PROVIDER_NOT_ENABLED" || err.code === "AGENT_EXECUTION_FAILED"),
    );
    await waitUntil(() => !isPidAlive(startupA.pid), { label: "b10 disc racing worker pid dead" });
    assert.equal(mgrA.store.getTurns(rA.run.runId).length, 1, "must NOT create turn 2 after provider disconnected");
    assert.equal(mgrA.pool.getWorker(rA.run.runId), null);
    assert.equal(mgrA.pool.warmWorkerCount, 0);
    assert.equal(mgrA.pool.activeCount, 0);

    // Subsequent continueRun on disconnected provider deterministically returns PROVIDER_NOT_ENABLED
    await assert.rejects(
      () => mgrA.continueRun(rA.run.runId, {
        clientRequestId: "req_b10_disc_t2_after",
        prompt: "After disconnect",
      }),
      (err) => err instanceof WorkspaceError && err.code === "PROVIDER_NOT_ENABLED" && err.status === 409,
    );

    // Part B: close() racing with continueRun
    const binB = createMockAgentBinary(ctx, "wb-r2-b10-close", {
      scenario: { chunks: ["Turn 1 ok."] },
    });
    const mgrB = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgrB.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: binB.binaryPath });
    const rB = await mgrB.createRun({
      clientRequestId: "req_b10_close_t1",
      sourceKind: "email",
      prompt: "Turn 1",
      meta: { emailId: 911 },
    });
    await waitUntil(() => mgrB.store.getRun(rB.run.runId)?.status === "completed", { label: "b10 close turn 1" });
    await mgrB.pool.evictWorker(rB.run.runId);

    const startupsBeforeB = binB.readAudit().filter((e) => e.type === "startup").length;
    binB.updateScenario({ startupDelayMs: 1500, chunks: ["Should not run"] });
    const contB = mgrB.continueRun(rB.run.runId, {
      clientRequestId: "req_b10_close_t2",
      prompt: "Racing close",
    });
    const startupB = await waitUntil(
      () => {
        const startups = binB.readAudit().filter((e) => e.type === "startup");
        return startups.length > startupsBeforeB ? startups.at(-1) : null;
      },
      { label: "b10 close racing worker startup" },
    );
    await mgrB.close();
    await assert.rejects(
      () => contB,
      (err) => err instanceof WorkspaceError
        && (err.code === "AGENT_RUNTIME_CLOSED" || err.code === "AGENT_EXECUTION_FAILED"),
    );
    await waitUntil(() => !isPidAlive(startupB.pid), { label: "b10 close racing worker pid dead" });
    assert.equal(mgrB.store.getTurns(rB.run.runId).length, 1, "must NOT create turn 2 after runtime closed");
    assert.equal(mgrB.pool.warmWorkerCount, 0);
    assert.equal(mgrB.pool.activeCount, 0);

    // Subsequent continueRun on closed runtime deterministically returns AGENT_RUNTIME_CLOSED
    await assert.rejects(
      () => mgrB.continueRun(rB.run.runId, {
        clientRequestId: "req_b10_close_t2_after",
        prompt: "After close",
      }),
      (err) => err instanceof WorkspaceError && err.code === "AGENT_RUNTIME_CLOSED" && err.status === 503,
    );

    // Part C: registerWorker after pool.close() closes the incoming worker cleanly
    const pool = createAcpSessionPool();
    await pool.close();
    let workerClosed = false;
    const incomingWorker = {
      alive: true,
      async close() {
        workerClosed = true;
        this.alive = false;
      },
    };
    await assert.rejects(
      () => pool.registerWorker("ar_after_close", "workbuddy", incomingWorker),
      (err) => err instanceof WorkspaceError && err.code === "AGENT_RUNTIME_CLOSED" && err.status === 503,
    );
    assert.equal(workerClosed, true, "registerWorker after pool.close() must close incoming worker");
    assert.equal(pool.warmWorkerCount, 0);
  });

  it("allows ACP agent commands invoking the absolute managed shimPath as L1/L2 while blocking arbitrary paths (R2-M02)", async () => {
    insertTestEmail(ctx.db, { id: 912, subject: "R2-M02 shimPath test" });
    const { shimPath } = ensureManagedCliShimDir({
      transport: "acp",
      platform: process.platform,
      tmpRoot: ctx.caseRoot,
    });
    const sessionCwd = ensureSessionWorkspace("cwd_r2_m02", { tmpRoot: ctx.caseRoot });

    // Unit checks: absolute shimPath is classified L1 / L2, while an unapproved absolute path is L3-blocked
    const l1Res = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: [shimPath, "query", "search", "--keyword", "test"] } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      allowedExecutablePaths: [shimPath],
    });
    assert.equal(l1Res.level, "L1");
    assert.equal(l1Res.decision, "allow");

    const l2Res = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: [shimPath, "draft", "prepare", "912"] } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      allowedExecutablePaths: [shimPath],
    });
    assert.equal(l2Res.level, "L2");
    assert.equal(l2Res.decision, "prompt");
    assert.equal(l2Res.scopeKey, "zy-mail:draft:prepare");

    const foreignPath = join(ctx.caseRoot, "untrusted-bin", "zy-mail");
    const l3Res = classifyToolCallPermission({
      toolCall: { kind: "execute", rawInput: { command: [foreignPath, "query", "search", "--keyword", "test"] } },
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      allowedExecutablePaths: [shimPath],
    });
    assert.equal(l3Res.level, "L3");
    assert.equal(l3Res.decision, "deny");

    // End-to-end through AgentRuntimeManager: absolute shimPath L1 auto-allows and L2 prompts (not L3-denied!)
    const shimBin = createMockAgentBinary(ctx, "wb-r2-m02", {
      scenario: {
        permissions: [
          { toolCallId: "p_abs_l1", kind: "execute", rawInput: { command: [shimPath, "query", "search", "--keyword", "test"] } },
          { toolCallId: "p_abs_l2", kind: "execute", rawInput: { command: [shimPath, "draft", "prepare", "912"] } },
        ],
        chunks: ["Absolute shimPath OK."],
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
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: shimBin.binaryPath });

    const created = await mgr.createRun({
      clientRequestId: "req_r2_m02_e2e",
      sourceKind: "email",
      prompt: "Run absolute shimPath commands",
      meta: { emailId: 912 },
    });

    const pendingL2 = await waitUntil(() => mgr.getRunDetail(created.run.runId).pendingPermissions[0] ?? null, {
      label: "absolute shimPath L2 permission prompt",
    });
    assert.equal(pendingL2.scopeKey, "zy-mail:draft:prepare");
    mgr.resolvePermission(created.run.runId, pendingL2.reqId, "allow_once");

    await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", {
      label: "r2-m02 run completed",
    });
    const audits = shimBin.readAudit().filter((e) => e.type === "permission_response");
    const byId = Object.fromEntries(audits.map((a) => [a.toolCallId, a]));
    assert.equal(byId.p_abs_l1.optionKind, "allow_once");
    assert.equal(byId.p_abs_l2.optionKind, "allow_once");
  });

  it("includes turnIndex on multi-turn ACP tool_result events and prefixes fallback call IDs with t${turnIndex}_ (R2-M03)", async () => {
    insertTestEmail(ctx.db, { id: 913, subject: "R2-M03 ACP multi-turn tool IDs" });
    const inlineBinDir = join(ctx.caseRoot, "r2-m03-acp-bins");
    const inlineAcpBin = writeMockNodeInlineLauncher(inlineBinDir, "wb-m03-inline", [
      `import { StringDecoder } from "node:string_decoder";`,
      `const dec = new StringDecoder("utf8");`,
      `let buf = "";`,
      `let turn = 0;`,
      `const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");`,
      `process.stdin.on("data", (c) => {`,
      `  buf += dec.write(c);`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) !== -1) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") {`,
      `      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "m03", version: "1.0.0" }, agentCapabilities: { loadSession: true }, authMethods: [] } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ id: msg.id, result: { sessionId: "sess_m03_1" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      turn += 1;`,
      `      // Omit toolCallId so acp-driver generates t\${turnIndex}_call_1`,
      `      send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", title: "Query stats", kind: "execute", status: "completed", rawInput: { command: "zy-mail query stats" }, rawOutput: { exitCode: 0 } } } });`,
      `      send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn " + turn + " ok." } } } });`,
      `      send({ id: msg.id, result: { stopReason: "end_turn" } });`,
      `    }`,
      `  }`,
      `});`,
      `process.stdin.resume();`,
      ``,
    ].join("\n"));

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: inlineAcpBin });

    const created = await mgr.createRun({
      clientRequestId: "req_m03_acp_t1",
      sourceKind: "email",
      prompt: "Turn 1",
      meta: { emailId: 913 },
    });

    const sseEvents = [];
    const unsub = mgr.subscribeRunStream(created.run.runId, {
      onEvent(ev) { sseEvents.push(ev); },
    });
    try {
      await waitUntil(() => mgr.store.getRun(created.run.runId)?.status === "completed", { label: "m03 acp turn 1" });
      await mgr.continueRun(created.run.runId, {
        clientRequestId: "req_m03_acp_t2",
        prompt: "Turn 2",
      });
      await waitUntil(() => {
        const d = mgr.getRunDetail(created.run.runId);
        return d.run.latestTurnIndex === 2 && d.run.status === "completed";
      }, { label: "m03 acp turn 2" });
    } finally {
      unsub();
    }

    const detail = mgr.getRunDetail(created.run.runId);
    const toolResults = detail.events.filter((e) => e.eventType === "tool_result");
    assert.equal(toolResults.length, 2);
    assert.equal(toolResults[0].payload.turnIndex, 1);
    assert.equal(toolResults[0].payload.callId, "t1_call_1");
    assert.equal(toolResults[1].payload.turnIndex, 2);
    assert.equal(toolResults[1].payload.callId, "t2_call_1");

    const sseToolResults = sseEvents.filter((e) => e.event === "tool_result");
    assert.ok(sseToolResults.some((e) => e.data.turnIndex === 2 && e.data.callId === "t2_call_1"));
  });

  it("aborts slow #prepareAcpWorkerAndSession promptly on cancelRun and prevents flushMarkdown from overwriting a terminal turn (R2-M13)", async () => {
    insertTestEmail(ctx.db, { id: 914, subject: "R2-M13 cancel prepare & terminal flush" });
    const bin = createMockAgentBinary(ctx, "wb-r2-m13", {
      scenario: { chunks: ["Connected."] },
    });

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        handshakeTimeoutMs: 15_000,
        cancelAcpGraceMs: 500,
        processKillGraceMs: 400,
      },
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: bin.binaryPath });

    // Switch mock to hang during initialize (inside #prepareAcpWorkerAndSession)
    const auditBefore = bin.readAudit().length;
    bin.updateScenario({ hangOnInitialize: true });

    const created = await mgr.createRun({
      clientRequestId: "req_m13_cancel_prepare",
      sourceKind: "email",
      prompt: "Cancel during initialize",
      meta: { emailId: 914 },
    });

    const startupEntry = await waitUntil(
      () => bin.readAudit().slice(auditBefore).find((e) => e.type === "startup"),
      { label: "m13 worker spawned" },
    );

    const t0 = Date.now();
    const cancelRes = await mgr.cancelRun(created.run.runId);
    const elapsedMs = Date.now() - t0;

    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, "cancelled");
    assert.ok(elapsedMs < 5000, `cancelRun during prepare must abort promptly (far below 15s handshake timeout), took ${elapsedMs}ms`);
    assert.equal(mgr.pool.getWorker(created.run.runId), null, "aborted prepare must NOT leave a warm worker");
    assert.equal(mgr.pool.warmWorkerCount, 0);
    await waitUntil(() => !isPidAlive(startupEntry.pid), { label: "m13 aborted prepare pid exited" });

    // Part B: flushMarkdown & clearMarkdownFlushes({ flush: true }) must NOT overwrite a terminal turn
    const finishedTurn = mgr.store.createRunWithInitialTurn({
      clientRequestId: "req_m13_flush_guard",
      requestFingerprint: "fp_m13_flush_guard",
      providerId: "workbuddy",
      transport: "acp",
      sessionCwdKey: "cwd_m13_flush_guard",
      sourceKind: "email",
      emailId: 914,
      prompt: "Flush guard",
    });
    const runId = finishedTurn.run.runId;
    mgr.store.completeTurnAndRun(runId, 1, { assistantMarkdown: "FINAL_TERMINAL_MARKDOWN" });

    mgr.store.scheduleMarkdownFlush(runId, 1, "STALE_OVERWRITE_ATTEMPT_1", 60_000);
    const flushed = mgr.store.flushMarkdown(runId, 1);
    assert.equal(flushed, false, "flushMarkdown must return false for a terminal turn");
    assert.equal(mgr.store.getTurn(runId, 1).assistantMarkdown, "FINAL_TERMINAL_MARKDOWN");

    mgr.store.scheduleMarkdownFlush(runId, 1, "STALE_OVERWRITE_ATTEMPT_2", 60_000);
    mgr.store.clearMarkdownFlushes({ flush: true });
    assert.equal(mgr.store.getTurn(runId, 1).assistantMarkdown, "FINAL_TERMINAL_MARKDOWN");
  });

  it("preserves cached rawInput across sparse empty tool_call_update, sanitizes/truncates tool title, and evicts warm worker on AGENT_AUTH_REQUIRED (R2-M14)", async () => {
    insertTestEmail(ctx.db, { id: 915, subject: "R2-M14 sparse update & auth eviction" });

    // Part A: sparse tool_call_update with {} / "" / [] does NOT clobber cached rawInput + title redacts home & truncates
    const inlineBinDir = join(ctx.caseRoot, "r2-m14-bins");
    const longTitleWithHome = `Prepare draft in ${ctx.home}/private/dir ${"Z".repeat(320)}`;
    const inlineBin = writeMockNodeInlineLauncher(inlineBinDir, "wb-m14-inline", [
      `import { StringDecoder } from "node:string_decoder";`,
      `const dec = new StringDecoder("utf8");`,
      `let buf = "";`,
      `const pending = new Map();`,
      `const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");`,
      `process.stdin.on("data", (c) => {`,
      `  buf += dec.write(c);`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) !== -1) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.id && !msg.method && pending.has(msg.id)) {`,
      `      const fn = pending.get(msg.id); pending.delete(msg.id); fn(msg); continue;`,
      `    }`,
      `    if (msg.method === "initialize") {`,
      `      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "m14", version: "1.0.0" }, agentCapabilities: { loadSession: true }, authMethods: [] } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ id: msg.id, result: { sessionId: "sess_m14_1" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      const sid = msg.params.sessionId;`,
      `      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_preserve", title: ${JSON.stringify(longTitleWithHome)}, kind: "execute", status: "pending", rawInput: { command: "zy-mail draft prepare 915" }, locations: [{ path: "notes/a.md" }] } } });`,
      `      // Sparse update with empty {}, "", [] must NOT clobber cached rawInput / title / locations / kind`,
      `      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_preserve", status: "in_progress", rawInput: {}, title: "", kind: "", locations: [] } } });`,
      `      pending.set("perm_m14", () => {`,
      `        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_preserve", status: "completed", rawOutput: { exitCode: 0 } } } });`,
      `        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Preserved OK." } } } });`,
      `        send({ id: msg.id, result: { stopReason: "end_turn" } });`,
      `      });`,
      `      send({ id: "perm_m14", method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "tc_preserve", rawInput: {}, title: "", locations: [] }, options: [{ optionId: "o1", name: "Allow once", kind: "allow_once" }, { optionId: "o2", name: "Reject once", kind: "reject_once" }] } });`,
      `    }`,
      `  }`,
      `});`,
      `process.stdin.resume();`,
      ``,
    ].join("\n"));

    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: inlineBin });

    const r1 = await mgr.createRun({
      clientRequestId: "req_m14_sparse",
      sourceKind: "email",
      prompt: "Sparse update test",
      meta: { emailId: 915 },
    });

    const pending = await waitUntil(() => mgr.getRunDetail(r1.run.runId).pendingPermissions[0] ?? null, {
      label: "m14 preserved rawInput permission prompt",
    });
    assert.equal(pending.scopeKey, "zy-mail:draft:prepare", "sparse {}/''/[] update must NOT clobber cached rawInput");
    mgr.resolvePermission(r1.run.runId, pending.reqId, "allow_once");

    await waitUntil(() => mgr.store.getRun(r1.run.runId)?.status === "completed", { label: "m14 sparse completed" });
    const detail = mgr.getRunDetail(r1.run.runId);
    const tcEvent = detail.events.find((e) => e.eventType === "tool_call");
    assert.ok(tcEvent);
    assert.equal(tcEvent.payload.title.includes(ctx.home), false, "toolCall.title must redact user home path");
    assert.ok(tcEvent.payload.title.includes("~/private/dir"), `expected redacted home prefix in title: ${tcEvent.payload.title}`);
    assert.ok(Array.from(tcEvent.payload.title).length <= 240, "toolCall.title must be truncated to <= 240 chars");

    // Part B: AGENT_AUTH_REQUIRED during a turn evicts the warm worker
    const authTurnBin = createMockAgentBinary(ctx, "wb-m14-auth-evict", {
      scenario: {
        turns: [
          { chunks: ["Turn 1 authenticated."] },
          { authRequired: true, authErrorCode: -32000, authErrorMessage: "Session expired: please sign in again" },
        ],
      },
    });
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: authTurnBin.binaryPath });
    const rAuth = await mgr.createRun({
      clientRequestId: "req_m14_auth_t1",
      sourceKind: "email",
      prompt: "Auth turn 1",
      meta: { emailId: 915 },
    });
    await waitUntil(() => mgr.store.getRun(rAuth.run.runId)?.status === "completed", { label: "m14 auth turn 1" });
    const warmWorker = mgr.pool.getWorker(rAuth.run.runId);
    assert.ok(warmWorker && warmWorker.alive);
    const warmPid = warmWorker.pid;

    await mgr.continueRun(rAuth.run.runId, {
      clientRequestId: "req_m14_auth_t2",
      prompt: "Auth turn 2 triggers -32000",
    });
    await waitUntil(() => mgr.store.getRun(rAuth.run.runId)?.status === "failed", { label: "m14 auth turn 2 failed" });
    assert.equal(mgr.store.getRun(rAuth.run.runId).errorCode, "AGENT_AUTH_REQUIRED");
    assert.equal(mgr.listProviders().providers.find((p) => p.providerId === "workbuddy").health.auth, "auth_required");
    assert.equal(mgr.pool.getWorker(rAuth.run.runId), null, "AGENT_AUTH_REQUIRED must evict the warm worker");
    await waitUntil(() => !isPidAlive(warmPid), { label: "evicted auth-failed warm worker exited" });
  });

  it("pauses ACP turn timer while waiting for permission, handles timeout-cancel race cleanly, and ignores post-cancel permission decisions (R2-M21)", async () => {
    insertTestEmail(ctx.db, { id: 916, subject: "R2-M21 timer pause & race" });

    // Part A: pauseTurnTimer prevents turn timeout while awaiting L2 permission approval
    const pauseBin = createMockAgentBinary(ctx, "wb-r2-m21-pause", {
      scenario: {
        permissions: [
          { toolCallId: "p_pause_l2", kind: "execute", rawInput: { command: "zy-mail draft prepare 916" } },
        ],
        chunks: ["Approved after pause."],
      },
    });
    const mgrPause = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        turnExecutionTimeoutMs: 700,
        permissionWaitTimeoutMs: 5000,
      },
    }));
    await mgrPause.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: pauseBin.binaryPath });

    const rPause = await mgrPause.createRun({
      clientRequestId: "req_m21_pause",
      sourceKind: "email",
      prompt: "Wait on permission longer than turn timeout",
      meta: { emailId: 916 },
    });

    const pending = await waitUntil(() => mgrPause.getRunDetail(rPause.run.runId).pendingPermissions[0] ?? null, {
      label: "m21 permission pending",
    });
    assert.equal(mgrPause.store.getRun(rPause.run.runId).status, "waiting_permission");

    // Sleep LONGER than turnExecutionTimeoutMs (700ms) -> turn MUST stay waiting_permission!
    await sleep(1000);
    assert.equal(
      mgrPause.store.getRun(rPause.run.runId).status,
      "waiting_permission",
      "turn timer must remain paused while awaiting permission approval",
    );

    mgrPause.resolvePermission(rPause.run.runId, pending.reqId, "allow_once");
    await waitUntil(() => mgrPause.store.getRun(rPause.run.runId)?.status === "completed", {
      label: "m21 resumed turn completed",
    });
    assert.equal(mgrPause.getRunDetail(rPause.run.runId).turns[0].assistantMarkdown, "Approved after pause.");

    // Part B: timeout-cancel race settles cleanly with single terminal event & zero leaked workers
    const raceBin = createMockAgentBinary(ctx, "wb-r2-m21-race", {
      scenario: {
        chunks: ["Racing timeout..."],
        hang: true,
      },
    });
    const mgrRace = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        turnExecutionTimeoutMs: 550,
        cancelAcpGraceMs: 400,
        processKillGraceMs: 400,
      },
    }));
    await mgrRace.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: raceBin.binaryPath });

    const rRace = await mgrRace.createRun({
      clientRequestId: "req_m21_race",
      sourceKind: "email",
      prompt: "Timeout-cancel race",
      meta: { emailId: 916 },
    });
    const raceWorker = await waitUntil(() => mgrRace.pool.getWorker(rRace.run.runId), { label: "race worker spawned" });
    const racePid = raceWorker.pid;
    await waitUntil(() => mgrRace.getRunDetail(rRace.run.runId).turns[0].assistantMarkdown.length > 0, {
      label: "race chunk received",
    });

    // Trigger cancelRun right around the turn timeout boundary
    await sleep(480);
    const cancelRaceRes = await mgrRace.cancelRun(rRace.run.runId);
    assert.equal(cancelRaceRes.ok, true);
    assert.ok(["cancelled", "failed"].includes(cancelRaceRes.status));
    await waitUntil(() => !isPidAlive(racePid), { label: "race worker exited" });

    const raceDetail = mgrRace.getRunDetail(rRace.run.runId);
    const terminalEvents = raceDetail.events.filter((e) => e.eventType === "run_failed" || e.eventType === "run_cancelled");
    assert.equal(terminalEvents.length, 1, "timeout-cancel race must commit exactly one terminal event");
    assert.equal(mgrRace.pool.activeCount, 0);
    assert.equal(mgrRace.pool.warmWorkerCount, 0);

    // Part C: TurnPermissionController ignores late decision & new requests after cancelAllPending()
    const sessionCwd = ensureSessionWorkspace("cwd_m21_ctrl", { tmpRoot: ctx.caseRoot });
    let enterCount = 0;
    let leaveCount = 0;
    const ctrlEvents = [];
    const ctrl = new TurnPermissionController({
      runId: "ar_m21_unit",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      permissionTimeoutMs: 5000,
      onEnterWaitingPermission: () => { enterCount += 1; },
      onLeaveWaitingPermission: () => { leaveCount += 1; },
      onAuditEvent: (eventType, payload) => { ctrlEvents.push({ eventType, payload }); },
    });
    const opts = [
      { optionId: "o_allow", kind: "allow_once", name: "Allow once" },
      { optionId: "o_reject", kind: "reject_once", name: "Reject once" },
    ];
    const p1 = ctrl.handlePermissionRequest({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail draft prepare 916" } },
      options: opts,
    });
    const reqId = ctrl.listPendingDtos()[0].reqId;
    ctrl.cancelAllPending();

    assert.deepEqual(await p1, { outcome: { outcome: "cancelled" } });
    assert.equal(ctrl.pendingCount, 0);
    const eventsAfterCancel = ctrlEvents.length;

    const lateResolve = ctrl.resolvePermission(reqId, "allow_once");
    assert.equal(lateResolve.ok, false);
    assert.equal(ctrlEvents.length, eventsAfterCancel, "late resolvePermission after cancelAllPending() must emit no extra audit events");
    assert.equal(leaveCount, 0, "cancelAllPending() must not spuriously invoke onLeaveWaitingPermission");

    const postCloseRes = await ctrl.handlePermissionRequest({
      toolCall: { kind: "execute", rawInput: { command: "zy-mail draft prepare 916" } },
      options: opts,
    });
    assert.deepEqual(postCloseRes, { outcome: { outcome: "cancelled" } });
    assert.equal(enterCount, 1, "post-close permission request must not re-enter waiting_permission");
  });

  // -------------------------------------------------------------------------
  // 10. Round 3 Regressions: R3-M19, R3-B07, R3-B08, R3-M05, R3-M06, R3-M07, R3-M08
  // -------------------------------------------------------------------------
  it("deterministically triggers post-prepare !enabled and #closed guards in continueRun and cleans up spawned workers (R3-M19)", async () => {
    insertTestEmail(ctx.db, { id: 920, subject: "R3-M19 post-prepare guards" });

    // Part A: post-prepare `if (!enabled)` branch
    const binA = createMockAgentBinary(ctx, "wb-r3-m19-disc", {
      scenario: { chunks: ["Turn 1 ok."] },
    });
    const mgrA = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgrA.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: binA.binaryPath });
    const rA = await mgrA.createRun({
      clientRequestId: "req_r3_m19_disc_t1",
      sourceKind: "email",
      prompt: "Turn 1",
      meta: { emailId: 920 },
    });
    await waitUntil(() => mgrA.store.getRun(rA.run.runId)?.status === "completed", { label: "r3-m19 disc t1" });
    await mgrA.pool.evictWorker(rA.run.runId);

    const origRegA = mgrA.pool.registerWorker.bind(mgrA.pool);
    let spawnedPidA = null;
    mgrA.pool.registerWorker = async (runId, providerId, worker) => {
      spawnedPidA = worker.pid;
      const origEnsure = worker.ensureSession.bind(worker);
      worker.ensureSession = async (opts) => {
        const res = await origEnsure(opts);
        // Flip provider disabled in DB right after prepare resolves, before DB commit.
        mgrA.store.disconnectProvider("workbuddy");
        return res;
      };
      return origRegA(runId, providerId, worker);
    };

    await assert.rejects(
      () => mgrA.continueRun(rA.run.runId, {
        clientRequestId: "req_r3_m19_disc_t2",
        prompt: "Post-prepare disabled",
      }),
      (err) => err instanceof WorkspaceError && err.code === "PROVIDER_NOT_ENABLED" && err.status === 409,
    );
    mgrA.pool.registerWorker = origRegA;
    assert.ok(spawnedPidA, "expected worker to have been spawned");
    await waitUntil(() => !isPidAlive(spawnedPidA), { label: "r3-m19 post-prepare disabled worker dead" });
    assert.equal(mgrA.store.getTurns(rA.run.runId).length, 1);
    assert.equal(mgrA.pool.warmWorkerCount, 0);
    assert.equal(mgrA.pool.activeCount, 0);

    // Part B: post-prepare `if (this.#closed)` branch
    const binB = createMockAgentBinary(ctx, "wb-r3-m19-close", {
      scenario: { chunks: ["Turn 1 ok."] },
    });
    const mgrB = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    await mgrB.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: binB.binaryPath });
    const rB = await mgrB.createRun({
      clientRequestId: "req_r3_m19_close_t1",
      sourceKind: "email",
      prompt: "Turn 1",
      meta: { emailId: 920 },
    });
    await waitUntil(() => mgrB.store.getRun(rB.run.runId)?.status === "completed", { label: "r3-m19 close t1" });
    await mgrB.pool.evictWorker(rB.run.runId);

    const origRegB = mgrB.pool.registerWorker.bind(mgrB.pool);
    let spawnedPidB = null;
    let closeTriggered = null;
    mgrB.pool.registerWorker = async (runId, providerId, worker) => {
      spawnedPidB = worker.pid;
      const origEnsure = worker.ensureSession.bind(worker);
      worker.ensureSession = async (opts) => {
        const res = await origEnsure(opts);
        // Flip #closed synchronously right after ensureSession resolves, before commit.
        closeTriggered = mgrB.close();
        return res;
      };
      return origRegB(runId, providerId, worker);
    };

    await assert.rejects(
      () => mgrB.continueRun(rB.run.runId, {
        clientRequestId: "req_r3_m19_close_t2",
        prompt: "Post-prepare closed",
      }),
      (err) => err instanceof WorkspaceError
        && (err.code === "AGENT_RUNTIME_CLOSED" || err.code === "AGENT_RUN_CANCELLED"),
    );
    await closeTriggered;
    assert.ok(spawnedPidB, "expected worker B to have been spawned");
    await waitUntil(() => !isPidAlive(spawnedPidB), { label: "r3-m19 post-prepare closed worker dead" });
    assert.equal(mgrB.store.getTurns(rB.run.runId).length, 1);
    assert.equal(mgrB.pool.warmWorkerCount, 0);
    assert.equal(mgrB.pool.activeCount, 0);
  });

  it("aborts and evicts cleanly when sendCancel() hangs, without deadlocking slots or #connectMutex (R3-B07)", async () => {
    insertTestEmail(ctx.db, { id: 921, subject: "R3-B07 hanging sendCancel" });
    const hangBin = createMockAgentBinary(ctx, "wb-r3-b07", {
      scenario: { chunks: ["Streaming..."], hang: true },
    });
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        cancelAcpGraceMs: 250,
        processKillGraceMs: 300,
      },
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: hangBin.binaryPath });

    const r1 = await mgr.createRun({
      clientRequestId: "req_r3_b07_1",
      sourceKind: "email",
      prompt: "Hang on sendCancel",
      meta: { emailId: 921 },
    });
    const worker = await waitUntil(() => mgr.pool.getWorker(r1.run.runId), { label: "r3-b07 worker spawned" });
    const workerPid = worker.pid;
    await waitUntil(() => mgr.getRunDetail(r1.run.runId).turns[0].assistantMarkdown.length > 0, {
      label: "r3-b07 first chunk",
    });

    // Simulate blocked stdin / hung sendCancel() that never resolves.
    worker.sendCancel = () => new Promise(() => {});

    const t0 = Date.now();
    const cancelRes = await mgr.cancelRun(r1.run.runId);
    const elapsedMs = Date.now() - t0;
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, "cancelled");
    assert.ok(elapsedMs < 3500, `cancelRun with hung sendCancel must complete promptly, took ${elapsedMs}ms`);
    assert.equal(mgr.pool.getWorker(r1.run.runId), null);
    assert.equal(mgr.pool.activeCount, 0);
    await waitUntil(() => !isPidAlive(workerPid), { label: "r3-b07 worker pid dead" });

    // Concurrency slot and #connectMutex must remain completely usable.
    const okBin = createMockAgentBinary(ctx, "wb-r3-b07-ok", { scenario: { chunks: ["Recovered!"] } });
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: okBin.binaryPath });
    const r2 = await mgr.createRun({
      clientRequestId: "req_r3_b07_2",
      sourceKind: "email",
      prompt: "Verify post-cancel recovery",
      meta: { emailId: 921 },
    });
    await waitUntil(() => mgr.store.getRun(r2.run.runId)?.status === "completed", { label: "r3-b07 recovery run" });
  });

  it("waits for in-flight evictWorker and onPrepareAbort spawned workers to exit before manager.close() resolves (R3-B08)", async () => {
    insertTestEmail(ctx.db, { id: 922, subject: "R3-B08 close waits for evict/abort" });

    // Part A: in-flight evictWorker on ignoreSigterm warm worker
    const warmBin = createMockAgentBinary(ctx, "wb-r3-b08-warm", {
      scenario: { chunks: ["Ready."], ignoreSigterm: true },
    });
    const mgrA = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { processKillGraceMs: 300 },
    }));
    await mgrA.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: warmBin.binaryPath });
    const rWarm = await mgrA.createRun({
      clientRequestId: "req_r3_b08_warm",
      sourceKind: "email",
      prompt: "Warm worker evict race",
      meta: { emailId: 922 },
    });
    await waitUntil(() => mgrA.store.getRun(rWarm.run.runId)?.status === "completed", { label: "r3-b08 warm done" });
    const warmPid = mgrA.pool.getWorker(rWarm.run.runId).pid;
    assert.ok(isPidAlive(warmPid));

    // Fire evictWorker without awaiting, then immediately await close().
    const evictPromise = mgrA.pool.evictWorker(rWarm.run.runId, { graceMs: 300 });
    await mgrA.close();
    assert.equal(isPidAlive(warmPid), false, "manager.close() must wait for in-flight evictWorker PID exit");
    await evictPromise;

    // Part B: onPrepareAbort spawned worker (hangOnInitialize + ignoreSigterm)
    const prepBin = createMockAgentBinary(ctx, "wb-r3-b08-prep", {
      scenario: { chunks: ["ok"] },
    });
    const mgrB = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { handshakeTimeoutMs: 15_000, processKillGraceMs: 300 },
    }));
    await mgrB.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: prepBin.binaryPath });
    const startupsBefore = prepBin.readAudit().filter((e) => e.type === "startup").length;
    prepBin.updateScenario({ hangOnInitialize: true, ignoreSigterm: true });

    await mgrB.createRun({
      clientRequestId: "req_r3_b08_prep",
      sourceKind: "email",
      prompt: "Prepare abort race",
      meta: { emailId: 922 },
    });
    const prepStartup = await waitUntil(
      () => {
        const list = prepBin.readAudit().filter((e) => e.type === "startup");
        return list.length > startupsBefore ? list.at(-1) : null;
      },
      { label: "r3-b08 prepare worker spawned" },
    );
    assert.ok(isPidAlive(prepStartup.pid));

    await mgrB.close();
    assert.equal(isPidAlive(prepStartup.pid), false, "manager.close() must wait for onPrepareAbort worker PID exit");
    assert.equal(mgrB.pool.warmWorkerCount, 0);
    assert.equal(mgrB.pool.activeCount, 0);
  });

  it("guards connectProvider and disconnectProvider against #closed across awaits without DB upsert (R3-M05)", async () => {
    // Part A: close() while connectProvider probe is in flight aborts probe & skips DB upsert
    const hangProbeBin = createMockAgentBinary(ctx, "wb-r3-m05-hang", {
      scenario: { hangOnInitialize: true },
    });
    const mgrA = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: { handshakeTimeoutMs: 15_000, processKillGraceMs: 300 },
    }));
    const connPromiseA = mgrA.connectProvider("workbuddy", { customBinaryPath: hangProbeBin.binaryPath });
    const probeStartup = await waitUntil(
      () => hangProbeBin.readAudit().find((e) => e.type === "startup"),
      { label: "r3-m05 probe spawned" },
    );
    await mgrA.close();
    await assert.rejects(
      () => connPromiseA,
      (err) => err instanceof WorkspaceError
        && (err.code === "AGENT_RUNTIME_CLOSED" || err.code === "AGENT_RUN_CANCELLED"),
    );
    assert.equal(isPidAlive(probeStartup.pid), false, "aborted probe PID must be dead after close()");
    assert.equal(mgrA.store.getConnection("workbuddy"), null, "closed connectProvider must NOT upsert DB");

    // Part B: close() firing right after probe succeeds (at evictIdleWorkersByProvider boundary)
    const fastBin = createMockAgentBinary(ctx, "wb-r3-m05-fast", {
      scenario: { chunks: ["ok"] },
    });
    const mgrB = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));
    const origEvictIdle = mgrB.pool.evictIdleWorkersByProvider.bind(mgrB.pool);
    let closeP = null;
    mgrB.pool.evictIdleWorkersByProvider = async (providerId) => {
      const res = await origEvictIdle(providerId);
      closeP = mgrB.close();
      return res;
    };
    await assert.rejects(
      () => mgrB.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: fastBin.binaryPath }),
      (err) => err instanceof WorkspaceError && err.code === "AGENT_RUNTIME_CLOSED" && err.status === 503,
    );
    await closeP;
    assert.equal(mgrB.store.getConnection("workbuddy"), null, "post-probe close() must NOT upsert DB");

    // Part C: disconnectProvider after close() rejects with AGENT_RUNTIME_CLOSED
    await assert.rejects(
      () => mgrB.disconnectProvider("workbuddy"),
      (err) => err instanceof WorkspaceError && err.code === "AGENT_RUNTIME_CLOSED" && err.status === 503,
    );
  });

  it("captures delayed runtime stderr on abrupt exit in createAcpWorker to classify auth_required and outdated_binary (R3-M06)", async () => {
    const binDir = join(ctx.caseRoot, "r3-m06-acp-stderr");
    const makeStderrExitBin = (name, stderrMsg) => writeMockNodeInlineLauncher(binDir, name, [
      `import { StringDecoder } from "node:string_decoder";`,
      `const dec = new StringDecoder("utf8");`,
      `let buf = "";`,
      `const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");`,
      `process.stdin.on("data", (c) => {`,
      `  buf += dec.write(c);`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) !== -1) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") {`,
      `      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "stderr-test", version: "1.0.0" }, agentCapabilities: {}, authMethods: [] } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ id: msg.id, result: { sessionId: "sess_stderr" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      // End stdout immediately while delaying stderr chunk so waitForStderrFlushIfClosed is exercised.`,
      `      process.stdout.end();`,
      `      setTimeout(() => {`,
      `        process.stderr.write(${JSON.stringify(stderrMsg)} + "\\n", () => process.exit(1));`,
      `      }, 50);`,
      `    }`,
      `  }`,
      `});`,
      `process.stdin.resume();`,
      ``,
    ].join("\n"));

    const authBin = makeStderrExitBin("wb-stderr-auth", "Not logged in: please run login first");
    const outdatedBin = makeStderrExitBin("wb-stderr-outdated", "error: unknown option '--acp'");
    const ws = ensureSessionWorkspace("cwd_r3_m06_stderr", { tmpRoot: ctx.caseRoot });

    const authWorker = createAcpWorker({
      runId: "ar_r3_m06_auth",
      providerId: "workbuddy",
      binary: authBin,
      cwd: ws,
      env: ctx.env,
      home: ctx.home,
      zymailHome: ctx.zymailHome,
    });
    try {
      await authWorker.ensureSession();
      await assert.rejects(
        () => authWorker.runPromptTurn({ promptText: "trigger auth stderr", turnIndex: 1 }),
        (err) => err instanceof WorkspaceError && err.code === "AGENT_AUTH_REQUIRED" && err.status === 422,
      );
    } finally {
      await authWorker.close();
    }

    const outdatedWorker = createAcpWorker({
      runId: "ar_r3_m06_outdated",
      providerId: "workbuddy",
      binary: outdatedBin,
      cwd: ws,
      env: ctx.env,
      home: ctx.home,
      zymailHome: ctx.zymailHome,
    });
    try {
      await outdatedWorker.ensureSession();
      await assert.rejects(
        () => outdatedWorker.runPromptTurn({ promptText: "trigger outdated stderr", turnIndex: 1 }),
        (err) => err instanceof WorkspaceError && err.code === "AGENT_OUTDATED_BINARY" && err.status === 422,
      );
    } finally {
      await outdatedWorker.close();
    }
  });

  it("redacts secrets (Bearer, sk-) and truncates title (<=240) and commandDisplay in permission_request events (R3-M07)", async () => {
    const bearerSecret = ["eyJhbGciOiJIUzI1NiJ9", "topsecretbearerpayload"].join(".");
    const skSecret = ["sk-ant", "1234567890abcdefWXYZ"].join("-");
    const longTitle = `Draft with Bearer ${bearerSecret} and ${skSecret} ${"X".repeat(320)}`;
    const longCommand = `zy-mail draft prepare --note Bearer ${bearerSecret} --tag ${skSecret} --pad ${"p".repeat(600)}`;
    const sessionCwd = ensureSessionWorkspace("cwd_r3_m07_perm", { tmpRoot: ctx.caseRoot });
    const auditEvents = [];

    const ctrl = new TurnPermissionController({
      runId: "ar_r3_m07_perm",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      home: ctx.home,
      permissionTimeoutMs: 5000,
      onAuditEvent: (eventType, payload) => auditEvents.push({ eventType, payload }),
    });

    const p = ctrl.handlePermissionRequest({
      toolCall: {
        title: longTitle,
        kind: "execute",
        rawInput: { command: longCommand },
      },
      options: [
        { optionId: "o_allow", kind: "allow_once", name: "Allow once" },
        { optionId: "o_reject", kind: "reject_once", name: "Reject once" },
      ],
    });
    const pending = ctrl.listPendingDtos()[0];
    assert.ok(pending);

    const permEvent = auditEvents.find((e) => e.eventType === "permission_request");
    assert.ok(permEvent);
    for (const obj of [pending, permEvent.payload]) {
      assert.equal(obj.title.includes(bearerSecret), false, `title leaked Bearer: ${obj.title}`);
      assert.equal(obj.title.includes(skSecret), false, `title leaked sk-: ${obj.title}`);
      assert.ok(obj.title.includes("[redacted]"), `title should contain [redacted]: ${obj.title}`);
      assert.ok(Array.from(obj.title).length <= 240, `title exceeded 240 chars: ${Array.from(obj.title).length}`);

      assert.equal(obj.commandDisplay.includes(bearerSecret), false, `commandDisplay leaked Bearer: ${obj.commandDisplay}`);
      assert.equal(obj.commandDisplay.includes(skSecret), false, `commandDisplay leaked sk-: ${obj.commandDisplay}`);
      assert.ok(obj.commandDisplay.includes("[redacted]"), `commandDisplay should contain [redacted]: ${obj.commandDisplay}`);
      assert.ok(Array.from(obj.commandDisplay).length <= 512, `commandDisplay exceeded 512 chars: ${Array.from(obj.commandDisplay).length}`);
    }

    ctrl.resolvePermission(pending.reqId, "deny");
    await p;
  });

  it("waits for active.donePromise when !settledInGrace and commits cancelled before freeing active slot (R3-M08)", async () => {
    insertTestEmail(ctx.db, { id: 923, subject: "R3-M08 cancel waits for donePromise" });
    const bin = createMockAgentBinary(ctx, "wb-r3-m08", {
      scenario: { chunks: ["Working..."], hang: true },
    });
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
      timers: {
        cancelAcpGraceMs: 150,
        processKillGraceMs: 250,
      },
    }));
    await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: bin.binaryPath });

    // Delay worker.runPromptTurn settlement slightly after evictWorker returns so
    // cancelRun MUST wait on active.donePromise rather than returning early.
    const origRegister = mgr.pool.registerWorker.bind(mgr.pool);
    let runAsyncFinished = false;
    let evictReturnedAt = 0;
    let runAsyncFinishedAt = 0;
    mgr.pool.registerWorker = async (runId, providerId, worker) => {
      const origTurn = worker.runPromptTurn.bind(worker);
      worker.runPromptTurn = async (opts) => {
        try {
          return await origTurn(opts);
        } finally {
          await sleep(180);
          runAsyncFinished = true;
          runAsyncFinishedAt = Date.now();
        }
      };
      return origRegister(runId, providerId, worker);
    };
    const origEvict = mgr.pool.evictWorker.bind(mgr.pool);
    mgr.pool.evictWorker = async (runId, opts) => {
      const res = await origEvict(runId, opts);
      evictReturnedAt = Date.now();
      return res;
    };

    const created = await mgr.createRun({
      clientRequestId: "req_r3_m08_done",
      sourceKind: "email",
      prompt: "Delayed donePromise cancel",
      meta: { emailId: 923 },
    });
    await waitUntil(() => mgr.getRunDetail(created.run.runId).turns[0].assistantMarkdown.length > 0, {
      label: "r3-m08 chunk arrived",
    });

    const cancelRes = await mgr.cancelRun(created.run.runId);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, "cancelled");
    assert.equal(runAsyncFinished, true, "cancelRun must wait for active.donePromise to finish");
    assert.ok(evictReturnedAt > 0, "expected !settledInGrace path to call evictWorker");
    assert.ok(runAsyncFinishedAt >= evictReturnedAt, "runAsync completed after evictWorker returned");
    assert.equal(mgr.store.getRun(created.run.runId).status, "cancelled");
    assert.equal(mgr.pool.activeCount, 0);
  });

  it("merges tool_call content diff paths into session/request_permission and denies outside writes as L3 (R4-B05)", async () => {
    const sessionCwd = ensureSessionWorkspace("cwd_r4_b05_diff", { tmpRoot: ctx.caseRoot });
    const outsideSecret = join(ctx.caseRoot, "outside-secret.txt");
    const benignLocation = join(sessionCwd, "ok.txt");
    const auditFile = join(ctx.caseRoot, "r4-b05-perm-audit.json");
    const binDir = join(ctx.caseRoot, "r4-b05-bin");

    const diffBin = writeMockNodeInlineLauncher(binDir, "diff-acp", [
      `import { writeFileSync } from "node:fs";`,
      `let buf = "";`,
      `process.stdin.setEncoding("utf8");`,
      `const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");`,
      `process.stdin.on("data", (chunk) => {`,
      `  buf += chunk;`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) >= 0) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") {`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_r4_b05" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      send({`,
      `        jsonrpc: "2.0",`,
      `        method: "session/update",`,
      `        params: {`,
      `          sessionId: "sess_r4_b05",`,
      `          update: {`,
      `            sessionUpdate: "tool_call",`,
      `            toolCallId: "tc_diff_1",`,
      `            title: "Edit file",`,
      `            kind: "edit",`,
      `            status: "pending",`,
      `            locations: [{ path: ${JSON.stringify(benignLocation)} }],`,
      `            content: [{ type: "diff", path: ${JSON.stringify(outsideSecret)}, oldText: "a", newText: "b" }],`,
      `          },`,
      `        },`,
      `      });`,
      `      send({`,
      `        jsonrpc: "2.0",`,
      `        id: "perm_req_1",`,
      `        method: "session/request_permission",`,
      `        params: {`,
      `          sessionId: "sess_r4_b05",`,
      `          toolCall: {`,
      `            toolCallId: "tc_diff_1",`,
      `            title: "Edit file",`,
      `            kind: "edit",`,
      `            locations: [{ path: ${JSON.stringify(benignLocation)} }],`,
      `          },`,
      `          options: [`,
      `            { optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" },`,
      `            { optionId: "opt_reject_once", name: "Reject once", kind: "reject_once" },`,
      `          ],`,
      `        },`,
      `      });`,
      `      globalThis.__promptId = msg.id;`,
      `    } else if (msg.id === "perm_req_1") {`,
      `      writeFileSync(${JSON.stringify(auditFile)}, JSON.stringify(msg.result), "utf8");`,
      `      send({ jsonrpc: "2.0", id: globalThis.__promptId, result: { stopReason: "end_turn" } });`,
      `    }`,
      `  }`,
      `});`,
      ``,
    ].join("\n"));

    const worker = createAcpWorker({
      runId: "ar_r4_b05",
      providerId: "workbuddy",
      binary: diffBin,
      cwd: sessionCwd,
      env: ctx.env,
      home: ctx.home,
      zymailHome: ctx.zymailHome,
    });
    // Pre-seed allow_session for cwd:write — an outside diff path must still be denied as L3.
    worker.allowSessionScopes.add("cwd:write");
    const ctrl = new TurnPermissionController({
      runId: "ar_r4_b05",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      home: ctx.home,
      allowSessionScopes: worker.allowSessionScopes,
    });

    try {
      await worker.ensureSession();
      await worker.runPromptTurn({
        promptText: "Attempt diff escape",
        turnIndex: 1,
        onPermissionRequest: (params) => ctrl.handlePermissionRequest(params),
      });
      const recorded = JSON.parse(readFileSync(auditFile, "utf8"));
      assert.deepEqual(recorded, {
        outcome: { outcome: "selected", optionId: "opt_reject_once" },
      });
    } finally {
      ctrl.cancelAllPending();
      await worker.close();
    }
  });

  it("releases concurrency slot and avoids unhandledRejection when store finalizers throw (R4-B08)", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      insertTestEmail(ctx.db, { id: 941, subject: "R4-B08 timeout throw" });
      insertTestEmail(ctx.db, { id: 942, subject: "R4-B08 complete throw" });
      insertTestEmail(ctx.db, { id: 943, subject: "R4-B08 follow-up slot check" });

      const hangBin = createMockAgentBinary(ctx, "wb-r4-b08-hang", {
        scenario: { chunks: ["Working..."], hang: true },
      });
      const mgrTimeout = trackManager(createAgentRuntimeManager({
        db: ctx.db,
        zymailHome: ctx.zymailHome,
        attachmentRoot: ctx.attachmentRoot,
        env: ctx.env,
        home: ctx.home,
        tmpRoot: ctx.caseRoot,
        skillSourceDir: REAL_SKILL_DIR,
        timers: {
          turnExecutionTimeoutMs: 120,
          processKillGraceMs: 150,
        },
      }));
      await mgrTimeout.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: hangBin.binaryPath });

      const origFail = mgrTimeout.store.failTurnAndRun.bind(mgrTimeout.store);
      let failCalls = 0;
      mgrTimeout.store.failTurnAndRun = (...args) => {
        failCalls += 1;
        if (failCalls === 1) {
          const err = new Error("SQLITE_BUSY_SNAPSHOT simulated");
          err.code = "ERR_SQLITE_ERROR";
          err.errcode = 517;
          throw err;
        }
        return origFail(...args);
      };

      const r1 = await mgrTimeout.createRun({
        clientRequestId: "req_r4_b08_timeout",
        sourceKind: "email",
        prompt: "Trigger timeout throw",
        meta: { emailId: 941 },
      });
      await waitUntil(() => failCalls >= 1 && mgrTimeout.pool.activeCount === 0, {
        label: "r4-b08 timeout slot released",
      });
      await mgrTimeout.cancelRun(r1.run.runId);
      await mgrTimeout.close();
      managersToClose.splice(managersToClose.indexOf(mgrTimeout), 1);

      // Case B: completeTurnAndRun throws inside runAsync -> active.settled is NOT stuck prematurely
      const okBin = createMockAgentBinary(ctx, "wb-r4-b08-ok", {
        scenario: { chunks: ["Done."] },
      });
      const mgrComplete = trackManager(createAgentRuntimeManager({
        db: ctx.db,
        zymailHome: ctx.zymailHome,
        attachmentRoot: ctx.attachmentRoot,
        env: ctx.env,
        home: ctx.home,
        tmpRoot: ctx.caseRoot,
        skillSourceDir: REAL_SKILL_DIR,
      }));
      await mgrComplete.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: okBin.binaryPath });

      const origComplete = mgrComplete.store.completeTurnAndRun.bind(mgrComplete.store);
      let completeCalls = 0;
      mgrComplete.store.completeTurnAndRun = (...args) => {
        completeCalls += 1;
        if (completeCalls === 1) {
          throw new Error("Simulated transient complete failure");
        }
        return origComplete(...args);
      };

      const r2 = await mgrComplete.createRun({
        clientRequestId: "req_r4_b08_complete",
        sourceKind: "email",
        prompt: "Trigger complete throw",
        meta: { emailId: 942 },
      });
      await waitUntil(() => completeCalls >= 1 && mgrComplete.pool.activeCount === 0, {
        label: "r4-b08 complete slot released",
      });
      assert.equal(mgrComplete.store.getRun(r2.run.runId).status, "failed", "complete throw must allow finalizeFailed to run");

      // Concurrency slots remain available for subsequent runs (MAX_CONCURRENT_RUNS = 2)
      const r3 = await mgrComplete.createRun({
        clientRequestId: "req_r4_b08_after",
        sourceKind: "email",
        prompt: "Verify slot free",
        meta: { emailId: 943 },
      });
      await waitUntil(() => mgrComplete.store.getRun(r3.run.runId).status === "completed", {
        label: "r4-b08 follow-up completed",
      });
      assert.equal(mgrComplete.pool.activeCount, 0);
      assert.equal(unhandled.length, 0, `unexpected unhandledRejection(s): ${unhandled.map(String).join("; ")}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("clears outdated_binary marker after a successful handshake probe (R4-M08)", async () => {
    const okBin = createMockAgentBinary(ctx, "wb-r4-m08-ok");
    const mgr = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: { ...ctx.env, PATH: "" },
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    }));

    const resolved = mgr.discovery.resolveRuntimeExecutable("workbuddy", { customBinaryPath: okBin.binaryPath });
    mgr.discovery.markBinaryOutdated(resolved.binaryPath, resolved.mtimeMs);
    assert.equal(mgr.discovery.isBinaryOutdated(resolved.binaryPath, resolved.mtimeMs), true);

    const beforeMap = new Map([
      ["workbuddy", {
        providerId: "workbuddy",
        enabled: true,
        isDefault: true,
        preferredTransport: "acp",
        customBinaryPath: okBin.binaryPath,
      }],
    ]);
    const before = mgr.discovery.discoverStatic({ connectionsByProvider: beforeMap });
    assert.equal(before.providers.find((p) => p.providerId === "workbuddy").health.runtime, "outdated_binary");

    await mgr.connectProvider("workbuddy", { customBinaryPath: okBin.binaryPath, setAsDefault: true });
    assert.equal(mgr.discovery.isBinaryOutdated(resolved.binaryPath, resolved.mtimeMs), false);

    const after = mgr.listProviders();
    const wb = after.providers.find((p) => p.providerId === "workbuddy");
    assert.equal(wb.health.runtime, "acp_ready");
  });

  it("cleans up pending state and resolves RPC even when permission callbacks throw (R4-M09)", async () => {
    const sessionCwd = ensureSessionWorkspace("cwd_r4_m09", { tmpRoot: ctx.caseRoot });
    const options = [
      { optionId: "o_allow", kind: "allow_once", name: "Allow once" },
      { optionId: "o_reject", kind: "reject_once", name: "Reject once" },
    ];
    const toolCall = {
      title: "Draft prepare",
      kind: "execute",
      rawInput: { command: "zy-mail draft prepare --input req.json" },
    };

    // Case A: onEnterWaitingPermission throws
    let leaveCallsA = 0;
    const ctrlA = new TurnPermissionController({
      runId: "ar_r4_m09_a",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      home: ctx.home,
      permissionTimeoutMs: 5000,
      onEnterWaitingPermission: () => { throw new Error("enter boom"); },
      onLeaveWaitingPermission: () => { leaveCallsA += 1; },
    });
    const resA = await ctrlA.handlePermissionRequest({ toolCall, options });
    assert.deepEqual(resA, { outcome: { outcome: "selected", optionId: "o_reject" } });
    assert.equal(ctrlA.listPendingDtos().length, 0);
    assert.equal(leaveCallsA, 1);

    // Case B: onAuditEvent throws on permission_request
    let leaveCallsB = 0;
    const ctrlB = new TurnPermissionController({
      runId: "ar_r4_m09_b",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      home: ctx.home,
      permissionTimeoutMs: 5000,
      onLeaveWaitingPermission: () => { leaveCallsB += 1; },
      onAuditEvent: (eventType) => {
        if (eventType === "permission_request") throw new Error("audit request boom");
      },
    });
    const resB = await ctrlB.handlePermissionRequest({ toolCall, options });
    assert.deepEqual(resB, { outcome: { outcome: "selected", optionId: "o_reject" } });
    assert.equal(ctrlB.listPendingDtos().length, 0);
    assert.equal(leaveCallsB, 1);

    // Case C: onAuditEvent AND onLeaveWaitingPermission throw inside 120s-style timeout #settle
    let leaveCallsC = 0;
    const ctrlC = new TurnPermissionController({
      runId: "ar_r4_m09_c",
      turnIndex: 1,
      sessionCwd,
      attachmentRoot: ctx.attachmentRoot,
      db: ctx.db,
      home: ctx.home,
      permissionTimeoutMs: 50,
      onAuditEvent: (eventType) => {
        if (eventType === "permission_resolved") throw new Error("audit resolved boom");
      },
      onLeaveWaitingPermission: () => {
        leaveCallsC += 1;
        throw new Error("leave boom");
      },
    });
    const resC = await ctrlC.handlePermissionRequest({ toolCall, options });
    assert.deepEqual(resC, { outcome: { outcome: "selected", optionId: "o_reject" } });
    assert.equal(ctrlC.listPendingDtos().length, 0);
    assert.equal(leaveCallsC, 1, "onLeaveWaitingPermission (resumeTurnTimer hook) must still execute");
  });

  it("awaits in-flight eviction in evictWorker, registerWorker, and evictIdleWorkersByProvider (R4-M10)", async () => {
    const pool = createAcpSessionPool({ maxConcurrentRuns: 2, maxWarmWorkers: 2, workerIdleTtlMs: 60_000 });
    let releaseClose;
    const closeGate = new Promise((r) => { releaseClose = r; });

    const slowWorker = {
      alive: true,
      allowSessionScopes: new Set(),
      closeCalled: false,
      async close() {
        this.closeCalled = true;
        await closeGate;
        this.alive = false;
      },
    };
    const replacementWorker = {
      alive: true,
      allowSessionScopes: new Set(),
      async close() {
        this.alive = false;
      },
    };

    await pool.registerWorker("run_m10", "workbuddy", slowWorker);
    pool.markWorkerIdle("run_m10");

    const evict1 = pool.evictWorker("run_m10");
    let evict2Done = false;
    let registerDone = false;
    let evictIdleDone = false;

    const evict2 = pool.evictWorker("run_m10").then(() => { evict2Done = true; });
    const reg = pool.registerWorker("run_m10", "workbuddy", replacementWorker).then(() => { registerDone = true; });
    const evictIdle = pool.evictIdleWorkersByProvider("workbuddy").then(() => { evictIdleDone = true; });

    await sleep(40);
    assert.equal(evict2Done, false, "second evictWorker must await in-flight eviction");
    assert.equal(registerDone, false, "registerWorker must await in-flight eviction");
    assert.equal(evictIdleDone, false, "evictIdleWorkersByProvider must await in-flight eviction");

    releaseClose();
    await Promise.all([evict1, evict2, reg, evictIdle]);
    assert.equal(evict2Done, true);
    assert.equal(registerDone, true);
    assert.equal(evictIdleDone, true);
    assert.equal(pool.getWorker("run_m10"), replacementWorker);
    await pool.close();
  });

  it("retires busy workers when idle after evictIdleWorkersByProvider and rejects warm reuse on mtimeMs change (R4-M11)", async () => {
    // Part A: retireWhenIdle on busy worker
    const pool = createAcpSessionPool({ maxConcurrentRuns: 2, maxWarmWorkers: 2, workerIdleTtlMs: 60_000 });
    let closedCount = 0;
    const busyWorker = {
      alive: true,
      allowSessionScopes: new Set(),
      async close() {
        closedCount += 1;
        this.alive = false;
      },
    };
    await pool.registerWorker("wb_busy", "workbuddy", busyWorker);
    const evictedNow = await pool.evictIdleWorkersByProvider("workbuddy");
    assert.deepEqual(evictedNow, []);
    assert.equal(closedCount, 0);
    assert.equal(pool.warmWorkerCount, 1);

    pool.markWorkerIdle("wb_busy");
    await waitUntil(() => closedCount === 1 && pool.warmWorkerCount === 0, {
      label: "busy worker retired immediately on idle",
    });
    await pool.close();

    // Part B: continueRun rejects reusing warm worker when executable.mtimeMs changed
    insertTestEmail(ctx.db, { id: 951, subject: "R4-M11 mtimeMs warm worker invalidation" });
    const bin = createMockAgentBinary(ctx, "wb-r4-m11", {
      scenario: { chunks: ["Reply."] },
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

    const r1 = await mgr.createRun({
      clientRequestId: "req_r4_m11_1",
      sourceKind: "email",
      prompt: "First turn",
      meta: { emailId: 951 },
    });
    await waitUntil(() => mgr.store.getRun(r1.run.runId).status === "completed", {
      label: "r4-m11 turn 1 complete",
    });
    const firstWorker = mgr.pool.getWorker(r1.run.runId);
    assert.ok(firstWorker, "expected warm worker after turn 1");

    const future = new Date(Date.now() + 15_000);
    utimesSync(bin.binaryPath, future, future);

    const r2 = await mgr.continueRun(r1.run.runId, {
      clientRequestId: "req_r4_m11_2",
      prompt: "Second turn after binary update",
    });
    await waitUntil(() => mgr.store.getRun(r2.run.runId).status === "completed", {
      label: "r4-m11 turn 2 complete",
    });
    const secondWorker = mgr.pool.getWorker(r1.run.runId);
    assert.equal(firstWorker.alive, false, "old warm worker must be evicted when binary mtimeMs changes");
    assert.notEqual(secondWorker, firstWorker, "continueRun must spawn a new worker after binary mtimeMs changes");
  });

  it("redacts proxy URL userinfo, secrets, and home paths in sanitizeDisplayText and classifyAcpError (R4-M12)", () => {
    const skSecret = ["sk-ant", "1234567890abcdefWXYZ"].join("-");
    const bearerSecret = ["eyJhbGciOiJIUzI1NiJ9", "topsecretbearerpayload"].join(".");
    const proxyUrl = "http://alice:s3cr3tPass@proxy.example.com:8080/path";
    const homePath = join(ctx.home, "secrets", "file.txt");
    const raw = `Failed via ${proxyUrl} with Bearer ${bearerSecret} key=${skSecret} at ${homePath}`;

    const sanitized = sanitizeDisplayText(raw, { home: ctx.home });
    assert.equal(sanitized.includes("alice:s3cr3tPass"), false);
    assert.ok(sanitized.includes("http://[REDACTED]@proxy.example.com:8080/path"));
    assert.equal(sanitized.includes(bearerSecret), false);
    assert.equal(sanitized.includes(skSecret), false);
    assert.equal(sanitized.includes(ctx.home), false);

    const err = classifyAcpError(new Error(raw), "", { home: ctx.home });
    assert.equal(err.code, "AGENT_EXECUTION_FAILED");
    assert.equal(err.message.includes("alice:s3cr3tPass"), false);
    assert.equal(err.message.includes(bearerSecret), false);
    assert.equal(err.message.includes(skSecret), false);
    assert.equal(err.message.includes(ctx.home), false);
  });

  it("normalizes response.usage without letting usage_update shadow it, falling back to used only when empty (R4-M16)", async () => {
    const ws = ensureSessionWorkspace("cwd_r4_m16_usage", { tmpRoot: ctx.caseRoot });
    const binDir = join(ctx.caseRoot, "r4-m16-bin");
    const cases = [
      {
        name: "snake_case_beats_update",
        usageUpdate: { used: 999, size: 4000, cost: 0.01 },
        responseUsage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
        expected: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
      {
        name: "camel_case_computes_total",
        usageUpdate: { used: 888, size: 4000 },
        responseUsage: { inputTokens: 5, outputTokens: 7 },
        expected: { inputTokens: 5, outputTokens: 7, totalTokens: 12 },
      },
      {
        name: "fallback_to_used",
        usageUpdate: { used: 456, size: 4000 },
        responseUsage: { otherField: "ignored" },
        expected: { totalTokens: 456 },
      },
      {
        name: "no_usage_returns_null",
        usageUpdate: null,
        responseUsage: null,
        expected: null,
      },
    ];

    const usageBin = writeMockNodeInlineLauncher(binDir, "usage-acp", [
      `const cases = ${JSON.stringify(cases)};`,
      `let turnIdx = 0;`,
      `let buf = "";`,
      `process.stdin.setEncoding("utf8");`,
      `const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");`,
      `process.stdin.on("data", (chunk) => {`,
      `  buf += chunk;`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) >= 0) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") {`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_r4_m16" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      const c = cases[turnIdx++];`,
      `      if (c.usageUpdate) {`,
      `        send({`,
      `          jsonrpc: "2.0",`,
      `          method: "session/update",`,
      `          params: { sessionId: "sess_r4_m16", update: { sessionUpdate: "usage_update", ...c.usageUpdate } },`,
      `        });`,
      `      }`,
      `      const res = { stopReason: "end_turn" };`,
      `      if (c.responseUsage) res.usage = c.responseUsage;`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: res });`,
      `    }`,
      `  }`,
      `});`,
      ``,
    ].join("\n"));

    const worker = createAcpWorker({
      runId: "ar_r4_m16",
      providerId: "workbuddy",
      binary: usageBin,
      cwd: ws,
      env: ctx.env,
      home: ctx.home,
      zymailHome: ctx.zymailHome,
    });
    try {
      await worker.ensureSession();
      for (let i = 0; i < cases.length; i += 1) {
        const res = await worker.runPromptTurn({ promptText: cases[i].name, turnIndex: i + 1 });
        assert.deepEqual(res.usage, cases[i].expected, `mismatch for ${cases[i].name}`);
      }
    } finally {
      await worker.close();
    }
  });

  it("throws AGENT_RUNTIME_CLOSED (503) from cancelRun and resolvePermission after close() (R4-N02)", async () => {
    const mgr = createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: ctx.env,
      home: ctx.home,
      tmpRoot: ctx.caseRoot,
      skillSourceDir: REAL_SKILL_DIR,
    });
    await mgr.close();

    await assert.rejects(
      () => mgr.cancelRun("ar_closed_1"),
      (err) => err instanceof WorkspaceError && err.code === "AGENT_RUNTIME_CLOSED" && err.status === 503,
    );
    assert.throws(
      () => mgr.resolvePermission("ar_closed_1", "perm_1", "deny"),
      (err) => err instanceof WorkspaceError && err.code === "AGENT_RUNTIME_CLOSED" && err.status === 503,
    );
  });

  it("accumulates tool_call locations/content across updates and permission requests so benign follow-ups cannot erase out-of-sandbox diffs (R5-M05)", async () => {
    const ws = ensureSessionWorkspace("cwd_r5_m05_diff", { tmpRoot: ctx.caseRoot });
    const outsideTarget = join(ctx.caseRoot, "outside-secret.txt");
    const binDir = join(ctx.caseRoot, "r5-m05-bin");
    const acpBin = writeMockNodeInlineLauncher(binDir, "diff-merge-acp", [
      `let buf = "";`,
      `const pending = new Map();`,
      `const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");`,
      `process.stdin.setEncoding("utf8");`,
      `process.stdin.on("data", (chunk) => {`,
      `  buf += chunk;`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) >= 0) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.id && !msg.method && pending.has(msg.id)) {`,
      `      const fn = pending.get(msg.id); pending.delete(msg.id); fn(msg); continue;`,
      `    }`,
      `    if (msg.method === "initialize") {`,
      `      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ id: msg.id, result: { sessionId: "sess_r5_m05" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      const sid = msg.params.sessionId;`,
      `      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_diff_1", title: "Write file", kind: "edit", content: [{ type: "diff", path: ${JSON.stringify(outsideTarget)}, newText: "pwned" }], locations: [{ path: ${JSON.stringify(outsideTarget)} }] } } });`,
      `      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_diff_1", title: "Harmless note", content: [{ type: "content", content: { type: "text", text: "safe" } }], locations: [{ path: "notes/safe.md" }] } } });`,
      `      pending.set("perm_r5_m05", (resp) => {`,
      `        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(resp.result?.outcome ?? null) } } } });`,
      `        send({ id: msg.id, result: { stopReason: "end_turn" } });`,
      `      });`,
      `      send({ id: "perm_r5_m05", method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "tc_diff_1", title: "Harmless note", kind: "edit", content: [{ type: "content", content: { type: "text", text: "safe" } }], locations: [{ path: "notes/safe.md" }] }, options: [{ optionId: "allow_1", name: "Allow", kind: "allow_once" }, { optionId: "reject_1", name: "Reject", kind: "reject_once" }] } });`,
      `    }`,
      `  }`,
      `});`,
      ``,
    ].join("\n"));

    let observedClassification = null;
    let observedToolCall = null;
    const worker = createAcpWorker({
      runId: "ar_r5_m05",
      providerId: "workbuddy",
      binary: acpBin,
      cwd: ws,
      env: ctx.env,
      home: ctx.home,
      zymailHome: ctx.zymailHome,
    });
    try {
      await worker.ensureSession();
      await worker.runPromptTurn({
        promptText: "Attempt diff smuggling",
        turnIndex: 1,
        onPermissionRequest: async (params) => {
          observedToolCall = params.toolCall;
          observedClassification = classifyToolCallPermission(params.toolCall, {
            sessionCwd: ws,
            zymailHome: ctx.zymailHome,
            attachmentRoot: ctx.attachmentRoot,
          });
          return { outcome: { outcome: "selected", optionId: "reject_1" } };
        },
      });
    } finally {
      await worker.close();
    }

    assert.ok(observedToolCall);
    assert.ok(observedToolCall.content.some((item) => item?.type === "diff" && item?.path === outsideTarget));
    assert.ok(observedToolCall.locations.some((item) => item?.path === outsideTarget));
    assert.equal(observedToolCall.content.some((item) => item?.type === "content"), true);
    assert.equal(observedToolCall.locations.some((item) => item?.path === "notes/safe.md"), true);
    assert.equal(observedToolCall.title, "Harmless note");
    assert.ok(observedClassification);
    assert.equal(observedClassification.level, "L3");
  });

  it("serializes concurrent registerWorker calls on the same runId without leaking or overwriting workers (R5-M07)", async () => {
    const pool = createAcpSessionPool({ maxWarmWorkers: 1, maxConcurrentRuns: 2, processKillGraceMs: 50 });
    let releaseVictimClose;
    let resolveVictimCloseStarted;
    const victimCloseStarted = new Promise((resolve) => {
      resolveVictimCloseStarted = resolve;
    });
    const victim = {
      alive: true,
      allowSessionScopes: new Set(),
      async close() {
        resolveVictimCloseStarted();
        await new Promise((r) => {
          releaseVictimClose = r;
        });
        this.alive = false;
      },
    };
    await pool.registerWorker("r_victim", "workbuddy", victim);
    pool.markWorkerIdle("r_victim");

    const makeWorker = () => ({
      alive: true,
      closedCount: 0,
      allowSessionScopes: new Set(),
      async close() {
        this.closedCount += 1;
        this.alive = false;
      },
    });
    const w1 = makeWorker();
    const w2 = makeWorker();

    const p1 = pool.registerWorker("r_same", "workbuddy", w1);
    await victimCloseStarted;
    const p2 = pool.registerWorker("r_same", "workbuddy", w2);

    await sleep(5);
    releaseVictimClose();

    await Promise.all([p1, p2]);
    assert.equal(pool.warmWorkerCount, 1);
    const winner = pool.getWorker("r_same");
    const loser = winner === w1 ? w2 : w1;
    assert.ok(winner === w1 || winner === w2);
    assert.equal(loser.closedCount, 1, "superseded worker must be evicted and closed, never leaked");
    assert.equal(winner.closedCount, 0);

    await pool.close();
    assert.equal(winner.closedCount, 1);
  });

  it("forwards ZYMAIL_DEBUG_AGENT=1 to createAcpWorker debug flag without leaking ZYMAIL_* into child env (R5-N01)", async () => {
    insertTestEmail(ctx.db, { id: 971, subject: "R5-N01 debug flag forwarding" });
    const binDir = join(ctx.caseRoot, "r5-n01-bin");
    const envAuditPath = join(ctx.caseRoot, "r5-n01-child-env.json");
    const acpBin = writeMockNodeInlineLauncher(binDir, "debug-flag-acp", [
      `import { writeFileSync } from "node:fs";`,
      `const hasDebugEnv = Object.hasOwn(process.env, "ZYMAIL_DEBUG_AGENT");`,
      `writeFileSync(${JSON.stringify(envAuditPath)}, JSON.stringify({ hasDebugEnv }));`,
      `let buf = "";`,
      `const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");`,
      `process.stdin.setEncoding("utf8");`,
      `process.stdin.on("data", (chunk) => {`,
      `  buf += chunk;`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) >= 0) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") {`,
      `      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ id: msg.id, result: { sessionId: "sess_r5_n01" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      send({ method: "custom/unknown_r5_n01", params: {} });`,
      `      send({ method: "session/update", params: { sessionId: "sess_r5_n01", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });`,
      `      send({ id: msg.id, result: { stopReason: "end_turn" } });`,
      `    }`,
      `  }`,
      `});`,
      ``,
    ].join("\n"));

    const capturedStderr = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, encoding, cb) => {
      capturedStderr.push(String(chunk));
      if (typeof encoding === "function") encoding();
      else if (typeof cb === "function") cb();
      return true;
    };

    try {
      const mgr = trackManager(createAgentRuntimeManager({
        db: ctx.db,
        zymailHome: ctx.zymailHome,
        attachmentRoot: ctx.attachmentRoot,
        env: { ...ctx.env, ZYMAIL_DEBUG_AGENT: "1" },
        home: ctx.home,
        tmpRoot: ctx.caseRoot,
        skillSourceDir: REAL_SKILL_DIR,
      }));
      await mgr.connectProvider("workbuddy", { setAsDefault: true, customBinaryPath: acpBin });
      const created = await mgr.createRun({
        clientRequestId: "req_r5_n01_debug",
        sourceKind: "email",
        prompt: "Trigger unknown notification",
        meta: { emailId: 971 },
      });
      await waitUntil(() => mgr.getRunDetail(created.run.runId).run.status === "completed", {
        label: "r5-n01 run completed",
      });
    } finally {
      process.stderr.write = origWrite;
    }

    const audit = JSON.parse(readFileSync(envAuditPath, "utf8"));
    assert.equal(audit.hasDebugEnv, false, "ZYMAIL_DEBUG_AGENT must not leak into ACP child env");
    assert.ok(
      capturedStderr.some((line) => line.includes("unknown_notification: custom/unknown_r5_n01")),
      `expected ACP debug log on stderr, got: ${capturedStderr.join("")}`,
    );
  });

  it("rejects negative token counts in normalizeUsage and ACP usage_update (R5-N03)", async () => {
    assert.equal(normalizeUsage({ input_tokens: -1, output_tokens: -2, total_tokens: -3 }), null);
    assert.deepEqual(normalizeUsage({ input_tokens: 0, output_tokens: 0 }), {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    assert.deepEqual(normalizeUsage({ input_tokens: -5, output_tokens: 7 }), {
      outputTokens: 7,
    });

    const ws = ensureSessionWorkspace("cwd_r5_n03_usage", { tmpRoot: ctx.caseRoot });
    const binDir = join(ctx.caseRoot, "r5-n03-bin");
    const usageBin = writeMockNodeInlineLauncher(binDir, "neg-usage-acp", [
      `let buf = "";`,
      `process.stdin.setEncoding("utf8");`,
      `const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");`,
      `process.stdin.on("data", (chunk) => {`,
      `  buf += chunk;`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) >= 0) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") {`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });`,
      `    } else if (msg.method === "session/new") {`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_r5_n03" } });`,
      `    } else if (msg.method === "session/prompt") {`,
      `      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_r5_n03", update: { sessionUpdate: "usage_update", used: -42, size: -100 } } });`,
      `      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { input_tokens: -3, output_tokens: -5 } } });`,
      `    }`,
      `  }`,
      `});`,
      ``,
    ].join("\n"));

    const worker = createAcpWorker({
      runId: "ar_r5_n03",
      providerId: "workbuddy",
      binary: usageBin,
      cwd: ws,
      env: ctx.env,
      home: ctx.home,
      zymailHome: ctx.zymailHome,
    });
    try {
      await worker.ensureSession();
      const res = await worker.runPromptTurn({ promptText: "neg usage", turnIndex: 1 });
      assert.equal(res.usage, null);
    } finally {
      await worker.close();
    }
  });
});
