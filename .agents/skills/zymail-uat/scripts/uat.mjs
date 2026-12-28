#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FORBIDDEN_PRODUCTION_PORT = 12345;
const DEFAULT_PORT = 12346;
const DEFAULT_STATE_FILE = "/tmp/zymail-uat-current.json";
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

function printUsage() {
  console.log(`Usage:
  node .agents/skills/zymail-uat/scripts/uat.mjs start [--port 12346] [--skip-build] [--no-seed] [--state-file /tmp/zymail-uat-current.json]
  node .agents/skills/zymail-uat/scripts/uat.mjs status [--state-file /tmp/zymail-uat-current.json]
  node .agents/skills/zymail-uat/scripts/uat.mjs stop [--state-file /tmp/zymail-uat-current.json] [--keep-sandbox]
`);
}

function fail(code, message, extra = {}) {
  console.error(JSON.stringify({ ok: false, code, message, ...extra }, null, 2));
  process.exit(1);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    process.exit(0);
  }
  const opts = {
    port: DEFAULT_PORT,
    skipBuild: false,
    seed: true,
    stateFile: DEFAULT_STATE_FILE,
    keepSandbox: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg === "--skip-build") {
      opts.skipBuild = true;
    } else if (arg === "--no-seed") {
      opts.seed = false;
    } else if (arg === "--keep-sandbox") {
      opts.keepSandbox = true;
    } else if (arg === "--port") {
      const next = rest[++i];
      if (!next || !/^\d+$/.test(next)) fail("INVALID_PORT", `Invalid --port value: ${next ?? ""}`);
      opts.port = Number(next);
    } else if (arg.startsWith("--port=")) {
      const val = arg.slice("--port=".length);
      if (!/^\d+$/.test(val)) fail("INVALID_PORT", `Invalid --port value: ${val}`);
      opts.port = Number(val);
    } else if (arg === "--state-file") {
      const next = rest[++i];
      if (!next) fail("INVALID_ARG", "--state-file requires a path");
      opts.stateFile = resolve(next);
    } else if (arg.startsWith("--state-file=")) {
      opts.stateFile = resolve(arg.slice("--state-file=".length));
    } else {
      fail("UNKNOWN_OPTION", `Unknown option: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) {
    fail("INVALID_PORT", `Port must be between 1024 and 65535, got ${opts.port}`);
  }
  if (opts.port === FORBIDDEN_PRODUCTION_PORT) {
    fail("PRODUCTION_PORT_FORBIDDEN", "Port 12345 is reserved for the local production Zy-Mail service.");
  }
  return { command, opts };
}

function checkPortFree(port) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err) => {
      rejectPromise(err);
    });
    server.listen(port, "127.0.0.1", () => {
      server.close((closeErr) => {
        if (closeErr) rejectPromise(closeErr);
        else resolvePromise();
      });
    });
  });
}

function cstDateOffset(days = 0) {
  const cstMs = Date.now() + CST_OFFSET_MS + days * 86_400_000;
  return new Date(cstMs).toISOString().slice(0, 10);
}

function cstIsoOffset(days = 0, time = "10:00:00") {
  return `${cstDateOffset(days)}T${time}+08:00`;
}

function createSandboxDir() {
  try {
    return mkdtempSync("/tmp/zymail-uat-");
  } catch {
    return mkdtempSync(join(tmpdir(), "zymail-uat-"));
  }
}

function isSafeSandboxDir(dirPath) {
  if (!dirPath) return false;
  const resolved = resolve(dirPath);
  const sysPrefix = resolve(join(tmpdir(), "zymail-uat-"));
  return resolved.startsWith("/tmp/zymail-uat-") || resolved.startsWith(sysPrefix);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getProcessCommand(pid) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function isOwnedUatProcess(pid) {
  const cmd = getProcessCommand(pid);
  return cmd.includes("zy-mail.js") && cmd.includes("webui");
}

async function waitForHealth(baseUrl, child, exitedRef, logFile) {
  for (let i = 0; i < 60; i += 1) {
    if (exitedRef.exited) {
      const logTail = existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-1500) : "";
      fail("UAT_EXITED_EARLY", `UAT WebUI exited before becoming healthy (code=${exitedRef.code})`, { logTail });
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const body = await res.json();
        if (body?.status === "ok") return body;
      }
    } catch {
      // Retry until ready or timeout.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const logTail = existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-1500) : "";
  if (isPidAlive(child.pid) && isOwnedUatProcess(child.pid)) {
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {}
  }
  fail("UAT_HEALTH_TIMEOUT", `Timed out waiting for ${baseUrl}/api/health`, { logTail });
}

async function seedDatabase({ uatDir, zymailHome }) {
  process.env.HOME = uatDir;
  process.env.ZYMAIL_HOME = zymailHome;
  const dbPath = join(zymailHome, "data", "mail.db");
  const policyDir = join(zymailHome, "policies");
  const policyFile = join(policyDir, "recipient-policy.json");
  mkdirSync(policyDir, { recursive: true });
  writeFileSync(policyFile, `${JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "0.0.0-uat",
    protected_recipients: [],
  }, null, 2)}\n`, "utf8");
  process.env.ZYMAIL_POLICY_FILE = policyFile;
  const { getDb } = await import(pathToFileURL(join(repoRoot, "src/db/index.js")).href);
  const { upsertDailyReport } = await import(pathToFileURL(join(repoRoot, "src/services/daily-report-store.js")).href);
  const { hashCanonical } = await import(pathToFileURL(join(repoRoot, "src/domain/canonical.js")).href);
  const { createMailDraftApprovalService } = await import(pathToFileURL(join(repoRoot, "src/services/mail-draft-approval.js")).href);
  const { createMailApprovalGrantsService } = await import(pathToFileURL(join(repoRoot, "src/services/mail-approval-grants.js")).href);
  const db = getDb(dbPath, { requireCurrentSchema: false });

  const nowIso = cstIsoOffset(0, "09:00:00");
  const todayDate = cstDateOffset(0);
  const overdueDeadline = cstDateOffset(-2);
  const upcomingDeadline = cstDateOffset(2);

  const emails = [
    [101, "<uat-101@example.com>", "uat-mid-101", "关于 Q4 核心架构评审与上线窗口确认", "张总", "zhang@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(-1, "16:30:00"), 0, "请今日 17:00 前反馈是否按 12 月 5 日窗口上线，并附回滚方案确认。", "<p>请今日 17:00 前反馈是否按 12 月 5 日窗口上线，并附回滚方案确认。</p>", "P0"],
    [102, "<uat-102@example.com>", "uat-mid-102", "合规审计材料补充说明（逾期未交）", "李敏", "limin@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(-3, "10:15:00"), 0, "原定前日提交的访问日志脱敏说明尚未收到，请今天优先补充。", "<p>原定前日提交的访问日志脱敏说明尚未收到，请今天优先补充。</p>", "P0"],
    [103, "<uat-103@example.com>", "uat-mid-103", "今日直接来信：统一搜索与全局导航交互确认", "陈晨", "chenchen@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(0, "08:40:00"), 0, "顶部搜索栏已改为全局唯一入口，请确认是否还需补充快捷键文案。", "<p>顶部搜索栏已改为全局唯一入口，请确认是否还需补充快捷键文案。</p>", "P0"],
    [104, "<uat-104@example.com>", "uat-mid-104", "下周运维值班表排期通知", "运维值班组", "ops@example.com", "team@example.com, me@example.com", '["team@example.com","me@example.com"]', "inbound", cstIsoOffset(0, "09:20:00"), 0, "下周一至周五排班表已更新，请核对个人班次，如有冲突请在群内提出。", "<p>下周一至周五排班表已更新，请核对个人班次，如有冲突请在群内提出。</p>", "P1"],
    [105, "<uat-105@example.com>", "uat-mid-105", "云资源预算审批进度跟进", "王磊", "wanglei@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(-2, "15:00:00"), 1, "财务侧正在复核 GPU 预算申请，今日 16:00 前可二次跟进。", "<p>财务侧正在复核 GPU 预算申请，今日 16:00 前可二次跟进。</p>", "P1"],
    [106, "<uat-106@example.com>", "uat-mid-106", "Re: 年度安全演练方案反馈", "安全合规部", "sec@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(-1, "11:10:00"), 1, "已补充演练应急联系人清单，请在两日后前确认即可。", "<p>已补充演练应急联系人清单，请在两日后前确认即可。</p>", "P1"],
    [107, "<uat-107@example.com>", "uat-mid-107", "已发回复测试：Q4 核心架构初版意见", "我", "me@example.com", "zhang@example.com", '["zhang@example.com"]', "outbound", cstIsoOffset(-1, "17:10:00"), 1, "初版意见已发送，具体时间窗口复核后确认。", "<p>初版意见已发送，具体时间窗口复核后确认。</p>", "P2"],
    [108, "<uat-108@example.com>", "uat-mid-108", "研发效能月报模板征集（长期跟踪）", "PMO 办公室", "pmo@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(-2, "14:00:00"), 1, "无硬性截止日，可整理完成后随时补充至模板库。", "<p>无硬性截止日，可整理完成后随时补充至模板库。</p>", "P1"],
    [109, "<uat-109@example.com>", "uat-mid-109", "三方维保合同盖章进度说明", "赵敏", "zhaomin@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(-1, "13:00:00"), 1, "合同终稿已提交采购部走用印流程，预计三天后回传扫描件。", "<p>合同终稿已提交采购部走用印流程，预计三天后回传扫描件。</p>", "P1"],
    [110, "<uat-110@example.com>", "uat-mid-110", "监控告警汇总：灾备链路 TLS 证书临期提示", "基础设施监控", "monitor@example.com", "me@example.com", '["me@example.com"]', "inbound", cstIsoOffset(0, "07:50:00"), 1, "灾备链路 TLS 证书 5 天后到期，未续签将触发主备切换告警。", "<p>灾备链路 TLS 证书 5 天后到期，未续签将触发主备切换告警。</p>", "P2"],
  ];

  for (const [id, messageId, apiMid, subject, fromName, fromAddr, toAddr, toList, dir, date, isRead, textBody, bodyHtml, level] of emails) {
    db.prepare(`
      INSERT INTO emails (id, message_id, api_mid, subject, from_name, from_addr, to_addr, to_list, direction, date, is_read, text_body, html_body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, messageId, apiMid, subject, fromName, fromAddr, toAddr, toList, dir, date, isRead, textBody, bodyHtml);
    db.prepare(`
      INSERT INTO classifications (email_id, level, classified_by)
      VALUES (?, ?, 'rule')
    `).run(id, level);
  }

  const actions = [
    [501, 102, "补交合规审计访问日志脱敏说明", overdueDeadline, null, "high", "pending"],
    [502, 101, "回复张总确认上线窗口及回滚方案", todayDate, todayDate, "high", "pending"],
    [503, 106, "核对年度安全演练应急联系人清单", upcomingDeadline, null, "normal", "pending"],
    [504, 108, "整理研发效能月报模板并归档（无截止日）", null, null, "normal", "pending"],
  ];
  for (const [id, emailId, desc, deadline, plannedFor, priority, status] of actions) {
    db.prepare(`
      INSERT INTO action_items (id, email_id, description, deadline, planned_for, priority, status, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `).run(id, emailId, desc, deadline, plannedFor, priority, status);
  }

  // IDs must satisfy isPublicId(value, "sit") => ^sit_[a-z2-7]{26}$.
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, reviewed_inbound_id, deadline_at, next_follow_up_at, created_at, updated_at)
    VALUES ('sit_uat2222222222222222222222a', 1, '等待财务复核 GPU 预算申请', '财务正复核 Q4 GPU 预算申请，今日到期需二次跟进。', 'P1', 'waiting', '财务部-王磊', 105, ?, ?, ?, ?)
  `).run(cstIsoOffset(2, "18:00:00"), cstIsoOffset(0, "00:05:00"), nowIso, nowIso);
  db.prepare(`INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES ('sit_uat2222222222222222222222a', 105, ?)`).run(nowIso);

  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, reviewed_inbound_id, deadline_at, next_follow_up_at, created_at, updated_at)
    VALUES ('sit_uat2222222222222222222222b', 1, '等待采购部签署合同盖章', '合同终稿已提交采购部法务复核，预计 3 天后盖章回传。', 'P1', 'waiting', '采购部-赵敏', 109, ?, ?, ?, ?)
  `).run(cstIsoOffset(6, "18:00:00"), cstIsoOffset(3, "10:00:00"), nowIso, nowIso);
  db.prepare(`INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES ('sit_uat2222222222222222222222b', 109, ?)`).run(nowIso);

  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, deadline_at, created_at, updated_at)
    VALUES ('sit_uat2222222222222222222222c', 1, 'Q1 容灾演练脚本迭代跟踪', '无近期截止日，持续跟踪各业务线脚本提交情况。', 'P2', 'active', ?, ?, ?)
  `).run(cstIsoOffset(20, "18:00:00"), nowIso, nowIso);

  // Drafts: awaiting_confirmation (with live approval request), draft, sent, sent_unverified, and personal compose
  // IDs must satisfy isPublicId(value, "dr"|"dv") => ^(dr|dv)_[a-z2-7]{26}$.
  const draftContentHash = ({ to, cc = [], bcc = [], subject, html_body, mode, reply_to_api_mid = null, reply_target_rfc_message_id = null }) =>
    hashCanonical("mail-draft-content", 1, {
      schema_version: 1,
      to,
      cc,
      bcc,
      subject,
      html_body,
      mode,
      reply_to_api_mid,
      reply_target_rfc_message_id,
      attachments: [],
    });

  const draftA = {
    to: ["zhang@example.com"],
    subject: "Re: 关于 Q4 核心架构评审与上线窗口确认",
    html_body: "<p>张总您好，经核对按既定窗口上线，回滚预案已同步备妥。</p>",
    mode: "reply",
    reply_to_api_mid: "uat-mid-101",
    reply_target_rfc_message_id: "<uat-101@example.com>",
  };
  db.prepare(`
    INSERT OR IGNORE INTO mail_drafts (draft_id, version, current_revision_id, status, created_at, updated_at)
    VALUES ('dr_uat2222222222222222222222a', 1, NULL, 'draft', ?, ?)
  `).run(nowIso, nowIso);
  db.prepare(`
    INSERT OR IGNORE INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at)
    VALUES ('dv_uat2222222222222222222222a', 'dr_uat2222222222222222222222a', 1, ?, ?, '[]', '[]', ?, ?, ?, ?, ?, 'agent:cli', ?)
  `).run(draftContentHash(draftA), JSON.stringify(draftA.to), draftA.subject, draftA.html_body, draftA.mode, draftA.reply_to_api_mid, draftA.reply_target_rfc_message_id, nowIso);
  db.prepare(`UPDATE mail_drafts SET current_revision_id = 'dv_uat2222222222222222222222a' WHERE draft_id = 'dr_uat2222222222222222222222a'`).run();

  const draftApprovalService = createMailDraftApprovalService({ db });
  const approvalGrantsService = createMailApprovalGrantsService({ db, approvalService: draftApprovalService });
  approvalGrantsService.previewForApprovalRequest({
    draft_id: "dr_uat2222222222222222222222a",
    request_id: "req_uat2222222222222222222222a",
    actor: "agent:cli",
    purpose: "cli_send",
    ttl_ms: 2 * 60 * 60 * 1000,
  });

  const draftB = {
    to: ["limin@example.com"],
    subject: "补充提交：访问日志脱敏说明草案",
    html_body: "<p>李敏好，访问日志字段脱敏规范草案请查收（待完善附件）。</p>",
    mode: "new",
  };
  db.prepare(`
    INSERT OR IGNORE INTO mail_drafts (draft_id, version, current_revision_id, status, created_at, updated_at)
    VALUES ('dr_uat2222222222222222222222b', 1, NULL, 'draft', ?, ?)
  `).run(nowIso, nowIso);
  db.prepare(`
    INSERT OR IGNORE INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at)
    VALUES ('dv_uat2222222222222222222222b', 'dr_uat2222222222222222222222b', 1, ?, ?, '[]', '[]', ?, ?, ?, NULL, NULL, 'agent:cli', ?)
  `).run(draftContentHash(draftB), JSON.stringify(draftB.to), draftB.subject, draftB.html_body, draftB.mode, nowIso);
  db.prepare(`UPDATE mail_drafts SET current_revision_id = 'dv_uat2222222222222222222222b' WHERE draft_id = 'dr_uat2222222222222222222222b'`).run();

  const draftC = {
    to: ["zhang@example.com"],
    subject: "已发回复：Q4 核心架构初版意见",
    html_body: "<p>初版意见已发送，具体时间窗口复核后确认。</p>",
    mode: "new",
  };
  db.prepare(`
    INSERT OR IGNORE INTO mail_drafts (draft_id, version, current_revision_id, status, sent_api_mid, sent_rfc_message_id, created_at, updated_at)
    VALUES ('dr_uat2222222222222222222222c', 1, NULL, 'sent', 'uat-mid-107', '<uat-107@example.com>', ?, ?)
  `).run(nowIso, nowIso);
  db.prepare(`
    INSERT OR IGNORE INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at)
    VALUES ('dv_uat2222222222222222222222c', 'dr_uat2222222222222222222222c', 1, ?, ?, '[]', '[]', ?, ?, ?, NULL, NULL, 'agent:cli', ?)
  `).run(draftContentHash(draftC), JSON.stringify(draftC.to), draftC.subject, draftC.html_body, draftC.mode, nowIso);
  db.prepare(`UPDATE mail_drafts SET current_revision_id = 'dv_uat2222222222222222222222c' WHERE draft_id = 'dr_uat2222222222222222222222c'`).run();

  const draftD = {
    to: ["ops@example.com"],
    subject: "周报同步：Q4 核心架构压测阶段结论（待核验）",
    html_body: "<p>运维团队好，Q4 核心架构压测指标已达标，回读核验待确认。</p>",
    mode: "new",
  };
  db.prepare(`
    INSERT OR IGNORE INTO mail_drafts (draft_id, version, current_revision_id, status, sent_api_mid, sent_rfc_message_id, last_error_code, last_error_at, created_at, updated_at)
    VALUES ('dr_uat2222222222222222222222d', 1, NULL, 'sent_unverified', 'uat-mid-unv-1', '<uat-unv-1@example.com>', 'COREMAIL_READ_FAILED', ?, ?, ?)
  `).run(nowIso, nowIso, nowIso);
  db.prepare(`
    INSERT OR IGNORE INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at)
    VALUES ('dv_uat2222222222222222222222d', 'dr_uat2222222222222222222222d', 1, ?, ?, '[]', '[]', ?, ?, ?, NULL, NULL, 'agent:cli', ?)
  `).run(draftContentHash(draftD), JSON.stringify(draftD.to), draftD.subject, draftD.html_body, draftD.mode, nowIso);
  db.prepare(`UPDATE mail_drafts SET current_revision_id = 'dv_uat2222222222222222222222d' WHERE draft_id = 'dr_uat2222222222222222222222d'`).run();

  db.prepare(`
    INSERT OR IGNORE INTO human_compose_sessions (compose_id, version, status, to_json, cc_json, bcc_json, subject, html_body, text_body, created_at, updated_at)
    VALUES ('hc_uat_1', 1, 'editing', '["ops@example.com"]', '[]', '[]', '下周值班调班确认（个人草稿）', '<p>运维团队好，周三班次已确认无冲突。</p>', '运维团队好，周三班次已确认无冲突。', ?, ?)
  `).run(nowIso, nowIso);

  const uatReportRunId = `daily-wf-${todayDate}-uat-v2`;
  upsertDailyReport(db, {
    runId: uatReportRunId,
    reportDate: todayDate,
    sourceKind: "daily_workflow",
    reportVersion: 2,
    generatedAt: nowIso,
    report: {
      run_id: uatReportRunId,
      report_date: todayDate,
      counts: { total: 5, p0: 3, p1: 1, p2: 1 },
      summary: "今日共有 3 封 P0 重点邮件（含 1 项审计逾期风险、1 项交互缺口）、1 封 P1 值班通知，以及 1 项 P2 灾备链路证书临期提级风险。",
      priorities: [
        {
          mail_index: 101,
          level: "P0",
          subject: "关于 Q4 核心架构评审与上线窗口确认",
          sender: "张总 <zhang@example.com>",
          date: cstIsoOffset(-1, "16:30:00"),
          interpretation: "需今日 17:00 前确认 12 月 5 日上线窗口与回滚方案。",
          reply_stance: "agree_with_conditions",
          suggested_reply: "确认按 12 月 5 日窗口上线，回滚预案已就绪。",
        },
        {
          mail_index: 103,
          level: "P0",
          subject: "今日直接来信：统一搜索与全局导航交互确认",
          sender: "陈晨 <chenchen@example.com>",
          date: cstIsoOffset(0, "08:40:00"),
          interpretation: "需确认统一搜索栏快捷键提示文案。",
          evidence_gaps: ["缺少移动端快捷键提示文案样本"],
        },
        {
          mail_index: 102,
          level: "P0",
          subject: "合规审计材料补充说明（逾期未交）",
          sender: "李敏 <limin@example.com>",
          date: cstIsoOffset(-3, "10:15:00"),
          interpretation: "审计访问日志脱敏说明已逾期，需今日优先补交。",
          risk: "审计访问日志已逾期 2 天，今日未补交将触发合规升级",
        },
        {
          mail_index: 104,
          level: "P1",
          subject: "下周运维值班表排期通知",
          sender: "运维值班组 <ops@example.com>",
          date: cstIsoOffset(0, "09:20:00"),
          interpretation: "核对下周值班排期，无冲突可延后处理。",
        },
      ],
      other_messages: [
        {
          mail_index: 110,
          level: "P2",
          subject: "监控告警汇总：灾备链路 TLS 证书临期提示",
          sender: "基础设施监控 <monitor@example.com>",
          reason: "监控汇总知会，但包含证书到期风险",
          risk: "灾备链路 TLS 证书 5 天后到期，未续签将触发主备切换告警",
        },
      ],
      actions: [
        {
          mail_index: 104,
          description: "核对下周运维值班表个人班次",
          outcome: "确认无排班冲突",
          deadline: null,
          priority: "low",
          disposition: "needs_evidence",
          responsibility: { kind: "self", rationale: "需要确认研发排期后再定" },
        },
        {
          mail_index: 103,
          description: "补充全局搜索快捷键提示文案",
          outcome: "完成 UI 文案确认",
          deadline: upcomingDeadline,
          priority: "normal",
          disposition: "suggest",
          responsibility: { kind: "self", rationale: "我是直接收件人" },
        },
        {
          mail_index: 101,
          description: "回复张总确认上线窗口及回滚方案",
          outcome: "完成上线窗口审批",
          deadline: todayDate,
          priority: "high",
          disposition: "relate",
          existing_action: { action_id: 502, version: 1 },
          responsibility: { kind: "self", rationale: "关联已有今日待办" },
        },
        {
          mail_index: 102,
          description: "补交合规审计访问日志脱敏说明",
          outcome: "提交脱敏说明材料",
          deadline: overdueDeadline,
          priority: "high",
          disposition: "create",
          responsibility: { kind: "self", rationale: "逾期合规事项需立即补交" },
        },
      ],
      connections: [
        {
          title: "架构上线与合规审计窗口协同",
          description: "101 上线窗口确认前需同步结清 102 审计访问日志脱敏材料，避免发布前触发合规拦截。",
          mail_indexes: [101, 102],
        },
      ],
    },
  });

  db.close();
}

async function fetchCounts(baseUrl) {
  const sections = ["today", "review", "upcoming", "waiting", "tracking"];
  const counts = {};
  for (const sec of sections) {
    const res = await fetch(`${baseUrl}/api/today/focus?section=${sec}`);
    if (!res.ok) fail("TODAY_FETCH_FAILED", `GET /api/today/focus?section=${sec} failed with ${res.status}`);
    const body = await res.json();
    counts[sec] = body.items?.length ?? 0;
  }
  return counts;
}

async function handleStart(opts) {
  try {
    await checkPortFree(opts.port);
  } catch (err) {
    fail("PORT_IN_USE", `Port ${opts.port} is already in use (${err.code || err.message})`);
  }

  if (!opts.skipBuild) {
    console.error("[zymail-uat] Building WebUI bundle (npm run webui:build)...");
    execFileSync("npm", ["run", "webui:build"], {
      cwd: repoRoot,
      stdio: ["ignore", process.stderr, process.stderr],
    });
  }

  const uatDir = createSandboxDir();
  const zymailHome = join(uatDir, "zymail");
  const xdgDataHome = join(uatDir, "xdg");
  const logFile = join(uatDir, "webui.log");
  mkdirSync(join(zymailHome, "data"), { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });

  const logFd = openSync(logFile, "a");
  const child = spawn(
    process.execPath,
    [join(repoRoot, "bin/zy-mail.js"), "webui", "--port", String(opts.port), "--no-open"],
    {
      cwd: repoRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        HOME: uatDir,
        ZYMAIL_HOME: zymailHome,
        XDG_DATA_HOME: xdgDataHome,
      },
    },
  );
  closeSync(logFd);

  const exitedRef = { exited: false, code: null };
  child.once("exit", (code) => {
    exitedRef.exited = true;
    exitedRef.code = code;
  });

  const baseUrl = `http://127.0.0.1:${opts.port}`;
  await waitForHealth(baseUrl, child, exitedRef, logFile);

  let counts = null;
  if (opts.seed) {
    await seedDatabase({ uatDir, zymailHome });
    counts = await fetchCounts(baseUrl);
  }

  child.unref();

  const receipt = {
    pid: child.pid,
    port: opts.port,
    url: baseUrl,
    uatDir,
    zymailHome,
    logFile,
    startedAt: new Date().toISOString(),
    seeded: opts.seed,
    counts,
  };
  mkdirSync(dirname(opts.stateFile), { recursive: true });
  writeFileSync(opts.stateFile, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(receipt, null, 2));
}

