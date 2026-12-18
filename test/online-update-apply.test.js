import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { resolvePlatformPaths } from "../src/platform/paths.js";
import { acquireInstallLock } from "../src/install/lock.js";
import { formatOnlineInstallSummary } from "../src/install/progress.js";
import { hashSourceValue } from "../src/upgrade/hash.js";
import { applyUpdate } from "../src/update/apply.js";
import { readPublicUpdateBinding } from "../src/update/channel-binding.js";
import { bootstrapOnline } from "../src/update/bootstrap.js";
import { readManagedInstallContext } from "../src/update/install-context.js";
import { diagnoseUnknownInstallSource, readManagedInstallSource } from "../src/update/install-source.js";
import { canReplaceStaleRetainedTransaction, inspectRetainedUpdateSwitch, readRetainedUpdate, reportUpdateFailure,
  stageUpdateTransaction, withUpdateTransaction } from "../src/update/transaction.js";
import { runWebuiUpdateApply, startWebuiUpdateApply } from "../src/update/webui-apply.js";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "zy-mail-online-apply-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return resolvePlatformPaths({ home: root, zymailHome: join(root, "zymail") });
}

test("managed bootstrap distinguishes a fresh machine from an unidentified existing database", (t) => {
  const paths = workspace(t);
  assert.deepEqual(readManagedInstallSource({ paths }), { status: "fresh", identity: null });
  mkdirSync(paths.data, { recursive: true });
  writeFileSync(paths.db, "");
  assert.deepEqual(readManagedInstallSource({ paths }), { status: "unknown", identity: null });
});

test("managed bootstrap binds a historical runtime to a verified entry and rejects damaged modern identity", (t) => {
  const paths = workspace(t);
  const version = "1.17.2";
  const versionDir = join(paths.versionsDir, version);
  const pkg = join(versionDir, "node_modules", "zymail");
  const entry = join(pkg, "bin", "zy-mail.js");
  const bytes = "export {};\n";
  const entry_sha256 = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, bytes);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "zymail", version }));
  symlinkSync(versionDir, paths.currentLink, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(readManagedInstallSource({ paths }), {
    status: "installed", identity: { version, build_id: null, entry_sha256 },
  });
  const build_id = "sha256:" + "c".repeat(32);
  writeFileSync(join(versionDir, ".runtime-identity.json"), JSON.stringify({
    schema_version: 1, version, build_id, entry_sha256, package_sha256: "sha256:" + "b".repeat(64),
  }));
  assert.deepEqual(readManagedInstallSource({ paths }), {
    status: "installed", identity: { version, build_id, entry_sha256 },
  });
  writeFileSync(entry, "tampered\n");
  assert.deepEqual(readManagedInstallSource({ paths }), { status: "unknown", identity: null });
});

const candidateId = "a".repeat(64);
const source = { version: "1.5.4", build_id: `sha256:${"c".repeat(32)}`, entry_sha256: `sha256:${"e".repeat(64)}` };
const target = { version: "1.6.0", build_id: `sha256:${"b".repeat(32)}`, application_sha256: "d".repeat(64) };
const config = { enabled: true, channel: "development" };
const jobId = "up_17171717-1717-4717-8717-171717171717";
const indexSha256 = "f".repeat(64);

function prepared(stagingDir, archiveDir = mkdtempSync(join(stagingDir, "archives-"))) {
  return {
    releaseRoot: join(stagingDir, "signed-release"), packagePath: join(stagingDir, "signed-package.tgz"),
    archiveDir, indexSha256,
    index: { version: target.version, build_id: target.build_id, channel: config.channel,
      artifacts: { application: { sha256: target.application_sha256 } } },
  };
}

function updatedReceipt(job_id = jobId) {
  return {
    exitCode: 0, receipt: {
      status: "ready", phase: "verification", exit_code: 0, completion: { overall: "ready" },
      installation: { payload: { source: "registry" } }, migration: { job_id },
    },
  };
}

function writeCompletedUpgradeJob(paths, record) {
  const jobRoot = join(paths.data, "upgrade", "jobs", jobId);
  mkdirSync(jobRoot, { recursive: true });
  const input = {
    job_root: jobRoot,
    paths: { home: paths.zymailHome },
    from: { version: record.source.version, runtime: { build_id: record.source.build_id } },
    to: {
      target_version: record.target.version,
      build_id: record.target.build_id,
      package_sha256: `sha256:${record.target.application_sha256}`,
    },
  };
  const phases = [
    "quiesced", "backed_up", "prepared", "verified", "db_switched",
    "runtime_switched", "accepted", "write_intent", "completed",
  ];
  const history = phases.flatMap((phase) => [
    { kind: "begin", phase, evidence: {} },
    { kind: "complete", phase, evidence: {} },
  ]).map((event, index) => ({ ...event, sequence: index + 1 }));
  const journal = {
    schema_version: 1,
    job_id: jobId,
    job_root: jobRoot,
    input,
    input_hash: hashSourceValue(input),
    phase: "completed",
    sequence: history.length,
    intent: null,
    write_intent: true,
    history,
  };
  writeFileSync(join(jobRoot, "journal.json"), JSON.stringify({ ...journal, checksum: hashSourceValue(journal) }));
  const intent = {
    schema_version: 1,
    job_id: jobId,
    job_root: jobRoot,
    input_hash: journal.input_hash,
    to: input.to,
  };
  writeFileSync(join(jobRoot, "write-intent.json"), JSON.stringify({ ...intent, checksum: hashSourceValue(intent) }));
}

function applyFixture(t) {
  const paths = workspace(t);
  const calls = [];
  return {
    calls,
    arguments: {
      candidateId, paths, config,
      readSource: () => ({ status: "installed", identity: source }),
      readInstallation: () => ({ canCheck: true, activeIdentity: source }),
      readStatus: () => ({
        status: "available", candidate: { candidate_id: candidateId, version: target.version, release_summary: "合成更新" },
      }),
      confirm: async (request) => { calls.push(["confirm", request]); return true; },
      prepare: async ({ activeIdentity, stagingDir, retainProof }) => {
        calls.push(["prepare", activeIdentity]);
        assert.equal(retainProof, true);
        return prepared(stagingDir);
      },
      launcher: async ({ contextPath }) => {
        calls.push(["launcher", JSON.parse(readFileSync(contextPath, "utf8"))]);
        return updatedReceipt();
      },
      verify: async ({ target: checked }) => { calls.push(["verify", checked]); return { ok: true }; },
    },
  };
}

test("apply cancellation and missing terminal confirmation do not write state or fetch packages", async (t) => {
  const fixture = applyFixture(t);
  const args = fixture.arguments;
  const noConfirmation = await applyUpdate({ ...args, confirm: undefined });
  assert.equal(noConfirmation.status, "needs_user_action");
  const result = await applyUpdate({ ...args, confirm: async () => false });
  assert.equal(result.code, "UPDATE_CANCELLED");
  assert.deepEqual(fixture.calls, []);
  assert.equal(existsSync(args.paths.zymailHome), false);
});

