import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { paths } from "../paths.js";
import { config } from "../config.js";
import { usesBrowserAuth } from "../auth/mode.js";
import { getPassword } from "../auth/credentials.js";
import { probeBrowserRuntime } from "../auth/browser-runtime.js";
import { isDesktopAppManagedRuntime } from "../install/runtime-source.js";
import { classify, nodeVersion } from "../../scripts/check-node.js";
import { installerCommand, installerResumeCommand } from "../install/process.js";
import { replacePolicyCommand } from "../install/policy-actions.js";
import { inspectWebuiService } from "../platform/services/webui-service.js";
import { createDatabase } from "../db/driver.js";
import { readSchemaState } from "../db/schema-v2.js";
import { TOKENIZER_VERSION } from "../knowledge/tokenizer.js";
import { readHindsightProjectionStatus } from "../integrations/hindsight/status.js";
import { getPolicyStatus } from "../policy/recipient-policy.js";
import { getProductProfileStatus } from "../product-profile.js";

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Tables that must exist for the local mail pipeline to function.
 * Their absence means the database was never migrated (or was truncated),
 * which is an incomplete schema — not a healthy install (ISS-026).
 */
const REQUIRED_DB_TABLES = Object.freeze([
  "schema_migrations",
  "emails",
  "classifications",
  "action_items",
  "attachments",
  "pipeline_cursors",
  "pipeline_runs",
]);

/**
 * A session is only provably maintained when some offline evidence
 * (session file `savedAt` or the WebUI heartbeat row in `webui_sync_state`)
 * is fresher than this window. Anything older is `stale`, missing is
 * `unknown` — never `healthy` (ISS-026).
 */
const SESSION_MAINTENANCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function readSessionHeartbeat(db) {
  try {
    const row = db.prepare("SELECT last_success_at FROM webui_sync_state WHERE kind = 'session'").get();
    return row?.last_success_at || null;
  } catch {
    // Older or partial schema without the heartbeat table.
    return null;
  }
}

/**
 * Read-only inspection of the local SQLite database. Never creates,
 * migrates, or writes anything: opening fails on a missing/corrupt file,
 * and every statement here is a SELECT/PRAGMA read.
 */
function inspectLocalDatabase(dbPath) {
  const evidence = {
    exists: existsSync(dbPath),
    openable: false,
    error: null,
    missingTables: [],
    integrity: null,
    sessionLastSuccessAt: null,
  };
  if (!evidence.exists) return evidence;
  let db;
  try {
    db = createDatabase(dbPath, { readonly: true });
    evidence.openable = true;
    const tablePresent = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    evidence.missingTables = REQUIRED_DB_TABLES.filter((table) => !tablePresent.get(table));
    if (evidence.missingTables.length === 0) {
      const quickCheck = db.prepare("PRAGMA quick_check(1)").get();
      evidence.integrity = String(quickCheck?.quick_check ?? "unknown");
    }
    evidence.sessionLastSuccessAt = readSessionHeartbeat(db);
  } catch (error) {
    evidence.error = String(error?.message || error).slice(0, 200);
  } finally {
    try { db?.close(); } catch { /* already closed or never opened */ }
  }
  return evidence;
}

/** Age of the freshest parseable timestamp, or null when none is usable. */
function freshestEvidenceAgeMs(nowMs, ...rawTimestamps) {
  const parsed = rawTimestamps
    .map((value) => Date.parse(String(value ?? "")))
    .filter((value) => Number.isFinite(value));
  if (parsed.length === 0) return null;
  return nowMs - Math.max(...parsed);
}

