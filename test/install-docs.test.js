import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");

function assertOrdered(text, headings) {
  let previous = -1;
  for (const heading of headings) {
    const index = text.indexOf(heading);
    assert.ok(index > previous, `${heading} must appear in the documented order`);
    previous = index;
  }
}

test("human quick start guide is outcome-first and covers quick setup", () => {
  const quickStart = read("docs/QUICK_START.md");
  assert.match(quickStart, /\.\/install\.sh/);
  assert.match(quickStart, /\.\\setup\.ps1/);
  assert.doesNotMatch(quickStart, /npm ci|make check|launchctl|npm install -g/);
  assert.match(quickStart, /zy-mail onboard --enhancements/);
  assert.match(quickStart, /zy-mail doctor --online/);
  assert.match(quickStart, /Session 已验证保存/);
  assert.match(quickStart, /\.\/install\.sh --no-open/);
  assert.match(quickStart, /\.\\setup\.ps1 -NoOpen/);
  assert.match(quickStart, /Node\.js/);
  assert.match(quickStart, /22\.16\.0/);
  assert.match(quickStart, /(联网|网络)[^\n]*(npm|Chromium)/i);

  const svg = read("docs/quick-start.svg");
  assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<\/svg>\s*$/);
  assert.doesNotMatch(svg.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ""), /&(?!amp;|gt;|lt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/, "SVG XML content outside CDATA must not contain raw ampersands");
});

test("published quick start and product guide describe the available Agent entry", () => {
  for (const path of ["docs/quick-start.svg", "docs/product_guide.html"]) {
    const guide = read(path);
    assert.match(guide, /zy-mail/);
    assert.doesNotMatch(guide, /zy-mail-mcp|zymail_(?:search_mail|send_draft)|--profile (?:read-only|full)/i, path);
  }
});

test("Installation contract defines the completion state machine before safety boundaries", () => {
  const guide = read("docs/INSTALL.md");
  assertOrdered(guide, ["## 完成目标", "## 确定性状态机", "## 非秘密配置", "## 交互接力与恢复", "## 增强能力闭环", "## 最终验收单", "## 安全与副作用边界"]);
  assert.match(guide, /schema_version/);
  assert.match(guide, /needs_user_action/);
  assert.match(guide, /退出码/);
  assert.match(guide, /不得[^\n]*密码[^\n]*(聊天|参数)/);
  assert.match(guide, /configure --stdin-json/);
  assert.match(guide, /doctor --online --json/);
  assert.match(guide, /completion\.overall[^\n]*ready/);
  assert.match(guide, /用户确认输入/);
  for (const field of [
    "name", "email", "watched_senders", "watched_keywords", "obsidian_vault_path",
    "obsidian_email_dir", "feishu_open_id", "feishu_mode", "feishu_chat_id",
    "automation_enabled",
  ]) assert.match(guide, new RegExp(`\\b${field}\\b`), `missing user-owned field ${field}`);
  assert.match(guide, /Agent 生成回执/);
  for (const field of [
    "automation_provider", "automation_daily_id", "automation_verified_at",
  ]) assert.match(guide, new RegExp(`\\b${field}\\b`), `missing Agent receipt field ${field}`);
  assert.doesNotMatch(guide, /automation_patrol_id/);
  assert.match(guide, /lark-cli[^\n]*(自动|发现)/i);
  assert.match(guide, /Node\.js 24 LTS/);
  assert.match(guide, /22\.16\.0/);
  assert.match(guide, /PLAYWRIGHT_SYSTEM_DEPS_REQUIRED/);
  assert.match(guide, /SERVICE_MANAGER_REQUIRED/);
  assert.match(guide, /node_modules/);
  assert.match(guide, /(registry|代理)[^\n]*(生产依赖|Chromium)/i);
  assert.match(guide, /INSTALL_LARK_CLI/);
  assert.match(guide, /HANDOFF_AUTOMATION_TO_AGENT/);
  assert.match(guide, /core_ready/);
  assert.match(guide, /HANDOFF_AUTOMATION_TO_AGENT[^\n]*exit_code=0/);
  assert.doesNotMatch(guide, /\bmake setup\b/);
});

test("installation handoff distinguishes onboard authentication from explicit login recovery", () => {
  const guide = read("docs/INSTALL.md");
  const bullet = (phase) => {
    const pattern = "^- `" + phase + "`[：:][\\s\\S]*?(?=\\n- `|$)";
    const match = guide.match(new RegExp(pattern, "m"));
    assert.ok(match, `missing ${phase} handoff`);
    return match[0];
  };

  const credentials = bullet("credentials");
  assert.match(credentials, /zy-mail onboard --if-needed/);
  assert.match(credentials, /(Keychain|密码)/);
  assert.match(credentials, /Session/);
  assert.match(credentials, /登录/);
  assert.match(credentials, /2FA/);

  const authentication = bullet("authentication");
  assert.match(authentication, /zy-mail login/);
  assert.match(authentication, /Session 已验证保存/);
  assert.match(authentication, /Coremail API 验证/);
  assert.match(authentication, /(仅当|只有)/);
  assert.match(authentication, /(中断|authentication|session)/i);
  assert.match(authentication, /(无需|不需要).*重复/);
});

test("developer build commands are isolated in the development guide", () => {
  const guide = read("docs/DEVELOPMENT.md");
  assert.match(guide, /npm ci/);
  assert.match(guide, /make dev-setup/);
  assert.match(guide, /make dist/);
});