test("the confirmed apply binds source and target before launch, then verifies live acceptance", async (t) => {
  const fixture = applyFixture(t);
  const args = fixture.arguments;
  const result = await applyUpdate(args);
  assert.equal(result.status, "ready");
  assert.deepEqual(fixture.calls.map(([call]) => call), ["confirm", "prepare", "launcher", "verify"]);
  const context = fixture.calls[2][1];
  assert.deepEqual(context, { schema_version: 1, source, target, channel: config.channel,
    index_sha256: indexSha256, resume: false, job_id: null });
  assert.deepEqual(fixture.calls[3][1], target);
  assert.equal(readRetainedUpdate(args.paths), null);
  assert.equal(result.data.install_method, "npm");
  assert.equal(result.data.job_id, jobId);
});

test("a changed source during confirmation blocks all package reads", async (t) => {
  const fixture = applyFixture(t);
  let active = source;
  const result = await applyUpdate({
    ...fixture.arguments,
    readSource: () => ({ status: "installed", identity: active }),
    readInstallation: () => ({ canCheck: true, activeIdentity: active }),
    confirm: async () => { active = { ...source, entry_sha256: `sha256:${"9".repeat(64)}` }; return true; },
  });
  assert.equal(result.code, "UPDATE_SOURCE_CHANGED");
  assert.deepEqual(fixture.calls, []);
});

test("a source switch during download discards staging before it can reach the installer", async (t) => {
  const fixture = applyFixture(t);
  const args = fixture.arguments;
  let active = source;
  let stage;
  const result = await applyUpdate({
    ...args,
    readSource: () => ({ status: "installed", identity: active }),
    readInstallation: () => ({ canCheck: true, activeIdentity: active }),
    prepare: async ({ stagingDir }) => {
      stage = stagingDir;
      active = { ...source, build_id: `sha256:${"9".repeat(32)}` };
      return prepared(stagingDir);
    },
  });
  assert.equal(result.code, "UPDATE_SOURCE_CHANGED");
  assert.equal(existsSync(stage), false);
  assert.equal(readRetainedUpdate(args.paths), null);
  assert.deepEqual(fixture.calls.map(([step]) => step), ["confirm"]);
});

test("concurrent confirms coalesce before any duplicate downloads or install", async (t) => {
  const fixture = applyFixture(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const args = fixture.arguments;
  const first = applyUpdate({
    ...args, async prepare(options) {
      started.resolve();
      await pending.promise;
      return args.prepare(options);
    },
  });
  await started.promise;
  try {
    const second = await applyUpdate(args);
    assert.equal(second.code, "UPDATE_IN_PROGRESS");
  } finally {
    pending.resolve();
    assert.equal((await first).status, "ready");
  }
  assert.equal(fixture.calls.filter(([step]) => step === "prepare").length, 1);
});

test("recovery uses the original signed identity and rejects a mismatched install job", async (t) => {
  const fixture = applyFixture(t);
  const args = fixture.arguments;
  const blocked = await applyUpdate({
    ...args, launcher: async () => ({
      exitCode: 23, receipt: { status: "failed", phase: "upgrade_inspection",
        migration: { job_id: jobId }, error: { code: "UPGRADE_RECOVERY_REQUIRED", message: "/secret/path" } },
    }),
  });
  assert.equal(blocked.data.phase, "recovery_required");
  assert.equal(blocked.data.job_id, jobId);
  assert.ok(!JSON.stringify(blocked).includes("/secret/path"));
  const state = readRetainedUpdate(args.paths);
  assert.equal(state.index_sha256, indexSha256);
  const foreign = "up_28282828-2828-4828-8828-282828282828";
  const resume = {
    ...args,
    readSource: () => assert.fail("a switched runtime is not the original source"),
    prepare: () => assert.fail("do not resolve a moved tag during recovery"),
    restore: async ({ target: retainedTarget, indexSha256: digest, stagingDir, archiveDir }) => {
      assert.deepEqual(retainedTarget, target);
      assert.equal(digest, indexSha256);
      return prepared(stagingDir, archiveDir);
    },
  };
  const wrongJob = await applyUpdate({ ...resume, launcher: async () => updatedReceipt(foreign) });
  assert.equal(wrongJob.code, "UPDATE_JOB_CONFLICT");
  assert.equal(readRetainedUpdate(args.paths).job_id, jobId);
  const repaired = await applyUpdate(resume);
  assert.equal(repaired.status, "ready");
  assert.equal(repaired.data.job_id, jobId);
  assert.equal(fixture.calls.findLast(([step]) => step === "launcher")[1].resume, true);
});

test("old or mismatched service health leaves the candidate recorded and never returns ready", async (t) => {
  const fixture = applyFixture(t);
  const args = fixture.arguments;
  const result = await applyUpdate({ ...args, verify: async () => ({ ok: false, code: "UPDATE_INSTALL_HEALTH_MISMATCH" }) });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "UPDATE_INSTALL_HEALTH_MISMATCH");
  assert.equal(readRetainedUpdate(args.paths).state, "verification");
});

test("a completed verification is retired once a newer runtime starts the next update", async (t) => {
  const fixture = applyFixture(t);
  const args = fixture.arguments;
  const failed = await applyUpdate({ ...args, verify: async () => ({ ok: false, code: "UPDATE_INSTALL_WEBUI_MISMATCH" }) });
  assert.equal(failed.code, "UPDATE_INSTALL_WEBUI_MISMATCH");
  const retained = readRetainedUpdate(args.paths);
  assert.equal(retained.state, "verification");
  writeCompletedUpgradeJob(args.paths, retained);
  assert.equal(inspectRetainedUpdateSwitch(args.paths, retained).phase, "completed");

  const newerSource = { ...source, version: "1.6.1", build_id: `sha256:${"7".repeat(32)}` };
  const nextCandidateId = "1".repeat(64);
  const nextTarget = { version: "1.6.2", build_id: `sha256:${"e".repeat(32)}`, application_sha256: "2".repeat(64) };
  const upgraded = await applyUpdate({
    candidateId: nextCandidateId,
    paths: args.paths,
    config,
    readSource: () => ({ status: "installed", identity: newerSource }),
    readInstallation: () => ({ canCheck: true, activeIdentity: newerSource }),
    readStatus: () => ({
      status: "available",
      candidate: { candidate_id: nextCandidateId, version: nextTarget.version, release_summary: "后续升级" },
    }),
    confirm: async () => true,
    prepare: async ({ stagingDir }) => {
      const archiveDir = mkdtempSync(join(stagingDir, "archives-"));
      return {
        releaseRoot: join(stagingDir, "signed-release"),
        packagePath: join(stagingDir, "signed-package.tgz"),
        archiveDir,
        indexSha256,
        index: {
          version: nextTarget.version,
          build_id: nextTarget.build_id,
          channel: config.channel,
          artifacts: { application: { sha256: nextTarget.application_sha256 } },
        },
      };
    },
    launcher: async () => updatedReceipt(),
    verify: async () => ({ ok: true }),
  });

  assert.equal(upgraded.status, "ready");
  assert.equal(upgraded.data.target_version, nextTarget.version);
  assert.equal(readRetainedUpdate(args.paths), null);
  assert.equal(existsSync(join(args.paths.data, "online-update", retained.staging_name)), false);
});

