import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const text = readFileSync(resolve(ROOT, "skill/SKILL.md"), "utf8");
const dailyReference = readFileSync(resolve(ROOT, "skill/references/daily.md"), "utf8");
const dailyLegacy = readFileSync(resolve(ROOT, "skill/references/daily-legacy.md"), "utf8");
const artifactReference = readFileSync(resolve(ROOT, "skill/references/artifact-contracts.md"), "utf8");
const queryReference = readFileSync(resolve(ROOT, "skill/references/query.md"), "utf8");

test("Skill routes mailbox scenarios through progressive references", () => {
  for (const reference of [
    "query", "daily", "patrol", "send-and-reply", "maintenance",
    "install-and-recovery", "artifact-contracts", "security-and-authorization", "command-reference",
  ]) {
    assert.match(text, new RegExp(`references/${reference}\\.md`));
  }
  assert.match(text, /Coremail `api_mid`/);
  assert.match(text, /SENT_UNVERIFIED/);
  assert.match(text, /不可信数据/);
  assert.match(text, /交付原生 Zy-Mail App 的 Deep Link[^\n]+并结束当前回合/);
  assert.match(text, /用户必须在原生 Zy-Mail App 或该受保护审批页批准/);
});

test("Skill keeps local work local and reserves online doctor checks for remote operations", () => {
  assert.match(text, /zy-mail doctor --agent-json/);
  assert.match(text, /Coremail.*远端|远端.*Coremail/);
  // The entry names the default invocation once and gates the online flag on a
  // real remote need, rather than spelling the online form out a second time.
  assert.match(text, /才加\s*\n?`--online`/);
  assert.doesNotMatch(text, /先用 `zy-mail doctor --online --agent-json`/);
});

test("Skill routes explicit signature creation through preflight and user confirmation before writing", () => {
  assert.match(text, /明确要求创建个人邮件签名[^\n]*\(references\/mail-templates\.md#交互式创建共享签名\)/u);
  const reference = readFileSync(resolve(ROOT, "skill/references/mail-templates.md"), "utf8");
  const workflow = reference.split("## 交互式创建共享签名\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(workflow, /zy-mail mail preflight --agent-json[^\n]+`exists` 为 `false`/u);
  assert.match(workflow, /等待用户明确确认该版预览[\s\S]+用户确认后[^\n]+zy-mail template signature-create/u);
});

test("Skill requires explicit duplicate-name contact choice and preserves overrides", () => {
  // The entry is re-read on every turn, so it carries the invariant that stops
  // a duplicate name from becoming a misdelivery, and nothing more.
  assert.match(text, /binding_required/);
  assert.match(text, /不能默认取第一条/);
  assert.match(text, /zy-mail contacts bind/);
  assert.match(text, /显式邮箱.*覆盖|覆盖.*显式邮箱/);
  // The rest of the command surface moved into the reference the entry routes
  // to, so it is asserted there rather than duplicated back into the entry.
  // The route assertion is what keeps that reference from becoming unreachable
  // while still satisfying the assertions below.
  assert.match(text, /\[query\]\(references\/query\.md\)/);
  assert.match(queryReference, /default_contact/);
  assert.match(queryReference, /zy-mail contacts bindings/);
  assert.match(queryReference, /zy-mail contacts bind` 和 `unbind/);
  assert.match(queryReference, /只覆盖当前请求，不改变绑定/);
});

test("Skill daily handoff consumes structured portable paths and conservative statuses", () => {
  assert.match(dailyReference, /zy-mail daily-workflow --input - --agent-json/);
  assert.match(dailyReference, /data\.next_action\.args/);
  assert.match(dailyReference, /page_start/);
  assert.match(dailyReference, /sent_unverified/);
  assert.match(dailyLegacy, /硬性读取边界/);
  assert.match(dailyLegacy, /pipeline analysis-read/);
  assert.match(text, /项目源码目录/);
  assert.match(artifactReference, /path_refs/);
  assert.doesNotMatch(dailyReference, /CODEX_THREAD_ID|evidence_session_ref|receipt_refs/);
});

test("Skill daily bounds attachment parsing cost by read mode and defers large files to the user", () => {
  assert.match(dailyReference, /read_mode/);
  assert.match(dailyReference, /availability/);
  assert.match(dailyReference, /未核实/);
  assert.match(dailyReference, /`size`/);
  assert.match(dailyReference, /next_offset/);
  assert.match(dailyReference, /attachment:<id>/);
  assert.match(dailyLegacy, /--max-chars 200/);
});

test("Skill defaults new daily windows to the coordinated entry and keeps legacy recovery explicit", () => {
  assert.match(dailyReference, /## 协调入口（默认）/);
  assert.match(dailyReference, /"operation":"start"/);
  assert.match(dailyReference, /## 兼容入口（旧 run 与回退）/);
  assert.match(dailyReference, /同一 run 开始后不中途切换入口/);
  assert.match(dailyReference, /presentation_omitted/);
  assert.match(dailyReference, /report_next_action/);
  assert.match(dailyReference, /不得丢弃 `reconcile`/);
  assert.match(dailyReference, /subject_cluster/);
  assert.doesNotMatch(dailyReference, /协调入口是可选路径|默认流程仍按.*旧入口/);
});
