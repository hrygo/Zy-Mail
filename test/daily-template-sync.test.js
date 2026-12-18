import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");

test("templates/email-digest-v2.md and skill/assets/email-digest-template-v2.md are byte-identical", () => {
  const source = readFileSync(resolve(ROOT, "templates/email-digest-v2.md"), "utf8");
  const mirror = readFileSync(resolve(ROOT, "skill/assets/email-digest-template-v2.md"), "utf8");
  assert.equal(mirror, source);
});

test("templates/email-digest-example.md and skill/assets/email-digest-example.md are byte-identical and v2", () => {
  const source = readFileSync(resolve(ROOT, "templates/email-digest-example.md"), "utf8");
  const mirror = readFileSync(resolve(ROOT, "skill/assets/email-digest-example.md"), "utf8");
  assert.equal(mirror, source);
  assert.match(source, /^template_version: 2$/m);
  assert.match(source, /^batch_seq: 1$/m);
  assert.match(source, /^## 📌 行动与待核实$/m);
  assert.match(source, /^## 🔗 跨信关联$/m);
});

test("skill/references/daily.md links to daily-chat-report-template.md and references presentation_hints", () => {
  const dailyPath = resolve(ROOT, "skill/references/daily.md");
  const content = readFileSync(dailyPath, "utf8");
  const match = content.match(/\]\((\.\.\/assets\/daily-chat-report-template\.md)\)/);
  assert.ok(match, "daily.md must link ../assets/daily-chat-report-template.md");
  assert.equal(existsSync(resolve(dirname(dailyPath), match[1])), true);
  assert.match(content, /presentation_hints/);
  assert.match(content, /presentation_hints_omitted/);
});

test("skill/assets/daily-chat-report-template.md covers three states, inverted pyramid, and signal header", () => {
  const template = readFileSync(resolve(ROOT, "skill/assets/daily-chat-report-template.md"), "utf8");
  assert.match(template, /^## 非空窗口$/m);
  assert.match(template, /^## 已确认空窗口$/m);
  assert.match(template, /^## 确实阻塞$/m);
  assert.match(template, /\{\{DATE\}\}\{\{BATCH_SUFFIX\}\}/);
  assert.match(template, /### 优先跟进（含风险提级）/);
  assert.match(template, /### 行动与待核实/);
  assert.match(template, /### 其余重点与跨信关联/);
  assert.match(template, /### 低优邮件归纳/);
  assert.match(template, /presentation_hints/);
  assert.match(template, /飞书已接受卡片发送，送达未确认/);
});
