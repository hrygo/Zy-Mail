import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createOfflineBundle } from "../src/install/offline.js";
import { installPaths } from "../src/install/paths.js";
import { installRuntime, runtimeEntry, runtimeIdentityPath } from "../src/install/runtime.js";
import { runInstall } from "../src/install/engine.js";
import { installAgentSkill } from "../src/install/skill.js";

const readyService = (extra = {}) => ({
  ok: true,
  code: "OK",
  registered: true,
  enabled: true,
  active: true,
  healthy: true,
  ...extra,
});

test("a Skill restore that failed is not reported as a clean rollback", async () => {
  // `rollbackSkillBundle` reports failure only through its return value — it
  // answers `{ ok: false, code }` and never raises. The engine used to discard
  // that value, so a bundle left on disk after a failed restore was announced
  // as `rolled_back`.
  const migration = {
    status: "ready",
    report: { pending_ids: [], repair_ids: [], applied_ids: [], repaired_ids: [] },
  };
  const drive = (rollbackSkillImpl) => runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.6.0",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir: "/app/1.6.0", commit: () => {}, rollback: () => {} }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => migration,
    activateVersionImpl: async () => ({ ok: true, activeVersion: "/app/1.6.0", rollback: () => {} }),
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({
      status: "installed",
      hosts: ["agents"],
      targets: ["/host/.agents/skills/zy-mail"],
    }),
    rollbackSkillImpl,
    // Fails after the Skill is installed, which is what drives the rollback.
    completionStatusImpl: async () => { throw new Error("completion checker exploded"); },
  });

  const failed = await drive(() => ({
    ok: false,
    results: [{ ok: false, host: "agents", code: "SKILL_ROLLBACK_FAILED" }],
  }));
  assert.equal(failed.installation.status, "rollback_incomplete");
  assert.ok(failed.rollback.errors.some((error) => error.step === "skill"));
  assert.match(JSON.stringify(failed.rollback.errors), /SKILL_ROLLBACK_FAILED/u);
  // A path from the host is not echoed back into an operator-facing error.
  assert.doesNotMatch(JSON.stringify(failed.rollback.errors), /\/host\/\.agents/u);

  const succeeded = await drive(() => ({ ok: true, results: [{ ok: true, host: "agents" }] }));
  assert.equal(succeeded.installation.status, "rolled_back");
  assert.deepEqual(succeeded.rollback.errors, []);

  // One bad host among good ones is still a failure, and names the bad one.
  const partial = await drive(() => ({
    ok: false,
    results: [{ ok: true, host: "a" }, { ok: false, host: "b", code: "SKILL_ROLLBACK_TARGET_MISMATCH" }],
  }));
  assert.equal(partial.installation.status, "rollback_incomplete");
  assert.match(JSON.stringify(partial.rollback.errors), /b \(SKILL_ROLLBACK_TARGET_MISMATCH\)/u);

  // An empty result set with ok:false must not be read as "nothing to restore".
  const unreported = await drive(() => ({ ok: false, results: [] }));
  assert.equal(unreported.installation.status, "rollback_incomplete");
  assert.match(JSON.stringify(unreported.rollback.errors), /unreported host/u);
});

test("installer runs migration preflight before activation and carries its report", async () => {
  const calls = [];
  let completionMigration;
  const migration = {
    status: "ready",
    report: { pending_ids: [], repair_ids: [], applied_ids: [], repaired_ids: [] },
  };
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.6.0",
    paths: {},
    installRuntimeImpl: async () => { calls.push("runtime"); return { versionDir: "/app/1.6.0" }; },
    ensureBrowserImpl: async () => { calls.push("browser"); return { status: "ready" }; },
    writeWrapperImpl: () => calls.push("wrapper"),
    onboardStatusImpl: async () => { calls.push("onboard"); return { status: "ready" }; },
    migrationPreflightImpl: async ({ versionDir, dryRun }) => { calls.push(["migration", versionDir, dryRun]); return migration; },
    activateVersionImpl: async ({ verifyService }) => {
      calls.push("activate");
      return { ok: await verifyService() };
    },
    installServiceImpl: async () => { calls.push("service"); return readyService(); },
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    completionStatusImpl: async ({ migration: candidateMigration }) => {
      completionMigration = candidateMigration;
      return {
        overall: "ready",
        phase: "verification",
        baseline: { status: "ready" },
        mailbox: { status: "ready" },
        enhancements: [],
        next_actions: [],
      };
    },
  });

  assert.deepEqual(calls, ["runtime", "browser", ["migration", "/app/1.6.0", true], "onboard", ["migration", "/app/1.6.0", false], "wrapper", "activate", "service"]);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.migration, migration);
  assert.deepEqual(completionMigration, migration);
});

