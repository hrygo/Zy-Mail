import { createInterface } from "node:readline";
import { existsSync } from "node:fs";

import { paths } from "../paths.js";
import { config, reloadConfig } from "../config.js";
import { usesBrowserAuth } from "../auth/mode.js";
import { getPassword, savePassword, askSecret } from "../auth/credentials.js";
import { configureFromObject } from "../setup/config-writer.js";
import { checkAutomation } from "../doctor/completion.js";
import { runDoctorChecks, formatDoctorReport } from "../doctor/index.js";
import { formatLoginError, login, loginCloseLines } from "../auth/login.js";
import { releaseLock } from "../auth/browser-lock.js";
import { createInstallResult } from "../install/result.js";
import { installerResumeCommand } from "../install/process.js";
import { policyFailureAction } from "../install/policy-actions.js";

function ask(query) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(query, (ans) => { rl.close(); resolve(ans.trim()); }));
}

function parseChoice(answer, defaultValue) {
  const value = String(answer ?? "").trim().toLowerCase();
  if (!value) return defaultValue;
  if (["y", "yes", "是"].includes(value)) return true;
  if (["n", "no", "否"].includes(value)) return false;
  throw new Error("请输入 y 或 n。");
}

function csvValues(value) {
  return [...new Set(String(value ?? "").split(/[,，]/).map((item) => item.trim()).filter(Boolean))];
}

function defaultHint(value) {
  return value ? ` [${value}]` : "";
}

/** Collects the two user-owned identity fields. Product endpoints are fixed facts. */
export async function collectIdentityConfig({ askImpl = ask, currentConfig = config } = {}) {
  const user = currentConfig.user || {};
  const name = (await askImpl(`用户姓名（一般是中文）${defaultHint(user.name)}: `)) || user.name || "";
  const email = (await askImpl(`请输入工作邮箱${defaultHint(user.email)}: `)) || user.email || "";
  if (!name || !email) throw new Error("姓名和邮箱为必填项。");
  return { name, email };
}

