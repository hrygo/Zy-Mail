import "./helpers/agent-test-env.js";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createIsolatedAgentTestContext } from "./helpers/agent-test-env.js";
import { generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";
import { createUpgradeJournal } from "../src/upgrade/journal.js";
import { installUpgradeSkill } from "../src/install/upgrade-skill.js";
import {
  BUNDLE_SERVED,
  detectSkillHosts,
  SUPPORTED_SKILL_HOSTS,
} from "../src/platform/skills/hosts.js";
import {
  activateSkillBundle,
  cleanupOrphanSkillBackups,
  finalizeSkillBundle,
  installSkillBundle,
  rollbackSkillBundle,
  SKILL_HOST_LOCK_FILENAME,
  stageSkillBundle,
  withSkillHostLock,
} from "../src/platform/skills/installer.js";
import {
  finalizeAgentSkill,
  installAgentSkill,
  rollbackAgentSkill,
} from "../src/install/skill.js";

function createSyntheticBundle(rootDir, label = "v1") {
  const bundleDir = join(rootDir, `bundle-${label}`);
  mkdirSync(join(bundleDir, "references"), { recursive: true });
  writeFileSync(
    join(bundleDir, "SKILL.md"),
    `---\nname: zy-mail\ndescription: Test ${label}\nmetadata:\n  entry-profile: cli\n---\n\n# Zy-Mail ${label}\n\n[ref](references/ref.md)\n`,
  );
  writeFileSync(join(bundleDir, "references", "ref.md"), `# Reference ${label}\n`);
  return bundleDir;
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

describe("multi-agent skill host detection, cross-process locking, and alignment", () => {
  let ctx;

  beforeEach(() => {
    ctx = createIsolatedAgentTestContext({ dbMode: "memory" });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("registers codebuddy, antigravity, and opencode with exact host object shape", () => {
    assert.ok(SUPPORTED_SKILL_HOSTS.includes("codebuddy"));
    assert.ok(SUPPORTED_SKILL_HOSTS.includes("antigravity"));
    assert.ok(SUPPORTED_SKILL_HOSTS.includes("opencode"));

    const existing = new Set([
      join(ctx.home, ".codebuddy"),
      join(ctx.home, ".gemini", "antigravity"),
      join(ctx.home, ".config", "opencode"),
      join(ctx.home, ".dsh"),
    ]);

    const hosts = detectSkillHosts({
      home: ctx.home,
      env: {},
      platform: "darwin",
      exists: (p) => existing.has(p),
    });

    assert.deepEqual(
      hosts.map((h) => h.id),
      ["codebuddy", "antigravity", "opencode", "dsh"],
    );

    const byId = new Map(hosts.map((h) => [h.id, h]));
    assert.deepEqual(byId.get("codebuddy"), {
      id: "codebuddy",
      parent: join(ctx.home, ".codebuddy"),
      path: join(ctx.home, ".codebuddy", "skills", "zy-mail"),
      profile: "cli",
      servedBy: null,
      deployable: true,
    });
    assert.deepEqual(byId.get("antigravity"), {
      id: "antigravity",
      parent: join(ctx.home, ".gemini", "antigravity"),
      path: join(ctx.home, ".gemini", "antigravity", "skills", "zy-mail"),
      profile: "cli",
      servedBy: null,
      deployable: true,
    });
    assert.deepEqual(byId.get("opencode"), {
      id: "opencode",
      parent: join(ctx.home, ".config", "opencode"),
      path: join(ctx.home, ".config", "opencode", "skills", "zy-mail"),
      profile: "cli",
      servedBy: null,
      deployable: true,
    });
    assert.deepEqual(byId.get("dsh"), {
      id: "dsh",
      parent: join(ctx.home, ".dsh"),
      path: join(ctx.home, ".dsh", "skills", "zy-mail"),
      profile: "cli",
      servedBy: BUNDLE_SERVED,
      deployable: false,
    });
  });

  it("resolves opencode across default, XDG_CONFIG_HOME, and Windows APPDATA single/dual entries", () => {
    const xdgDir = join(ctx.caseRoot, "custom-xdg");
    const appDataDir = join(ctx.caseRoot, "win-appdata");
    const xdgOpencode = join(xdgDir, "opencode");
    const appDataOpencode = join(appDataDir, "opencode");
    const dotConfigOpencode = join(ctx.home, ".config", "opencode");

    // 1. Default POSIX (~/.config/opencode)
    const posixDefault = detectSkillHosts({
      home: ctx.home,
      env: {},
      platform: "linux",
      onlyHosts: ["opencode"],
      exists: (p) => p === dotConfigOpencode,
    });
    assert.equal(posixDefault.length, 1);
    assert.equal(posixDefault[0].parent, dotConfigOpencode);

    // 2. XDG_CONFIG_HOME override (highest precedence even on win32)
    const xdgHosts = detectSkillHosts({
      home: ctx.home,
      env: { XDG_CONFIG_HOME: xdgDir, APPDATA: appDataDir },
      platform: "linux",
      onlyHosts: ["opencode"],
      exists: (p) => p === xdgOpencode || p === dotConfigOpencode,
    });
    assert.equal(xdgHosts.length, 1);
    assert.equal(xdgHosts[0].parent, xdgOpencode);

    // 3. Windows APPDATA + existing ~/.config/opencode -> dual entries (primary first)
    const winDual = detectSkillHosts({
      home: ctx.home,
      env: { APPDATA: appDataDir },
      platform: "win32",
      onlyHosts: ["opencode"],
      exists: (p) => p === appDataOpencode || p === dotConfigOpencode,
    });
    assert.equal(winDual.length, 2);
    assert.equal(winDual[0].id, "opencode");
    assert.equal(winDual[0].parent, appDataOpencode);
    assert.equal(winDual[0].path, join(appDataOpencode, "skills", "zy-mail"));
    assert.equal(winDual[1].id, "opencode");
    assert.equal(winDual[1].parent, dotConfigOpencode);
    assert.equal(winDual[1].path, join(dotConfigOpencode, "skills", "zy-mail"));

    // 4. Windows APPDATA without ~/.config/opencode -> single entry even with ensureHostParents: true
    const winSingle = detectSkillHosts({
      home: ctx.home,
      env: { APPDATA: appDataDir },
      platform: "win32",
      onlyHosts: ["opencode"],
      ensureHostParents: true,
      exists: () => false,
    });
    assert.equal(winSingle.length, 1);
    assert.equal(winSingle[0].parent, appDataOpencode);

    // 5. Deduplication when XDG_CONFIG_HOME points to ~/.config on win32
    const winDedup = detectSkillHosts({
      home: ctx.home,
      env: { XDG_CONFIG_HOME: join(ctx.home, ".config") },
      platform: "win32",
      onlyHosts: ["opencode"],
      exists: () => true,
    });
    assert.equal(winDedup.length, 1);
    assert.equal(winDedup[0].parent, dotConfigOpencode);
  });

  it("ensureHostParents + onlyHosts creates missing targeted parents without touching unrelated hosts", () => {
    const bundle = createSyntheticBundle(ctx.caseRoot, "ensure");
    const appDataDir = join(ctx.caseRoot, "ensure-appdata");
    mkdirSync(appDataDir, { recursive: true });

    // Preserve onlyHosts primary ordering (opencode before agents)
    const detected = detectSkillHosts({
      home: ctx.home,
      env: { APPDATA: appDataDir },
      platform: "win32",
      onlyHosts: ["opencode", "agents"],
      ensureHostParents: true,
    });
    assert.deepEqual(detected.map((h) => h.id), ["opencode", "agents"]);
    assert.equal(detected[0].parent, join(appDataDir, "opencode"));

    // Install into missing antigravity & codebuddy only
    const result = installAgentSkill({
      sourceDir: bundle,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["antigravity", "codebuddy"],
      ensureHostParents: true,
    });

    assert.equal(result.status, "installed");
    assert.deepEqual(result.hosts, ["antigravity", "codebuddy"]);
    assert.equal(existsSync(join(ctx.home, ".gemini", "antigravity", "skills", "zy-mail", "SKILL.md")), true);
    assert.equal(existsSync(join(ctx.home, ".codebuddy", "skills", "zy-mail", "SKILL.md")), true);

    // Unrelated hosts were not created
    assert.equal(existsSync(join(ctx.home, ".codex")), false);
    assert.equal(existsSync(join(ctx.home, ".claude")), false);
    assert.equal(existsSync(join(ctx.home, ".workbuddy")), false);
    assert.equal(existsSync(join(ctx.home, ".agents")), false);
    assert.equal(existsSync(join(ctx.home, ".config", "opencode")), false);

    // No lock files left behind
    assert.equal(existsSync(join(ctx.home, ".gemini", "antigravity", SKILL_HOST_LOCK_FILENAME)), false);
    assert.equal(existsSync(join(ctx.home, ".codebuddy", SKILL_HOST_LOCK_FILENAME)), false);
  });

  it("enforces .zy-mail-skill.lock mutual exclusion, dead-PID reclaim, and >30s stale reclaim", async () => {
    const bundle = createSyntheticBundle(ctx.caseRoot, "lock");
    const hostParent = join(ctx.home, ".codebuddy");
    mkdirSync(hostParent, { recursive: true });
    const host = {
      id: "codebuddy",
      parent: hostParent,
      path: join(hostParent, "skills", "zy-mail"),
    };
    const lockPath = join(hostParent, SKILL_HOST_LOCK_FILENAME);

    // 1. Live holder -> throws SKILL_HOST_LOCKED and preserves holder's lock
    const livePayload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "other-holder" });
    writeFileSync(lockPath, livePayload, "utf8");
    assert.throws(
      () => installSkillBundle({ host, bundlePath: bundle, routes: false, lockTimeoutMs: 60 }),
      (error) => error?.code === "SKILL_HOST_LOCKED",
    );
    assert.equal(readFileSync(lockPath, "utf8"), livePayload);

    // 2. Dead PID lock -> reclaimed automatically and lock file cleaned up
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), createdAt: Date.now() }), "utf8");
    const first = installSkillBundle({ host, bundlePath: bundle, routes: false, lockTimeoutMs: 100 });
    assert.equal(first.ok, true);
    assert.equal(existsSync(lockPath), false);

    // 3. Live PID but >30s stale createdAt -> reclaimed automatically and lock file cleaned up
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: Date.now() - 35_000 }),
      "utf8",
    );
    const bundleV2 = createSyntheticBundle(ctx.caseRoot, "lock-v2");
    const second = installSkillBundle({ host, bundlePath: bundleV2, routes: false, lockTimeoutMs: 100 });
    assert.equal(second.ok, true);
    assert.equal(existsSync(lockPath), false);
    assert.equal(finalizeSkillBundle({ host, receipt: second.receipt }).ok, true);
    assert.equal(existsSync(lockPath), false);

    // 4. Stale malformed lock file older than 30s -> reclaimed
    writeFileSync(lockPath, "{corrupt-json", "utf8");
    const oldTime = new Date(Date.now() - 35_000);
    utimesSync(lockPath, oldTime, oldTime);
    let ran = false;
    withSkillHostLock(host, () => {
      ran = true;
      assert.equal(existsSync(lockPath), true);
    }, { lockTimeoutMs: 100 });
    assert.equal(ran, true);
    assert.equal(existsSync(lockPath), false);

    // 5. Real cross-process lock handoff: child holds lock briefly then releases, parent acquires after wait
    const childReadyMarker = join(ctx.caseRoot, "child-locked");
    const childScript = `
      import { openSync, writeSync, closeSync, unlinkSync, writeFileSync, constants } from "node:fs";
      const lockPath = process.argv[1];
      const readyPath = process.argv[2];
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeSync(fd, Buffer.from(JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "child" })));
      closeSync(fd);
      writeFileSync(readyPath, "ready");
      setTimeout(() => {
        try { unlinkSync(lockPath); } catch {}
        process.exit(0);
      }, 150);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript, lockPath, childReadyMarker], {
      stdio: "ignore",
    });
    const exitPromise = new Promise((resolveExit, rejectExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
      child.once("error", rejectExit);
    });
    const waitStart = Date.now();
    while (!existsSync(childReadyMarker) && Date.now() - waitStart < 3_000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(existsSync(childReadyMarker), true, "child should have acquired the lock");

    const staged = stageSkillBundle({ host, bundlePath: bundle, routes: false });
    const receipt = activateSkillBundle({ host, stagedPath: staged.stagedPath, lockTimeoutMs: 2_000 });
    assert.equal(receipt.ok, true);
    assert.equal(existsSync(lockPath), false);

    const exitResult = await exitPromise;
    assert.equal(exitResult.code, 0);

    // 6. Orphan backup cleanup removes dead-PID backups and preserves live-PID backups
    const backupRoot = join(hostParent, ".zy-mail-backups", "zy-mail");
    const deadBackup = join(backupRoot, `${deadPid()}-deadbeef01`);
    const liveBackup = join(backupRoot, `${process.pid}-aabbccdd02`);
    mkdirSync(deadBackup, { recursive: true });
    mkdirSync(liveBackup, { recursive: true });
    writeFileSync(join(deadBackup, "SKILL.md"), "orphan");
    writeFileSync(join(liveBackup, "SKILL.md"), "active");

    const cleanup = cleanupOrphanSkillBackups(hostParent);
    assert.equal(cleanup.ok, true);
    assert.equal(cleanup.removed.includes(deadBackup), true);
    assert.equal(cleanup.retained.includes(liveBackup), true);
    assert.equal(existsSync(deadBackup), false);
    assert.equal(existsSync(liveBackup), true);
    assert.equal(existsSync(lockPath), false);
  });

  it("aligns targets and receipts 1:1 when host 0 is unchanged and host 1 changes under skipUnchanged", () => {
    const bundleV1 = createSyntheticBundle(ctx.caseRoot, "align-v1");
    const bundleV2 = createSyntheticBundle(ctx.caseRoot, "align-v2");

    // Pre-seed workbuddy (host 0) with v2 (already current) and codebuddy (host 1) with v1 (outdated)
    mkdirSync(join(ctx.home, ".workbuddy"), { recursive: true });
    mkdirSync(join(ctx.home, ".codebuddy"), { recursive: true });

    const seedWorkbuddy = installAgentSkill({
      sourceDir: bundleV2,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["workbuddy"],
    });
    assert.equal(seedWorkbuddy.status, "installed");

    const seedCodebuddy = installAgentSkill({
      sourceDir: bundleV1,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["codebuddy"],
    });
    assert.equal(seedCodebuddy.status, "installed");

    // Run multi-host install with skipUnchanged: true where host 0 is unchanged and host 1 is updated
    const updated = installAgentSkill({
      sourceDir: bundleV2,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["workbuddy", "codebuddy"],
      skipUnchanged: true,
    });

    assert.equal(updated.status, "installed");
    assert.deepEqual(updated.unchanged, ["workbuddy"]);
    assert.deepEqual(updated.hosts, ["codebuddy"]);
    assert.equal(updated.targets.length, updated.receipts.length);
    assert.equal(updated.targets.length, 1);
    assert.equal(updated.targets[0], join(ctx.home, ".codebuddy", "skills", "zy-mail"));
    assert.equal(updated.targets[0], updated.receipts[0].target);
    assert.equal(updated.allTargets.length, 2);
    assert.ok(updated.receipts[0].backup_path, "updating host 1 must produce a backup directory");
    assert.equal(existsSync(updated.receipts[0].backup_path), true);

    // Finalize must succeed with zero SKILL_FINALIZE_TARGET_MISMATCH and remove <pid>-* backup
    const finalized = finalizeAgentSkill({ skill: updated });
    assert.equal(finalized.ok, true);
    assert.equal(finalized.results.some((r) => r.code === "SKILL_FINALIZE_TARGET_MISMATCH"), false);
    assert.equal(finalized.results[0].removed, true);
    assert.equal(existsSync(updated.receipts[0].backup_path), false);
    const remainingBackups = readdirSync(join(ctx.home, ".codebuddy", ".zy-mail-backups", "zy-mail"))
      .filter((name) => /^\d+-[0-9a-f]+$/u.test(name));
    assert.deepEqual(remainingBackups, []);

    // Now test rollback in the exact same host 0 unchanged + host 1 changed scenario
    const bundleV3 = createSyntheticBundle(ctx.caseRoot, "align-v3");
    // Advance workbuddy to v3 first so workbuddy is unchanged while codebuddy updates v2 -> v3
    installAgentSkill({
      sourceDir: bundleV3,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["workbuddy"],
    });
    const updatedForRollback = installAgentSkill({
      sourceDir: bundleV3,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["workbuddy", "codebuddy"],
      skipUnchanged: true,
    });
    assert.equal(updatedForRollback.targets.length, 1);
    assert.equal(updatedForRollback.receipts.length, 1);

    const rolledBack = rollbackAgentSkill({ skill: updatedForRollback });
    assert.equal(rolledBack.ok, true);
    assert.equal(rolledBack.results.some((r) => r.code === "SKILL_ROLLBACK_TARGET_MISMATCH"), false);
    assert.match(
      readFileSync(join(ctx.home, ".codebuddy", "skills", "zy-mail", "SKILL.md"), "utf8"),
      /Zy-Mail align-v2/,
    );
    assert.match(
      readFileSync(join(ctx.home, ".workbuddy", "skills", "zy-mail", "SKILL.md"), "utf8"),
      /Zy-Mail align-v3/,
    );

    // Even if a caller supplies a misaligned targets array, receipt.target takes authoritative precedence
    const reUpdated = installAgentSkill({
      sourceDir: bundleV3,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["workbuddy", "codebuddy"],
      skipUnchanged: true,
    });
    const misalignedSkill = {
      ...reUpdated,
      targets: [join(ctx.home, ".workbuddy", "skills", "zy-mail")],
    };
    const finalizedAuthoritative = finalizeAgentSkill({ skill: misalignedSkill });
    assert.equal(finalizedAuthoritative.ok, true);
    assert.equal(finalizedAuthoritative.results.some((r) => r.code === "SKILL_FINALIZE_TARGET_MISMATCH"), false);
  });

  it("partial rollback reverts only newly installed hosts and preserves pre-existing shared ~/.agents/skills/zy-mail", () => {
    const bundle = createSyntheticBundle(ctx.caseRoot, "partial");

    // Pre-existing shared ~/.agents/skills/zy-mail already installed and current
    const sharedInstall = installAgentSkill({
      sourceDir: bundle,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["agents"],
      ensureHostParents: true,
    });
    assert.equal(sharedInstall.status, "installed");
    const sharedSkillFile = join(ctx.home, ".agents", "skills", "zy-mail", "SKILL.md");
    const sharedBefore = readFileSync(sharedSkillFile, "utf8");

    // Force failure on the 3rd host (codebuddy) by obstructing its receipt.json path with a directory
    mkdirSync(join(ctx.home, ".codebuddy", ".zy-mail-backups", "zy-mail", "receipt.json"), { recursive: true });

    assert.throws(
      () => installAgentSkill({
        sourceDir: bundle,
        home: ctx.home,
        env: {},
        platform: "darwin",
        onlyHosts: ["agents", "codex", "codebuddy"],
        ensureHostParents: true,
        skipUnchanged: true,
      }),
      /EISDIR|directory/i,
    );

    // Pre-existing shared ~/.agents/skills/zy-mail MUST remain intact
    assert.equal(existsSync(sharedSkillFile), true);
    assert.equal(readFileSync(sharedSkillFile, "utf8"), sharedBefore);

    // Newly installed codex MUST have been rolled back
    assert.equal(existsSync(join(ctx.home, ".codex", "skills", "zy-mail")), false);

    // Failed codebuddy MUST not have a published copy
    assert.equal(existsSync(join(ctx.home, ".codebuddy", "skills", "zy-mail")), false);
  });

  it("matches rollback host by receipt.target when Windows dual opencode entries fail on secondary", () => {
    const bundle = createSyntheticBundle(ctx.caseRoot, "win-dual");
    const appDataDir = join(ctx.caseRoot, "win-rollback-appdata");
    const primaryParent = join(appDataDir, "opencode");
    const secondaryParent = join(ctx.home, ".config", "opencode");
    mkdirSync(primaryParent, { recursive: true });
    mkdirSync(secondaryParent, { recursive: true });

    // Force failure on secondary opencode entry
    mkdirSync(join(secondaryParent, ".zy-mail-backups", "zy-mail", "receipt.json"), { recursive: true });

    assert.throws(
      () => installAgentSkill({
        sourceDir: bundle,
        home: ctx.home,
        env: { APPDATA: appDataDir },
        platform: "win32",
        onlyHosts: ["opencode"],
      }),
      /EISDIR|directory/i,
    );

    // Primary opencode (installed first) must be rolled back by exact path match
    assert.equal(existsSync(join(primaryParent, "skills", "zy-mail")), false);
    assert.equal(existsSync(join(secondaryParent, "skills", "zy-mail")), false);
  });

  it("installUpgradeSkill handles Windows dual-path opencode without UPGRADE_SKILL_CONFLICT", () => {
    const userHome = realpathSync(ctx.home);
    const zymailHome = realpathSync(ctx.zymailHome);
    const bundle = createSyntheticBundle(ctx.caseRoot, "upgrade-win-dual");

    const appDataDir = join(userHome, "AppData", "Roaming");
    const primaryParent = join(appDataDir, "opencode");
    const secondaryParent = join(userHome, ".config", "opencode");
    mkdirSync(primaryParent, { recursive: true });
    mkdirSync(secondaryParent, { recursive: true });

    const jobRoot = join(zymailHome, "data", "upgrade", "jobs", "up_win_dual_opencode");
    mkdirSync(jobRoot, { recursive: true });
    const policy = generateSupportedUpgradeSources();
    const build = {
      build_id: `sha256:${"a".repeat(32)}`,
      source_revision: "b".repeat(40),
      target_version: policy.target_version,
      package_sha256: `sha256:${"c".repeat(64)}`,
      policy_hash: policy.policy_hash,
      migration_bundle_hash: policy.migration_bundle_hash,
    };
    const input = {
      from: {
        version: null,
        epoch: 0,
        migration_head: null,
        schema_hash: null,
        runtime: null,
        marker: null,
        route: "fresh",
        evidence: [],
      },
      to: build,
      job_root: jobRoot,
      policy_hash: policy.policy_hash,
      package_sha256: build.package_sha256,
      target_schema: policy.target_schema,
      paths: {
        home: zymailHome,
        db: join(zymailHome, "data", "mail.db"),
        config: join(zymailHome, "config.toml"),
        activation_marker: join(zymailHome, "data", "migration", "activation-marker.json"),
        maintenance_marker: join(zymailHome, "data", "upgrade", "maintenance.json"),
        runtime_dir: null,
        app_root: null,
        backup_root: join(jobRoot, "backups"),
        objects_root: join(jobRoot, "objects"),
      },
    };

    const journal = createUpgradeJournal({ input, policy });
    for (const phase of ["quiesced", "backed_up", "prepared", "verified", "db_switched"]) {
      journal.begin(phase);
      journal.complete(phase);
    }
    journal.begin("runtime_switched");

    const hosts = detectSkillHosts({
      home: userHome,
      env: { APPDATA: appDataDir },
      platform: "win32",
      onlyHosts: ["opencode"],
    });
    assert.equal(hosts.length, 2);
    assert.deepEqual(hosts.map((h) => h.id), ["opencode", "opencode"]);

    const first = installUpgradeSkill({
      sourceDir: bundle,
      home: userHome,
      platform: "win32",
      manifest: null,
      validate: false,
      profile: "cli",
      replaceProfile: false,
      hosts,
      upgrade: { input, policy },
    });
    assert.equal(first.status, "installed");
    assert.equal(first.targets.length, 2);
    assert.equal(existsSync(join(primaryParent, "skills", "zy-mail", "SKILL.md")), true);
    assert.equal(existsSync(join(secondaryParent, "skills", "zy-mail", "SKILL.md")), true);

    const completionFiles = readdirSync(jobRoot)
      .filter((name) => name.startsWith("skill-opencode-") && name.endsWith(".json"));
    assert.equal(completionFiles.length, 2);
    for (const fileName of completionFiles) {
      assert.equal(fileName.includes(":"), false, `completion filename must not contain ':' (${fileName})`);
      assert.match(fileName, /^skill-opencode-[0-9a-f]{12}\.json$/u);
    }
    assert.equal(existsSync(join(jobRoot, "skill-opencode.json")), false);

    // Idempotent retry must succeed with zero UPGRADE_SKILL_CONFLICT.
    const retried = installUpgradeSkill({
      sourceDir: bundle,
      home: userHome,
      platform: "win32",
      manifest: null,
      validate: false,
      profile: "cli",
      replaceProfile: false,
      hosts,
      upgrade: { input, policy },
    });
    assert.equal(retried.status, "installed");

    // Completed-phase verify_only check must also succeed with zero UPGRADE_SKILL_CONFLICT.
    journal.complete("runtime_switched");
    const verified = installUpgradeSkill({
      sourceDir: bundle,
      home: userHome,
      platform: "win32",
      manifest: null,
      validate: false,
      profile: "cli",
      replaceProfile: false,
      hosts,
      upgrade: { input, policy, verify_only: true },
    });
    assert.equal(verified.status, "installed");
  });

  it("never ensures missing dsh parent, supports non-blocking lockTimeoutMs=0, and isolates per-host rollback/finalize lock failures", () => {
    // 1. dsh has ensureAllowed: false
    const dshMissing = detectSkillHosts({
      home: ctx.home,
      env: {},
      onlyHosts: ["dsh"],
      ensureHostParents: true,
      exists: () => false,
    });
    assert.deepEqual(dshMissing, []);

    // 2. Non-blocking lockTimeoutMs: 0 fails immediately and cleanupOrphanSkillBackups skips gracefully
    const host0Parent = join(ctx.home, ".workbuddy");
    const host1Parent = join(ctx.home, ".codebuddy");
    mkdirSync(host0Parent, { recursive: true });
    mkdirSync(host1Parent, { recursive: true });

    const bundleV1 = createSyntheticBundle(ctx.caseRoot, "iso-v1");
    const bundleV2 = createSyntheticBundle(ctx.caseRoot, "iso-v2");
    installAgentSkill({
      sourceDir: bundleV1,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["workbuddy", "codebuddy"],
    });
    const updated = installAgentSkill({
      sourceDir: bundleV2,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["workbuddy", "codebuddy"],
    });
    assert.equal(updated.receipts.length, 2);

    const lock0 = join(host0Parent, SKILL_HOST_LOCK_FILENAME);
    writeFileSync(lock0, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "ext-holder" }), "utf8");

    assert.throws(
      () => withSkillHostLock(
        { id: "workbuddy", parent: host0Parent, path: join(host0Parent, "skills", "zy-mail") },
        () => {},
        { lockTimeoutMs: 0 },
      ),
      (error) => error?.code === "SKILL_HOST_LOCKED",
    );

    const cleanupSkipped = cleanupOrphanSkillBackups(host0Parent, { lockTimeoutMs: 0 });
    assert.equal(cleanupSkipped.ok, true);
    assert.equal(cleanupSkipped.skipped, true);
    assert.equal(cleanupSkipped.code, "SKILL_HOST_LOCKED");

    // 3. Rollback continues to host 1 even when host 0 is locked
    const rollback = rollbackAgentSkill({ skill: updated, lockTimeoutMs: 0 });
    assert.equal(rollback.ok, false);
    assert.equal(rollback.results.length, 2);
    assert.equal(rollback.results[0].ok, false);
    assert.equal(rollback.results[0].code, "SKILL_HOST_LOCKED");
    assert.equal(rollback.results[1].ok, true);
    assert.match(
      readFileSync(join(host1Parent, "skills", "zy-mail", "SKILL.md"), "utf8"),
      /Zy-Mail iso-v1/,
    );

    // 4. Finalize continues to host 1 even when host 0 is locked
    const updated2 = installAgentSkill({
      sourceDir: bundleV2,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["codebuddy"],
    });
    const combinedForFinalize = {
      hosts: ["workbuddy", "codebuddy"],
      targets: [updated.receipts[0].target, updated2.receipts[0].target],
      receipts: [updated.receipts[0], updated2.receipts[0]],
    };
    const finalized = finalizeAgentSkill({ skill: combinedForFinalize, lockTimeoutMs: 0 });
    assert.equal(finalized.ok, false);
    assert.equal(finalized.results.length, 2);
    assert.equal(finalized.results[0].ok, false);
    assert.equal(finalized.results[0].code, "SKILL_HOST_LOCKED");
    assert.equal(finalized.results[1].ok, true);
    assert.equal(finalized.results[1].removed, true);
  });

  it("fail-closes releaseLockFile on corrupt JSON / missing or wrong token, sweeps orphan staging and stale lock files, and forwards platform on rollback", () => {
    const hostParent = join(ctx.home, ".codebuddy");
    mkdirSync(hostParent, { recursive: true });
    const host = {
      id: "codebuddy",
      parent: hostParent,
      path: join(hostParent, "skills", "zy-mail"),
    };
    const lockPath = join(hostParent, SKILL_HOST_LOCK_FILENAME);

    // 1. R2-M11: Corrupt JSON in lock file -> releaseLockFile must fail-closed (not unlink)
    withSkillHostLock(host, () => {
      writeFileSync(lockPath, "{truncated-mid-write", "utf8");
    });
    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, "utf8"), "{truncated-mid-write");
    unlinkSync(lockPath);

    // 2. R2-M11: Lock file missing token field -> fail-closed (not unlink)
    const missingTokenPayload = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
    withSkillHostLock(host, () => {
      writeFileSync(lockPath, missingTokenPayload, "utf8");
    });
    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, "utf8"), missingTokenPayload);
    unlinkSync(lockPath);

    // 3. R2-M11: Lock file with mismatched token -> fail-closed (not unlink)
    const foreignTokenPayload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "foreign-owner" });
    withSkillHostLock(host, () => {
      writeFileSync(lockPath, foreignTokenPayload, "utf8");
    });
    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, "utf8"), foreignTokenPayload);
    unlinkSync(lockPath);

    // 4. R2-M11 + R2-N02: cleanupOrphanSkillBackups sweeps dead-PID stale lock temp files and staging-<pid>-* dirs
    const dead = deadPid();
    const staleDeadLock = join(hostParent, `${SKILL_HOST_LOCK_FILENAME}.stale-${dead}-deadbeef`);
    const staleLiveLock = join(hostParent, `${SKILL_HOST_LOCK_FILENAME}.stale-${process.pid}-aabbccdd`);
    writeFileSync(staleDeadLock, "stale", "utf8");
    writeFileSync(staleLiveLock, "live-stale", "utf8");

    // Works even before .zy-mail-backups exists
    const staleOnlyCleanup = cleanupOrphanSkillBackups(hostParent);
    assert.equal(staleOnlyCleanup.ok, true);
    assert.equal(staleOnlyCleanup.removed.includes(staleDeadLock), true);
    assert.equal(staleOnlyCleanup.retained.includes(staleLiveLock), true);
    assert.equal(existsSync(staleDeadLock), false);
    assert.equal(existsSync(staleLiveLock), true);

    const backupRoot = join(hostParent, ".zy-mail-backups", "zy-mail");
    const deadStaging = join(backupRoot, `staging-${dead}-11223344aa`);
    const liveStaging = join(backupRoot, `staging-${process.pid}-55667788bb`);
    mkdirSync(deadStaging, { recursive: true });
    mkdirSync(liveStaging, { recursive: true });
    writeFileSync(join(deadStaging, "SKILL.md"), "orphan-stage");
    writeFileSync(join(liveStaging, "SKILL.md"), "live-stage");

    const stagingCleanup = cleanupOrphanSkillBackups(hostParent);
    assert.equal(stagingCleanup.ok, true);
    assert.equal(stagingCleanup.removed.includes(deadStaging), true);
    assert.equal(stagingCleanup.retained.includes(liveStaging), true);
    assert.equal(existsSync(deadStaging), false);
    assert.equal(existsSync(liveStaging), true);

    // 5. R2-N02: rollbackAgentSkill forwards explicit platform cleanly when restoring a symlink target
    const bundle = createSyntheticBundle(ctx.caseRoot, "rollback-platform");
    const symlinkTarget = join(ctx.caseRoot, "legacy-symlink-target");
    mkdirSync(symlinkTarget, { recursive: true });
    mkdirSync(join(hostParent, "skills"), { recursive: true });
    symlinkSync(symlinkTarget, host.path, process.platform === "win32" ? "junction" : "dir");

    const installedOverLink = installAgentSkill({
      sourceDir: bundle,
      home: ctx.home,
      env: {},
      platform: "darwin",
      onlyHosts: ["codebuddy"],
    });
    assert.equal(installedOverLink.status, "installed");
    assert.equal(lstatSync(host.path).isSymbolicLink(), false);
    // Strip link_type so rollbackSkillBundle relies on the forwarded `platform` parameter
    const receiptWithoutLinkType = {
      ...installedOverLink.receipts[0],
      previous: { type: "symlink", link: symlinkTarget },
    };
    const rolledBack = rollbackAgentSkill({
      skill: {
        ...installedOverLink,
        receipts: [receiptWithoutLinkType],
      },
      platform: process.platform,
    });
    assert.equal(rolledBack.ok, true);
    assert.equal(lstatSync(host.path).isSymbolicLink(), true);
    assert.equal(resolve(readlinkSync(host.path)), resolve(symlinkTarget));
  });

  it("blocks concurrent stale-lock reclaim behind .reclaim gate and cleans only dead-PID .reclaim files", () => {
    const hostParent = join(ctx.home, ".codebuddy");
    mkdirSync(hostParent, { recursive: true });
    const host = {
      id: "codebuddy",
      parent: hostParent,
      path: join(hostParent, "skills", "zy-mail"),
    };
    const lockPath = join(hostParent, SKILL_HOST_LOCK_FILENAME);
    const reclaimPath = `${lockPath}.reclaim`;

    // Seed a stale dead-PID lock alongside a live-PID `.reclaim` gate.
    const stalePayload = JSON.stringify({ pid: deadPid(), createdAt: Date.now() - 60_000, token: "stale-lock" });
    const liveReclaimPayload = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
    writeFileSync(lockPath, stalePayload, "utf8");
    writeFileSync(reclaimPath, liveReclaimPayload, "utf8");

    assert.throws(
      () => withSkillHostLock(host, () => {}, { lockTimeoutMs: 60 }),
      (error) => error?.code === "SKILL_HOST_LOCKED",
    );
    assert.equal(readFileSync(lockPath, "utf8"), stalePayload);
    assert.equal(readFileSync(reclaimPath, "utf8"), liveReclaimPayload);

    // Clear the live lock so cleanupOrphanSkillBackups can run and verify it retains live `.reclaim`.
    unlinkSync(lockPath);
    const retainedRun = cleanupOrphanSkillBackups(hostParent);
    assert.equal(retainedRun.ok, true);
    assert.equal(retainedRun.retained.includes(reclaimPath), true);
    assert.equal(existsSync(reclaimPath), true);

    // Dead-PID `.reclaim` file is cleaned up.
    writeFileSync(reclaimPath, JSON.stringify({ pid: deadPid(), createdAt: Date.now() - 10_000 }), "utf8");
    const removedRun = cleanupOrphanSkillBackups(hostParent);
    assert.equal(removedRun.ok, true);
    assert.equal(removedRun.removed.includes(reclaimPath), true);
    assert.equal(existsSync(reclaimPath), false);
  });

  it("reclaims dangling symlink locks safely without reading them and respects live-PID .reclaim within staleLockMs", () => {
    const hostParent = join(ctx.home, ".codebuddy");
    mkdirSync(hostParent, { recursive: true });
    const host = {
      id: "codebuddy",
      parent: hostParent,
      path: join(hostParent, "skills", "zy-mail"),
    };
    const lockPath = join(hostParent, SKILL_HOST_LOCK_FILENAME);
    const reclaimPath = `${lockPath}.reclaim`;
    const missingTarget = join(ctx.caseRoot, "does-not-exist-lock-target");

    // 1. Live-PID `.reclaim` older than 5s but younger than staleLockMs (30s) must NOT be broken.
    const stalePayload = JSON.stringify({ pid: deadPid(), createdAt: Date.now() - 60_000, token: "stale-lock" });
    const liveReclaimAged10s = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now() - 10_000,
      token: "reclaim-live-owner",
    });
    writeFileSync(lockPath, stalePayload, "utf8");
    writeFileSync(reclaimPath, liveReclaimAged10s, "utf8");
    assert.throws(
      () => withSkillHostLock(host, () => {}, { lockTimeoutMs: 60 }),
      (error) => error?.code === "SKILL_HOST_LOCKED",
    );
    assert.equal(readFileSync(reclaimPath, "utf8"), liveReclaimAged10s);
    assert.equal(readFileSync(lockPath, "utf8"), stalePayload);

    unlinkSync(lockPath);
    const retainedReclaim = cleanupOrphanSkillBackups(hostParent);
    assert.equal(retainedReclaim.ok, true);
    assert.equal(retainedReclaim.retained.includes(reclaimPath), true);
    assert.equal(existsSync(reclaimPath), true);

    // Dead-PID `.reclaim` is atomically reclaimed even when lockTimeoutMs is short.
    writeFileSync(lockPath, stalePayload, "utf8");
    writeFileSync(reclaimPath, JSON.stringify({ pid: deadPid(), createdAt: Date.now() - 10_000, token: "dead-reclaim" }), "utf8");
    let ranAfterDeadReclaim = false;
    withSkillHostLock(host, () => {
      ranAfterDeadReclaim = true;
    }, { lockTimeoutMs: 200 });
    assert.equal(ranAfterDeadReclaim, true);
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(reclaimPath), false);

    // 2. Dangling symlink at lockPath is reclaimed without reading/following target (both non-blocking and normal timeout).
    let symlinkCreated = false;
    try {
      symlinkSync(missingTarget, lockPath);
      symlinkCreated = true;
    } catch (error) {
      if (error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
    }
    if (symlinkCreated) {
      let ranNonBlocking = false;
      withSkillHostLock(host, () => {
        ranNonBlocking = true;
      }, { lockTimeoutMs: 0 });
      assert.equal(ranNonBlocking, true);
      assert.equal(existsSync(lockPath), false);
      assert.equal(existsSync(reclaimPath), false);

      symlinkSync(missingTarget, lockPath);
      let ranBlocking = false;
      withSkillHostLock(host, () => {
        ranBlocking = true;
      }, { lockTimeoutMs: 200 });
      assert.equal(ranBlocking, true);
      assert.equal(existsSync(lockPath), false);
      assert.equal(existsSync(reclaimPath), false);
    }

    // 3. Symlink `.reclaim` gate alongside a dead-PID lock is reclaimed without following target.
    let reclaimSymlinkCreated = false;
    try {
      symlinkSync(missingTarget, reclaimPath);
      reclaimSymlinkCreated = true;
    } catch (error) {
      if (error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
    }
    if (reclaimSymlinkCreated) {
      writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), createdAt: Date.now() - 60_000, token: "stale-after-link" }), "utf8");
      let ranAfterSymlinkReclaim = false;
      withSkillHostLock(host, () => {
        ranAfterSymlinkReclaim = true;
      }, { lockTimeoutMs: 200 });
      assert.equal(ranAfterSymlinkReclaim, true);
      assert.equal(existsSync(lockPath), false);
      assert.equal(existsSync(reclaimPath), false);
    }
  });

  it("reclaims dual stale .lock and .reclaim under lockTimeoutMs: 0 and sweeps stale .reclaim.stale-* temps", () => {
    const hostParent = join(ctx.home, ".codebuddy");
    mkdirSync(hostParent, { recursive: true });
    const host = {
      id: "codebuddy",
      parent: hostParent,
      path: join(hostParent, "skills", "zy-mail"),
    };
    const lockPath = join(hostParent, SKILL_HOST_LOCK_FILENAME);
    const reclaimPath = `${lockPath}.reclaim`;
    const stalePid = deadPid();

    writeFileSync(
      lockPath,
      JSON.stringify({ pid: stalePid, createdAt: Date.now() - 60_000, token: "dual-stale-lock" }),
      "utf8",
    );
    writeFileSync(
      reclaimPath,
      JSON.stringify({ pid: stalePid, createdAt: Date.now() - 60_000, token: "dual-stale-reclaim" }),
      "utf8",
    );

    let ranNonBlocking = false;
    withSkillHostLock(host, () => {
      ranNonBlocking = true;
    }, { lockTimeoutMs: 0 });
    assert.equal(ranNonBlocking, true);
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(reclaimPath), false);

    const deadReclaimTemp = `${reclaimPath}.stale-${stalePid}-abcd1234`;
    const liveReclaimTemp = `${reclaimPath}.stale-${process.pid}-deadbeef`;
    writeFileSync(deadReclaimTemp, "orphan-reclaim-temp", "utf8");
    writeFileSync(liveReclaimTemp, "live-reclaim-temp", "utf8");

    const cleanup = cleanupOrphanSkillBackups(hostParent);
    assert.equal(cleanup.ok, true);
    assert.equal(cleanup.removed.includes(deadReclaimTemp), true);
    assert.equal(cleanup.retained.includes(liveReclaimTemp), true);
    assert.equal(existsSync(deadReclaimTemp), false);
    assert.equal(existsSync(liveReclaimTemp), true);
  });
});