test("developer guide documents local internal release publication", () => {
  const guide = read("docs/DEVELOPMENT.md");
  assert.match(guide, /internal-release\.yaml/);
  assert.match(guide, /make dist/);
  assert.match(guide, /git tag vX\.Y\.Z/);
  assert.match(guide, /package\.json/);
  assert.match(guide, /Windows ZIP|Windows.*包/is);
  assert.match(guide, /候选制品和回执保留 1 天/);
  assert.match(guide, /仅提供 `sanitized` 模式/);
  assert.match(guide, /SHA256SUMS/);
});

test("persistent Agent instructions use the complete non-interactive contract", () => {
  const projectInstructions = read("AGENTS.md");
  assert.match(projectInstructions, /install\.sh --agent --json --no-open/);
  assert.match(projectInstructions, /needs_user_action/);
  assert.match(projectInstructions, /completion\.overall/);
  assert.match(projectInstructions, /doctor --online --json/);

  const skill = read("skill/SKILL.md");
  // The entry names the default invocation once and gates the online flag on a
  // real remote need, rather than spelling the online form out a second time.
  assert.match(skill, /zy-mail doctor --agent-json/);
  assert.match(skill, /才加\s*\n?`--online`/);
  assert.match(skill, /needs_user_action/);
  assert.match(skill, /run_id/);
  assert.doesNotMatch(skill, /install\.sh --agent/);
});

test("distributed Skill exposes only user-owned configuration and exact installation handoffs", () => {
  const skill = read("skill/SKILL.md");
  assert.doesNotMatch(skill, /^\[webmail\]$/m);
  assert.doesNotMatch(skill, /^\s*cli\s*=.*lark-cli/m);
  assert.match(skill, /--agent-json/);
  // The entry states the UI send gate and routes legacy migration details to
  // an on-demand reference; chat confirmation never replaces UI approval.
  assert.match(skill, /交付原生 Zy-Mail App 的 Deep Link[^\n]+并结束当前回合/);
  assert.match(skill, /用户必须在原生 Zy-Mail App 或该受保护审批页批准\*\*后才投递/);
  assert.match(skill, /聊天确认不能代替批准/);
  assert.match(skill, /legacy-send/);
  assert.match(skill, /obsidian|references\/install/);
  assert.doesNotMatch(skill, /INSTALL_LARK_CLI|HANDOFF_AUTOMATION_TO_AGENT/);
});

test("primary docs assign schedules to the external Agent, not the WebUI service", () => {
  for (const path of ["docs/INSTALL.md", "docs/USER_GUIDE.md", "README.md", "docs/QUICK_START.md"]) {
    const text = read(path);
    assert.doesNotMatch(text, /WebUI[^\n]*(安装|创建|注册)[^\n]*(巡逻|日报)[^\n]*(计划|调度)/i, path);
  }
});

test("release verifier covers installed SQLite, Chromium, Skill and WebUI boundaries", () => {
  const verifier = read("scripts/verify-release.js");
  assert.match(verifier, /node:sqlite probe failed/);
  assert.match(verifier, /browser\?\.code !== "BROWSER_READY"/);
  assert.match(verifier, /installed Agent Skill is missing/);
  assert.match(verifier, /waitForWebuiHealth/);
});

test("upgrade and install docs use native commands and no local-machine paths", () => {
  // U09: 文档示例仅原生命令，不包含本机缓存路径、wrapper 或真实邮箱。
  // 版本号只允许窗口口径（1.18.x/1.17.x/1.16.x/1.19.x）与 Node/产物示例；
  // 固定产品版本由 release-version-consistency 门禁另行保护。
  for (const path of ["docs/INSTALL.md", "docs/UPGRADE.md",
      ".agents/skills/zymail-release/SKILL.md"]) {
    const text = read(path);
    assert.doesNotMatch(text, /\/Users\//, `${path} must not contain local-machine paths`);
    assert.doesNotMatch(text, /\/tmp\/zymail-|\/tmp\/mx-|\/tmp\/smoke/, `${path} must not contain local evidence paths`);
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.(com|cn|net|org)/, `${path} must not contain real mailboxes`);
    assert.doesNotMatch(text, /wrapperPath|paths\.wrapperPath/, `${path} must not expose installer internals`);
  }
  const upgrade = read("docs/UPGRADE.md");
  assert.match(upgrade, /版本号距离不.*桥接|不需要桥接包/, "version distance must not require a bridge");
  assert.match(upgrade, /migration_handoff/, "assisted migration handoff must be documented");
  assert.match(upgrade, /MIGRATION_SOURCE_CHANGED/, "changed-source rollback boundary must be named");
  assert.doesNotMatch(upgrade, /`1\.6\.0` 及以上/, "old 1.6.0 blanket table must be gone");
  assert.doesNotMatch(upgrade, /先到1\.6\.0后直接跳/, "old bridge-via-1.6.0 advice must be gone");
  const archived = upgrade.split("\n").find(line => line.includes("历史用户包"));
  assert.match(archived || "", /受限/, "historical packages containing private policy require restricted handling");
  assert.match(archived || "", /公开/, "historical private packages must not be treated as public artifacts");
  assert.doesNotMatch(archived || "", /不包含 profile 与策略/, "historical bundles cannot be assumed to be sanitized");
  const install = read("docs/INSTALL.md");
  assert.match(install, /write_intent/, "recovery boundary must name write_intent");
  assert.match(install, /supported-upgrade-sources\.json/, "source of truth must be the executable policy");
  assert.match(install, /UPGRADE\.md/, "current window numbers live in UPGRADE.md, not INSTALL.md");
});

test("release verifier isolates npm dependency installation", () => {
  const verifier = read("scripts/verify-release.js");
  // release-verifier.test.js checks the online default and explicit offline
  // option by executing createIsolatedInstallContext.
  assert.match(verifier, /npm_config_audit:\s*"false"/);
  assert.match(verifier, /npm_config_fund:\s*"false"/);
  assert.match(verifier, /npm_config_cache/);
});