function formatEvidenceAge(ageMs) {
  const minutes = Math.max(0, Math.round(ageMs / 60_000));
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

function chromiumLaunchReady(packageRoot = PKG_ROOT) {
  return probeBrowserRuntime({ packageRoot }).ok;
}

/**
 * Executes read-only diagnostics for Zy-Mail components and services.
 * Strictly avoids network pings, browser popups, or state mutation.
 *
 * @returns {{ status: "ready" | "action_required" | "degraded", checks: Array<{ id: string, status: string, required: boolean, message: string, action: string | null }> }}
 */
/**
 * 宿主 bundle（`packages/dsh-mail`）只在安装后才会被宿主 import，它自己锁住所驱动的产品版本。
 * 读出来只为了比对，不加载任何宿主代码。
 */
function readHostBundle(packageRoot) {
  const manifestPath = join(packageRoot, "packages", "dsh-mail", "package.json");
  if (!existsSync(manifestPath)) return { state: "absent", manifestPath };
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    return {
      state: "present",
      manifestPath,
      version: typeof manifest.version === "string" ? manifest.version : null,
      dependency: typeof manifest.dependencies?.zymail === "string" ? manifest.dependencies.zymail : null,
    };
  } catch {
    return { state: "unreadable", manifestPath };
  }
}

function productVersionOf(packageRoot) {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

function checkConfiguration() {
  const checks = [];
  const configExists = existsSync(paths.config);
  checks.push({
    id: "configuration.file",
    status: configExists ? "healthy" : "needs_action",
    required: true,
    message: configExists
      ? `配置文件存在 (${paths.config})`
      : `未找到配置文件 (${paths.config})`,
    action: configExists ? null : "zy-mail onboard --if-needed",
  });

  const user = config.user;
  const identityOk = Boolean(user.email && user.name && user.email.includes("@"));
  checks.push({
    id: "configuration.identity",
    status: identityOk ? "healthy" : "needs_action",
    required: true,
    message: identityOk
      ? `用户身份已配置 (${user.name} <${user.email}>)`
      : "用户身份未配置或不完整（缺姓名或工作邮箱）",
    action: identityOk ? null : "zy-mail onboard",
  });
  return checks;
}

function checkSessionFile({ nowMs, sessionLastSuccessAt, readHeartbeatIfNeeded }) {
  // Session file — non-empty fields are not proof of an active session.
  // Healthy requires clear, non-expired recent maintenance evidence;
  // doctor never pings, refreshes, or launches a browser to obtain it.
  const sessionExists = existsSync(paths.session);
  let sessionFieldsOk = false;
  let sessionSid = "";
  let sessionSavedAt = null;
  if (sessionExists) {
    try {
      const data = JSON.parse(readFileSync(paths.session, "utf-8"));
      if (data.sid && data.cookieString) {
        sessionFieldsOk = true;
        sessionSid = String(data.sid);
        sessionSavedAt = data.savedAt ?? null;
      }
    } catch {}
  }
  let sessionStatus = "needs_action";
  let sessionMessage = "登录状态缺失或已失效，需要重新登录";
  if (sessionFieldsOk) {
    const sidLabel = `sid: ${sessionSid.slice(0, 10)}...`;
    let evidenceAgeMs = freshestEvidenceAgeMs(nowMs, sessionSavedAt, sessionLastSuccessAt);
    if (readHeartbeatIfNeeded && (evidenceAgeMs === null || evidenceAgeMs > SESSION_MAINTENANCE_MAX_AGE_MS)) {
      evidenceAgeMs = freshestEvidenceAgeMs(nowMs, sessionSavedAt, readHeartbeatIfNeeded());
    }
    if (evidenceAgeMs === null) {
      sessionStatus = "unknown";
      sessionMessage = `已保存登录状态 (${sidLabel})，但缺少最近活跃记录，无法确认是否仍然有效`;
    } else if (evidenceAgeMs <= SESSION_MAINTENANCE_MAX_AGE_MS) {
      sessionStatus = "healthy";
      sessionMessage = `已保存登录状态 (${sidLabel})，最近活跃记录为 ${formatEvidenceAge(evidenceAgeMs)}`;
    } else {
      sessionStatus = "stale";
      sessionMessage = `已保存登录状态 (${sidLabel})，但最近活跃记录为 ${formatEvidenceAge(evidenceAgeMs)}，超过 24 小时，无法确认是否仍然有效，建议重新登录`;
    }
  }
  return {
    id: "session.file",
    status: sessionStatus,
    required: true,
    message: sessionMessage,
    action: sessionStatus === "healthy" ? null : "zy-mail login",
  };
}

function readSetupHeartbeat() {
  let db;
  try {
    // The host polls this status during setup. A busy database should return
    // the evidence from the session file rather than stall the panel.
    db = createDatabase(paths.db, { readonly: true, timeout: 0 });
    return readSessionHeartbeat(db);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed or never opened */ }
  }
}