/** Collects non-secret productivity enhancement settings. */
export async function collectEnhancementConfig({ askImpl = ask, currentConfig = config } = {}) {
  const updates = {};
  const raw = currentConfig._raw || {};

  const watched = currentConfig.watched || { senders: [], keywords: [] };
  const classificationEnabled = watched.senders?.length > 0 || watched.keywords?.length > 0;
  const classificationSelected = parseChoice(await askImpl(
    `分类增强：匹配规则的邮件会进入 P1；符合 P0 条件的邮件仍保持 P0。\n启用关注发件人与关键词分类增强? (${classificationEnabled ? "Y/n" : "y/N"}): `,
  ), classificationEnabled);
  if (classificationSelected) {
    const sendersDefault = (watched.senders || []).join(", ");
    const keywordsDefault = (watched.keywords || []).join(", ");
    const senders = await askImpl(`关注发件人（逗号分隔；推荐填写邮箱，也支持可匹配的姓名或地址片段）${defaultHint(sendersDefault)}: `);
    const keywords = await askImpl(`关注关键词（匹配主题和正文；逗号分隔）${defaultHint(keywordsDefault)}: `);
    updates.watched_senders = csvValues(senders || sendersDefault);
    updates.watched_keywords = csvValues(keywords || keywordsDefault);
  } else if (classificationEnabled) {
    updates.watched_senders = [];
    updates.watched_keywords = [];
  }

  const obsidianEnabled = Boolean(currentConfig.obsidian);
  const obsidianSelected = parseChoice(await askImpl(
    `Obsidian 增强：将 Agent 生成的邮件摘要 Markdown 写入本机 Vault；该项不会发送或修改 Coremail 邮件。\n启用 Obsidian 笔记增强? (${obsidianEnabled ? "Y/n" : "y/N"}): `,
  ), obsidianEnabled);
  if (obsidianSelected) {
    const vaultDefault = raw.obsidian?.vault_path || currentConfig.obsidian?.vaultPath || "";
    const emailDirDefault = raw.obsidian?.email_dir || "3-Resources/邮件";
    const digestDefault = currentConfig.obsidian?.dailyDigest === true;
    const vaultPath = (await askImpl(`现有 Obsidian Vault 路径（请输入已存在且可读写的 Vault 根目录）${defaultHint(vaultDefault)}: `)) || vaultDefault;
    const emailDir = (await askImpl(`邮件输出目录（Vault 内相对路径，回车使用 3-Resources/邮件）${defaultHint(emailDirDefault)}: `)) || emailDirDefault;
    if (!vaultPath) throw new Error("启用 Obsidian 时需要提供现有 Vault 路径。");
    updates.obsidian_vault_path = vaultPath;
    updates.obsidian_email_dir = emailDir;
    updates.obsidian_daily_digest = parseChoice(await askImpl(
      `日报邮件摘要笔记：每天把日报摘要 Markdown 写入 Vault（默认不产出；关闭时日报只发飞书与待办）\n产出日报 Obsidian 笔记? (${digestDefault ? "Y/n" : "y/N"}): `,
    ), digestDefault);
  } else if (obsidianEnabled) {
    updates.obsidian_vault_path = "";
    updates.obsidian_email_dir = "";
    updates.obsidian_daily_digest = false;
  }

  const feishuEnabled = Boolean(currentConfig.feishu);
  const feishuSelected = parseChoice(await askImpl(
    `飞书增强：发送巡逻卡片和晨间日报；日报部署时，符合条件的行动项还会同步为飞书任务。需要已安装并登录 lark-cli。\n启用飞书通知增强? (${feishuEnabled ? "Y/n" : "y/N"}): `,
  ), feishuEnabled);
  if (feishuSelected) {
    const openIdDefault = raw.user?.feishu_open_id || currentConfig.feishu?.userId || "";
    const modeDefault = raw.feishu?.as || currentConfig.feishu?.as || "user";
    const openId = (await askImpl(`飞书接收人 open_id（可在飞书开放平台查到；user 模式通常填你自己的，bot 模式无群聊时也填它）${defaultHint(openIdDefault)}: `)) || openIdDefault;
    const mode = (await askImpl(`发送身份 user/bot（user=以你个人的名义发，bot=以应用的名义发）${defaultHint(modeDefault)}: `)) || modeDefault;
    if (!openId) throw new Error("启用飞书时需要提供 open_id。");
    updates.feishu_open_id = openId;
    updates.feishu_mode = mode;
    updates.feishu_chat_id = mode === "bot"
      ? ((await askImpl(`可选群聊 chat_id（仅 bot 模式；填了就发到群里，留空则发给上面的 open_id）${defaultHint(raw.feishu?.chat_id || "")}: `)) || raw.feishu?.chat_id || "")
      : "";
  } else if (feishuEnabled) {
    updates.feishu_open_id = "";
  }

  const automationEnabled = currentConfig.automation?.enabled === true;
  if (!automationEnabled) {
    const automationSelected = parseChoice(await askImpl(
      "这里登记启用意愿。宿主 Agent 会回读并登记日报计划。新计划建议在工作日 08:00（Asia/Shanghai）生成晨间日报。\n启用晨间日报自动化？(y/N) ",
    ), false);
    if (automationSelected) updates.automation_enabled = true;
  }

  return updates;
}

export function formatEnhancementSummary(currentConfig = config) {
  const classification = currentConfig.watched?.senders?.length > 0 || currentConfig.watched?.keywords?.length > 0;
  const automationStatus = checkAutomation(currentConfig.automation).status;
  const automationSummary = {
    disabled: "○ 晨间日报自动化 已关闭（完成）",
    needs_action: "● 晨间日报自动化 已选择，等候宿主 Agent 核验计划",
    external_ready: "✔ 晨间日报自动化 外部计划已验证",
  }[automationStatus];
  const status = (value, message) => value ? `已启用（${message}）` : "已关闭（完成）";
  return [
    `  ${classification ? "✔" : "○"} 分类偏好: ${status(classification, "非 P0 的匹配邮件进入 P1")}`,
    `  ${currentConfig.obsidian ? "✔" : "○"} Obsidian: ${status(currentConfig.obsidian, currentConfig.dailyDigestEnabled ? "日报摘要写入 Vault" : "Vault 已配置，日报不产出笔记")}`,
    `  ${currentConfig.feishu ? "✔" : "○"} 飞书: ${status(currentConfig.feishu, "等待 lark-cli 与发送目标验证")}`,
    `  ${automationSummary}`,
  ].join("\n");
}

