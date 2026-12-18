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
    assert.match(text, /完成后重新运行同一个安装入口/);
    assert.match(text, /已完成的配置可复用/);
    assert.equal(text.match(/重新运行同一个安装入口/gu).length, 1);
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
    assert.match(text, /不必逐条敲/);
    assert.match(text, /重新运行同一个安装入口/);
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

describe("entry points keep machine output in English and humans in Chinese", () => {
  // Run only emit_failure() in an isolated shell. Spawning the whole install.sh
  // with a stripped PATH is not a way to force NODE_MISSING: the installer
  // deliberately probes /opt/homebrew/bin and friends, so it finds the real
  // Node on this machine and would start a full install instead.
  const failureFunction = read("install.sh").match(/emit_failure\(\) \{[\s\S]*?\n\}/)[0];
  const probe = (jsonMode) => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-emit-failure-"));
    const file = join(dir, "probe.sh");
    writeFileSync(file, [
      `JSON_MODE=${jsonMode}`,
      failureFunction,
      'emit_failure preflight NODE_MISSING "Node.js >=22.16.0 is required; https://nodejs.org" 20 "没找到 Node.js。\\n下一步：重新运行同一个安装入口。\\nhttps://nodejs.org"',
      "",
    ].join("\n"), "utf8");
    return spawnSync("/bin/sh", [file], { encoding: "utf8", timeout: 10_000 });
  };

  it("--json still reports the English machine message", () => {
    const result = probe(1);
    assert.equal(result.status, 20);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.status, "failed");
    assert.equal(parsed.phase, "preflight");
    assert.equal(parsed.error.code, "NODE_MISSING");
    assert.match(parsed.error.message, /Node\.js >=22\.16\.0 is required/);
  });

  it("a person gets the Chinese state and an actionable next step", () => {
    const result = probe(0);
    assert.equal(result.status, 20);
    const text = result.stdout + result.stderr;
    assert.match(text, /没找到 Node\.js/);
    assert.match(text, /重新运行同一个安装入口/);
    assert.match(text, /https:\/\/nodejs\.org/);
    assert.doesNotMatch(text, /Node\.js >=22\.16\.0 is required/);
  });

  it("every preflight failure in install.sh has a Chinese human message", () => {
    const source = read("install.sh");
    const calls = source.match(/^\s*emit_failure /gm) || [];
    assert.ok(calls.length >= 5, "expected all failure sites");
    // count("下一步") >= count(emit_failure) minus the bare NPM/PACKAGE ones is
    // fragile; instead assert each failure kind has its own Chinese wording.
    assert.match(source, /没找到 Node\.js，暂时装不了/);
    assert.match(source, /当前 Node\.js 版本太旧/);
    assert.match(source, /没找到 npm/);
    assert.match(source, /安装包里缺少 Zy-Mail 程序文件/);
    assert.equal((source.match(/下一步：/g) || []).length, calls.length,
      "each emit_failure call must give one next step");
  });
});

describe("quick start documents the single-file installation", () => {
  it("QUICK_START leads with the standalone launchers and explains resumability", () => {
    const text = read("docs/QUICK_START.md");
    const simplest = text.indexOf("最省事的用法");
    assert.ok(simplest >= 0 && simplest < text.indexOf("## 0. 你要走哪条路？"));
    assert.match(text, /sh \.\/Zy-Mail-install\.sh/u);
    assert.match(text, /-File \.\\Zy-Mail-install\.ps1/u);
    assert.match(text, /安装完成后.*按需/u);
    assert.match(text, /中断后重跑同一命令/u);
    assert.match(text, /zy-mail onboard --enhancements/u);
  });

  it("README gives each user the name of a single standalone platform launcher", () => {
    const text = read("README.md");
    assert.match(text, /单文件在线安装脚本/u);
    assert.ok(text.indexOf("Zy-Mail-install.sh") < text.indexOf("从压缩包安装"));
    assert.match(text, /Zy-Mail-install\.ps1/u);
    assert.match(text, /从内置渠道匿名取包并验签/u);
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