test("managed first install retains an onboarding handoff and resumes the original release", async (t) => {
  const paths = workspace(t);
  const first = await bootstrapOnline({
    paths, config, prepare: async ({ stagingDir, source }) => {
      assert.equal(source, null);
      return prepared(stagingDir);
    },
    launcher: async () => ({ exitCode: 10, receipt: {
      status: "needs_user_action", phase: "configuration",
      installation: { payload: { source: "local_bundle" } },
      next_actions: [{ code: "CONFIG_REQUIRED", interactive: true, command: "/private/path" }],
    } }),
  });
  assert.equal(first.status, "needs_user_action");
  assert.equal(first.data.install_method, "offline");
  assert.equal(first.data.next_actions[0].command, "zy-mail onboard");
  assert.equal(readRetainedUpdate(paths).state, "handoff");
  const after = await bootstrapOnline({
    paths, config, prepare: () => assert.fail("do not replace the release during onboarding"),
    restore: async ({ archiveDir, stagingDir }) => prepared(stagingDir, archiveDir),
    launcher: async ({ contextPath }) => {
      const context = JSON.parse(readFileSync(contextPath, "utf8"));
      assert.equal(context.source, null);
      assert.equal(context.resume, true);
      return { exitCode: 10, receipt: { status: "needs_user_action", phase: "configuration",
        installation: { payload: { source: "existing_runtime" } } } };
    },
  });
  assert.equal(after.status, "needs_user_action");
  assert.equal(after.data.install_method, "offline");
  const progress = [];
  const complete = await bootstrapOnline({
    paths, config, onProgress: event => progress.push(event),
    prepare: () => assert.fail("do not replace the release before completion"),
    restore: async ({ archiveDir, stagingDir }) => prepared(stagingDir, archiveDir),
    launcher: async () => updatedReceipt(),
    verify: async () => ({ ok: true }),
  });
  assert.equal(complete.status, "ready");
  assert.deepEqual(progress.filter(({ resume }) => resume).map(({ stage }) => stage), ["restore", "install"]);
  assert.equal(readRetainedUpdate(paths), null);
});

test("a standalone first install keeps its verified installer mode over an onboarding handoff", async (t) => {
  const paths = workspace(t);
  const first = await bootstrapOnline({ paths, config, standalone: true,
    prepare: async ({ stagingDir, source }) => {
      assert.equal(source, null);
      return prepared(stagingDir);
    },
    launcher: async ({ standalone }) => {
      assert.equal(standalone, true);
      return { exitCode: 10, receipt: { status: "needs_user_action", phase: "configuration" } };
    },
  });
  assert.equal(first.status, "needs_user_action");
  assert.equal(readRetainedUpdate(paths).standalone, true);
  const resumed = await bootstrapOnline({ paths, config,
    prepare: () => assert.fail("reuse the original signed release"),
    restore: async ({ archiveDir, stagingDir }) => prepared(stagingDir, archiveDir),
    launcher: async ({ standalone }) => {
      assert.equal(standalone, true);
      return updatedReceipt();
    },
    verify: async () => ({ ok: true }),
  });
  assert.equal(resumed.status, "ready");
  assert.equal(readRetainedUpdate(paths), null);
});

test("a legacy policy handoff gives one actionable Windows instruction and resumes the original release", async (t) => {
  const paths = workspace(t);
  const first = await bootstrapOnline({
    paths, config, standalone: true,
    prepare: async ({ stagingDir }) => prepared(stagingDir),
    launcher: async () => ({ exitCode: 10, receipt: {
      status: "needs_user_action", phase: "policy",
      next_actions: [
        { code: "INSTALL_PRIVATE_POLICY_PACKAGE", description: "private path and package details" },
        { code: "INSTALL_PRIVATE_POLICY_PACKAGE", command: "an untrusted command" },
        { code: "INSTALL_PRIVATE_POLICY_PACKAGE", command: "zy-mail policy install <zip>" },
      ],
    } }),
  });
  assert.equal(first.status, "needs_user_action");
  assert.equal(first.data.phase, "policy");
  assert.deepEqual(first.data.next_actions, [{ code: "INSTALL_PRIVATE_POLICY_PACKAGE", interactive: false, command: "zy-mail policy install <zip>" }]);
  assert.match(first.message, /分发方.*策略 ZIP.*zy-mail policy install/u);
  const summary = formatOnlineInstallSummary(first, { platform: "win32", color: false });
  assert.match(summary, /分发方.*策略 ZIP.*zy-mail policy install/u);
  assert.match(summary, /部署完成后.*原安装脚本/u);
  assert.match(summary, /\.\\Zy-Mail-install\.ps1/u);
  assert.doesNotMatch(summary, /INSTALL_PRIVATE_POLICY_PACKAGE|邮箱登录|private path|untrusted command/u);

  const resumed = await bootstrapOnline({
    paths, config, standalone: true,
    prepare: () => assert.fail("reuse the original signed release after deployment"),
    restore: async ({ archiveDir, stagingDir }) => prepared(stagingDir, archiveDir),
    launcher: async () => updatedReceipt(),
    verify: async () => ({ ok: true }),
  });
  assert.equal(resumed.status, "ready");
  assert.equal(readRetainedUpdate(paths), null);
});

test("a standalone launcher leaves an existing legacy installation to its managed upgrade path", async (t) => {
  const paths = workspace(t);
  const result = await bootstrapOnline({ paths, config, standalone: true,
    readSource: () => ({ status: "installed", identity: source }),
    prepare: () => assert.fail("do not stage a first install over an existing runtime"),
  });
  assert.equal(result.code, "UPDATE_DEVICE_POLICY_REQUIRED");
  assert.equal(readRetainedUpdate(paths), null);
});