test("migration compatibility is checked before wrapper publication and early activation", async () => {
  const calls = [];
  const migration = {
    status: "ready",
    report: { pending_ids: [], repair_ids: [], applied_ids: [], repaired_ids: [] },
    state: { status: "current", unknown_ids: [], checksum_mismatch_ids: [] },
  };
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.6.0",
    paths: {},
    installRuntimeImpl: async () => { calls.push("runtime"); return { versionDir: "/app/1.6.0" }; },
    ensureBrowserImpl: async () => { calls.push("browser"); return { status: "needs_user_action", next_actions: [] }; },
    migrationPreflightImpl: async ({ dryRun }) => {
      calls.push(["migration", dryRun]);
      return migration;
    },
    writeWrapperImpl: () => calls.push("wrapper"),
    activateVersionImpl: async () => { calls.push("activate"); return { ok: true }; },
    integratePathImpl: () => { calls.push("path"); return { status: "ready" }; },
    installSkillImpl: () => { calls.push("skill"); return { status: "installed" }; },
    cleanupCliImpl: async () => { calls.push("cleanup"); return { status: "ready", removed: [], retained: [], errors: [], inspected: [], next_actions: [] }; },
  });

  assert.equal(result.status, "needs_user_action");
  assert.deepEqual(calls.slice(0, 3), ["runtime", "browser", ["migration", true]]);
  assert.ok(calls.indexOf("activate") > calls.findIndex((call) => Array.isArray(call) && call[0] === "migration"));
  assert.ok(calls.indexOf("wrapper") > calls.indexOf("activate"));
  assert.deepEqual(result.migration, migration);
});

test("migration preflight blocks activation and rolls back the staged runtime", async () => {
  let activated = false;
  let rolledBack = false;
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.6.0",
    paths: {},
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.6.0",
      rollback: () => { rolledBack = true; },
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => ({
      status: "needs_user_action",
      code: "MIGRATION_CHECKSUM_MISMATCH",
      message: "Database migration compatibility requires review",
      next_actions: [{ code: "RUN_MIGRATION_REPAIR", command: "zy-mail migrate --repair", interactive: false }],
    }),
    activateVersionImpl: async () => { activated = true; return { ok: true }; },
  });

  assert.equal(activated, false);
  assert.equal(rolledBack, true);
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "migration");
  assert.equal(result.exit_code, 10);
  assert.equal(result.error.code, "MIGRATION_CHECKSUM_MISMATCH");
  assert.equal(result.installation.status, "rolled_back");
  assert.deepEqual(result.rollback, { ok: true, errors: [], service: null });
  assert.deepEqual(result.next_actions, [{ code: "RUN_MIGRATION_REPAIR", command: "zy-mail migrate --repair", interactive: false }]);
});

test("migration exceptions expose an incomplete rollback instead of claiming the candidate was only not activated", async () => {
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.6.0",
    paths: {},
    preparePolicyImpl: async () => ({
      status: "updated",
      policy_ready: true,
      profile_ready: true,
      rollback: async () => { throw new Error("policy restore failed"); },
    }),
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.6.0",
      rollback: () => { throw new Error("runtime restore failed"); },
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => { throw new Error("MIGRATION_EXECUTION_FAILED: candidate migration failed"); },
  });

  assert.equal(result.phase, "migration");
  assert.equal(result.installation.status, "rollback_incomplete");
  assert.equal(result.rollback.ok, false);
  assert.deepEqual(result.rollback.errors.map(({ step }) => step), ["runtime", "policy"]);
});

test("installer reports ready only after service and complete operational verification", async () => {
  const calls = [];
  const completion = {
    overall: "ready",
    phase: "verification",
    baseline: { status: "ready" },
    mailbox: { status: "ready" },
    enhancements: [],
    next_actions: [],
  };
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => { calls.push("runtime"); return { versionDir: "/app/1.5.4" }; },
    ensureBrowserImpl: async () => { calls.push("browser"); return { status: "ready" }; },
    writeWrapperImpl: () => calls.push("wrapper"),
    onboardStatusImpl: async () => { calls.push("onboard"); return { status: "ready" }; },
    activateVersionImpl: async ({ verifyService }) => {
      calls.push("activate");
      return { ok: await verifyService() };
    },
    installServiceImpl: async () => { calls.push("service"); return readyService({ health_url: "http://127.0.0.1:12345/api/health" }); },
    integratePathImpl: () => { calls.push("path"); return { status: "ready" }; },
    installSkillImpl: () => { calls.push("skill"); return { status: "installed" }; },
    completionStatusImpl: async () => { calls.push("completion"); return completion; },
  });

  assert.deepEqual(calls, ["runtime", "browser", "onboard", "wrapper", "activate", "service", "path", "skill", "completion"]);
  assert.equal(result.status, "ready");
  assert.equal(result.exit_code, 0);
  assert.deepEqual(result.completion, completion);
});

