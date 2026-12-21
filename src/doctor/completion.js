import { constants as fsConstants, accessSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { config } from "../config.js";
import { paths } from "../paths.js";
import { discoverDesktopAttach } from "../auth/desktop-attach.js";
import { usesBrowserAuth } from "../auth/mode.js";
import { pingSession } from "../auth/session-health.js";
import { discoverInstalledLarkCli, isAllowedLarkCli } from "../integrations/lark-cli.js";
import { readUserServiceStatus } from "../platform/index.js";
import { installPaths } from "../install/paths.js";
import { installerCommand, installerResumeCommand, safeSpawnSync } from "../install/process.js";
import { replacePolicyCommand } from "../install/policy-actions.js";
import { detectSkillHosts } from "../platform/skills/hosts.js";
import { inspectDshPlugin } from "../platform/skills/dsh-plugin.js";
import { getPolicyStatus } from "../policy/recipient-policy.js";
import { getProductProfileStatus } from "../product-profile.js";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1_000;
const FIVE_MINUTES_MS = 5 * 60 * 1_000;
const POLICY_EXPIRY_WARNING_MS = 30 * 24 * 60 * 60 * 1_000;
const AUTOMATION_SETUP = "打开这台电脑上支持定时任务的 Agent，在聊天框里发一条消息，请它帮你设置。例如「请用 Zy-Mail Skill 帮我设置晨间日报定时任务，每周一至周五早上 8 点（北京时间）运行。请核对并登记任务，再告诉我设置结果。」";
const AUTOMATION_VERIFY = "在原 Agent 的聊天框里发一条消息。例如「请用 Zy-Mail Skill 核对我原有的晨间日报定时任务。请保留现有的重复规则、时间和时区，登记核对结果并告诉我。」";

function action(code, command, { interactive = false, secret = false, ...details } = {}) {
  return { code, command, interactive, secret, ...details };
}

function uniqueActions(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = `${item.code}\0${item.command}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readSession(pathsImpl) {
  try {
    const parsed = JSON.parse(readFileSync(pathsImpl.session, "utf8"));
    return parsed?.sid && parsed?.cookieString ? parsed : null;
  } catch {
    return null;
  }
}

export async function checkWebuiHealth({ port, localApiToken, fetchImpl = globalThis.fetch, timeoutMs = 5_000 } = {}) {
  const url = `http://127.0.0.1:${port}/api/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = typeof localApiToken === "string" && localApiToken
      ? { "x-coremail-local-token": localApiToken }
      : undefined;
    const response = await fetchImpl(url, {
      signal: controller.signal,
      redirect: "error",
      ...(headers ? { headers } : {}),
    });
    if (!response.ok) return { ok: false, url, error: `HTTP ${response.status}` };
    const body = await response.json();
    return body?.status === "ok"
      ? { ok: true, url }
      : { ok: false, url, error: "unexpected health response" };
  } catch {
    return { ok: false, url, error: "localhost health unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

function installedSkillReady(home = homedir()) {
  const hosts = detectSkillHosts({ home });
  if (hosts.some((host) => host.deployable !== false && existsSync(join(host.path, "SKILL.md")))) {
    return true;
  }
  if (hosts.some((host) => host.id === "dsh")) {
    return inspectDshPlugin({ home }).ready === true;
  }
  return false;
}

function isWithin(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function checkObsidian(obsidian, { statImpl = statSync, accessImpl = accessSync } = {}) {
  if (!obsidian) {
    return { id: "obsidian", status: "disabled", message: "Obsidian 增强未启用", action: null };
  }
  try {
    if (!statImpl(obsidian.vaultPath).isDirectory()) throw new Error("not-directory");
    accessImpl(obsidian.vaultPath, fsConstants.R_OK | fsConstants.W_OK);
    for (const path of [obsidian.emailDir, obsidian.personDir, obsidian.systemDir, obsidian.dailyNotesDir].filter(Boolean)) {
      if (!isWithin(obsidian.vaultPath, path)) throw new Error("outside-vault");
    }
    return { id: "obsidian", status: "ready", message: "Obsidian Vault 可读写且输出目录位于 Vault 内", action: null };
  } catch {
    return {
      id: "obsidian",
      status: "needs_action",
      message: "Obsidian Vault 需要选择现有可读写目录",
      action: "zy-mail onboard --enhancements",
    };
  }
}

function checkFeishu(feishu, {
  resolveCliImpl = (value) => discoverInstalledLarkCli({ legacyValue: value }),
  runCommandImpl = safeSpawnSync,
  platform = process.platform,
} = {}) {
  if (!feishu) {
    return { id: "feishu", status: "disabled", message: "飞书增强未启用", action: null };
  }
  if (!new Set(["user", "bot"]).has(feishu.as)) {
    return { id: "feishu", status: "needs_action", message: "飞书身份模式需要设为 user 或 bot", action: "zy-mail onboard --enhancements", action_code: "CONFIGURE_FEISHU" };
  }
  if (!isAllowedLarkCli(feishu.cli)) {
    return { id: "feishu", status: "needs_action", message: "飞书需要从组织批准的软件源安装受支持的 lark-cli", action: "lark-cli --version", action_code: "INSTALL_LARK_CLI" };
  }
  const cli = resolveCliImpl(feishu.cli);
  if (!cli || !isAllowedLarkCli(cli)) {
    return { id: "feishu", status: "needs_action", message: "尚未找到可用的 lark-cli；请从组织批准的软件源安装", action: "lark-cli --version", action_code: "INSTALL_LARK_CLI" };
  }
  let result;
  try {
    result = runCommandImpl(cli, ["auth", "status", "--verify", "--json"], {
      encoding: "utf8",
      timeout: 10_000,
      platform,
    });
  } catch {
    result = { status: null };
  }
  if (result?.status !== 0) {
    return { id: "feishu", status: "needs_action", message: "lark-cli 已安装，完成登录后即可启用飞书", action: "lark-cli auth login", action_code: "AUTHENTICATE_LARK_CLI" };
  }
  return { id: "feishu", status: "ready", message: "飞书 CLI 与登录状态已验证", action: null };
}

export function getAutomationVerification(automation, now = new Date()) {
  if (!automation || automation.enabled === false) {
    return { status: "disabled", hasPlanHint: false, expired: false, verifiedAt: null };
  }
  const verifiedAt = typeof automation.verifiedAt === "string" ? Date.parse(automation.verifiedAt) : NaN;
  const validTimestamp = Number.isFinite(verifiedAt);
  const hasPlanHint = typeof automation.dailyScheduleId === "string" && !!automation.dailyScheduleId.trim();
  const hasProvider = typeof automation.provider === "string" && !!automation.provider.trim();
  const complete = hasProvider && hasPlanHint && validTimestamp;
  const age = now.getTime() - verifiedAt;
  const expired = complete && age > THIRTY_DAYS_MS;
  return {
    status: !complete || age < -FIVE_MINUTES_MS || expired ? "needs_action" : "external_ready",
    hasPlanHint,
    expired,
    verifiedAt: validTimestamp ? new Date(verifiedAt).toISOString() : null,
  };
}

export function checkAutomation(automation, now = new Date()) {
  const { status, hasPlanHint } = getAutomationVerification(automation, now);
  if (status === "disabled") {
    return { id: "automation", status: "disabled", message: "晨间日报自动化未启用", action: null };
  }
  if (status === "needs_action") {
    return {
      id: "automation",
      status: "needs_action",
      message: "晨间日报自动化需要计划 ID 和最近 30 天内的回读验证",
      action: hasPlanHint ? AUTOMATION_VERIFY : AUTOMATION_SETUP,
      action_code: "HANDOFF_AUTOMATION_TO_AGENT",
    };
  }
  return {
    id: "automation",
    status: "external_ready",
    message: `晨间日报计划已由 ${automation.provider} 验证`,
    action: null,
  };
}

export function automationHandoffAction(automationCheck) {
  return automationCheck?.status === "needs_action" ? action("HANDOFF_AUTOMATION_TO_AGENT", automationCheck.action, {
    interactive: true,
    skill_reference: "references/automation-handoff.md",
    description: "在本机 Agent 中设置晨间日报或核对原计划。登记后执行在线诊断。",
  }) : null;
}

function mailboxResult(ping) {
  if (ping?.ok) {
    return { status: "ready", checked_online: true, message: "邮箱在线登录验证通过", action: null };
  }
  if (ping?.reason === "api-rejected" || ping?.reason === "missing-session") {
    return { status: "needs_action", checked_online: true, message: "邮箱需要重新登录认证", action: "zy-mail login" };
  }
  return { status: "unknown", checked_online: true, message: "暂时无法完成邮箱在线验证，可以稍后重试", action: "zy-mail doctor --online" };
}

function completionPhase({ baseline, profile, mailbox, policy, enhancements }) {
  if (profile.status !== "ready") return "policy";
  if (baseline.status !== "ready") return "verification";
  if (mailbox.status === "needs_action") return "authentication";
  if (mailbox.status === "unknown") return "verification";
  if (policy.status !== "ready") return "policy";
  if (enhancements.some((item) => item.status === "needs_action" || item.status === "unknown")) return "enhancements";
  return "verification";
}

export async function runCompletionChecks({
  localReport,
  session,
  pingImpl = pingSession,
  webuiHealthImpl = checkWebuiHealth,
  desktopAttachImpl = discoverDesktopAttach,
  serviceReadyImpl,
  skillReadyImpl = installedSkillReady,
  configImpl = config,
  pathsImpl = paths,
  migrationState = null,
  statImpl = statSync,
  accessImpl = accessSync,
  resolveCliImpl = (value) => discoverInstalledLarkCli({ legacyValue: value }),
  runCommandImpl = safeSpawnSync,
  policyStatusImpl = getPolicyStatus,
  profileStatusImpl = getProductProfileStatus,
  now = () => new Date(),
  platform = process.platform,
  } = {}) {
  const browserOnly = localReport?.authentication_mode === "browser" || usesBrowserAuth(pathsImpl.data);
  const local = localReport || { status: "action_required", checks: [] };
  const browserIdentityMissing = browserOnly && local.checks.some((item) =>
    item.id === "configuration.identity" && item.status !== "healthy");
  const installCommand = installerCommand(platform);
  let profileStatus;
  try { profileStatus = profileStatusImpl(); }
  catch { profileStatus = { status: "invalid", available: false }; }
  let policyStatus;
  try { policyStatus = policyStatusImpl(); }
  catch { policyStatus = { status: "invalid", available: false, policy_version: null, expires_at: null }; }
  const checkedAt = new Date(now());
  const expiryMs = Date.parse(policyStatus.expires_at || "");
  const policyExpiresSoon = policyStatus.status === "ready"
    && Number.isFinite(expiryMs)
    && expiryMs > checkedAt.getTime()
    && expiryMs - checkedAt.getTime() <= POLICY_EXPIRY_WARNING_MS;
  const profile = {
    status: profileStatus.status === "ready" ? "ready" : "needs_action",
    available: profileStatus.status === "ready",
    message: profileStatus.status === "ready"
      ? "组织运行配置（profile）已就绪"
      : "组织运行配置（profile）尚未安装；请从 GitHub Releases 重新安装 Zy-Mail 原生安装包并完成首次启动向导",
    action: profileStatus.status === "ready" ? null : installerResumeCommand(platform),
  };
  const policy = {
    status: policyStatus.status === "ready" ? "ready" : "needs_action",
    available: policyStatus.status === "ready",
    policy_version: policyStatus.policy_version || null,
    expires_at: policyStatus.expires_at || null,
    warning: policyExpiresSoon ? "expires_soon" : null,
    message: policyStatus.status === "ready"
      ? `私有收件策略已就绪（版本 ${policyStatus.policy_version}）`
      : "私有收件策略不可用；发送将在策略安装并验证前停止",
    action: policyStatus.status === "ready"
      ? null
      : policyStatus.status === "unavailable" ? installerResumeCommand(platform) : replacePolicyCommand(platform),
  };
  const persisted = session === undefined ? readSession(pathsImpl) : session;
  const mailbox = profile.status !== "ready"
    ? {
      status: "needs_action",
      checked_online: false,
      code: "PROFILE_UNAVAILABLE",
      message: "邮箱连接配置（profile）尚未安装，暂不尝试连接",
      action: installerResumeCommand(platform),
    }
    : browserIdentityMissing
      ? {
        status: "needs_action",
        checked_online: false,
        code: "CONFIG_REQUIRED",
        message: "请先填写姓名和邮箱，再继续浏览器登录",
        action: "zy-mail onboard",
      }
      : mailboxResult(await pingImpl(persisted));
  const authenticationCommand = browserOnly ? "zy-mail login --browser-only" : "zy-mail login";
  if (mailbox.status === "needs_action" && mailbox.checked_online) mailbox.action = authenticationCommand;
  const incomplete = local.checks.filter((item) => item.required && item.status !== "healthy");
  const onlyOnlineSessionPending = browserOnly && incomplete.length > 0 && incomplete.every((item) => item.id === "session.file");
  const baselineChecks = [];
  if (local.status !== "ready" && !onlyOnlineSessionPending) {
    baselineChecks.push({ id: "doctor.local", status: "needs_action", message: "本地必需检查尚未全部通过", action: "zy-mail doctor" });
  }
  baselineChecks.push(skillReadyImpl()
    ? { id: "skill.registration", status: "ready", message: "AI 助手技能（Agent Skill）已注册", action: null }
    : { id: "skill.registration", status: "needs_action", message: "AI 助手技能（Agent Skill）需要重新注册", action: installCommand });
  let desktopAttach = null;
  if (profile.status === "ready" && !serviceReadyImpl) {
    try {
      desktopAttach = await desktopAttachImpl({ dataDir: join(pathsImpl.home, "run") });
    } catch {
      desktopAttach = null;
    }
  }
  const attachedPort = Number.isInteger(desktopAttach?.port) && desktopAttach.port > 0
    ? desktopAttach.port : null;
  const attachedToken = typeof desktopAttach?.localApiToken === "string" && desktopAttach.localApiToken
    ? desktopAttach.localApiToken : null;
  const attachedService = Boolean(attachedPort && attachedToken);
  const serviceState = profile.status !== "ready"
    ? { ok: false, code: "PROFILE_UNAVAILABLE", registered: false, enabled: false, active: false }
    : attachedService
      ? { ok: true, manager: "desktop-app", registered: true, enabled: true, active: true }
      : await (serviceReadyImpl
      ? serviceReadyImpl()
      : readUserServiceStatus({
        paths: installPaths({
          home: homedir(),
          xdgDataHome: process.env.XDG_DATA_HOME,
          localAppData: process.env.LOCALAPPDATA,
          appData: process.env.APPDATA,
          platform: process.platform,
          zymailHome: pathsImpl.home,
        }),
      }));
  const nativeServiceReady = serviceState?.ok && (!browserOnly ||
    serviceState.registered === true && serviceState.enabled === true && serviceState.active === true);
  baselineChecks.push(nativeServiceReady
    ? {
      id: "webui.service",
      status: "ready",
      message: attachedService
        ? "WebUI App 内嵌服务正在运行"
        : `WebUI ${serviceState.manager} 服务已注册、启用并运行`,
      action: null,
    }
    : {
      id: "webui.service",
      status: "needs_action",
      message: `WebUI 后台服务还没就绪（已注册=${Boolean(serviceState?.registered)}，开机自启=${Boolean(serviceState?.enabled)}，运行中=${Boolean(serviceState?.active)}）`,
       action: installCommand,
    });
  const webui = await webuiHealthImpl({
    port: attachedService ? attachedPort : configImpl.webui?.port ?? 12345,
    ...(attachedService ? { localApiToken: attachedToken } : {}),
  });
  baselineChecks.push(webui?.ok
    ? { id: "webui.health", status: "ready", message: "WebUI 页面服务健康检查通过", action: null }
    : { id: "webui.health", status: "needs_action", message: "WebUI 服务需要修复", action: installCommand });
  if (migrationState && migrationState.status !== "current") {
    const incompatible = migrationState.status === "checksum_mismatch" || migrationState.status === "unknown_migration";
    baselineChecks.push({
      id: "database.migrations",
      status: migrationState.status === "unavailable" ? "unknown" : "needs_action",
      message: incompatible ? "本地 SQLite migration checksum 需要复核" : "本地 SQLite migration 尚未完成",
      action: incompatible ? "zy-mail migrate --dry-run" : "zy-mail migrate --repair",
    });
  }
  const baseline = {
    status: baselineChecks.every((item) => item.status === "ready") ? "ready" : "needs_action",
    checks: baselineChecks,
  };

  const watched = configImpl.watched || { senders: [], keywords: [] };
  const classificationEnabled = watched.senders?.length > 0 || watched.keywords?.length > 0;
  const enhancements = [
    classificationEnabled
      ? { id: "classification", status: "ready", message: "关注发件人与关键词偏好已配置", action: null }
      : { id: "classification", status: "disabled", message: "分类偏好增强未启用，标准 P0/P2 分类保持可用", action: null },
    checkObsidian(configImpl.obsidian, { statImpl, accessImpl }),
    checkFeishu(configImpl.feishu, { resolveCliImpl, runCommandImpl, platform }),
    checkAutomation(configImpl.automation, checkedAt),
  ];

  const statuses = [baseline.status, mailbox.status, policy.status, ...enhancements.map((item) => item.status)];
  const overall = statuses.includes("needs_action")
    ? "needs_action"
    : statuses.includes("unknown") ? "unknown" : "ready";
  const nextActions = [];
  if (profile.status !== "ready" || policy.status !== "ready") {
    nextActions.push(action("INSTALL_INTERNAL_PROFILE_POLICY", installerResumeCommand(platform), {
      description: "请从 GitHub Releases 重新安装 Zy-Mail 原生安装包并完成首次启动向导；已有收件人名单会原样保留。若手里只有策略包，执行 zy-mail policy update <zip>",
    }));
  }
  if (browserIdentityMissing && profile.status === "ready" && policy.status === "ready") {
    nextActions.push(action("CONFIG_REQUIRED", "zy-mail onboard", { interactive: true }));
  } else if (baseline.status !== "ready") nextActions.push(action("REPAIR_BASELINE", installCommand));
  if (migrationState && migrationState.status !== "current") {
    const incompatible = migrationState.status === "checksum_mismatch" || migrationState.status === "unknown_migration";
    nextActions.push(action(
      incompatible ? "INSPECT_MIGRATION_STATE" : "REPAIR_DATABASE_MIGRATIONS",
      incompatible ? "zy-mail migrate --dry-run" : "zy-mail migrate --repair",
    ));
  }
  if (!browserIdentityMissing && profile.status === "ready" && mailbox.status === "needs_action") {
    nextActions.push(action("COMPLETE_2FA", authenticationCommand, { interactive: true, secret: !browserOnly }));
  }
  else if (mailbox.status === "unknown") nextActions.push(action("RETRY_ONLINE_VERIFICATION", "zy-mail doctor --online"));
  if (enhancements.some((item) => item.status === "needs_action" && (item.id === "obsidian" || item.action_code === "CONFIGURE_FEISHU"))) {
    nextActions.push(action("CONFIGURE_ENHANCEMENTS", "zy-mail onboard --enhancements", { interactive: true }));
  }
  const feishu = enhancements.find((item) => item.id === "feishu");
  if (feishu?.status === "needs_action" && feishu.action_code === "INSTALL_LARK_CLI") {
    nextActions.push(action("INSTALL_LARK_CLI", "lark-cli --version", {
      interactive: true,
      description: "从组织批准的软件源安装 lark-cli，验证版本后运行 lark-cli auth login，再执行 zy-mail doctor --online",
    }));
  } else if (feishu?.status === "needs_action" && feishu.action_code === "AUTHENTICATE_LARK_CLI") {
    nextActions.push(action("AUTHENTICATE_LARK_CLI", "lark-cli auth login", { interactive: true }));
  }
  const automationAction = automationHandoffAction(enhancements.find((item) => item.id === "automation"));
  if (automationAction) nextActions.push(automationAction);

  const coreReady = baseline.status === "ready" && mailbox.status === "ready";
  const policyReady = policy.status === "ready";
  const sendReady = coreReady && policyReady;
  const enhancementsReady = enhancements.every((item) => item.status !== "needs_action" && item.status !== "unknown");

  const roots = typeof pathsImpl.publicDataRoots === "function"
    ? pathsImpl.publicDataRoots()
    : { data_root: pathsImpl.data, attachments_root: pathsImpl.attachments };
  const report = {
    overall,
    ...roots,
    core_ready: coreReady,
    profile_ready: profile.status === "ready",
    policy_ready: policyReady,
    send_ready: sendReady,
    enhancements_ready: enhancementsReady,
    migration_state: migrationState,
    baseline,
    profile,
    policy,
    mailbox,
    enhancements,
    next_actions: uniqueActions(nextActions),
  };
  report.phase = browserIdentityMissing && profile.status === "ready" && policy.status === "ready"
    ? "configuration" : completionPhase(report);
  return report;
}

export function formatCompletionReport(report) {
  const lines = ["\n=== Zy-Mail 完整终态验收 ===\n"];
  lines.push(`  ${report.core_ready ? "✔" : "●"} 核心系统: ${report.core_ready ? "ready" : "needs_action"}`);
  lines.push(`  ${report.policy_ready ? "✔" : "●"} 私有策略: ${report.policy_ready ? "ready" : "needs_action"}`);
  lines.push(`  ${report.send_ready ? "✔" : "●"} 发送能力: ${report.send_ready ? "ready" : "needs_action"}`);
  if (report.policy?.warning === "expires_soon") lines.push("  ▲ 私有策略将在 30 天内过期，请安排下一版策略包");
  lines.push(`  ${report.enhancements_ready ? "✔" : "●"} 已选增强: ${report.enhancements_ready ? "ready" : "needs_action"}`);
  lines.push(`  ${report.baseline.status === "ready" ? "✔" : "●"} 基础环境: ${report.baseline.status}`);
  lines.push(`  ${report.mailbox.status === "ready" ? "✔" : "●"} 邮箱在线: ${report.mailbox.status}`);
  for (const item of report.enhancements) {
    const icon = item.status === "ready" || item.status === "external_ready" ? "✔" : item.status === "disabled" ? "○" : "●";
    lines.push(`  ${icon} ${item.id}: ${item.status} — ${item.message}`);
  }
  lines.push(`\n  完成状态: ${report.overall}\n`);
  return lines.join("\n");
}