test("a rolled-back first install can take a newer release while the database is still absent", async (t) => {
  const paths = workspace(t);
  const rejected = { exitCode: 1, receipt: {
    status: "failed", phase: "migration", error: { code: "UPGRADE_SOURCE_IDENTITY_REQUIRED" },
    migration: { job_id: jobId, phase: "restored", rollback_allowed: true }, rollback: { ok: false },
  } };
  const first = await bootstrapOnline({ paths, config,
    prepare: async ({ stagingDir }) => prepared(stagingDir), launcher: async () => rejected,
  });
  assert.equal(first.code, "UPGRADE_SOURCE_IDENTITY_REQUIRED");
  const old = readRetainedUpdate(paths);
  assert.equal(old.job_id, jobId);

  const job = join(paths.data, "upgrade", "jobs", jobId);
  mkdirSync(job, { recursive: true });
  const input = { from: { route: "fresh" }, to: { target_version: target.version,
    build_id: target.build_id, package_sha256: `sha256:${target.application_sha256}` } };
  const journal = { job_id: jobId, input, input_hash: hashSourceValue(input), phase: "quiesced",
    intent: { phase: "backed_up" }, write_intent: false };
  const checksum = hashSourceValue(journal);
  writeFileSync(join(job, "journal.json"), JSON.stringify({ ...journal, checksum }));
  const abort = { schema_version: 1, job_id: jobId, phase: "restored", input_hash: journal.input_hash,
    journal_checksum: checksum, original_assets: { database_file: { exists: false } } };

  const readSource = () => ({ status: "installed", identity: {
    version: target.version, build_id: target.build_id, entry_sha256: source.entry_sha256,
  } });
  const restore = async ({ archiveDir, stagingDir }) => prepared(stagingDir, archiveDir);
  const prepare = async ({ stagingDir, source }) => {
    assert.deepEqual(source, readSource().identity);
    const release = prepared(stagingDir);
    return { ...release, indexSha256: "1".repeat(64), index: { ...release.index, version: "1.6.1" } };
  };
  const retry = { paths, config, readSource, restore, prepare, verify: async () => ({ ok: true }) };
  const launchOld = async ({ contextPath }) => {
    const context = JSON.parse(readFileSync(contextPath, "utf8"));
    assert.equal(context.target.version, target.version);
    assert.equal(context.resume, true);
    return rejected;
  };
  assert.equal((await bootstrapOnline({ ...retry, launcher: launchOld })).data.target_version, target.version);
  writeFileSync(join(job, "aborted.json"), JSON.stringify({ ...abort, record_hash: hashSourceValue(abort) }));
  writeFileSync(`${paths.db}-wal`, "synthetic sidecar");
  assert.equal((await bootstrapOnline({ ...retry, launcher: launchOld })).data.target_version, target.version);
  assert.equal(readRetainedUpdate(paths).staging_name, old.staging_name);
  rmSync(`${paths.db}-wal`);

  const fixed = await bootstrapOnline({ ...retry, launcher: async ({ contextPath }) => {
    const context = JSON.parse(readFileSync(contextPath, "utf8"));
    assert.equal(context.target.version, "1.6.1");
    assert.equal(context.resume, false);
    assert.equal(context.job_id, null);
    assert.deepEqual(context.source, readSource().identity);
    return updatedReceipt();
  } });
  assert.equal(fixed.status, "ready");
  assert.equal(fixed.data.target_version, "1.6.1");
  assert.equal(existsSync(join(paths.data, "online-update", old.staging_name)), true);
});

test("archive bootstrap retains the intent and reports migration pending only after verified installation", async (t) => {
  const paths = workspace(t);
  const oldSource = { ...source, version: "1.4.9" };
  const readSource = () => ({ status: "installed", identity: oldSource });
  const backupPath = join(paths.zymailHome, "backup", "mail.db");
  const migrationHandoff = { status: "pending", source_version: oldSource.version,
    target_version: target.version, backup_path: backupPath, handoff_path: join(paths.zymailHome, "handoff.json"), prompt: `Use verified backup ${backupPath}` };
  const first = await bootstrapOnline({
    paths, config, readSource, verify: async () => ({ ok: true }),
    prepare: async ({ stagingDir }) => ({ ...prepared(stagingDir), archiveOldData: true }),
    launcher: async ({ contextPath }) => {
      const context = JSON.parse(readFileSync(contextPath, "utf8"));
      assert.equal(context.archive_old_data, true);
      assert.deepEqual(context.source, oldSource);
      return updatedReceipt();
    },
  });
  assert.equal(first.status, "failed", "ready without a verified backup handoff is invalid");
  assert.equal(readRetainedUpdate(paths).archive_old_data, true);

  const complete = await bootstrapOnline({
    paths, config, readSource, verify: async ({ installerExitCode }) => {
      assert.equal(installerExitCode, 10);
      return { ok: true };
    },
    restore: async ({ archiveDir, stagingDir }) => {
      const release = prepared(stagingDir, archiveDir);
      return { ...release, index: { ...release.index, minimum_source_version: "1.5.0" } };
    },
    launcher: async () => {
      const result = updatedReceipt();
      result.exitCode = 10;
      Object.assign(result.receipt, {
        status: "needs_user_action", phase: "migration_handoff", exit_code: 10,
        completion: { overall: "needs_action" },
      });
      result.receipt.installation.status = "staged";
      result.receipt.migration.migration_handoff = migrationHandoff;
      return result;
    },
  });
  assert.equal(complete.status, "needs_user_action");
  assert.equal(complete.exitCode, 10);
  assert.equal(complete.code, "UPDATE_MIGRATION_HANDOFF");
  assert.equal(complete.data.phase, "migration_handoff");
  assert.equal(complete.data.completion, "needs_action");
  assert.equal(complete.data.next_actions[0].code, "HANDOFF_MIGRATION_TO_AGENT");
  assert.equal(complete.data.install_method, "npm");
  assert.deepEqual(complete.data.migration_handoff, migrationHandoff);
  assert.equal(readRetainedUpdate(paths), null);
});

test("stale bootstrap handoff matching active installation is cleared on subsequent applyUpdate", async (t) => {
  const paths = workspace(t);
  const boot = await bootstrapOnline({
    paths,
    config,
    readSource: () => ({ status: "fresh", identity: null }),
    prepare: async ({ stagingDir }) => prepared(stagingDir),
    launcher: async () => ({
      exitCode: 10,
      receipt: {
        schema_version: 1,
        status: "needs_user_action",
        phase: "browser",
        browser: {
          status: "needs_user_action",
          code: "PLAYWRIGHT_BROWSER_LAUNCH_FAILED",
        },
        next_actions: [{ code: "RETRY_PLAYWRIGHT_PROBE", interactive: false }],
        exit_code: 10,
      },
    }),
    verify: async () => ({ ok: true }),
  });
  assert.equal(boot.status, "needs_user_action");
  assert.equal(boot.code, "PLAYWRIGHT_BROWSER_LAUNCH_FAILED");
  assert.equal(boot.data.error_code, "PLAYWRIGHT_BROWSER_LAUNCH_FAILED");
  assert.match(boot.message, /浏览器组件自检未完成/);
  const retained = readRetainedUpdate(paths);
  assert.equal(retained.operation, "bootstrap");

  const nextCandidateId = "1".repeat(64);
  const nextTarget = { version: "1.6.1", build_id: `sha256:${"e".repeat(32)}`, application_sha256: "2".repeat(64) };
  const activeIdentity = { version: target.version, build_id: target.build_id, entry_sha256: source.entry_sha256 };
  const upgraded = await applyUpdate({
    candidateId: nextCandidateId,
    paths,
    config,
    readSource: () => ({ status: "installed", identity: activeIdentity }),
    readInstallation: () => ({ canCheck: true, activeIdentity }),
    readStatus: () => ({
      status: "available",
      candidate: { candidate_id: nextCandidateId, version: nextTarget.version, release_summary: "后续升级" },
    }),
    confirm: async () => true,
    prepare: async ({ stagingDir }) => {
      const archiveDir = mkdtempSync(join(stagingDir, "archives-"));
      return {
        releaseRoot: join(stagingDir, "signed-release"),
        packagePath: join(stagingDir, "signed-package.tgz"),
        archiveDir,
        indexSha256,
        index: {
          version: nextTarget.version,
          build_id: nextTarget.build_id,
          channel: config.channel,
          artifacts: { application: { sha256: nextTarget.application_sha256 } },
        },
      };
    },
    launcher: async () => updatedReceipt(),
    verify: async () => ({ ok: true }),
  });
  assert.equal(upgraded.status, "ready");
  assert.equal(upgraded.data.target_version, "1.6.1");
  assert.equal(readRetainedUpdate(paths), null);
  assert.equal(existsSync(join(paths.data, "online-update", retained.staging_name)), false);
});

