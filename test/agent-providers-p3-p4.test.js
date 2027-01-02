import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { OFFICIAL_INSTALL_URLS } from "../src/adapters/sidecar/services/agent-runtime/constants.js";
import {
  createDiscoveryService,
  probeSkillHealth,
  probeStaticAuthClue,
} from "../src/adapters/sidecar/services/agent-runtime/discovery.js";
import { createAgentRuntimeManager } from "../src/adapters/sidecar/services/agent-runtime/index.js";
import {
  getProviderSpec,
  listProviderSpecs,
  resolveExtendedPathDirs,
  resolvePlatformCandidateEntries,
} from "../src/adapters/sidecar/services/agent-runtime/registry.js";
import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { MOCK_ACP_AGENT_PATH } from "./helpers/mock-acp-agent.js";
import {
  writeMockAgentLauncher,
  writeMockNodeInlineLauncher,
} from "./helpers/mock-agent-launcher.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REAL_SKILL_DIR = join(REPO_ROOT, "skill");

function sleep(ms) {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

async function waitUntil(predicate, { timeoutMs = 10_000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function writeMockAcpScript(ctx, filePath, { scenario = {}, platform = process.platform } = {}) {
  const scenarioDir = join(ctx.caseRoot, "scenarios");
  mkdirSync(scenarioDir, { recursive: true });
  const key = filePath.replace(/[^A-Za-z0-9_-]/g, "_").slice(-48);
  const scenarioPath = join(scenarioDir, `${key}.scenario.json`);
  writeFileSync(scenarioPath, JSON.stringify(scenario, null, 2), "utf8");
  return writeMockAgentLauncher(dirname(filePath), basename(filePath), {
    scriptPath: MOCK_ACP_AGENT_PATH,
    extraArgs: ["--scenario-file", scenarioPath],
    platform,
  });
}

function writeOutdatedBinaryScript(filePath, stderrMessage = "error: unrecognized subcommand 'acp'", { platform = process.platform } = {}) {
  return writeMockNodeInlineLauncher(
    dirname(filePath),
    basename(filePath),
    `process.stderr.write(${JSON.stringify(`${stderrMessage}\n`)});\nprocess.exit(2);\n`,
    { platform },
  );
}

function insertTestEmail(db, id, subject = "P3/P4 Test Mail") {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, to_addr, date, text_body)
    VALUES (?, ?, ?, 'alice@example.com', 'bob@example.com', ?, 'Body text for matrix test')
  `).run(id, `<p3p4-${id}@example.com>`, subject, now);
}

function writeSkillFixture(targetDir, content) {
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, "SKILL.md"), content, "utf8");
}

describe("T11: P3 Antigravity, P4 OpenCode & 5-Provider full matrix", () => {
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

  it("defines P3 antigravity and P4 opencode specs and resolves cross-platform candidate paths", () => {
    const specs = listProviderSpecs();
    assert.deepEqual(
      specs.map((s) => s.providerId),
      ["workbuddy", "codex", "claude", "antigravity", "opencode"],
    );

    const agySpec = getProviderSpec("antigravity");
    assert.equal(agySpec.priority, 3);
    assert.deepEqual(agySpec.acpCommands, [{ binary: "agy", args: ["acp"] }]);
    assert.equal(agySpec.headlessCommand, null);
    assert.deepEqual(agySpec.hostIds, ["antigravity", "agents"]);
    assert.equal(agySpec.installPageUrl, OFFICIAL_INSTALL_URLS.antigravity);

    const ocSpec = getProviderSpec("opencode");
    assert.equal(ocSpec.priority, 4);
    assert.deepEqual(ocSpec.acpCommands, [{ binary: "opencode", args: ["acp"] }]);
    assert.equal(ocSpec.headlessCommand, null);
    assert.deepEqual(ocSpec.hostIds, ["opencode", "agents"]);
    assert.equal(ocSpec.installPageUrl, OFFICIAL_INSTALL_URLS.opencode);

    // includeSystemDirs=false omits /opt/homebrew/bin and /usr/local/bin on POSIX.
    const localBin = join(ctx.home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const filteredDirs = resolveExtendedPathDirs({
      home: ctx.home,
      env: {},
      platform: "darwin",
      includeSystemDirs: false,
    });
    assert.ok(filteredDirs.includes(localBin));
    assert.equal(filteredDirs.includes("/opt/homebrew/bin"), false);
    assert.equal(filteredDirs.includes("/usr/local/bin"), false);

    // macOS bundle paths honor systemApplicationsDir override.
    const fakeApps = join(ctx.caseRoot, "Applications");
    const agyDarwin = resolvePlatformCandidateEntries(agySpec, {
      home: ctx.home,
      env: {},
      platform: "darwin",
      systemApplicationsDir: fakeApps,
    });
    assert.equal(
      agyDarwin[0].path,
      join(fakeApps, "Antigravity.app", "Contents", "Resources", "app", "bin", "agy"),
    );
    assert.equal(
      agyDarwin[1].path,
      join(ctx.home, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin", "agy"),
    );

    // Windows candidate paths: agy.cmd before agy.exe; opencode.exe / .cmd / .bat.
    const localAppData = join(ctx.home, "AppData", "Local");
    const agyWin = resolvePlatformCandidateEntries(agySpec, {
      home: ctx.home,
      env: { LOCALAPPDATA: localAppData },
      platform: "win32",
    });
    assert.deepEqual(
      agyWin.map((e) => e.path),
      [
        join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.cmd"),
        join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.exe"),
      ],
    );
    const ocWin = resolvePlatformCandidateEntries(ocSpec, {
      home: ctx.home,
      env: { LOCALAPPDATA: localAppData },
      platform: "win32",
    });
    assert.deepEqual(
      ocWin.map((e) => e.path),
      [
        join(ctx.home, ".opencode", "bin", "opencode.exe"),
        join(ctx.home, ".opencode", "bin", "opencode.cmd"),
        join(ctx.home, ".opencode", "bin", "opencode.bat"),
      ],
    );

    // Windows `;`-delimited PATH splitting works accurately even on POSIX hosts.
    const winBin1 = join(ctx.caseRoot, "win-bin-1");
    const winBin2 = join(ctx.caseRoot, "win-bin-2");
    mkdirSync(winBin1, { recursive: true });
    mkdirSync(winBin2, { recursive: true });
    const winAgyPath = writeMockNodeInlineLauncher(winBin2, "agy", "process.exit(0);\n", { platform: "win32" });
    const winDiscovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: { PATH: `${winBin1};${winBin2}`, LOCALAPPDATA: localAppData },
      platform: "win32",
      skillSourceDir: REAL_SKILL_DIR,
      includeSystemDirs: false,
    });
    const resolvedWinAgy = winDiscovery.resolveRuntimeExecutable("antigravity");
    assert.equal(resolvedWinAgy.runtime, "acp_ready");
    assert.equal(resolvedWinAgy.transport, "acp");
    assert.equal(resolvedWinAgy.binaryPath, realpathSync(winAgyPath));
    assert.deepEqual(resolvedWinAgy.args, ["acp"]);
  });

  it("discovers P3 antigravity in precedence order and caches outdated_binary by (binaryPath, mtimeMs)", async () => {
    const fakeApps = join(ctx.caseRoot, "Applications");
    const userAppAgy = join(ctx.home, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin", "agy");
    const sysAppAgy = join(fakeApps, "Antigravity.app", "Contents", "Resources", "app", "bin", "agy");
    const darwinPathBinDir = join(ctx.caseRoot, "darwin-path-bin");
    const darwinPathAgy = join(darwinPathBinDir, "agy");
    const customAgy = join(ctx.caseRoot, "custom-bin", "agy");

    const darwinDiscovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: { ...ctx.env, PATH: darwinPathBinDir },
      platform: "darwin",
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
      includeSystemDirs: false,
      systemApplicationsDir: fakeApps,
    });

    // Initially missing everywhere.
    assert.equal(darwinDiscovery.resolveRuntimeExecutable("antigravity").runtime, "not_installed");

    // 4. User ~/Applications app bundle
    const userAppAgyPath = writeMockNodeInlineLauncher(dirname(userAppAgy), basename(userAppAgy), "process.exit(0);\n", { platform: "darwin" });
    assert.equal(darwinDiscovery.resolveRuntimeExecutable("antigravity").binaryPath, realpathSync(userAppAgyPath));

    // 3. System /Applications app bundle beats ~/Applications
    const sysAppAgyPath = writeMockNodeInlineLauncher(dirname(sysAppAgy), basename(sysAppAgy), "process.exit(0);\n", { platform: "darwin" });
    assert.equal(darwinDiscovery.resolveRuntimeExecutable("antigravity").binaryPath, realpathSync(sysAppAgyPath));

    // 2. Extended PATH beats app bundle
    const darwinPathAgyPath = writeOutdatedBinaryScript(darwinPathAgy, "error: unrecognized subcommand 'acp'", { platform: "darwin" });
    assert.equal(darwinDiscovery.resolveRuntimeExecutable("antigravity").binaryPath, realpathSync(darwinPathAgyPath));

    // 1. customBinaryPath beats PATH
    const customAgyPath = writeMockNodeInlineLauncher(dirname(customAgy), basename(customAgy), "process.exit(0);\n", { platform: "darwin" });
    assert.equal(
      darwinDiscovery.resolveRuntimeExecutable("antigravity", { customBinaryPath: customAgyPath }).binaryPath,
      realpathSync(customAgyPath),
    );

    // Live cross-platform execution for outdated_binary cache -> upgrade -> ACP turn.
    const pathBinDir = join(ctx.caseRoot, "path-bin");
    const pathAgyBase = join(pathBinDir, "agy");
    writeOutdatedBinaryScript(pathAgyBase, "error: unrecognized subcommand 'acp'");

    const envWithPath = { ...ctx.env, PATH: pathBinDir };
    const discovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: envWithPath,
      platform: process.platform,
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
      includeSystemDirs: false,
      systemApplicationsDir: fakeApps,
    });

    // Connect against outdated `agy` -> 422 AGENT_OUTDATED_BINARY, no skill dir / DB row, cached overlay.
    const manager = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: envWithPath,
      home: ctx.home,
      discovery,
      skillSourceDir: REAL_SKILL_DIR,
      tmpRoot: ctx.caseRoot,
      timers: { handshakeTimeoutMs: 10_000, processKillGraceMs: 1000 },
    }));
    manager.init();

    await assert.rejects(
      () => manager.connectProvider("antigravity"),
      (err) => err.code === "AGENT_OUTDATED_BINARY" && err.status === 422,
    );
    assert.equal(existsSync(join(ctx.home, ".gemini", "antigravity")), false);
    assert.equal(existsSync(join(ctx.home, ".agents")), false);
    assert.equal(manager.store.getConnection("antigravity"), null);

    const afterOutdated = manager.listProviders().providers.find((p) => p.providerId === "antigravity");
    assert.equal(afterOutdated.health.runtime, "outdated_binary");
    assert.equal(afterOutdated.activeTransport, null);

    // Upgrade binary in place & bump mtimeMs -> cache invalidates automatically.
    const upgradedPathAgy = writeMockAcpScript(ctx, pathAgyBase, {
      scenario: {
        chunks: ["Antigravity ACP ready."],
      },
    });
    const bumped = new Date(Date.now() + 10_000);
    utimesSync(upgradedPathAgy, bumped, bumped);

    const afterUpgrade = manager.listProviders({ refresh: true }).providers.find((p) => p.providerId === "antigravity");
    assert.equal(afterUpgrade.health.runtime, "acp_ready");
    assert.equal(afterUpgrade.activeTransport, "acp");

    const connected = await manager.connectProvider("antigravity");
    assert.equal(connected.handshake.transport, "acp");
    assert.equal(connected.provider.enabled, true);
    assert.equal(connected.provider.isDefault, true);
    assert.equal(connected.provider.health.skill, "current");
    assert.equal(existsSync(join(ctx.home, ".gemini", "antigravity", "skills", "zy-mail", "SKILL.md")), true);
    assert.equal(existsSync(join(ctx.home, ".agents", "skills", "zy-mail", "SKILL.md")), true);

    // Execute a real turn to promote auth -> verified.
    insertTestEmail(ctx.db, 101);
    const created = await manager.createRun({
      clientRequestId: "crq_agy_turn_1",
      providerId: "antigravity",
      sourceKind: "email",
      prompt: "Summarize mail 101",
      meta: { emailId: 101 },
    });
    await waitUntil(
      () => manager.store.getRun(created.run.runId)?.status === "completed",
      { label: "antigravity turn completed" },
    );
    const afterTurn = manager.listProviders().providers.find((p) => p.providerId === "antigravity");
    assert.equal(afterTurn.health.auth, "verified");
  });

  it("checks P3 antigravity and P4 opencode static auth clues without self-pollution", () => {
    const agyDir = join(ctx.home, ".gemini", "antigravity");
    mkdirSync(join(agyDir, "skills", "zy-mail"), { recursive: true });
    mkdirSync(join(agyDir, ".zy-mail-backups"), { recursive: true });
    writeFileSync(join(agyDir, ".zy-mail-skill.lock"), "{}", "utf8");
    writeFileSync(join(agyDir, ".DS_Store"), "", "utf8");
    writeFileSync(join(agyDir, "Thumbs.db"), "", "utf8");
    assert.equal(probeStaticAuthClue({ providerId: "antigravity", home: ctx.home, env: {} }), "unknown");

    // Host-owned entry under XDG_CONFIG_HOME/antigravity marks likely_ready.
    const xdgCfg = join(ctx.caseRoot, "xdg-config");
    mkdirSync(join(xdgCfg, "antigravity"), { recursive: true });
    writeFileSync(join(xdgCfg, "antigravity", "session.json"), "{}", "utf8");
    assert.equal(
      probeStaticAuthClue({ providerId: "antigravity", home: ctx.home, env: { XDG_CONFIG_HOME: xdgCfg } }),
      "likely_ready",
    );

    // Host-owned entry under ~/.gemini/antigravity marks likely_ready.
    writeFileSync(join(agyDir, "config.json"), "{}", "utf8");
    assert.equal(probeStaticAuthClue({ providerId: "antigravity", home: ctx.home, env: {} }), "likely_ready");

    // OpenCode: directory named auth.json does NOT count as regular file.
    const xdgData = join(ctx.caseRoot, "xdg-data");
    mkdirSync(join(xdgData, "opencode", "auth.json"), { recursive: true });
    assert.equal(
      probeStaticAuthClue({ providerId: "opencode", home: ctx.home, env: { XDG_DATA_HOME: xdgData } }),
      "unknown",
    );
    rmSync(join(xdgData, "opencode", "auth.json"), { recursive: true, force: true });
    writeFileSync(join(xdgData, "opencode", "auth.json"), "{}", "utf8");
    assert.equal(
      probeStaticAuthClue({ providerId: "opencode", home: ctx.home, env: { XDG_DATA_HOME: xdgData } }),
      "likely_ready",
    );

    // OpenCode fallback to ~/.local/share/opencode/auth.json when XDG_DATA_HOME is unset.
    assert.equal(probeStaticAuthClue({ providerId: "opencode", home: ctx.home, env: {} }), "unknown");
    const defaultAuth = join(ctx.home, ".local", "share", "opencode", "auth.json");
    mkdirSync(dirname(defaultAuth), { recursive: true });
    writeFileSync(defaultAuth, "{}", "utf8");
    assert.equal(probeStaticAuthClue({ providerId: "opencode", home: ctx.home, env: {} }), "likely_ready");

    // OpenCode Windows %LOCALAPPDATA%\opencode\auth.json clue.
    const winHome = join(ctx.caseRoot, "win-home");
    const winLocalAppData = join(ctx.caseRoot, "win-local-appdata");
    const winAuth = join(winLocalAppData, "opencode", "auth.json");
    mkdirSync(dirname(winAuth), { recursive: true });
    writeFileSync(winAuth, "{}", "utf8");
    assert.equal(
      probeStaticAuthClue({
        providerId: "opencode",
        home: winHome,
        env: { LOCALAPPDATA: winLocalAppData },
        platform: "win32",
      }),
      "likely_ready",
    );
  });

  it("discovers P4 opencode, aggregates Windows dual-host Skill hashes, caches outdated_binary, and runs ACP", async () => {
    const ocSpec = getProviderSpec("opencode");
    const realSkillContent = readFileSync(join(REAL_SKILL_DIR, "SKILL.md"), "utf8");

    // Windows dual-host Skill hash aggregation: primary %APPDATA%\opencode + agents + optional ~/.config/opencode.
    const winHome = join(ctx.caseRoot, "win-skill-home");
    const winAppData = join(ctx.caseRoot, "win-appdata");
    const winEnv = { APPDATA: winAppData };
    const primarySkill = join(winAppData, "opencode", "skills", "zy-mail");
    const agentsSkill = join(winHome, ".agents", "skills", "zy-mail");
    const secondaryDir = join(winHome, ".config", "opencode");
    const secondarySkill = join(secondaryDir, "skills", "zy-mail");

    assert.equal(
      probeSkillHealth({ spec: ocSpec, sourceDir: REAL_SKILL_DIR, home: winHome, env: winEnv, platform: "win32" }),
      "missing",
    );
    writeSkillFixture(primarySkill, realSkillContent);
    writeSkillFixture(agentsSkill, realSkillContent);
    assert.equal(
      probeSkillHealth({ spec: ocSpec, sourceDir: REAL_SKILL_DIR, home: winHome, env: winEnv, platform: "win32" }),
      "current",
    );

    // Existing secondary ~/.config/opencode with missing or stale SKILL.md -> outdated.
    mkdirSync(secondaryDir, { recursive: true });
    assert.equal(
      probeSkillHealth({ spec: ocSpec, sourceDir: REAL_SKILL_DIR, home: winHome, env: winEnv, platform: "win32" }),
      "outdated",
    );
    writeSkillFixture(secondarySkill, "# stale skill\n");
    assert.equal(
      probeSkillHealth({ spec: ocSpec, sourceDir: REAL_SKILL_DIR, home: winHome, env: winEnv, platform: "win32" }),
      "outdated",
    );
    writeSkillFixture(secondarySkill, realSkillContent);
    assert.equal(
      probeSkillHealth({ spec: ocSpec, sourceDir: REAL_SKILL_DIR, home: winHome, env: winEnv, platform: "win32" }),
      "current",
    );

    // ~/.opencode/bin/opencode discovery + outdated_binary cache + ACP connect & run.
    const ocBin = join(ctx.home, ".opencode", "bin", "opencode");
    writeOutdatedBinaryScript(ocBin, "unknown command 'acp'");
    const envClean = { ...ctx.env, PATH: "" };
    const discovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: envClean,
      platform: process.platform,
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
      includeSystemDirs: false,
      systemApplicationsDir: join(ctx.caseRoot, "EmptyApplications"),
    });
    const manager = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: envClean,
      home: ctx.home,
      discovery,
      skillSourceDir: REAL_SKILL_DIR,
      tmpRoot: ctx.caseRoot,
      timers: { handshakeTimeoutMs: 10_000, processKillGraceMs: 1000 },
    }));
    manager.init();

    const pre = manager.listProviders().providers.find((p) => p.providerId === "opencode");
    assert.equal(pre.health.runtime, "acp_ready");

    await assert.rejects(
      () => manager.connectProvider("opencode"),
      (err) => err.code === "AGENT_OUTDATED_BINARY" && err.status === 422,
    );
    assert.equal(
      manager.listProviders().providers.find((p) => p.providerId === "opencode").health.runtime,
      "outdated_binary",
    );

    const upgradedOcBin = writeMockAcpScript(ctx, ocBin, {
      scenario: { chunks: ["OpenCode ACP OK."] },
    });
    const bumped = new Date(Date.now() + 10_000);
    utimesSync(upgradedOcBin, bumped, bumped);

    const connected = await manager.connectProvider("opencode");
    assert.equal(connected.handshake.transport, "acp");
    assert.equal(connected.provider.health.skill, "current");

    insertTestEmail(ctx.db, 102);
    const created = await manager.createRun({
      clientRequestId: "crq_oc_turn_1",
      providerId: "opencode",
      sourceKind: "email",
      prompt: "Summarize mail 102",
      meta: { emailId: 102 },
    });
    await waitUntil(
      () => manager.store.getRun(created.run.runId)?.status === "completed",
      { label: "opencode turn completed" },
    );
    assert.equal(
      manager.listProviders().providers.find((p) => p.providerId === "opencode").health.auth,
      "verified",
    );
  });

  it("connects all 5 providers and performs deterministic P0 -> P4 default fallback strictly from DB enabled=1", async () => {
    const binDir = join(ctx.caseRoot, "matrix-bins");
    const envClean = { ...ctx.env, PATH: binDir };
    const binaries = {
      workbuddy: writeMockAcpScript(ctx, join(binDir, "codebuddy-acp-server"), { scenario: { chunks: ["wb"] } }),
      codex: writeMockAcpScript(ctx, join(binDir, "codex-acp"), { scenario: { chunks: ["cx"] } }),
      claude: writeMockAcpScript(ctx, join(binDir, "claude-agent-acp"), { scenario: { chunks: ["cl"] } }),
      antigravity: writeMockAcpScript(ctx, join(binDir, "agy"), { scenario: { chunks: ["ag"] } }),
      opencode: writeMockAcpScript(ctx, join(binDir, "opencode"), { scenario: { chunks: ["oc"] } }),
    };

    const discovery = createDiscoveryService({
      zymailHome: ctx.zymailHome,
      home: ctx.home,
      env: envClean,
      platform: process.platform,
      skillSourceDir: REAL_SKILL_DIR,
      appVersion: "2.7.0",
      includeSystemDirs: false,
      systemApplicationsDir: join(ctx.caseRoot, "EmptyApplications"),
    });
    const manager = trackManager(createAgentRuntimeManager({
      db: ctx.db,
      zymailHome: ctx.zymailHome,
      attachmentRoot: ctx.attachmentRoot,
      env: envClean,
      home: ctx.home,
      discovery,
      skillSourceDir: REAL_SKILL_DIR,
      tmpRoot: ctx.caseRoot,
      timers: { handshakeTimeoutMs: 10_000, processKillGraceMs: 1000 },
    }));
    manager.init();

    // Connect all 5 providers (P0..P4).
    for (const providerId of ["workbuddy", "codex", "claude", "antigravity", "opencode"]) {
      assert.ok(existsSync(binaries[providerId]));
      const res = await manager.connectProvider(providerId);
      assert.equal(res.provider.enabled, true);
      assert.equal(res.handshake.transport, "acp");
    }

    const listed = manager.listProviders();
    assert.deepEqual(
      listed.providers.map((p) => p.providerId),
      ["workbuddy", "codex", "claude", "antigravity", "opencode"],
    );
    assert.equal(listed.defaultProviderId, "workbuddy");

    // Disconnect P0 (default) -> falls back to P1 codex.
    const d1 = await manager.disconnectProvider("workbuddy");
    assert.equal(d1.defaultProviderId, "codex");

    // Switch default to P4 opencode, then disconnect non-default P1 codex -> stays P4 opencode.
    manager.setDefaultProvider("opencode");
    const d2 = await manager.disconnectProvider("codex");
    assert.equal(d2.defaultProviderId, "opencode");

    // Disconnect P4 (default) while P2 claude & P3 antigravity are enabled -> falls back to P2 claude.
    const d3 = await manager.disconnectProvider("opencode");
    assert.equal(d3.defaultProviderId, "claude");

    // Disconnect P2 (default) -> falls back to P3 antigravity.
    const d4 = await manager.disconnectProvider("claude");
    assert.equal(d4.defaultProviderId, "antigravity");

    // Disconnect P3 (last enabled) -> null even though P0..P4 binaries stay acp_ready on disk!
    const d5 = await manager.disconnectProvider("antigravity");
    assert.equal(d5.defaultProviderId, null);

    const finalList = manager.listProviders({ refresh: true });
    assert.equal(finalList.defaultProviderId, null);
    for (const provider of finalList.providers) {
      assert.equal(provider.enabled, false);
      assert.equal(provider.isDefault, false);
      assert.equal(provider.health.runtime, "acp_ready");
    }
  });
});