function printEnhancementSummary(currentConfig = config) {
  console.log(`\n增强能力终态:\n${formatEnhancementSummary(currentConfig)}`);
}

export function getOnboardStatus(report = runDoctorChecks()) {
  if (report.status === "ready") {
    return createInstallResult({ status: "ready", phase: "verification", checks: report.checks || [], next_actions: [], retryable: false });
  }
  const checks = new Map((report.checks || []).map((check) => [check.id, check]));
  const needs = (id) => checks.get(id)?.status !== "healthy";
  const profileNeedsAction = checks.has("product.profile") && needs("product.profile");
  // An unusable recipient policy used to fall through to "failed / verification" with no
  // action at all, which reported a successful install as a bare failure. It is a policy
  // stage: either nothing is installed yet, or the installed file has to be replaced.
  const policyCheck = checks.get("policy.package");
  const policyNeedsAction = Boolean(policyCheck) && policyCheck.status !== "healthy";
  if (profileNeedsAction || policyNeedsAction) {
    const nextActions = [];
    if (profileNeedsAction) {
      nextActions.push({
        code: "INSTALL_PRIVATE_POLICY_PACKAGE",
        interactive: false,
        secret: false,
        // An upgrade keeps an existing recipient list, so the route that still works is the
        // installer plus the package it can read a profile from — not "drop the zip anywhere".
        command: installerResumeCommand(),
        description: policyCheck?.policy_status === "unavailable"
          ? "当前账户需要组织邮箱配置和收件人策略。请从 GitHub Releases 重新安装 Zy-Mail 原生安装包并完成首次启动向导，或向软件分发方领取策略包后运行 zy-mail policy update <zip>。"
          : "当前账户需要组织邮箱配置。请从 GitHub Releases 重新安装 Zy-Mail 原生安装包并完成首次启动向导，或向软件分发方领取策略包后运行 zy-mail policy update <zip>。已有的收件人名单会原样保留。",
      });
    }
    if (policyNeedsAction && !(profileNeedsAction && policyCheck.policy_status === "unavailable")) {
      nextActions.push(policyCheck.policy_status === "unavailable"
        ? {
            code: "INSTALL_PRIVATE_POLICY_PACKAGE",
            interactive: false,
            secret: false,
            command: "zy-mail policy install <zip>",
            description: "本机还没有收件人名单：向软件分发方领取策略 ZIP 后执行 zy-mail policy install <zip>",
          }
        : policyFailureAction(policyCheck.policy_error || "POLICY_INVALID"));
    }
    return createInstallResult({
      status: "needs_user_action", phase: "policy", checks: report.checks || [],
      next_actions: nextActions, retryable: true,
    });
  }
  if (needs("configuration.file") || needs("configuration.identity")) {
    return createInstallResult({
      status: "needs_user_action", phase: "configuration", checks: report.checks || [],
      next_actions: [{ code: "CONFIG_REQUIRED", interactive: true, secret: false, command: "zy-mail onboard" }], retryable: true,
    });
  }
  if (needs("credentials.backend")) {
    return createInstallResult({
      status: "needs_user_action", phase: "credentials", checks: report.checks || [],
      next_actions: [{ code: "STORE_CREDENTIALS", interactive: true, secret: true, command: "zy-mail onboard" }], retryable: true,
    });
  }
  if (needs("session.file")) {
    return createInstallResult({
      status: "needs_user_action", phase: "authentication", checks: report.checks || [],
      next_actions: [{ code: "COMPLETE_2FA", interactive: true, secret: true, command: report.authentication_mode === "browser" ? "zy-mail login --browser-only" : "zy-mail login" }], retryable: true,
    });
  }
  return createInstallResult({ status: "failed", phase: "verification", checks: report.checks || [], next_actions: [], retryable: true });
}