/** Reports only the local configuration and session state used by the setup panel. */
export function runSetupChecks() {
  const checks = [
    ...checkConfiguration(),
    checkSessionFile({ nowMs: Date.now(), readHeartbeatIfNeeded: readSetupHeartbeat }),
  ];
  return { checks: checks.map(({ id, status }) => ({ id, status })) };
}

export function runDoctorChecks({ packageRoot = PKG_ROOT, browserReadyImpl = chromiumLaunchReady, desktopManagedRuntimeImpl = isDesktopAppManagedRuntime, passwordImpl = getPassword, platform = process.platform, pendingDatabaseCutover = false, workspaceDb, hindsightConfig = config.hindsight, hindsightAccount = config.credentials.account, hindsightStatePath = paths.hindsightSyncState } = {}) {
  const installCommand = installerCommand(platform);
  const checks = [];

  // Organization endpoints and service identifiers are supplied by the
  // private data package. A public-only install must stop before it attempts
  // to connect to the placeholder profile.
  const profileStatus = getProductProfileStatus();
  checks.push({
    id: "product.profile",
    status: profileStatus.status === "ready" ? "healthy" : "needs_action",
    required: true,
    message: profileStatus.status === "ready"
      ? "运行 profile 已就绪"
      : "组织运行配置（profile）尚未安装，请从 GitHub Releases 重新安装 Zy-Mail 原生安装包并完成首次启动向导",
    // A read-only status command cannot install anything, so it is not a valid next step.
    action: profileStatus.status === "ready" ? null : installerResumeCommand(platform),
  });

  // 宿主集成：bundle 版本与产品版本不一致时，宿主会拒绝加载插件（VERSION_MISMATCH），
  // 而安装与完成判定都已经通过，所以这里必须自己报出来。
  const hostBundle = readHostBundle(packageRoot);
  const productVersion = productVersionOf(packageRoot);
  const hostBundleMatches = hostBundle.state === "present"
    && hostBundle.version !== null
    && hostBundle.version === productVersion
    && hostBundle.dependency === productVersion;
  checks.push({
    id: "integration.dsh_mail",
    status: hostBundle.state === "absent" ? "unknown" : hostBundleMatches ? "healthy" : "needs_action",
    required: false,
    message: hostBundle.state === "absent"
      ? "未检测到宿主集成 bundle（本安装不含 DSH 插件）"
      : hostBundle.state === "unreadable"
        ? `宿主集成 bundle 的版本声明无法读取（${hostBundle.manifestPath}）`
        : hostBundleMatches
          ? `宿主集成 bundle 与产品版本一致（${productVersion}）`
          : `宿主集成 bundle 声明 ${hostBundle.version ?? "未知"}（zymail ${hostBundle.dependency ?? "未知"}），产品为 ${productVersion ?? "未知"}；宿主会拒绝加载该插件`,
    action: hostBundle.state === "absent" || hostBundleMatches ? null : installerResumeCommand(platform),
  });

  let policyStatus;
  try { policyStatus = getPolicyStatus(); }
  catch { policyStatus = { status: "invalid", available: false, policy_version: null, expires_at: null }; }
  checks.push({
    id: "policy.package",
    status: policyStatus.status === "ready" ? "healthy" : "needs_action",
    required: false,
    message: policyStatus.status === "ready"
      ? `私有收件策略已就绪（版本 ${policyStatus.policy_version}）`
      : "私有收件策略不可用；发送将在策略安装并验证前停止",
    policy_status: policyStatus.status,
    ...(policyStatus.status === "ready" ? {} : { policy_error: policyStatus.status === "expired" ? "POLICY_EXPIRED" : (policyStatus.status === "invalid" ? "POLICY_INVALID" : "POLICY_UNAVAILABLE") }),
    action: policyStatus.status === "ready"
      ? null
      : policyStatus.status === "unavailable" ? installerResumeCommand(platform) : replacePolicyCommand(platform),
  });

  // The WebUI service was never inspected here, so the agent report's
  // `components.service.status` was hard-wired to "unknown" — including on
  // machines where the service was demonstrably running. A missing service is
  // not a blocker (the CLI works without it), but reporting its real state is
  // what makes doctor trustworthy.
  try {
    const service = inspectWebuiService({ platform: process.platform, home: homedir(), paths });
    // A running job under this manager's service name is not proof that it
    // serves *this* profile: launchd and systemd identify it by a fixed name,
    // so a second installation (a different ZYMAIL_HOME) sees the first one's
    // process as active while its own definition does not exist. Reporting
    // that state as healthy is how doctor and `zy-mail webui status` end up
    // disagreeing; `registered` is what ties the job to this data directory.
    const ownedByThisProfile = Boolean(service.registered) && Boolean(service.active);
    checks.push({
      id: "webui.service",
      status: ownedByThisProfile ? "healthy" : "needs_action",
      required: false,
      message: ownedByThisProfile
        ? `WebUI 服务正在运行（${service.manager}）`
        : service.active
          ? "WebUI 服务正在运行，但它属于另一个 Zy-Mail 配置目录；当前配置下打开邮件时会注册并接管它"
          : service.registered
            ? "WebUI 服务已安装但未运行；打开邮件前需要启动它"
            : "WebUI 服务未安装；打开邮件时会自动安装",
      action: ownedByThisProfile ? null : "zy-mail webui start",
      manager: service.manager,
      registered: Boolean(service.registered),
      enabled: Boolean(service.enabled),
      active: Boolean(service.active),
    });
  } catch {
    checks.push({
      id: "webui.service",
      status: "unknown",
      required: false,
      message: "无法读取 WebUI 服务状态",
      action: null,
    });
  }

  // 1. Node.js version
  const nodeInfo = nodeVersion();
  const nodeTier = classify(nodeInfo);
  const nodeHealthy = nodeTier.tier !== "required";
  checks.push({
    id: "node.version",
    status: nodeHealthy ? "healthy" : "failed",
    required: true,
    message: nodeHealthy
      ? `Node.js 版本符合要求 (${process.versions.node})`
      : `Node.js 版本过低 (${process.versions.node})，需要 >= 22.16.0；推荐最新 Node.js 24 LTS`,
    action: nodeHealthy ? null : "node scripts/check-node.js",
  });

  // 2. The App bundle uses system WebView; standalone CLI installs still need
  // a real Playwright launch, not merely an executable path.
  const desktopManagedRuntime = desktopManagedRuntimeImpl({ packageRoot });
  const browserReady = !desktopManagedRuntime && nodeHealthy && browserReadyImpl(packageRoot);
  checks.push({
    id: "browser.chromium",
    status: desktopManagedRuntime ? "healthy" : browserReady ? "healthy" : "needs_action",
    required: !desktopManagedRuntime,
    message: desktopManagedRuntime
      ? "桌面 App 使用系统 WebView，不依赖 Playwright Chromium"
      : browserReady ? "浏览器组件实际启动验证通过" : "浏览器组件无法启动",
    action: desktopManagedRuntime || browserReady ? null : installCommand,
  });

  checks.push(...checkConfiguration());

  // 5. Credentials backend
  const browserOnly = usesBrowserAuth();
  let credentialOk = browserOnly;
  let credentialMsg = "";
  if (browserOnly) {
    credentialMsg = "邮箱密码由 Coremail 浏览器登录页处理";
  } else if (profileStatus.status !== "ready") {
    credentialMsg = "组织运行配置（profile）尚未安装，暂不检查邮箱凭据";
  } else {
    try {
      const pw = passwordImpl();
      credentialOk = Boolean(pw);
      credentialMsg = credentialOk
        ? `凭据后端已配置密码 (method=${config.credentials.method})`
        : "凭据后端未配置有效密码";
    } catch (e) {
      credentialOk = false;
      credentialMsg = `未读取到有效邮箱密码: ${e.message || "未配置"}`;
    }
  }
  checks.push({
    id: "credentials.backend",
    status: credentialOk ? "healthy" : "needs_action",
    required: !browserOnly,
    message: credentialMsg,
    action: credentialOk ? null : "zy-mail login",
  });

  // Offline evidence is gathered once: the database is opened read-only and
  // its WebUI heartbeat row doubles as session maintenance proof.
  const nowMs = Date.now();
  const dbEvidence = inspectLocalDatabase(paths.db);

  const session = checkSessionFile({ nowMs, sessionLastSuccessAt: dbEvidence.sessionLastSuccessAt });
  if (browserOnly && session.action) session.action = "zy-mail login --browser-only";
  checks.push(session);

  // 7. SQLite database — the data directory alone proves nothing; the file
  // must exist, open read-only, carry the required schema, and pass a
  // bounded quick_check before this check may be healthy.
  let dbStatus;
  let dbMessage;
  let dbAction;
  if (!dbEvidence.exists) {
    dbStatus = "needs_action";
    dbMessage = `本地数据库文件不存在 (${paths.db})`;
    dbAction = "zy-mail onboard --if-needed";
  } else if (dbEvidence.error) {
    dbStatus = "failed";
    dbMessage = `本地数据库无法只读打开或已损坏 (${paths.db}): ${dbEvidence.error}`;
    dbAction = "zy-mail migrate --repair";
  } else if (dbEvidence.missingTables.length > 0) {
    dbStatus = "needs_action";
    dbMessage = `本地数据库 schema 不完整，缺少表: ${dbEvidence.missingTables.join(", ")}`;
    dbAction = "zy-mail migrate --repair";
  } else if (dbEvidence.integrity !== "ok") {
    dbStatus = "failed";
    dbMessage = `本地数据库完整性检查未通过: ${dbEvidence.integrity}`;
    dbAction = "zy-mail migrate --repair";
  } else {
    dbStatus = "healthy";
    dbMessage = `本地数据库正常 (${paths.db}，只读打开 + 必需表 + quick_check 通过)`;
    dbAction = null;
  }
  checks.push({
    id: "database.sqlite",
    status: dbStatus,
    // The transactional installer verifies this check after swapping in its
    // independently prepared database. Onboarding must run before that swap.
    required: !pendingDatabaseCutover,
    message: dbMessage,
    action: dbAction,
  });

  // 8. WebUI static assets
  const webuiIndex = resolve(packageRoot, "webui/dist/index.html");
  const webuiBuilt = existsSync(webuiIndex);
  checks.push({
    id: "webui.assets",
    status: webuiBuilt ? "healthy" : "needs_action",
    required: true,
    message: webuiBuilt ? "WebUI 静态资源已就绪" : "WebUI 静态资源未构建",
    action: webuiBuilt ? null : installCommand,
  });

  // 9. Integration: Feishu (optional)
  const hasFeishu = config.has("feishu");
  checks.push({
    id: "integration.feishu",
    status: hasFeishu ? "healthy" : "disabled",
    required: false,
    message: hasFeishu ? "飞书通知已配置" : "未配置飞书通知 (可选)",
    action: null,
  });

  // 10. Integration: Obsidian (optional)
  const hasObsidian = config.has("obsidian");
  checks.push({
    id: "integration.obsidian",
    status: hasObsidian ? "healthy" : "disabled",
    required: false,
    message: hasObsidian
      ? `Obsidian Vault 已配置 (${config.obsidian?.vaultPath})`
      : "未配置 Obsidian Vault (可选)",
    action: null,
  });

  // 11. Agent automation (external management)
  checks.push({
    id: "automation.agent",
    status: "unknown",
    required: false,
    message: "Agent 自动化由外部调度器管理，未接入运行观测",
    action: null,
  });

  let diagnosticDb = workspaceDb;
  let ownsDiagnosticDb = false;
  try {
    if (!diagnosticDb && existsSync(paths.db)) {
      diagnosticDb = createDatabase(paths.db, { readonly: true });
      ownsDiagnosticDb = true;
    }
    // Knowledge, as epoch 2 describes it. The Release 1 workspace boundary
    // checks that used to live here read capability gates, candidate batches,
    // shadow runs and workspace index metadata -- four state machines that no
    // longer exist. What replaces them is the epoch question itself plus the
    // two invariants a reader can still act on: are the immutable triggers in
    // place, and is the index as current as the entries.
    const schemaState = diagnosticDb ? readSchemaState(diagnosticDb) : { state: "unavailable", epoch: null };
    const knowledgeTableNames = ["knowledge_entries", "knowledge_revisions", "knowledge_sources", "workspace_resources", "workspace_operations", "knowledge_terms"];
    const hasTable = (table) => Boolean(diagnosticDb?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
    const knowledgeReady = Boolean(diagnosticDb) && schemaState.state === "v2" && knowledgeTableNames.every(hasTable);
    const immutabilityTriggers = ["v2_revision_no_update", "v2_revision_no_delete", "v2_source_no_delete", "v2_event_no_update", "v2_event_no_delete"];
    const missingTriggers = immutabilityTriggers.filter((trigger) => !diagnosticDb?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger));
    checks.push({
      id: "knowledge.store",
      status: knowledgeReady && missingTriggers.length === 0
        ? "healthy"
        : !diagnosticDb
          ? "unknown"
          : schemaState.state === "v1" || missingTriggers.length > 0
            ? "needs_action"
            : "unknown",
      required: false,
      message: knowledgeReady && missingTriggers.length === 0
        ? "知识库结构已是最新版本"
        : !diagnosticDb
          ? "尚未检测到本地数据库"
          : schemaState.state === "v1"
            ? "本地数据库还是旧版本结构，需要先执行数据迁移"
            : missingTriggers.length > 0
              ? `缺少不可变触发器：${missingTriggers.join(", ")}`
              : "知识库 schema 状态无法确认",
      action: knowledgeReady && missingTriggers.length === 0
        ? null
        : schemaState.state === "v1"
          ? "node scripts/knowledge-v2/migrate.js plan"
          : "zy-mail migrate --dry-run",
      details: { schema_state: schemaState.state, epoch: schemaState.epoch, missing_triggers: missingTriggers },
    });
    let knowledgeIndexStatus = "unknown";
    let knowledgeIndexMessage = "知识索引状态不可用";
    let knowledgeIndexDetails = null;
    if (knowledgeReady) {
      const mismatched = Number(diagnosticDb.prepare("SELECT COUNT(*) AS count FROM knowledge_entries WHERE index_version <> ?").get(TOKENIZER_VERSION).count || 0);
      const termless = Number(diagnosticDb.prepare(`SELECT COUNT(*) AS count FROM knowledge_entries AS e
        WHERE e.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM knowledge_terms AS t WHERE t.entry_id = e.entry_id AND t.revision_id = e.current_revision_id)`).get().count || 0);
      const total = Number(diagnosticDb.prepare("SELECT COUNT(*) AS count FROM knowledge_entries").get().count || 0);
      knowledgeIndexDetails = { tokenizer_version: TOKENIZER_VERSION, mismatched_entries: mismatched, unindexed_entries: termless, total_entries: total };
      if (mismatched > 0 || termless > 0) {
        knowledgeIndexStatus = "stale";
        knowledgeIndexMessage = "知识索引与当前修订不一致，检索结果可能不完整";
      } else {
        knowledgeIndexStatus = "healthy";
        knowledgeIndexMessage = "知识索引与当前修订一致";
      }
    } else if (diagnosticDb) {
      knowledgeIndexStatus = "not_started";
      knowledgeIndexMessage = "知识库尚未初始化，暂无可索引内容";
    }
    checks.push({
      id: "knowledge.index",
      status: knowledgeIndexStatus,
      required: false,
      message: knowledgeIndexMessage,
      action: knowledgeIndexStatus === "stale" ? "zy-mail search-index rebuild" : null,
      details: knowledgeIndexDetails,
    });
    const operationsReady = hasTable("workspace_operations");
    const operationCounts = operationsReady
      ? Object.fromEntries(diagnosticDb.prepare("SELECT status, COUNT(*) AS count FROM workspace_operations GROUP BY status ORDER BY status").all().map((row) => [row.status, Number(row.count)]))
      : null;
    const operationsNeedingAction = Number(operationCounts?.needs_action || 0);
    checks.push({
      id: "workspace.operations",
      status: operationsReady ? (operationsNeedingAction > 0 ? "needs_action" : "healthy") : diagnosticDb ? "needs_action" : "unknown",
      required: false,
      message: !operationsReady
        ? "工作区操作台账不可用"
        : operationsNeedingAction > 0
          ? `存在 ${operationsNeedingAction} 项结果未知、需要人工核对的操作`
          : "工作区操作台账正常",
      action: operationsNeedingAction > 0 ? "zy-mail knowledge read --input <request.json>" : null,
      details: operationCounts ? { status_counts: operationCounts } : null,
    });
    let projection;
    try { projection = readHindsightProjectionStatus({db:knowledgeReady ? diagnosticDb : null,config:hindsightConfig,accountNamespace:hindsightAccount,statePath:hindsightStatePath}); }
    catch { projection = {state:'unknown', reason:'status_unavailable', last_success_at:null}; }
    checks.push({
      id: "knowledge.projection",
      status: projection.state === 'disabled' ? 'disabled' : projection.state === 'unknown' ? 'unknown' : projection.state === 'deferred' ? 'needs_action' : 'healthy',
      required: false,
      message: projection.state === 'disabled' ? '知识投影未启用' : `知识投影：${projection.state}（本地最近观测）`,
      action: null,
      details: projection,
    });
  } catch {
    checks.push({
      id: "knowledge.store",
      status: "needs_action",
      required: false,
      message: "知识库 schema 状态无法读取",
      action: "zy-mail migrate --dry-run",
      details: null,
    });
  } finally {
    if (ownsDiagnosticDb) diagnosticDb.close();
  }

  // Calculate top-level status
  const requiredChecks = checks.filter((c) => c.required);
  let overallStatus = "ready";
  if (requiredChecks.some((c) => c.status === "failed" || c.status === "needs_action")) {
    overallStatus = "action_required";
  } else if (requiredChecks.some((c) => c.status === "stale" || c.status === "unknown")) {
    overallStatus = "degraded";
  }

  return {
    status: overallStatus,
    ...(browserOnly && { authentication_mode: "browser" }),
    ...paths.publicDataRoots(),
    checks,
  };
}