test("forced runtime refresh is committed only after the new service is healthy", async () => {
  const calls = [];
  let runtimeOptions;
  const completion = {
    overall: "ready",
    phase: "verification",
    baseline: { status: "ready" },
    mailbox: { status: "ready" },
    enhancements: [],
    next_actions: [],
  };
  const result = await runInstall({
    mode: "agent",
    force: true,
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async (options) => {
      runtimeOptions = options;
      return {
        versionDir: "/app/1.5.4",
        commit: () => calls.push("commit"),
        rollback: () => calls.push("rollback"),
      };
    },
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    completionStatusImpl: async () => completion,
  });

  assert.equal(runtimeOptions.force, true);
  assert.equal(result.status, "ready");
  assert.deepEqual(calls, ["commit"]);
});

test("old CLI cleanup runs after completion verification and before runtime commit", async () => {
  const calls = [];
  const cleanup = {
    status: "ready",
    removed: ["/old/bin/zy-mail"],
    retained: [],
    errors: [],
    inspected: [],
    next_actions: [],
  };
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.7.0",
    paths: {},
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.7.0",
      commit: () => calls.push("commit"),
    }),
    ensureBrowserImpl: async () => { calls.push("browser"); return { status: "ready" }; },
    writeWrapperImpl: () => calls.push("wrapper"),
    onboardStatusImpl: async () => { calls.push("onboard"); return { status: "ready" }; },
    activateVersionImpl: async ({ verifyService }) => {
      calls.push("activate");
      return { ok: await verifyService() };
    },
    installServiceImpl: async () => { calls.push("service"); return readyService(); },
    integratePathImpl: () => { calls.push("path"); return { status: "ready" }; },
    installSkillImpl: () => { calls.push("skill"); return { status: "installed" }; },
    finalizeSkillImpl: () => { calls.push("skill-finalize"); return { ok: true }; },
    completionStatusImpl: async () => { calls.push("completion"); return {
      overall: "ready",
      phase: "verification",
      baseline: { status: "ready" },
      mailbox: { status: "ready" },
      enhancements: [],
      next_actions: [],
    }; },
    cleanupCliImpl: async () => { calls.push("cleanup"); return cleanup; },
  });

  assert.deepEqual(calls, ["browser", "onboard", "wrapper", "activate", "service", "path", "skill", "completion", "cleanup", "skill-finalize", "commit"]);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.cleanup, cleanup);
});

test("cleanup failure keeps the new install active and returns a recovery action", async () => {
  const calls = [];
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.7.0",
    paths: {},
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.7.0",
      commit: () => calls.push("commit"),
      rollback: () => calls.push("rollback"),
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    completionStatusImpl: async () => ({
      overall: "ready",
      phase: "verification",
      baseline: { status: "ready" },
      mailbox: { status: "ready" },
      enhancements: [],
      next_actions: [],
    }),
    cleanupCliImpl: async () => ({
      status: "needs_user_action",
      removed: [],
      retained: [],
      errors: [{ path: "/old/bin/zy-mail", code: "EACCES", message: "permission denied" }],
      inspected: [],
      next_actions: [{ code: "REMOVE_OLD_CLI", action: "remove old CLI", interactive: true, secret: false }],
    }),
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "cleanup");
  assert.equal(result.exit_code, 10);
  assert.equal(result.cleanup.errors[0].code, "EACCES");
  assert.deepEqual(calls, ["commit"]);
});

test("selected enhancement action preserves the healthy local service", async () => {
  const completion = {
    overall: "needs_action",
    phase: "enhancements",
    baseline: { status: "ready" },
    mailbox: { status: "ready" },
    enhancements: [{ id: "obsidian", status: "needs_action" }],
    next_actions: [{ code: "CONFIGURE_ENHANCEMENTS", command: "zy-mail onboard --enhancements", interactive: true, secret: false }],
  };
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir: "/app/1.5.4" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => readyService({ health_url: "http://127.0.0.1:12345/api/health" }),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    completionStatusImpl: async () => completion,
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "enhancements");
  assert.equal(result.service.ok, true);
  assert.equal(result.exit_code, 10);
  assert.deepEqual(result.completion, completion);
});

