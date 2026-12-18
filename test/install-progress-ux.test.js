import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  createTerminalInstallProgress,
  describeInstallProgress,
  formatInstallBanner,
  formatOnlineInstallSummary,
  parseInstallProgress,
  styleHumanResultLines,
} from "../src/install/progress.js";
import { resolvePlatformPaths } from "../src/platform/paths.js";
import { bootstrapOnline } from "../src/update/bootstrap.js";

function captureStream({ isTTY = false, columns = 100 } = {}) {
  let text = "";
  return {
    isTTY,
    columns,
    write(chunk) {
      text += String(chunk);
      return true;
    },
    output() {
      return text;
    },
  };
}

test("describeInstallProgress formats versioned milestones, transfers, and rejects invalid versions", () => {
  assert.equal(describeInstallProgress({ stage: "target", version: "1.19.7" }), "准备安装 Zy-Mail v1.19.7");
  assert.equal(
    describeInstallProgress({ stage: "target", sourceVersion: "1.19.6", version: "1.19.7" }),
    "准备升级 Zy-Mail v1.19.6 → v1.19.7",
  );
  assert.equal(
    describeInstallProgress({ artifact: "index", phase: "verified", version: "1.19.7", totalBytes: 1945 }),
    "已确认当前渠道提供 Zy-Mail v1.19.7。",
  );
  assert.equal(
    describeInstallProgress({
      artifact: "application",
      phase: "download",
      version: "1.19.7",
      receivedBytes: 1024 * 1024,
      totalBytes: 2 * 1024 * 1024,
    }),
    "正在下载 Zy-Mail v1.19.7 程序包（50% · 1.0 MiB / 2.0 MiB）",
  );
  assert.equal(describeInstallProgress({ stage: "restore", version: "1.19.7" }), "正在校验并展开 Zy-Mail v1.19.7 安装文件。");
  assert.equal(
    describeInstallProgress({ stage: "install", sourceVersion: "1.19.6", version: "1.19.7" }),
    "正在升级 Zy-Mail v1.19.6 → v1.19.7。",
  );
  assert.equal(
    describeInstallProgress({ stage: "verify", version: "1.19.7" }),
    "正在校验 Zy-Mail v1.19.7 运行状态与工作台服务。",
  );
  assert.equal(describeInstallProgress({ stage: "target", version: "1.19.7\u001b[31m" }), "已确定目标版本");
  assert.deepEqual(parseInstallProgress('ZYMAIL_INSTALL_PROGRESS {"stage":"activate"}'), { stage: "activate" });
  assert.equal(parseInstallProgress('ZYMAIL_INSTALL_PROGRESS {"stage":"target"}'), null);
});