export function authenticationRecoveryResult(report = runDoctorChecks()) {
  return createInstallResult({
    status: "needs_user_action",
    phase: "authentication",
    checks: report.checks || [],
    next_actions: [{ code: "COMPLETE_2FA", interactive: true, secret: true, command: report.authentication_mode === "browser" ? "zy-mail login --browser-only" : "zy-mail login" }],
    retryable: true,
  });
}

/**
 * Onboarding wizard for Zy-Mail.
 *
 * @param {object} [options]
 * @param {boolean} [options.ifNeeded=false] - Preserve the resumable CLI contract; ready required stages are skipped
 * @param {boolean} [options.enhancementsOnly=false] - Only configure optional enhancements
 */
export async function runOnboard(options = {}) {
  const statusOnly = options.statusOnly ?? false;
  const enhancementsOnly = options.enhancementsOnly ?? false;
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const browserOnly = usesBrowserAuth();

  const initialReport = runDoctorChecks();

  if (statusOnly) return getOnboardStatus(initialReport);

  if (!isTTY) {
    console.log(formatDoctorReport(initialReport));
    if (initialReport.status !== "ready") {
      console.log("\n提示: 当前为非交互式终端，请参考上述提示在交互式终端运行 `zy-mail onboard` 或手动完成配置。");
    }
    return initialReport;
  }

  // The installer spawns this wizard and prints its own state-aware closure two
  // seconds later. This wizard's "then re-run the installer" advice names a
  // different command than that closure does, so the reader gets two plans for
  // one situation; when the installer is driving, it keeps the plan.
  const installerDriven = process.env.ZYMAIL_INSTALLER_DRIVEN === "1";
  const requiredOnly = installerDriven && !enhancementsOnly;
  const stepCount = requiredOnly ? 3 : 4;
  const configExists = existsSync(paths.config);
  const useColor = process.stdout?.isTTY === true && process.env.TERM !== "dumb" && !process.env.NO_COLOR;
  const bold = (v) => (useColor ? `\x1b[1m${v}\x1b[22m` : String(v));
  const dim = (v) => (useColor ? `\x1b[2m${v}\x1b[22m` : String(v));
  const cyan = (v) => (useColor ? `\x1b[36m${v}\x1b[39m` : String(v));
  const green = (v) => (useColor ? `\x1b[32m${v}\x1b[39m` : String(v));
  const yellow = (v) => (useColor ? `\x1b[33m${v}\x1b[39m` : String(v));

  const title = enhancementsOnly
    ? "Zy-Mail 生产力增强配置"
    : requiredOnly
      ? "完成 Zy-Mail 账号配置"
      : configExists
        ? "继续配置 Zy-Mail 邮件自动化工作台"
        : "欢迎使用 Zy-Mail 邮件自动化工作台";
  const subtitle = enhancementsOnly
    ? "按提示选择需要开启的可选功能，回车可保留方括号中的默认值"
    : "按提示填写基础信息，回车可保留方括号中的默认值";
  console.log(`\n${cyan("──────────────────────────────────────────")}`);
  console.log(`  ${cyan("✦")} ${bold(title)}`);
  console.log(`  ${dim(subtitle)}`);
  console.log(`${cyan("──────────────────────────────────────────")}\n`);

  if (initialReport.checks.find((check) => check.id === "product.profile")?.status !== "healthy") {
    console.log("缺少组织运行配置（profile）：请把随包分发的私有策略包放到安装包旁，再重新运行安装器。\n");
    return getOnboardStatus(initialReport);
  }

  if (!enhancementsOnly) {
    // Step 1: Configuration & Identity
    const user = config.user;
    const identityIncomplete = !user.email || !user.name || !user.email.includes("@");

    if (!configExists || identityIncomplete) {
      console.log(`${cyan("▶")} ${bold(`步骤 1/${stepCount} · 填写工作邮箱信息`)}\n`);
      const identity = await collectIdentityConfig({ askImpl: ask, currentConfig: config });
      configureFromObject(identity);
      reloadConfig();
      console.log(`\n${green("✔")} 工作邮箱信息已保存。`);
    } else {
      console.log(`${green("✔")} ${bold(`步骤 1/${stepCount}`)} · 身份配置已就绪 (${user.name} <${user.email}>)`);
    }

    if (!browserOnly) {
      // Step 2: Mailbox password (kept in the OS secure storage)
      let hasPassword = false;
      try {
        const pw = getPassword();
        hasPassword = Boolean(pw);
      } catch {}

      if (!hasPassword) {
        console.log(`\n${cyan("▶")} ${bold(`步骤 2/${stepCount} · 邮箱密码`)}\n`);
        const password = await askSecret("请输入邮箱密码（只保存在本机的安全存储里，不会上传）: ");
        if (password) {
          savePassword(password);
          console.log(`${green("✔")} 密码已保存到本机的安全存储。`);
        } else {
          console.log(`${yellow("⚠")} 没有输入密码，之后可能无法自动登录收邮件。`);
        }
      } else {
        console.log(`${green("✔")} ${bold(`步骤 2/${stepCount}`)} · 邮箱密码已保存。`);
      }
    }

    // Step 3: Session & 2FA Login
    const reportAfterCreds = runDoctorChecks();
    const sessionCheck = reportAfterCreds.checks.find((c) => c.id === "session.file");

    if (sessionCheck?.status !== "healthy") {
      console.log(`\n${cyan("▶")} ${bold(`步骤 3/${stepCount} · 邮箱登录与二次验证（2FA）`)}\n`);
      const shouldLogin = await ask("是否立即启动浏览器，登录一次邮箱并完成二次验证（2FA）？登录成功后 Zy-Mail 就能自动收发邮件。(Y/n): ");
      const wantsLogin = !shouldLogin || ["y", "yes", "是"].includes(shouldLogin.toLowerCase());
      if (!wantsLogin) {
        if (!installerDriven) {
          console.log("\n邮箱登录与可选功能待设置。");
          console.log("下一步：在终端运行 `zy-mail login` 完成登录，然后重新运行安装命令，安装器会接着做完剩下的检查。");
        }
        return authenticationRecoveryResult();
      }
      try {
        const sessionResult = await login({ headless: false, browserOnly });
        const [closingLine, closedLine, continuationLine] = loginCloseLines({ continueInstall: true });
        console.log(`\n${closingLine}`);
        if (sessionResult?.context) {
          try {
            await sessionResult.context.close();
          } finally {
            releaseLock();
          }
        } else {
          releaseLock();
        }
        console.log(`${closedLine} ${continuationLine}`);
      } catch (err) {
        console.warn(`\n${yellow("⚠")} ` + formatLoginError(err));
        if (!installerDriven) {
          console.log("完成登录后请重新运行安装命令，安装器会接着做完剩下的检查。");
        }
        return authenticationRecoveryResult();
      }
    } else {
      console.log(`${green("✔")} ${bold(`步骤 3/${stepCount}`)} · 登录状态已就绪。`);
    }
  }

  if (requiredOnly) return runDoctorChecks();

  const heading = enhancementsOnly ? "设置可选功能" : "步骤 4/4 · 设置可选功能";
  console.log(`\n${cyan("▶")} ${bold(heading)}\n`);
  console.log("这些功能不影响登录和收发邮件，分别用于邮件分级、本地 Obsidian 笔记、飞书通知，以及外部定时自动化。");
  console.log("回车会保留括号中的现有值。分类、Obsidian、飞书可在此处停用，外部自动化的停用同样由本机 Agent 执行。\n");
  const enhancementUpdates = await collectEnhancementConfig();
  if (Object.keys(enhancementUpdates).length > 0) {
    configureFromObject(enhancementUpdates);
    reloadConfig();
    console.log(`\n${green("✔")} 增强能力选择已安全写入配置。`);
  }
  printEnhancementSummary(config);

  const finalReport = runDoctorChecks();
  if (!installerDriven) {
    console.log("\n" + formatDoctorReport(finalReport));
  }
  return finalReport;
}