test("automation handoff remains visible without failing the installer", async () => {
  const completion = {
    overall: "needs_action",
    phase: "enhancements",
    baseline: { status: "ready" },
    mailbox: { status: "ready" },
    policy_ready: true,
    send_ready: true,
    enhancements: [{ id: "automation", status: "needs_action" }],
    next_actions: [{
      code: "HANDOFF_AUTOMATION_TO_AGENT",
      command: "请在本机 Agent 中说：完成 Zy-Mail 邮件巡逻和晨间日报自动化设置，并执行最终验收。",
      interactive: true,
      secret: false,
    }],
  };
  const result = await runInstall({
    mode: "human",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir: "/app/1.5.4" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    completionStatusImpl: async () => completion,
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.exit_code, 0);
  assert.deepEqual(result.completion, completion);
  assert.equal(result.next_actions[0].code, "HANDOFF_AUTOMATION_TO_AGENT");
});

// The upgrade keeps an existing recipient list, so "place the package next to the installer and
// re-run" is a no-op on that machine. The stage result has to say what actually changes it.
test("an onboard policy stage reports the explicit replacement route when a package is bundled", async () => {
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.16.0",
    paths: {},
    preparePolicyImpl: async () => ({
      status: "reused",
      policy_ready: true,
      profile_ready: false,
      policy_version: "1.0.0",
      policy_package_available: { version: "1.1.0", source: "side-by-side" },
    }),
    installRuntimeImpl: async () => ({ versionDir: "/app/1.16.0" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({
      status: "needs_user_action",
      phase: "policy",
      next_actions: [{
        code: "INSTALL_PRIVATE_POLICY_PACKAGE",
        interactive: false,
        secret: false,
        command: "zy-mail policy status",
        description: "将人工分发的私有策略包与公共安装包并列放置，再重新运行安装器",
      }],
    }),
    activateVersionImpl: async () => ({ ok: true }),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    cleanupCliImpl: async () => ({ status: "ready", next_actions: [] }),
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "policy");
  assert.equal(result.policy.profile_ready, false);
  assert.equal(result.next_actions.length, 1);
  assert.equal(result.next_actions[0].code, "INSTALL_PRIVATE_POLICY_PACKAGE");
  assert.match(result.next_actions[0].description, /收件人策略已保留.*组织邮箱配置/);
});

test("online installation stops before preparing dependencies or Chromium when the installed policy is invalid", async () => {
  const calls = [];
  const result = await runInstall({
    mode: "agent",
    onlineInstall: true,
    version: "1.19.9",
    paths: {},
    preparePolicyImpl: async () => ({
      status: "invalid", policy_ready: false, profile_ready: true,
    }),
    installRuntimeImpl: async () => {
      calls.push("runtime");
      return { versionDir: "/app/1.19.9" };
    },
    ensureBrowserImpl: async () => {
      calls.push("browser");
      return { status: "ready" };
    },
    onboardStatusImpl: async () => { throw new Error("should have stopped before onboarding"); },
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.exit_code, 10);
  assert.equal(result.phase, "policy");
  assert.equal(result.error.code, "POLICY_INVALID");
  assert.equal(result.next_actions.length, 1);
  assert.equal(result.next_actions[0].code, "REPLACE_INSTALLED_POLICY_PACKAGE");
  assert.deepEqual(calls, []);
});

test("a policy stage failure tells the operator how to repair the file it refused to touch", async () => {
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.16.0",
    paths: {},
    preparePolicyImpl: async () => {
      throw Object.assign(new Error("POLICY_INVALID: private recipient policy could not be read"), { code: "POLICY_INVALID" });
    },
    installRuntimeImpl: async () => ({ versionDir: "/app/1.16.0" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "policy");
  assert.equal(result.error.code, "POLICY_INVALID");
  assert.equal(result.next_actions.length, 1);
  assert.equal(result.next_actions[0].code, "REPLACE_INSTALLED_POLICY_PACKAGE");
  assert.equal(result.next_actions[0].command, "zy-mail policy update <zip>");
  assert.match(result.next_actions[0].description, /无法解析/);
});

test("completion checker exceptions become a redacted final verification failure", async () => {
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir: "/app/1.5.4" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    completionStatusImpl: async () => { throw new Error("token=must-not-leak"); },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.installation.status, "rolled_back");
  assert.equal(result.phase, "verification");
  assert.equal(result.exit_code, 23);
  assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
});

test("final verification failure rolls back activation, Skill, and staged runtime", async () => {
  const calls = [];
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    preparePolicyImpl: async () => ({
      status: "updated",
      policy_ready: true,
      profile_ready: true,
      rollback: async () => calls.push("policy-rollback"),
    }),
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.5.4",
      rollback: () => calls.push("runtime-rollback"),
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => {
      await verifyService();
      return { ok: true, rollback: () => calls.push("activation-rollback") };
    },
    installServiceImpl: async () => { calls.push("service-start"); return readyService(); },
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed", receipts: ["receipt"] }),
    rollbackSkillImpl: () => calls.push("skill-rollback"),
    completionStatusImpl: async () => { throw new Error("completion unavailable"); },
  });

  assert.equal(result.status, "failed");
  assert.deepEqual(calls, [
    "service-start",
    "activation-rollback",
    "skill-rollback",
    "runtime-rollback",
    "policy-rollback",
    "service-start",
  ]);
  assert.equal(result.rollback_service.ok, true);
});

test("rollback failures are reported instead of claiming the installation was restored", async () => {
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.9.0",
    paths: {},
    preparePolicyImpl: async () => ({
      status: "updated",
      policy_ready: true,
      profile_ready: true,
      rollback: async () => {},
    }),
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.9.0",
      rollback: () => {},
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => {
      await verifyService();
      return { ok: true, rollback: () => { throw new Error("activation restore failed"); } };
    },
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    rollbackSkillImpl: () => { throw new Error("Skill restore failed"); },
    completionStatusImpl: async () => { throw new Error("verification failed"); },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.installation.status, "rollback_incomplete");
  assert.equal(result.rollback.ok, false);
  assert.deepEqual(result.rollback.errors.map(({ step }) => step), ["activation", "skill"]);
});