test("TTY progress updates artifact downloads in place, transitions install cleanly, and respects NO_COLOR", () => {
  const prevNoColor = process.env.NO_COLOR;
  const prevTerm = process.env.TERM;
  delete process.env.NO_COLOR;
  process.env.TERM = "xterm-256color";
  try {
    const stream = captureStream({ isTTY: true, columns: 100 });
    const progress = createTerminalInstallProgress(stream);
    progress.report({ artifact: "index", phase: "metadata" });
    progress.report({ artifact: "index", phase: "download", receivedBytes: 1000, totalBytes: 2000 });
    progress.report({ artifact: "index", phase: "verified", version: "1.19.7", totalBytes: 2000 });
    progress.report({ stage: "target", version: "1.19.7" });
    progress.report({ stage: "install", version: "1.19.7" });
    progress.report({ stage: "npm" });
    progress.report({ stage: "browser_check" });
    progress.report({ stage: "browser_cache" });
    progress.report({ stage: "activate" });
    progress.report({ stage: "verify" });
    progress.close({ status: "ready" });

    const out = stream.output();
    const plain = out.replace(/\x1b\[[0-9;]*m/gu, "");
    assert.match(out, /\x1b\[32m✔\x1b\[39m/);
    assert.match(plain, /50%/);
    assert.match(plain, /━/);
    assert.match(plain, /✔ 已确认当前渠道提供 Zy-Mail v1\.19\.7\n/);
    assert.match(plain, /准备安装 Zy-Mail v1\.19\.7/);
    assert.match(plain, /▸ 开始安装 Zy-Mail v1\.19\.7…/);
    assert.doesNotMatch(plain, /Zy-Mail v1\.19\.7 安装器已完成/);
    assert.match(plain, /已通过 npm 准备程序依赖/);
    assert.match(plain, /已复用缓存中的 Chromium/);
    assert.match(plain, /已激活版本并注册工作台服务/);
    assert.match(plain, /Zy-Mail v1\.19\.7 运行状态与工作台服务已就绪/);

    process.env.NO_COLOR = "1";
    const noColorStream = captureStream({ isTTY: true, columns: 100 });
    const noColorProgress = createTerminalInstallProgress(noColorStream);
    noColorProgress.report({ stage: "target", version: "1.19.7" });
    noColorProgress.report({ stage: "verify", version: "1.19.7" });
    noColorProgress.close({ status: "failed" });
    assert.doesNotMatch(noColorStream.output(), /\x1b\[[0-9;]*m/);
    assert.match(noColorStream.output(), /✖ 正在校验 Zy-Mail v1\.19\.7 运行状态与工作台服务/);

    const handoffStream = captureStream({ isTTY: true, columns: 100 });
    const handoffProgress = createTerminalInstallProgress(handoffStream);
    handoffProgress.report({ stage: "verify", version: "1.19.7" });
    handoffProgress.close({ status: "needs_user_action" });
    assert.match(handoffStream.output().replace(/\x1b\[[0-9;]*m/gu, ""), /● 正在校验 Zy-Mail v1\.19\.7 运行状态与工作台服务/);
  } finally {
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
  }
});

test("non-TTY progress emits plain lines without ANSI escapes or carriage overwrites", () => {
  const stream = captureStream({ isTTY: false });
  const progress = createTerminalInstallProgress(stream);
  progress.report({ artifact: "index", phase: "metadata" });
  progress.report({ artifact: "index", phase: "verified", version: "1.19.7", totalBytes: 2048 });
  progress.report({ stage: "target", sourceVersion: "1.19.6", version: "1.19.7" });
  progress.report({ stage: "install", sourceVersion: "1.19.6", version: "1.19.7" });
  progress.report({ stage: "verify" });
  progress.close({ status: "ready" });

  const out = stream.output();
  assert.doesNotMatch(out, /\r|\x1b\[|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
  assert.match(out, /✔ 已确认当前渠道提供 Zy-Mail v1\.19\.7。\n/);
  assert.match(out, /准备升级 Zy-Mail v1\.19\.6 → v1\.19\.7/);
  assert.match(out, /正在校验 Zy-Mail v1\.19\.7 运行状态与工作台服务/);
});

test("resumed upgrades label the same release as continuing in TTY and plain output", () => {
  for (const isTTY of [true, false]) {
    const stream = captureStream({ isTTY });
    const progress = createTerminalInstallProgress(stream);
    const identity = { sourceVersion: "1.19.8", version: "1.19.9", resume: true };
    progress.report({ stage: "restore", ...identity });
    progress.report({ stage: "install", ...identity });
    progress.report({ stage: "runtime_reused" });
    progress.report({ stage: "activate" });
    progress.close({ status: "ready" });

    const text = stream.output().replace(/\x1b\[[0-9;]*[mK]/gu, "");
    assert.match(text, /继续更新 Zy-Mail v1\.19\.8 → v1\.19\.9/);
    assert.match(text, /复用此前准备的程序和依赖/);
    assert.doesNotMatch(text, /开始升级/);
  }
});

test("formatOnlineInstallSummary prioritizes the workbench and preserves pending actions", () => {
  const freshReady = formatOnlineInstallSummary({
    status: "ready",
    code: "UPDATE_INSTALL_READY",
    data: {
      target_version: "1.19.7",
      webui_url: "http://127.0.0.1:23456",
      dsh_plugin: { status: "installed", profiles: ["desktop"] },
      disabled_enhancements: ["obsidian", "feishu"],
      policy_package_available: { version: "2.1.0" },
    },
  }, { platform: "darwin", color: false });
  assert.match(freshReady, /Zy-Mail v1\.19\.7 安装完成/);
  assert.match(freshReady, /版本\s+v1\.19\.7/);
  assert.match(freshReady, /http:\/\/127\.0\.0\.1:23456/);
  assert.match(freshReady, /打开工作台\s+http:\/\/127\.0\.0\.1:23456/);
  assert.match(freshReady, /上手指南.*早晨开工/);
  assert.match(freshReady, /重启 DSH 客户端（完全退出后重新打开）以加载邮件入口/);
  assert.doesNotMatch(freshReady, /Profiles:/);
  assert.match(freshReady, /Obsidian 笔记、飞书通知.*zy-mail onboard --enhancements/);
  assert.match(freshReady, /随包策略 v2\.1\.0/);

  const upgradeReady = formatOnlineInstallSummary({
    status: "ready",
    code: "UPDATE_INSTALL_READY",
    data: { source_version: "1.19.6", target_version: "1.19.7", webui_url: "http://127.0.0.1:12345" },
  }, { platform: "linux", color: false });
  assert.match(upgradeReady, /Zy-Mail 已更新至 v1\.19\.7/);
  assert.match(upgradeReady, /v1\.19\.6 → v1\.19\.7/);
  assert.match(upgradeReady, /打开工作台\s+http:\/\/127\.0\.0\.1:12345/);
  assert.doesNotMatch(upgradeReady, /下一步|服务管理|zy-mail doctor|zy-mail --help/);

  const archivePending = formatOnlineInstallSummary({
    status: "needs_user_action",
    code: "UPDATE_MIGRATION_HANDOFF",
    data: {
      source_version: "1.16.0",
      target_version: "1.19.7",
      webui_url: "http://127.0.0.1:12345",
      migration_handoff: { status: "pending", backup_path: "/tmp/backup/mail.db", prompt: "Migrate backup /tmp/backup/mail.db" },
    },
  }, { platform: "darwin", color: false });
  assert.match(archivePending, /Zy-Mail v1\.19\.7 已暂存，旧数据待迁移/);
  assert.match(archivePending, /Migrate backup \/tmp\/backup\/mail\.db/);

  const handoffWin = formatOnlineInstallSummary({
    status: "needs_user_action",
    code: "COMPLETE_2FA",
    message: "请完成邮箱登录。",
    data: {
      target_version: "1.19.7",
      phase: "authentication",
      next_actions: [{ code: "COMPLETE_2FA", command: "zy-mail login" }],
    },
  }, { platform: "win32", color: false });
  assert.match(handoffWin, /⚠ Zy-Mail v1\.19\.7 还差一步操作即可完成/);
  assert.match(handoffWin, /zy-mail login/);
  assert.match(handoffWin, /Zy-Mail-install\.ps1/);
  assert.doesNotMatch(handoffWin, /打开工作台|上手指南/);

  const automationOnly = formatOnlineInstallSummary({
    status: "needs_user_action",
    code: "HANDOFF_AUTOMATION_TO_AGENT",
    data: {
      target_version: "1.19.7",
      webui_url: "http://127.0.0.1:23456",
      next_actions: [{ code: "HANDOFF_AUTOMATION_TO_AGENT", interactive: true }],
    },
  }, { platform: "darwin", color: false });
  assert.match(automationOnly, /邮箱和工作台已就绪，日报待设置/);
  assert.match(automationOnly, /打开工作台\s+http:\/\/127\.0\.0\.1:23456/);
  assert.match(automationOnly, /上手指南.*早晨开工/);
  assert.match(automationOnly, /设置日报或核对原有任务/);
  assert.doesNotMatch(automationOnly, /12345|\/setup/);

  const policyRequired = formatOnlineInstallSummary({
    status: "needs_user_action",
    code: "UPDATE_DEVICE_POLICY_REQUIRED",
    message: "检测到已有安装。",
    data: {},
  }, { platform: "darwin", color: false });
  assert.match(policyRequired, /zy-mail update check/);
  assert.match(policyRequired, /updates\.json/);

  const failed = formatOnlineInstallSummary({
    status: "failed",
    code: "UPDATE_REGISTRY_NETWORK",
    message: "暂时连不上更新服务。",
    data: { target_version: "1.19.7" },
  }, { platform: "darwin", color: false });
  assert.match(failed, /✖ Zy-Mail v1\.19\.7 安装未完成/);
  assert.match(failed, /UPDATE_REGISTRY_NETWORK/);
  assert.match(failed, /sh \.\/Zy-Mail-install\.sh/);
});

test("online install gives a platform-specific retry command when the published target changes", () => {
  for (const [platform, command] of [
    ["darwin", "sh ./Zy-Mail-install.sh"],
    ["linux", "sh ./Zy-Mail-install.sh"],
    ["win32", "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\Zy-Mail-install.ps1"],
  ]) {
    const summary = formatOnlineInstallSummary({
      status: "failed",
      code: "UPDATE_TARGET_CHANGED",
      message: "可用版本信息已变化，请重新检查更新。",
      data: { source_version: "1.19.7", target_version: "1.19.8" },
    }, { platform });
    assert.match(summary, /安装期间可用版本信息发生变化/);
    assert.ok(summary.includes(command), summary);
    assert.match(summary, /错误码\s+UPDATE_TARGET_CHANGED/);
    assert.match(summary, /如果再次出现，请将错误码发给安装脚本的提供方/);
    assert.doesNotMatch(summary, /zy-mail doctor|自动复用/);
  }
});

test("banner and human result styling respect non-TTY plain output", () => {
  const plainBanner = formatInstallBanner({ title: "Zy-Mail v1.19.7 安装与更新", subtitle: "测试", stream: { isTTY: false } });
  assert.equal(plainBanner, "✦ Zy-Mail v1.19.7 安装与更新 — 测试");
  const lines = ["🎉🎉 Zy-Mail v1.19.7 已安装并可用！"];
  assert.deepEqual(styleHumanResultLines(lines, "ready", { isTTY: false }), lines);
});

test("terminal recovery preserves identifiers and directs the user to support", () => {
  const summary = formatOnlineInstallSummary({
    status: "failed", code: "UPGRADE_RECOVERY_REQUIRED", message: "需要核对升级恢复状态。",
    data: { target_version: "1.19.10", phase: "recovery_required", job_id: "up_ab123" },
  });
  assert.match(summary, /联系部署方/);
  assert.match(summary, /up_ab123/);
  assert.match(summary, /UPGRADE_RECOVERY_REQUIRED/);
  assert.doesNotMatch(summary, /重新运行/);
});

test("the online installer respects the account wizard when the user leaves login for later", async () => {
  const { runOnboarding } = await import("../scripts/bootstrap-online.js");
  const buildId = `sha256:${"b".repeat(32)}`;
  const packageSha = "c".repeat(64);
  const data = { target_version: "1.19.10", build_id: buildId, application_sha256: packageSha };
  const attempted = new Set();
  const calls = [];
  const dependencies = {
    readRuntime: () => ({
      identity: { build_id: buildId }, package_sha256: `sha256:${packageSha}`,
      entry: "/fixture/bin/zy-mail.js", versionDir: "/fixture",
    }),
    spawn: (_node, args) => { calls.push(args.at(-1)); return { signal: null, status: 1 }; },
  };
  const run = (code) => runOnboarding({ data: { ...data, next_actions: [{ code, interactive: true }] } },
    { versionsDir: "/fixture/versions", zymailHome: "/fixture/data" }, { nodePath: "node" }, attempted, dependencies);
  assert.equal(run("CONFIG_REQUIRED"), true, "re-read the retained installer after the account wizard");
  assert.equal(run("COMPLETE_2FA"), false, "the user has already seen the login choice in the account wizard");
  assert.deepEqual(calls, ["onboard"]);
});

test("the online installer keeps experimental warnings out of the account wizard", async (t) => {
  const { runOnboarding } = await import("../scripts/bootstrap-online.js");
  const root = mkdtempSync(join(tmpdir(), "zymail-onboard-warning-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "wizard.mjs");
  writeFileSync(entry, `
    console.log("Onboarding prompt");
    process.emitWarning("SQLite is an experimental feature", "ExperimentalWarning");
    process.emitWarning("Other onboarding diagnostic");
  `);

  const buildId = `sha256:${"b".repeat(32)}`;
  const packageSha = "c".repeat(64);
  let child;
  const completed = runOnboarding({ data: {
    target_version: "1.19.10", build_id: buildId, application_sha256: packageSha,
    next_actions: [{ code: "CONFIG_REQUIRED", interactive: true }],
  } }, { versionsDir: root, zymailHome: join(root, "data") }, { nodePath: process.execPath }, new Set(), {
    readRuntime: () => ({ identity: { build_id: buildId }, package_sha256: `sha256:${packageSha}`, entry, versionDir: root }),
    spawn: (node, args, options) => {
      child = spawnSync(node, args, { ...options, stdio: "pipe", encoding: "utf8", timeout: 5_000 });
      return child;
    },
  });

  assert.equal(completed, true);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /Onboarding prompt/);
  assert.doesNotMatch(child.stderr, /ExperimentalWarning/);
  assert.match(child.stderr, /Other onboarding diagnostic/);
});

test("bootstrapOnline attaches sanitized summary metadata to ready receipts without leaking paths", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-progress-ux-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePlatformPaths({ home, zymailHome: join(home, ".zymail") });
  const result = await bootstrapOnline({
    paths,
    config: { enabled: true, channel: "development" },
    prepare: async ({ stagingDir }) => ({
      releaseRoot: join(stagingDir, "release"),
      packagePath: join(stagingDir, "app.tgz"),
      archiveDir: mkdtempSync(join(stagingDir, "archives-")),
      indexSha256: "a".repeat(64),
      index: {
        version: "1.19.7",
        build_id: `sha256:${"b".repeat(32)}`,
        channel: "development",
        artifacts: { application: { sha256: "c".repeat(64) } },
      },
    }),
    launcher: async () => ({
      exitCode: 0,
      receipt: {
        status: "ready",
        phase: "verification",
        exit_code: 0,
        service: { health_url: "http://127.0.0.1:24680/api/health" },
        skill: { dsh_plugin: { status: "installed", profiles: ["desktop", "../bad"] } },
        completion: {
          overall: "ready",
          enhancements: [
            { id: "obsidian", status: "disabled", message: "Obsidian 增强未启用" },
            { id: "unknown", status: "disabled", message: "ignored" },
          ],
        },
        policy: { policy_package_available: { version: "1.2.0" } },
        installation: { payload: { source: "registry" } },
        migration: { job_id: "up_17171717-1717-4717-8717-171717171717" },
      },
    }),
    verify: async () => ({
      ok: true,
      evidence: { webui_url: "http://127.0.0.1:24680" },
    }),
  });

  assert.equal(result.status, "ready");
  assert.match(result.message, /v1\.19\.7/);
  assert.equal(result.data.target_version, "1.19.7");
  assert.equal(result.data.webui_url, "http://127.0.0.1:24680");
  assert.deepEqual(result.data.dsh_plugin, { status: "installed", profiles: ["desktop"] });
  assert.deepEqual(result.data.disabled_enhancements, ["obsidian"]);
  assert.deepEqual(result.data.policy_package_available, { version: "1.2.0" });
  assert.ok(!JSON.stringify(result).includes(home));
});

test("bootstrapOnline exposes the workbench without a mailbox setup URL when only the daily schedule is pending", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-progress-ux-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const action = { code: "HANDOFF_AUTOMATION_TO_AGENT", interactive: true };
  const result = await bootstrapOnline({
    paths: resolvePlatformPaths({ home, zymailHome: join(home, ".zymail") }),
    config: { enabled: true, channel: "development" },
    prepare: async ({ stagingDir }) => ({
      releaseRoot: join(stagingDir, "release"),
      packagePath: join(stagingDir, "app.tgz"),
      archiveDir: mkdtempSync(join(stagingDir, "archives-")),
      indexSha256: "a".repeat(64),
      index: {
        version: "1.19.7",
        build_id: `sha256:${"b".repeat(32)}`,
        channel: "development",
        artifacts: { application: { sha256: "c".repeat(64) } },
      },
    }),
    launcher: async () => ({
      exitCode: 0,
      receipt: {
        status: "needs_user_action", phase: "enhancements", exit_code: 0,
        installation: { status: "installed" },
        completion: { overall: "needs_action" },
        service: { registered: true, enabled: true, active: true, healthy: true, health_url: "http://127.0.0.1:24680/api/health" },
        migration: { job_id: "up_17171717-1717-4717-8717-171717171717" },
        next_actions: [action],
      },
    }),
    verify: () => assert.fail("full readiness cannot be reported while the schedule handoff is pending"),
  });

  assert.equal(result.status, "needs_user_action");
  assert.equal(result.exitCode, 10);
  assert.equal(result.data.completion, "needs_action");
  assert.deepEqual(result.data.next_actions, [action]);
  assert.equal(result.data.webui_url, "http://127.0.0.1:24680");
  assert.equal(result.data.setup_url, undefined);
  assert.match(result.message, /邮箱和工作台已就绪，日报待设置/);
});