/**
 * Formats doctor result for human-readable terminal output.
 */
export function formatDoctorReport(report) {
  const G = "\x1b[32m";
  const Y = "\x1b[33m";
  const RED = "\x1b[31m";
  const D = "\x1b[2m";
  const B = "\x1b[1m";
  const R = "\x1b[0m";

  const statusIcons = {
    healthy: `${G}✔${R}`,
    disabled: `${D}○${R}`,
    not_started: `${D}○${R}`,
    unknown: `${D}?${R}`,
    stale: `${Y}▲${R}`,
    needs_action: `${Y}●${R}`,
    failed: `${RED}✗${R}`,
  };

  const lines = [
    `\n${B}=== Zy-Mail 系统就绪检查 (Doctor) ===${R}\n`,
  ];

  for (const check of report.checks) {
    const icon = statusIcons[check.status] || "•";
    const statusLabel = check.status.toUpperCase();
    const req = check.required ? "" : ` ${D}(可选)${R}`;
    lines.push(`  ${icon} ${B}${check.id}${R}${req}: ${check.message}`);
    if (check.action) {
      lines.push(`    ${Y}↳ 建议操作: ${check.action}${R}`);
    }
  }

  lines.push("");
  if (report.status === "ready") {
    lines.push(`  ${G}${B}系统状态: 已就绪 (ready)${R}\n`);
  } else if (report.status === "action_required") {
    lines.push(`  ${RED}${B}系统状态: 仍需操作 (action_required)${R}\n`);
  } else {
    lines.push(`  ${Y}${B}系统状态: 降级可用 (degraded)${R}\n`);
  }

  return lines.join("\n");
}