test("runtime commit failure keeps every participant eligible for rollback", async () => {
  const calls = [];
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.9.0",
    paths: {},
    preparePolicyImpl: async () => ({
      status: "updated",
      policy_ready: true,
      profile_ready: true,
      commit: async () => calls.push("policy-commit"),
      rollback: async () => calls.push("policy-rollback"),
    }),
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.9.0",
      commit: () => { calls.push("runtime-commit"); throw new Error("old runtime cleanup failed"); },
      rollback: () => calls.push("runtime-rollback"),
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => {
      await verifyService();
      return { ok: true, rollback: () => calls.push("activation-rollback") };
    },
    installServiceImpl: async () => { calls.push("service-start"); return readyService(); },
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
    rollbackSkillImpl: () => calls.push("skill-rollback"),
    completionStatusImpl: async () => ({
      overall: "ready",
      phase: "verification",
      baseline: { status: "ready" },
      mailbox: { status: "ready" },
      enhancements: [],
      next_actions: [],
    }),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.installation.status, "rolled_back");
  assert.equal(result.rollback.ok, true);
  assert.deepEqual(calls, [
    "service-start",
    "runtime-commit",
    "activation-rollback",
    "skill-rollback",
    "runtime-rollback",
    "policy-rollback",
    "service-start",
  ]);
});

test("runtime installation failure restores a newly staged private policy", async () => {
  const calls = [];
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.8.4",
    paths: {},
    preparePolicyImpl: async () => ({
      status: "updated",
      policy_ready: true,
      profile_ready: true,
      rollback: async () => calls.push("policy-rollback"),
    }),
    installRuntimeImpl: async () => { throw new Error("runtime failed"); },
  });

  assert.equal(result.status, "failed");
  assert.deepEqual(calls, ["policy-rollback"]);
});

test("Agent install pauses at the authentication boundary", async () => {
  const calls = [];
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => { calls.push("runtime"); return { versionDir: "/app/1.5.4" }; },
    ensureBrowserImpl: async () => { calls.push("browser"); return { status: "ready" }; },
    activateVersionImpl: async () => { calls.push("activate"); return { ok: true }; },
    writeWrapperImpl: () => calls.push("wrapper"),
    integratePathImpl: () => { calls.push("path"); return { status: "ready" }; },
    installSkillImpl: () => { calls.push("skill"); return { status: "installed" }; },
    installServiceImpl: async () => { calls.push("service"); return readyService({ health_url: "http://127.0.0.1:12345/api/health" }); },
    onboardStatusImpl: () => { calls.push("onboard"); return { status: "needs_user_action", phase: "authentication", next_actions: [] }; },
  });

  assert.deepEqual(calls, ["runtime", "browser", "onboard", "activate", "wrapper", "path", "skill"]);
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.service.status, "deferred");
  assert.equal(result.exit_code, 10);
});

test("installer activates CLI and Skill but pauses before onboarding when Chromium needs a human prerequisite", async () => {
  const calls = [];
  const browser = {
    status: "needs_user_action",
    code: "PLAYWRIGHT_SYSTEM_DEPS_REQUIRED",
    message: "Chromium needs Linux system libraries",
    next_actions: [{ code: "INSTALL_PLAYWRIGHT_SYSTEM_DEPS", command: "npx playwright install-deps chromium", interactive: true }],
  };
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => { calls.push("runtime"); return { versionDir: "/app/1.5.4" }; },
    ensureBrowserImpl: async () => { calls.push("browser"); return browser; },
    writeWrapperImpl: () => calls.push("wrapper"),
    activateVersionImpl: async () => { calls.push("activate"); return { ok: true }; },
    integratePathImpl: () => { calls.push("path"); return { status: "ready" }; },
    installSkillImpl: () => { calls.push("skill"); return { status: "installed" }; },
    onboardStatusImpl: () => { calls.push("onboard"); return { status: "ready" }; },
    installServiceImpl: async () => { calls.push("service"); return readyService(); },
  });

  assert.deepEqual(calls, ["runtime", "browser", "activate", "wrapper", "path", "skill"]);
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "browser");
  assert.equal(result.browser.code, "PLAYWRIGHT_SYSTEM_DEPS_REQUIRED");
  assert.equal(result.service.status, "deferred");
  assert.deepEqual(result.next_actions, browser.next_actions);
});