async function handleStatus(opts) {
  if (!existsSync(opts.stateFile)) {
    console.log(JSON.stringify({ running: false, reason: "no_state_file", stateFile: opts.stateFile }, null, 2));
    return;
  }
  const state = JSON.parse(readFileSync(opts.stateFile, "utf8"));
  const alive = isPidAlive(state.pid) && isOwnedUatProcess(state.pid);
  let health = null;
  let counts = null;
  if (alive) {
    try {
      const res = await fetch(`${state.url}/api/health`);
      if (res.ok) {
        health = await res.json();
        counts = await fetchCounts(state.url);
      }
    } catch {
      // health remains null
    }
  }
  console.log(JSON.stringify({
    running: alive && health?.status === "ok",
    pid: state.pid,
    port: state.port,
    url: state.url,
    uatDir: state.uatDir,
    zymailHome: state.zymailHome,
    healthStatus: health?.status ?? null,
    counts,
  }, null, 2));
}

async function handleStop(opts) {
  if (!existsSync(opts.stateFile)) {
    console.log(JSON.stringify({ stopped: false, reason: "no_state_file", stateFile: opts.stateFile }, null, 2));
    return;
  }
  const state = JSON.parse(readFileSync(opts.stateFile, "utf8"));
  let killed = false;
  if (isPidAlive(state.pid)) {
    if (!isOwnedUatProcess(state.pid)) {
      fail("PID_OWNERSHIP_MISMATCH", `PID ${state.pid} is not a zy-mail.js webui process; refusing to kill.`, {
        command: getProcessCommand(state.pid),
      });
    }
    process.kill(state.pid, "SIGTERM");
    for (let i = 0; i < 50; i += 1) {
      if (!isPidAlive(state.pid)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isPidAlive(state.pid) && isOwnedUatProcess(state.pid)) {
      process.kill(state.pid, "SIGKILL");
      await new Promise((r) => setTimeout(r, 200));
    }
    killed = !isPidAlive(state.pid);
  }

  let sandboxRemoved = false;
  if (!opts.keepSandbox && state.uatDir && existsSync(state.uatDir)) {
    if (!isSafeSandboxDir(state.uatDir)) {
      fail("UNSAFE_SANDBOX_PATH", `Refusing to remove non-UAT directory: ${state.uatDir}`);
    }
    rmSync(state.uatDir, { recursive: true, force: true });
    sandboxRemoved = !existsSync(state.uatDir);
  }

  rmSync(opts.stateFile, { force: true });
  console.log(JSON.stringify({
    stopped: true,
    pid: state.pid,
    port: state.port,
    processKilled: killed,
    sandboxRemoved,
    stateFileRemoved: !existsSync(opts.stateFile),
  }, null, 2));
}

const { command, opts } = parseArgs(process.argv.slice(2));
if (command === "start") {
  await handleStart(opts);
} else if (command === "status") {
  await handleStatus(opts);
} else if (command === "stop") {
  await handleStop(opts);
} else {
  fail("UNKNOWN_COMMAND", `Unknown subcommand: ${command}`);
}