test("stale transaction replacement covers handoffs, changed targets, and superseded installs", () => {
  const retained = {
    operation: "apply", state: "handoff", job_id: null, channel: config.channel,
    candidate_id: candidateId, target: { version: target.version, build_id: target.build_id },
  };
  const newerCandidate = "1".repeat(64);
  assert.equal(canReplaceStaleRetainedTransaction({ retained, source, candidateId: newerCandidate, channel: config.channel }), true);
  assert.equal(canReplaceStaleRetainedTransaction({ retained, source, candidateId, channel: config.channel }), false);
  assert.equal(canReplaceStaleRetainedTransaction({ retained, source, candidateId, channel: "production" }), true);
  assert.equal(canReplaceStaleRetainedTransaction({
    retained: { ...retained, job_id: "up_123" }, source, candidateId: newerCandidate, channel: config.channel,
  }), false);
  assert.equal(canReplaceStaleRetainedTransaction({
    retained: { ...retained, state: "recovery_required" }, source, candidateId: newerCandidate, channel: config.channel,
  }), false);
  const prepared = { ...retained, state: "prepared" };
  assert.equal(canReplaceStaleRetainedTransaction({
    retained: prepared, source: { ...source, version: "1.6.2" }, candidateId, channel: config.channel,
  }), true);
  assert.equal(canReplaceStaleRetainedTransaction({ retained: prepared, source, candidateId, channel: config.channel }), false);
});

test("the online launcher continues the exact apply handoff left by the WebUI", async (t) => {
  const paths = workspace(t);
  const sourceIdentity = { ...source, entry_sha256: source.entry_sha256 };
  const handedOff = await applyUpdate({
    candidateId,
    paths,
    config,
    readSource: () => ({ status: "installed", identity: sourceIdentity }),
    readInstallation: () => ({ canCheck: true, activeIdentity: sourceIdentity }),
    readStatus: () => ({ status: "available", candidate: { candidate_id: candidateId, version: target.version } }),
    confirm: async () => true,
    prepare: async ({ stagingDir }) => prepared(stagingDir),
    launcher: async () => ({
      exitCode: 10,
      receipt: {
        schema_version: 1,
        status: "needs_user_action",
        phase: "browser",
        browser: { status: "needs_user_action", code: "PLAYWRIGHT_BROWSER_LAUNCH_FAILED" },
        next_actions: [{ code: "RETRY_PLAYWRIGHT_PROBE", interactive: false }],
        exit_code: 10,
      },
    }),
    verify: async () => ({ ok: true }),
  });
  assert.equal(handedOff.status, "needs_user_action");
  assert.equal(readRetainedUpdate(paths).operation, "apply");
  assert.equal(readRetainedUpdate(paths).state, "handoff");

  const boot = await bootstrapOnline({
    paths,
    config,
    readSource: () => ({ status: "installed", identity: sourceIdentity }),
    prepare: async () => assert.fail("must continue the approved candidate"),
    restore: async ({ stagingDir, archiveDir }) => prepared(stagingDir, archiveDir),
    launcher: async ({ contextPath }) => {
      const context = JSON.parse(readFileSync(contextPath, "utf8"));
      assert.equal(context.resume, true);
      assert.equal(context.index_sha256, indexSha256);
      assert.deepEqual(context.target, target);
      return updatedReceipt();
    },
    verify: async () => ({ ok: true }),
  });
  assert.equal(boot.status, "ready");
  assert.equal(boot.data.target_version, target.version);
  assert.equal(readRetainedUpdate(paths), null);
});

test("diagnoseUnknownInstallSource detects legacy npm package without suggesting nonexistent doctor", (t) => {
  const paths = workspace(t);
  mkdirSync(dirname(paths.wrapperPath), { recursive: true });
  writeFileSync(paths.wrapperPath, '@echo off\nnode "%~dp0\\node_modules\\legacy-mail-cli\\bin\\zy-mail.js" %*\n');
  const diagnosis = diagnoseUnknownInstallSource({ paths });
  assert.ok(diagnosis.hints.includes("legacy_npm_package"));
  assert.equal(diagnosis.legacyPackage, "legacy-mail-cli");
  const failure = reportUpdateFailure(Object.assign(new Error("unknown"), {
    code: "UPDATE_SOURCE_UNKNOWN",
    sourceHints: diagnosis.hints,
    legacyPackage: diagnosis.legacyPackage,
  }));
  assert.equal(failure.code, "UPDATE_SOURCE_UNKNOWN");
  assert.match(failure.message, /npm uninstall -g legacy-mail-cli/);
  assert.doesNotMatch(failure.message, /zy-mail doctor/);
});

test("diagnoseUnknownInstallSource recognizes a Windows scoped npm package", (t) => {
  const paths = workspace(t);
  mkdirSync(dirname(paths.wrapperPath), { recursive: true });
  writeFileSync(paths.wrapperPath, '@echo off\nnode "%~dp0\\node_modules\\@org\\mail-cli\\bin\\zy-mail.js" %*\n');
  const diagnosis = diagnoseUnknownInstallSource({ paths });
  assert.ok(diagnosis.hints.includes("legacy_npm_package"));
  assert.equal(diagnosis.legacyPackage, "@org/mail-cli");
});

test("diagnoseUnknownInstallSource follows a POSIX symlink without exposing its target path", {
  skip: process.platform === "win32",
}, (t) => {
  const paths = workspace(t);
  mkdirSync(dirname(paths.wrapperPath), { recursive: true });
  symlinkSync("/usr/local/lib/node_modules/@acme/mail-helper/bin/zy-mail.js", paths.wrapperPath);
  const diagnosis = diagnoseUnknownInstallSource({ paths });
  assert.ok(diagnosis.hints.includes("legacy_npm_package"));
  assert.equal(diagnosis.legacyPackage, "@acme/mail-helper");
  assert.equal(JSON.stringify(diagnosis).includes("/usr/local"), false);
});