test("installer reports mechanical failures without secret values", async () => {
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => { throw new Error("npm failed password=do-not-print"); },
    ensureBrowserImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async () => ({ ok: true }),
    writeWrapperImpl: () => {},
    installServiceImpl: async () => readyService(),
    onboardStatusImpl: () => ({ status: "ready" }),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.phase, "install");
  assert.equal(result.exit_code, 21);
  assert.equal(JSON.stringify(result).includes("do-not-print"), false);
});

test("installer reports an unhealthy activated service and restores the previous service", async () => {
  let wrapperWritten = false;
  let runtimeRolledBack = false;
  let serviceAttempts = 0;
  const result = await runInstall({
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({
      versionDir: "/app/1.5.4",
      rollback: () => { runtimeRolledBack = true; },
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => {
      await verifyService();
      return { ok: false, activeVersion: "/app/1.5.3" };
    },
    writeWrapperImpl: () => { wrapperWritten = true; },
    installServiceImpl: async () => {
      serviceAttempts += 1;
      return serviceAttempts === 1
        ? { ok: false, code: "SERVICE_HEALTH_FAILED", error: "connection refused" }
        : { ok: true };
    },
    onboardStatusImpl: async () => ({ status: "ready" }),
  });

  assert.equal(result.error.code, "SERVICE_HEALTH_FAILED");
  assert.equal(result.phase, "service");
  assert.equal(result.exit_code, 22);
  assert.equal(wrapperWritten, true);
  assert.equal(runtimeRolledBack, true);
  assert.equal(serviceAttempts, 2);
});

test("installer rejects an adapter that says ok without a persistent active service state", async () => {
  const result = await runInstall({
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir: "/app/1.5.4" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => ({
      ok: true,
      code: "OK",
      registered: true,
      enabled: true,
      active: false,
      healthy: true,
    }),
  });
  assert.equal(result.status, "failed");
  assert.equal(result.phase, "service");
  assert.equal(result.error.code, "SERVICE_REGISTRATION_FAILED");
});

test("missing Linux user service manager becomes an actionable service prerequisite", async () => {
  const nextActions = [{ code: "ENABLE_SYSTEMD_USER_MANAGER", command: "systemctl --user show-environment", interactive: true }];
  const result = await runInstall({
    mode: "agent",
    packagePath: "/tmp/zymail.tgz",
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir: "/app/1.5.4" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService() }),
    installServiceImpl: async () => ({
      ok: false,
      code: "SERVICE_MANAGER_REQUIRED",
      manager: "systemd",
      registered: false,
      enabled: false,
      active: false,
      healthy: false,
      next_actions: nextActions,
    }),
  });
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "service");
  assert.deepEqual(result.next_actions, nextActions);
});

