import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { humanResultLines } from "../src/install/human-flow.js";
import { upgradePlan, upgradePlanCommandLines } from "../scripts/check-node.js";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

it("installer-driven onboarding returns to the installer without asking about optional features", () => {
  const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { mock } from "node:test";

    const questions = [];
    const writes = [];
    const config = { user: { name: "Fixture User", email: "fixture@example.invalid" } };
    const report = { status: "ready", checks: [
      { id: "product.profile", status: "healthy" },
      { id: "session.file", status: "healthy" },
    ] };
    const stub = (module, namedExports) => mock.module(module, { namedExports });
    stub("node:readline", { createInterface: () => ({
      question: (prompt, answer) => { questions.push(prompt); answer("n"); },
      close() {},
    }) });
    stub("./src/paths.js", { paths: { config: "./package.json" } });
    stub("./src/config.js", { config, reloadConfig() {} });
    stub("./src/doctor/index.js", { runDoctorChecks: () => report, formatDoctorReport: () => "" });
    stub("./src/doctor/completion.js", { checkAutomation: () => ({ status: "disabled" }) });
    stub("./src/auth/credentials.js", { getPassword: () => "fixture", savePassword: assert.fail, askSecret: assert.fail });
    stub("./src/auth/login.js", { login: assert.fail, loginCloseLines: assert.fail, formatLoginError: assert.fail });
    stub("./src/auth/browser-lock.js", { releaseLock: assert.fail });
    stub("./src/setup/config-writer.js", { configureFromObject: (value) => writes.push(value) });
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    process.env.ZYMAIL_INSTALLER_DRIVEN = "1";

    const { runOnboard } = await import("./src/onboard/index.js");
    // Even a device with a configured enhancement bypasses its questionnaire.
    config.watched = { senders: ["fixture@example.invalid"], keywords: [] };
    assert.deepEqual(await runOnboard(), report);
    assert.deepEqual(questions, []);
    assert.deepEqual(writes, []);

    delete config.watched;
    assert.deepEqual(await runOnboard({ enhancementsOnly: true }), report);
    assert.equal(questions.length, 4);
    assert.match(questions[0], /分类增强/);
    assert.deepEqual(writes, []);
  `], { cwd: root, encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
});

describe("human failure output is plain Chinese with one next step", () => {
  const failed = {
    status: "failed",
    phase: "install",
    error: { message: "WebUI service did not reach registered, enabled, active, and healthy state" },
    next_actions: [{ code: "REMOVE_OLD_CLI" }],
  };

  it("never shows the English headline, the engine message, or machine codes", () => {
    const text = humanResultLines(failed, { version: "1.6.0" }).join("\n");
    assert.match(text, /这次没能装完/);
    assert.match(text, /不会破坏已有数据/);
    assert.doesNotMatch(text, /installation failed|unknown error|WebUI service did not reach|REMOVE_OLD_CLI/);
  });

  it("gives exactly one recovery action and a plain next step", () => {
    const text = humanResultLines(failed, { version: "1.6.0" }).join("\n");
    assert.match(text, /完成后重新打开 Zy-Mail 原生 App/);
    assert.match(text, /已完成的配置会保留/);
    assert.equal(text.match(/重新打开 Zy-Mail 原生 App/gu).length, 1);
  });

  it("points at the one diagnostic command when the service is the blocker", () => {
    const text = humanResultLines({ ...failed, phase: "service" }, { version: "1.6.0" }).join("\n");
    assert.match(text, /zy-mail webui status/);
  });

  it("a machine code without a command becomes plain advice, not a bare token", () => {
    const text = humanResultLines(failed, { version: "1.6.0" }).join("\n");
    assert.match(text, /请按安装提示继续/);
    assert.doesNotMatch(text, /- REMOVE_OLD_CLI/);
  });

  it("a multi-step checklist also names the one-action graphical path", () => {
    const text = humanResultLines({
      status: "needs_user_action",
      phase: "credentials",
      next_actions: [],
    }, { version: "1.6.0", platform: "darwin" }).join("\n");
    assert.match(text, /完成闭环（按顺序执行）：/);
    assert.match(text, /1\. zy-mail onboard --if-needed/);
    assert.match(text, /按提示完成需要本人操作的步骤后，重新打开 Zy-Mail 原生 App/);
  });
});

describe("Node upgrade guidance is copyable, not a comment block", () => {
  it("Linux plans carry a plain-language hint and real commands", () => {
    const plan = upgradePlan(null, "24", { platform: "linux", arch: "arm64" });
    assert.equal(plan.runnable, false);
    assert.match(plan.hint, /请在终端依次执行/);
    assert.doesNotMatch(plan.cmd, /^#/);
    assert.match(plan.cmd, /^curl -fsSLO https:\/\/nodejs\.org\/dist\/latest-v24\.x/);
    assert.match(plan.cmd, /export PATH/);
  });

  it("other platforms give one human hint and no fake command line", () => {
    const plan = upgradePlan(null, "24", { platform: "darwin", arch: "arm64" });
    assert.match(plan.hint, /重新运行安装命令/);
    // The old plan repeated "install Node from nodejs.org" as both the hint and
    // cmd, so --check printed the same sentence twice, the second one coloured
    // like a command. A prose-only plan must leave nothing to paste.
    assert.equal(plan.cmd, "");
    assert.deepEqual(upgradePlanCommandLines(plan), []);
    assert.equal((plan.hint.match(/nodejs\.org/g) || []).length, 1);
    assert.doesNotMatch(plan.cmd, /^#/);
  });

  it("Linux plans render exactly the three copyable commands", () => {
    const plan = upgradePlan(null, "24", { platform: "linux", arch: "arm64" });
    const lines = upgradePlanCommandLines(plan);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^curl -fsSLO/);
    assert.match(lines[2], /export PATH/);
    assert.ok(lines.every((line) => !line.startsWith("#")));
  });
});

describe("quick start documents the GitHub Release native installation", () => {
  it("QUICK_START leads with the native installers and explains the first-run wizard", () => {
    const text = read("docs/QUICK_START.md");
    const simplest = text.indexOf("最省事的用法");
    assert.ok(simplest >= 0 && simplest < text.indexOf("## 1. ⚙️ 环境说明"));
    assert.match(text, /Zy-Mail-aarch64\.dmg/u);
    assert.match(text, /Zy-Mail-x64-setup\.exe/u);
    assert.match(text, /zymail-<version>\.tgz/u);
    assert.match(text, /首次启动向导/u);
    assert.match(text, /zy-mail install --payload-only/u);
    assert.match(text, /zy-mail onboard --enhancements/u);
    assert.doesNotMatch(text, /install\.sh|setup\.ps1/u);
  });

  it("README gives each user the name of a native platform installer", () => {
    const text = read("README.md");
    assert.match(text, /GitHub Releases/u);
    assert.match(text, /Zy-Mail-aarch64\.dmg/u);
    assert.match(text, /Zy-Mail-x64-setup\.exe/u);
    assert.match(text, /zy-mail doctor --online --json/u);
    assert.doesNotMatch(text, /install\.sh|setup\.ps1/u);
  });
});

describe("skipping optional features stays honest and complete", () => {
  it("the wizard says how an enabled automation is turned off", () => {
    const text = read("src/onboard/index.js");
    assert.match(text, /停用同样由本机 Agent 执行/);
  });

  it("the ready screen keeps a resident surface listing disabled optional features", () => {
    const lines = humanResultLines({
      status: "ready",
      browser: { status: "ready", source: "cache" },
      completion: {
        enhancements: [
          { id: "classification", status: "disabled", message: "分类偏好增强未启用，标准 P0/P2 分类保持可用" },
          { id: "obsidian", status: "disabled", message: "Obsidian 增强未启用" },
          { id: "automation", status: "disabled", message: "外部 Agent 自动化未启用" },
        ],
      },
    }, { version: "1.6.0", platform: "darwin" }).join("\n");
    assert.match(lines, /可选功能还没有开启（不影响收发邮件，随时可补）/);
    assert.match(lines, /- 分类偏好增强未启用，标准 P0\/P2 分类保持可用/);
    assert.match(lines, /- Obsidian 增强未启用/);
    assert.match(lines, /- 外部 Agent 自动化未启用/);
    assert.match(lines, /想开启：运行 `zy-mail onboard --enhancements`，逐项设置即可。/);
  });

  it("the suppressed automation reminder keeps the same resident surface", () => {
    const lines = humanResultLines({
      status: "needs_user_action",
      exit_code: 0,
      automation_reminder: { suppressed: true },
      completion: {
        enhancements: [{ id: "feishu", status: "disabled", message: "飞书增强未启用" }],
      },
    }, { version: "1.6.0", platform: "darwin" }).join("\n");
    assert.match(lines, /可选功能还没有开启/);
    assert.match(lines, /- 飞书增强未启用/);
    assert.match(lines, /zy-mail onboard --enhancements/);
  });

  it("a machine with every enhancement enabled stays quiet on the ready screen", () => {
    const lines = humanResultLines({
      status: "ready",
      browser: { status: "ready", source: "cache" },
      completion: {
        enhancements: [
          { id: "classification", status: "ready", message: "关注发件人与关键词偏好已配置" },
          { id: "obsidian", status: "ready", message: "Obsidian Vault 可读写" },
        ],
      },
    }, { version: "1.6.0", platform: "darwin" }).join("\n");
    assert.doesNotMatch(lines, /可选功能还没有开启/);
    assert.match(lines, /已安装并可用/);
  });
});