test("recovery_required retry preserves the original root-cause error code in last-receipt.json", async (t) => {
  const fixture = applyFixture(t);
  const args = fixture.arguments;
  const first = await applyUpdate({
    ...args,
    launcher: async () => ({
      exitCode: 23,
      receipt: {
        status: "failed",
        phase: "recovery_required",
        migration: { job_id: jobId },
        error: { code: "UPGRADE_SERVICE_UNAVAILABLE", message: "service health check timed out" },
      },
    }),
  });
  assert.equal(first.status, "failed");
  assert.equal(first.code, "UPGRADE_SERVICE_UNAVAILABLE");
  assert.equal(first.data.phase, "recovery_required");
  assert.equal(readRetainedUpdate(args.paths).state, "recovery_required");

  const receiptPath = join(args.paths.data, "online-update", "last-receipt.json");
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).error_code, "UPGRADE_SERVICE_UNAVAILABLE");

  const repeated = await applyUpdate({
    ...args,
    readSource: () => assert.fail("recovery retry must not re-inspect source"),
    prepare: () => assert.fail("recovery retry must use retained staging archive"),
    restore: async ({ stagingDir, archiveDir }) => prepared(stagingDir, archiveDir),
    launcher: async () => ({
      exitCode: 23,
      receipt: {
        status: "failed",
        phase: "upgrade_inspection",
        error: { code: "UPGRADE_RECOVERY_REQUIRED", message: "write_intent already recorded" },
      },
    }),
  });
  assert.equal(repeated.status, "failed");
  assert.equal(repeated.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(repeated.data.phase, "recovery_required");
  assert.equal(repeated.data.job_id, jobId);
  const savedReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(savedReceipt.phase, "recovery_required");
  assert.equal(savedReceipt.error_code, "UPGRADE_SERVICE_UNAVAILABLE");

  const postPreflightFailure = await applyUpdate({
    ...args,
    readSource: () => assert.fail("recovery retry must not re-inspect source"),
    prepare: () => assert.fail("recovery retry must use retained staging archive"),
    restore: async ({ stagingDir, archiveDir }) => prepared(stagingDir, archiveDir),
    launcher: async () => ({
      exitCode: 23,
      receipt: {
        status: "failed",
        phase: "recovery_required",
        migration: { job_id: jobId },
        error: { code: "UPGRADE_RECOVERY_REQUIRED", message: "maintenance gate digest mismatch" },
      },
    }),
  });
  assert.equal(postPreflightFailure.status, "failed");
  assert.equal(postPreflightFailure.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).error_code, "UPGRADE_RECOVERY_REQUIRED");

  const repaired = await applyUpdate({
    ...args,
    readSource: () => assert.fail("recovery apply must not re-inspect source"),
    prepare: () => assert.fail("recovery apply must not re-prepare"),
    restore: async ({ stagingDir, archiveDir }) => prepared(stagingDir, archiveDir),
    launcher: async () => updatedReceipt(jobId),
  });
  assert.equal(repaired.status, "ready");
  assert.equal(readRetainedUpdate(args.paths), null);
});