test("a failed activation does not publish PATH or skill changes", async () => {
  const calls = [];
  const result = await runInstall({
    version: "1.5.4",
    paths: {},
    installRuntimeImpl: async () => ({ versionDir: "/app/1.5.4" }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    activateVersionImpl: async ({ verifyService }) => { await verifyService(); return { ok: false }; },
    installServiceImpl: async () => ({ ok: false, code: "SERVICE_HEALTH_FAILED" }),
    integratePathImpl: () => { calls.push("path"); },
    installSkillImpl: () => { calls.push("skill"); },
  });

  assert.equal(result.phase, "service");
  assert.deepEqual(calls, []);
});

test("a bundle build identity reaches the runtime installer, and its absence is not invented", async () => {
  // The engine is the only carrier between what the bundle declares and what
  // `installRuntime` records in `.runtime-identity.json`. Dropping it here is
  // silent: the install succeeds and the runtime simply has no build.
  const build = { build_id: `sha256:${"c".repeat(32)}`, source_revision: "0123456789abcdef0123456789abcdef01234567" };
  const drive = async (options) => {
    const seen = [];
    await runInstall({
      mode: "agent",
      packagePath: "/tmp/zymail.tgz",
      version: "1.6.0",
      paths: {},
      ...options,
      installRuntimeImpl: async (received) => {
        seen.push(received);
        throw new Error("stop after runtime");
      },
    });
    return seen;
  };

  const withBuild = await drive({ build });
  assert.equal(withBuild.length, 1);
  assert.equal(withBuild[0].build, build);

  const withoutBuild = await drive({});
  assert.equal(withoutBuild.length, 1);
  assert.equal("build" in withoutBuild[0], false);
});

test("installer tries online package installation first and falls back to sibling offline bundle on failure", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-engine-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const version = "1.6.0";
  const onlinePkg = join(root, `zymail-${version}.tgz`);
  const offlinePkg = join(root, `zymail-${version}-offline.tgz`);
  writeFileSync(onlinePkg, "online-tarball-bytes");
  const { archive } = createOfflineBundle({
    version,
    files: [
      { path: "node_modules/zymail/package.json", content: Buffer.from(JSON.stringify({ name: "zymail", version })), mode: 0o644 },
      { path: "node_modules/zymail/bin/zy-mail.js", content: Buffer.from(`console.log("zy-mail v${version}");\n`), mode: 0o755 },
      { path: "node_modules/zymail/skill/SKILL.md", content: Buffer.from("# Skill\n"), mode: 0o644 },
      { path: "node_modules/zymail/webui/dist/index.html", content: Buffer.from("<html></html>\n"), mode: 0o644 },
    ],
  });
  writeFileSync(offlinePkg, archive);

  const onlineHome = join(root, "online-home");
  const onlinePaths = installPaths({ home: onlineHome, platform: "linux" });
  const onlineCalls = [];
  const onlineResult = await runInstall({
    mode: "agent",
    packagePath: onlinePkg,
    offlinePackagePath: offlinePkg,
    version,
    paths: onlinePaths,
    preparePolicyImpl: async () => ({ status: "ready", policy_ready: true, profile_ready: true }),
    installRuntimeImpl: (opts) => installRuntime({ ...opts, verifyCli: async () => true }),
    installPackageImpl: async ({ stageDir }) => {
      onlineCalls.push(stageDir);
      const entry = runtimeEntry(stageDir);
      mkdirSync(join(stageDir, "node_modules", "zymail", "bin"), { recursive: true });
      writeFileSync(entry, `console.log("zy-mail v${version}");\n`);
    },
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => ({ status: "ready", report: {} }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService(), rollback() {} }),
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
  });
  assert.equal(onlineCalls.length, 1);
  assert.equal(onlineResult.status, "ready");
  assert.deepEqual(onlineResult.installation.payload, { source: "registry" });

  const fallbackHome = join(root, "fallback-home");
  const fallbackPaths = installPaths({ home: fallbackHome, platform: "linux" });
  const fallbackCalls = [];
  const fallbackOptions = {
    mode: "agent",
    packagePath: onlinePkg,
    offlinePackagePath: offlinePkg,
    version,
    paths: fallbackPaths,
    preparePolicyImpl: async () => ({ status: "ready", policy_ready: true, profile_ready: true }),
    installRuntimeImpl: (opts) => installRuntime({ ...opts, verifyCli: async () => true }),
    installPackageImpl: async ({ stageDir }) => {
      fallbackCalls.push(stageDir);
      throw new Error("RUNTIME_INSTALL_FAILED: registry unreachable");
    },
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => {},
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: async () => ({ status: "ready", report: {} }),
    activateVersionImpl: async ({ verifyService }) => ({ ok: await verifyService(), rollback() {} }),
    installServiceImpl: async () => readyService(),
    integratePathImpl: () => ({ status: "ready" }),
    installSkillImpl: () => ({ status: "installed" }),
  };
  const fallbackResult = await runInstall(fallbackOptions);
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackResult.status, "ready");
  assert.equal(fallbackResult.installation.payload.source, "local_bundle");
  assert.equal(fallbackResult.installation.payload.fallback, true);
  assert.equal(fallbackResult.installation.payload.files, 4);
  const identity = JSON.parse(readFileSync(runtimeIdentityPath(join(fallbackPaths.versionsDir, version)), "utf8"));
  assert.equal(identity.version, version);
  const reused = await runInstall(fallbackOptions);
  assert.equal(reused.status, "ready");
  assert.equal(fallbackCalls.length, 1);
  assert.deepEqual(reused.installation.payload, { source: "existing_runtime" });
});

test("a fresh pre-login rerun completes through the upgrade coordinator", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-fresh-resume-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = installPaths({ home: root, platform: "linux" });
  const calls = [];
  const result = await runInstall({
    mode: "agent",
    packagePath: join(root, "pkg.tgz"),
    releaseManifest: { schema_version: 2 },
    version: "1.20.4",
    paths,
    upgradePreflightImpl: async () => ({
      status: "ready",
      source: { version: "1.20.4", route: "fresh", runtime: { version: "1.20.4" } },
      build: { target_version: "1.20.4", build_id: `sha256:${"a".repeat(32)}` },
      recovery_job: null,
      completed_job: null,
    }),
    upgradeInstallImpl: async ({ inspection, adapters }) => {
      calls.push(`upgrade:${inspection.source.route}`);
      assert.equal(typeof adapters.prepareRuntime, "function");
      assert.equal(typeof adapters.activateRuntime, "function");
      return {
        status: "ready", phase: "completed", code: "OK", no_op: false,
        from_version: "1.20.4", to_version: "1.20.4", route: "fresh",
        service: readyService(), skill: { status: "installed" },
      };
    },
    installRuntimeImpl: async () => ({ versionDir: join(paths.versionsDir, "1.20.4"), reused: true }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    writeWrapperImpl: () => calls.push("wrapper"),
    onboardStatusImpl: async () => { calls.push("onboard"); return { status: "ready" }; },
    migrationPreflightImpl: () => assert.fail("fresh must not use the V1 migration path"),
    activateVersionImpl: () => assert.fail("fresh activation belongs to the upgrade coordinator"),
    integratePathImpl: () => { calls.push("path"); return { status: "ready" }; },
    installSkillImpl: () => ({ status: "installed" }),
  });

  assert.equal(result.status, "ready");
  assert.deepEqual(calls, ["onboard", "upgrade:fresh", "path"]);
});

test("a standalone reinstall on an empty account registers the Agent Skill before verification", async t => {
  const home = mkdtempSync(join(tmpdir(), "zymail-reinstall-skill-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sourceDir = join(home, "bundled-skill");
  const skillFile = join(home, ".agents", "skills", "zy-mail", "SKILL.md");
  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, "SKILL.md"), "# Coremail\n");
  const paths = installPaths({ home, platform: process.platform });
  const version = "1.22.3";
  const result = await runInstall({
    mode: "agent",
    packagePath: join(home, "package.tgz"),
    releaseManifest: { schema_version: 2 },
    version,
    paths,
    upgradePreflightImpl: async () => ({
      status: "ready",
      source: { version, route: "reinstall", runtime: { version } },
      build: { target_version: version, build_id: `sha256:${"a".repeat(32)}` },
    }),
    upgradeInstallImpl: async () => ({
      status: "ready", route: "reinstall", no_op: false, service: readyService(),
      skill: { status: "skipped", code: "SKILL_HOST_NOT_FOUND" },
    }),
    installRuntimeImpl: async () => ({ versionDir: join(paths.versionsDir, version), reused: true }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    onboardStatusImpl: async () => ({ status: "ready" }),
    installSkillImpl: () => installAgentSkill({ sourceDir, home, registerCanonicalWhenEmpty: true }),
    completionStatusImpl: async () => ({ overall: existsSync(skillFile) ? "ready" : "needs_action" }),
  });

  assert.equal(result.status, "ready");
  assert.equal(readFileSync(skillFile, "utf8"), "# Coremail\n");
});

test("assisted migration keeps the active version and exits with a staged handoff", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-staged-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = installPaths({ home: root, platform: "linux" });
  const source = "1.17.14";
  const target = "1.20.4";
  const calls = [];
  const handoff = { status: "pending", source_version: source, target_version: target, prompt: "Prepare migration" };
  const result = await runInstall({
    mode: "agent",
    packagePath: join(root, "pkg.tgz"),
    releaseManifest: { schema_version: 2 },
    version: target,
    paths,
    upgradePreflightImpl: async () => ({
      status: "ready",
      source: { version: source, route: "archive-and-install" },
      build: { target_version: target },
    }),
    upgradeHandoffImpl: async () => {
      calls.push("handoff");
      return {
        status: "ready", from_version: source, to_version: target, migration_handoff: handoff,
        service: readyService(), next_actions: [{ code: "HANDOFF_MIGRATION_TO_AGENT", interactive: false }],
      };
    },
    installRuntimeImpl: async () => ({
      versionDir: join(paths.versionsDir, target), commit: () => calls.push("commit"),
    }),
    ensureBrowserImpl: async () => ({ status: "ready" }),
    onboardStatusImpl: async () => ({ status: "ready" }),
    upgradeInstallImpl: () => assert.fail("no direct upgrade"),
    activateVersionImpl: () => assert.fail("no activation before migration"),
    writeWrapperImpl: () => assert.fail("no wrapper switch before migration"),
    installServiceImpl: () => assert.fail("no candidate service before migration"),
    completionStatusImpl: () => assert.fail("no readiness checks against the old version"),
  });
  assert.deepEqual(calls, ["handoff", "commit"]);
  assert.equal(result.status, "needs_user_action");
  assert.equal(result.phase, "migration_handoff");
  assert.equal(result.exit_code, 10);
  assert.equal(result.installation.status, "staged");
  assert.equal(result.installation.version, target);
  assert.equal(result.installation.active_version, source);
  assert.equal(result.completion.overall, "needs_action");
  assert.equal(result.completion.core_ready, false);
  assert.deepEqual(result.migration.migration_handoff, handoff);
  assert.equal(result.service.active, true);
});