test("bootstrapOnline preserves root-cause error code across recovery_required retries and ignores job_id=null crashes", async (t) => {
  const paths = workspace(t);
  const first = await bootstrapOnline({
    paths,
    config,
    prepare: async ({ stagingDir }) => prepared(stagingDir),
    launcher: async () => ({
      exitCode: 23,
      receipt: {
        status: "failed",
        phase: "recovery_required",
        migration: { job_id: jobId },
        error: { code: "UPGRADE_SERVICE_UNAVAILABLE", message: "service health timed out" },
      },
    }),
  });
  assert.equal(first.status, "failed");
  assert.equal(first.code, "UPGRADE_SERVICE_UNAVAILABLE");
  assert.equal(readRetainedUpdate(paths).job_id, jobId);

  const repeated = await bootstrapOnline({
    paths,
    config,
    prepare: () => assert.fail("bootstrap recovery retry must reuse retained archive"),
    restore: async ({ archiveDir, stagingDir }) => prepared(stagingDir, archiveDir),
    launcher: async () => ({
      exitCode: 23,
      receipt: {
        status: "failed",
        phase: "upgrade_inspection",
        error: { code: "UPGRADE_RECOVERY_REQUIRED", message: "write_intent already recorded" },
      },
    }),
  });
  assert.equal(repeated.status, "failed");
  assert.equal(repeated.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(
    JSON.parse(readFileSync(join(paths.data, "online-update", "last-receipt.json"), "utf8")).error_code,
    "UPGRADE_SERVICE_UNAVAILABLE",
  );

  const negativePaths = workspace(t);
  const crashed = await bootstrapOnline({
    paths: negativePaths,
    config,
    prepare: async ({ stagingDir }) => prepared(stagingDir),
    launcher: async () => { throw new Error("synthetic crash before receipt"); },
  });
  assert.equal(crashed.status, "failed");
  assert.equal(crashed.code, "UPDATE_INSTALLER_INTERRUPTED");
  assert.equal(readRetainedUpdate(negativePaths).job_id, null);

  const retried = await bootstrapOnline({
    paths: negativePaths,
    config,
    prepare: () => assert.fail("negative retry must reuse retained archive"),
    restore: async ({ archiveDir, stagingDir }) => prepared(stagingDir, archiveDir),
    launcher: async () => ({
      exitCode: 23,
      receipt: {
        status: "failed",
        phase: "upgrade_inspection",
        error: { code: "UPGRADE_RECOVERY_REQUIRED", message: "persisted recovery gate" },
      },
    }),
  });
  assert.equal(retried.status, "failed");
  assert.equal(retried.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(
    JSON.parse(readFileSync(join(negativePaths.data, "online-update", "last-receipt.json"), "utf8")).error_code,
    "UPGRADE_RECOVERY_REQUIRED",
  );
});

test("pre-cutover policy changes retire the confirmed candidate without launching it", async (t) => {
  const { arguments: args } = applyFixture(t);
  const initial = { ...config, registryUrl: "https://origin.example/", indexTag: "dev", trustedKeys: { fixture: "fixture-key" } };
  let effective = initial;
  const result = await applyUpdate({
    ...args, config: initial, reloadConfig: () => effective,
    prepare: async ({ stagingDir }) => {
      effective = { ...initial, trustedKeys: { fixture: "rotated-key" } };
      return prepared(stagingDir);
    },
    launcher: assert.fail,
  });
  assert.equal(result.code, "UPDATE_POLICY_CHANGED");
  assert.equal(result.data.candidate_id, candidateId);
  assert.equal(readRetainedUpdate(args.paths), null);
});

test("a protected policy can disable updates or change channel after a candidate is pinned", async (t) => {
  const original = { ...config, registryUrl: "https://origin.example/", indexTag: "dev", trustedKeys: { fixture: "fixture-key" } };
  const disabled = { enabled: false, channel: null };
  for (const [selected, localOnly] of [
    [disabled, false],
    [{ ...original, channel: "production", indexTag: "stable" }, false],
    [disabled, true],
  ]) {
    const paths = workspace(t);
    const staged = await withUpdateTransaction(paths, ({ directory }) => stageUpdateTransaction({
      directory, source, operation: "bootstrap", config: original, prepare: async stagingDir => prepared(stagingDir),
    }));
    const result = await bootstrapOnline({
      paths, config: localOnly ? null : selected, requestedConfig: selected, managedPolicy: true, localOnly,
      ...(localOnly && { reloadConfig: ({ retireDisabled }) => {
        assert.equal(retireDisabled, true);
        return selected;
      } }),
      readSource: () => ({ status: "installed", identity: source }),
      prepare: assert.fail, restore: assert.fail, launcher: assert.fail,
    });
    assert.equal(result.code, localOnly ? "UPDATE_NOT_CONFIGURED" : "UPDATE_POLICY_CHANGED");
    assert.equal(readRetainedUpdate(paths), null);
    assert.equal(existsSync(staged.stagingDir), false);
  }
});

test("a changed policy cannot retire a candidate while the installer lock is held", async (t) => {
  const paths = workspace(t);
  const original = { ...config, registryUrl: "https://origin.example/", indexTag: "dev", trustedKeys: { fixture: "fixture-key" } };
  const staged = await withUpdateTransaction(paths, ({ directory }) => stageUpdateTransaction({
    directory, source, operation: "bootstrap", config: original, prepare: async stagingDir => prepared(stagingDir),
  }));
  const lock = acquireInstallLock({ lockPath: paths.installLockPath });
  assert.ok(lock.acquired);
  t.after(lock.release);
  const result = await bootstrapOnline({
    paths, config: { enabled: false }, managedPolicy: true, readSource: () => ({ status: "installed", identity: source }),
    prepare: assert.fail, restore: assert.fail, launcher: assert.fail,
  });
  assert.equal(result.code, "UPDATE_IN_PROGRESS");
  assert.equal(readRetainedUpdate(paths).candidate_id, staged.record.candidate_id);
  assert.equal(existsSync(staged.stagingDir), true);
});

test("Workbench and CLI can approve a new candidate after changing the protected channel", async (t) => {
  const { arguments: args } = applyFixture(t);
  const original = { ...config, registryUrl: "https://origin.example/", indexTag: "dev", trustedKeys: { fixture: "fixture-key" } };
  const next = { ...original, channel: "production", indexTag: "stable" };
  const oldCandidate = "1".repeat(64);
  await withUpdateTransaction(args.paths, ({ directory }) => stageUpdateTransaction({
    directory, source, operation: "apply", candidateId: oldCandidate, config: original,
    prepare: async stagingDir => prepared(stagingDir),
  }));
  let launched = false;
  const approved = startWebuiUpdateApply({
    ...args, config: next, spawnWorker: ({ candidateId: pending }) => {
      assert.equal(pending, candidateId);
      launched = true;
    },
  });
  assert.equal(approved.statusCode, 202);
  assert.equal(launched, true);
  assert.equal(readRetainedUpdate(args.paths).candidate_id, oldCandidate);

  let confirmed = false;
  const result = await applyUpdate({
    ...args, config: next, reloadConfig: () => next,
    confirm: async () => { confirmed = true; return true; },
    prepare: async () => {
      assert.equal(readRetainedUpdate(args.paths), null);
      throw Object.assign(new Error("offline before download"), { code: "UPDATE_REGISTRY_NETWORK" });
    },
    launcher: assert.fail,
  });
  assert.equal(result.code, "UPDATE_REGISTRY_NETWORK");
  assert.equal(confirmed, true);
});

test("local-only recovery verifies the original proof and uses the available toolchain", async (t) => {
  const paths = workspace(t);
  const application = Buffer.from("retained application fixture");
  const applicationSha256 = createHash("sha256").update(application).digest("hex");
  const original = {
    ...config, registryUrl: "https://origin.example/", indexTag: "dev",
    trustedKeys: { fixture: "fixture-key" },
    nodePath: join(paths.zymailHome, "retired-tools", process.platform === "win32" ? "node.exe" : "node"),
    npmPath: join(paths.zymailHome, "retired-tools", process.platform === "win32" ? "npm.cmd" : "npm"),
  };
  const retainedRelease = (stagingDir, archiveDir) => {
    const release = prepared(stagingDir, archiveDir);
    release.index.artifacts.application.sha256 = applicationSha256;
    return release;
  };
  await withUpdateTransaction(paths, ({ directory }) => stageUpdateTransaction({
    directory, source, operation: "apply", candidateId, config: original,
    prepare: async (stagingDir) => retainedRelease(stagingDir),
  }));
  const jobRoot = join(paths.data, "upgrade", "jobs", jobId);
  mkdirSync(jobRoot, { recursive: true });
  const input = { job_root: jobRoot, paths: { home: paths.zymailHome },
    from: { version: source.version, runtime: { build_id: source.build_id } },
    to: { target_version: target.version, build_id: target.build_id, package_sha256: `sha256:${applicationSha256}` } };
  const history = ["quiesced", "backed_up", "prepared", "verified"].flatMap(phase =>
    ["begin", "complete"].map(kind => ({ kind, phase, evidence: {} })));
  const writeJournal = (extra, phase, intent, write_intent) => {
    const events = [...history, ...extra].map((event, i) => ({ ...event, sequence: i + 1 }));
    const journal = { schema_version: 1, job_id: jobId, job_root: jobRoot, input, input_hash: hashSourceValue(input),
      phase, sequence: events.length, intent, write_intent, history: events };
    writeFileSync(join(jobRoot, "journal.json"), JSON.stringify({ ...journal, checksum: hashSourceValue(journal) }));
  };
  const switched = { kind: "begin", phase: "db_switched", evidence: {} };
  const common = { paths, config: { enabled: false }, reloadConfig: assert.fail, prepare: assert.fail, localOnly: true };
  const packageName = `packages/zymail-${target.version}.tgz`;
  const restore = async ({ config: retainedConfig, archiveDir, stagingDir, completeDownloads }) => {
    assert.deepEqual(retainedConfig.trustedKeys, original.trustedKeys);
    assert.equal(retainedConfig.nodePath, original.nodePath);
    assert.equal(completeDownloads, undefined);
    const release = retainedRelease(stagingDir, archiveDir);
    release.releaseRoot = mkdtempSync(join(stagingDir, "signed-release-"));
    release.packagePath = join(release.releaseRoot, packageName);
    mkdirSync(dirname(release.packagePath));
    writeFileSync(release.packagePath, application);
    const installer = join(release.releaseRoot, "scripts", "install.js");
    mkdirSync(dirname(installer), { recursive: true });
    writeFileSync(installer, '"ZYMAIL_ONLINE_AUTHORIZATION_CONTEXT"; "recovery_local_only"; "pre_cutover";');
    return release;
  };
  let launches = 0;
  let launchError;
  const checkLaunch = async ({ contextPath, config: recoveryConfig, prepared: { releaseRoot, packagePath } }) => {
    launches++;
    const context = JSON.parse(readFileSync(contextPath, "utf8"));
    assert.equal(context.job_id, jobId);
    assert.equal(context.resume, true);
    assert.equal(context.local_recovery, true);
    assert.equal(context.recovery_local_only, true);
    assert.equal(recoveryConfig.nodePath, process.execPath);
    assert.equal(recoveryConfig.npmPath, null);
    const releaseManifest = { schema_version: 2, cli_version: target.version, build: { build_id: target.build_id },
      files: [{ path: packageName, sha256: applicationSha256, bytes: application.length }] };
    assert.equal(context.target.application_sha256, applicationSha256);
    const checked = readManagedInstallContext({ contextPath, packagePath, releaseRoot,
      version: target.version, bundleBuild: target, installPaths: paths, readConfig: assert.fail, releaseManifest,
    });
    assert.equal(checked.config.nodePath, process.execPath);
    assert.equal(checked.config.npmPath, null);
    assert.throws(checked.authorizeRecovery, { code: "UPDATE_POLICY_CHANGED" });
    return { exitCode: 23, receipt: { status: "failed", phase: "recovery_required",
      migration: { job_id: jobId }, error: { code: "UPGRADE_RECOVERY_REQUIRED" } } };
  };
  const launcher = async (options) => {
    try { return await checkLaunch(options); }
    catch (error) { launchError = error; throw error; }
  };
  writeJournal([], "verified", null, false);
  const quiesced = await bootstrapOnline({ ...common, restore, launcher });
  assert.ifError(launchError);
  assert.equal(quiesced.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(launches, 1, "A quiesced original job must launch local recovery");
  assert.equal(readRetainedUpdate(paths).candidate_id, candidateId);

  writeJournal([switched], "verified", { phase: "db_switched", evidence: {} }, false);
  const unsupported = await bootstrapOnline({
    ...common, restore: async ({ stagingDir, archiveDir }) => prepared(stagingDir, archiveDir), launcher: assert.fail,
  });
  assert.equal(unsupported.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(unsupported.data.job_id, jobId);
  const continued = await bootstrapOnline({
    ...common, restore, launcher,
  });
  assert.ifError(launchError);
  assert.equal(continued.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(launches, 2, "A closed-write DB switch must launch local recovery");
  const inactiveConfig = { paths, candidateId, restore, launcher, prepare: assert.fail,
    confirm: assert.fail, readSource: assert.fail };
  const cli = await applyUpdate({ ...inactiveConfig, reloadConfig: assert.fail });
  assert.ifError(launchError);
  assert.equal(cli.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(launches, 3, "CLI can reach local recovery when update configuration could not be read");
  const workbench = await runWebuiUpdateApply({
    ...inactiveConfig, config: { enabled: false }, reloadConfig: assert.fail,
  });
  assert.ifError(launchError);
  assert.equal(workbench.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(launches, 4, "Workbench can reach local recovery after updates are disabled");
  const accepted = startWebuiUpdateApply({ paths, candidateId, config: original,
    readInstallation: () => ({ activeIdentity: null }),
    spawnWorker({ nodeExecutable }) {
      assert.equal(nodeExecutable, process.execPath);
      return {};
    },
  });
  assert.equal(accepted.accepted, true);
  const remaining = ["db_switched", "runtime_switched", "accepted"].flatMap(phase =>
    (phase === "db_switched" ? ["complete"] : ["begin", "complete"]).map(kind => ({ kind, phase, evidence: {} })));
  const writing = { kind: "begin", phase: "write_intent", evidence: {} };
  writeJournal([switched, ...remaining, writing], "accepted", { phase: "write_intent", evidence: {} }, true);
  const blocked = await bootstrapOnline({ ...common, restore: assert.fail, launcher: assert.fail });
  assert.equal(blocked.code, "UPGRADE_RECOVERY_REQUIRED");
  assert.equal(blocked.data.job_id, jobId);
  assert.equal(readRetainedUpdate(paths).candidate_id, candidateId);
});

test("identical signed bytes enroll development devices into latest without replacing their runtime", async (t) => {
  const paths = workspace(t);
  const active = { ...config, indexTag: "dev", registryUrl: "https://origin.example/", trustedKeys: { fixture: "fixture-key" } };
  const requested = { ...active, indexTag: "latest" };
  const installed = { ...source, version: target.version, build_id: target.build_id };
  let verified = false;
  const result = await bootstrapOnline({
    paths, config: active, requestedConfig: requested,
    readSource: () => ({ status: "installed", identity: installed, package_sha256: `sha256:${target.application_sha256}` }),
    async prepare({ config: selected }) {
      assert.equal(selected.indexTag, "latest");
      throw Object.assign(new Error("already current"), { code: "UPDATE_ALREADY_CURRENT",
        signed: { index: { ...target, artifacts: { application: { sha256: target.application_sha256 } } } } });
    },
    async verify({ alreadyCurrent, target: accepted }) {
      verified = true;
      assert.equal(alreadyCurrent, true);
      assert.deepEqual(accepted, target);
      return { ok: true };
    },
    launcher: assert.fail,
  });
  assert.equal(verified, true);
  assert.equal(result.code, "UPDATE_ALREADY_CURRENT");
  assert.equal(readPublicUpdateBinding({ installPaths: paths, source: active }), "latest");
  assert.equal(readPublicUpdateBinding({ installPaths: paths, source: { ...active, trustedKeys: { fixture: "other" } } }), null);
  assert.equal(readRetainedUpdate(paths), null);
});

test("the marketplace pin refuses a distinct signed target before fetching its artifacts", async (t) => {
  const paths = workspace(t);
  const formal = {
    ...config, registryUrl: "https://origin.example/", indexTag: "latest",
    trustedKeys: { fixture: "fixture-key" },
  };
  const result = await bootstrapOnline({
    paths, config: formal, expectedVersion: "1.6.2",
    readSource: () => ({ status: "installed", identity: source }),
    async prepare({ stagingDir, onAuthorization }) {
      const signed = prepared(stagingDir);
      onAuthorization({ signed, archiveDir: signed.archiveDir });
      assert.fail("must stop before artifact downloads");
    },
    launcher: assert.fail,
  });
  assert.equal(result.code, "UPDATE_TARGET_CHANGED");
  assert.equal(readRetainedUpdate(paths), null);
});

test("only an authorized marketplace entry may select an exact signed first-install version", async (t) => {
  const paths = workspace(t);
  const formal = { ...config, registryUrl: "https://origin.example/", indexTag: "latest", trustedKeys: { fixture: "fixture-key" } };
  const options = { paths, config: formal, expectedVersion: target.version, launcher: assert.fail };
  const firstInstall = await bootstrapOnline({
    ...options, allowFresh: true,
    readSource: () => ({ status: "fresh", identity: null }),
    async prepare({ stagingDir, onAuthorization, source }) {
      assert.equal(source, null);
      const signed = prepared(stagingDir);
      onAuthorization({ signed, archiveDir: signed.archiveDir });
      throw Object.assign(new Error("offline after pin"), { code: "UPDATE_REGISTRY_NETWORK" });
    },
  });
  assert.equal(firstInstall.code, "UPDATE_REGISTRY_NETWORK");
  assert.equal(readRetainedUpdate(paths).target.version, target.version);

  const legacy = await bootstrapOnline({
    ...options, paths: workspace(t), allowFresh: true, readSource: () => ({ status: "unknown", identity: null }),
    prepare: assert.fail,
  });
  assert.equal(legacy.code, "UPDATE_SOURCE_UNKNOWN");
});

test("protected HTTPS policy may use a different repository for the same launcher trust and tag", async (t) => {
  const paths = workspace(t);
  const requestedConfig = { ...config, indexTag: "latest", registryUrl: "https://distribution.example/", trustedKeys: { root: "trust" } };
  const fixture = { ...requestedConfig, registryUrl: "https://mirror.example/npm/" };
  for (const [policy, active] of [
    [false, fixture],
    [true, { ...fixture, indexTag: "dev" }],
    [true, { ...fixture, profileId: "another-device-profile" }],
    [true, { ...fixture, trustedKeys: { root: "another-key" } }],
    [true, { ...fixture, registryUrl: "http://mirror.example/npm/", registryTransport: "managed-http-readonly" }],
  ]) {
    const result = await bootstrapOnline({ paths, config: active, requestedConfig, managedPolicy: policy, prepare: assert.fail });
    assert.equal(result.code, "UPDATE_POLICY_CHANGED");
  }
  const result = await bootstrapOnline({
    paths, config: fixture, requestedConfig, managedPolicy: true,
    async prepare({ config: active }) {
      assert.deepEqual(active, fixture);
      throw Object.assign(new Error("test marker"), { code: "UPDATE_REGISTRY_NETWORK" });
    },
  });
  assert.equal(result.code, "UPDATE_REGISTRY_NETWORK");
});
