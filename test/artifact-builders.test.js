import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  buildActionItems,
  buildFeishuEnvelope,
  buildMarkdownArtifact,
  atomicWriteJson,
  atomicWriteText,
} from "../src/artifacts/builders.js";

function briefing(emails = null) {
  const values = emails || [
    { mail_index: 21, message_id: "<p0@example.test>", level: "P0", subject: "Review request", from: "a@example.test", date: "2026-08-27", text: "data" },
    { mail_index: 22, message_id: "<p1@example.test>", level: "P1", subject: "Reference note", from: "b@example.test", date: "2026-08-27", text: "data" },
    { mail_index: 23, message_id: "<p2@example.test>", level: "P2", subject: "Archive note", from: "c@example.test", date: "2026-08-27", text: "data" },
  ];
  return {
    schema_version: 2,
    pipeline: "daily",
    source: "local-db",
    run_id: "daily-artifact-test",
    cursor: { start_exclusive: 20, end_inclusive: 23, committed: true },
    generated_at: "2026-08-27T08:00:00+08:00",
    new_count: values.length,
    emails: values,
  };
}

function analysis(value = briefing()) {
  const messages = value.emails.map((email) => ({
    message_id: email.message_id,
    facts: [`Fact for ${email.subject}`],
    interpretation: `Interpretation for ${email.subject}`,
    action_state: email.level === "P2" ? "none" : "required",
  }));
  return {
    schema_version: 1,
    pipeline: value.pipeline,
    run_id: value.run_id,
    counts: { total: value.emails.length, p0: value.emails.filter((e) => e.level === "P0").length, p1: value.emails.filter((e) => e.level === "P1").length, p2: value.emails.filter((e) => e.level === "P2").length },
    summary: "A synthetic summary.",
    messages,
    connections: [],
    actions: value.emails.filter((email) => email.level !== "P2").map((email) => ({
      message_id: email.message_id,
      description: `Review ${email.subject}`,
      deadline: null,
      priority: email.level === "P0" ? "high" : "normal",
    })),
  };
}

test("builders preserve run identity and derive the three platform artifacts", () => {
  const input = briefing();
  const semantic = analysis(input);
  const markdown = buildMarkdownArtifact({ briefing: input, analysis: semantic });
  const feishu = buildFeishuEnvelope({ briefing: input, analysis: semantic });
  const actionItems = buildActionItems({ briefing: input, analysis: semantic });

  assert.equal(markdown.run_id, input.run_id);
  assert.match(markdown.filename, /^20260827-/);
  assert.match(markdown.markdown, /run_id: daily-artifact-test/);
  assert.equal(feishu.run_id, input.run_id);
  assert.equal(feishu.source, "agent-analysis");
  assert.equal(feishu.counts.total, 3);
  assert.equal(feishu.card.header.template, "orange");
  assert.equal(actionItems.length, 2);
  assert.deepEqual(actionItems.map((item) => item.message_id), ["<p0@example.test>", "<p1@example.test>"]);
});

test("empty briefing retains audit identity but produces no platform artifacts", () => {
  const input = briefing([]);
  input.cursor.end_inclusive = input.cursor.start_exclusive;
  const semantic = {
    ...analysis(input),
    summary: "本轮无新邮件",
  };
  assert.equal(buildMarkdownArtifact({ briefing: input, analysis: semantic }), null);
  assert.equal(buildFeishuEnvelope({ briefing: input, analysis: semantic }), null);
  assert.deepEqual(buildActionItems({ briefing: input, analysis: semantic }), []);
});

test("artifact files are written atomically and leave no temporary sibling", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-artifact-write-"));
  try {
    const jsonPath = join(root, "nested", "artifact.json");
    const textPath = join(root, "nested", "artifact.md");
    atomicWriteJson(jsonPath, { run_id: "atomic-test", value: 1 });
    atomicWriteText(textPath, "# complete\n");
    assert.deepEqual(JSON.parse(readFileSync(jsonPath, "utf8")), { run_id: "atomic-test", value: 1 });
    assert.equal(readFileSync(textPath, "utf8"), "# complete\n");
    assert.equal(existsSync(`${jsonPath}.tmp`), false);
    assert.equal(existsSync(`${textPath}.tmp`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Feishu envelope shows up to 20 P0s without silent loss and prioritizes create/high actions", () => {
  const emails = Array.from({ length: 22 }, (_, i) => ({
    mail_index: 21 + i,
    api_mid: `api-${i + 1}`,
    message_id: `<p0-${i + 1}@example.test>`,
    level: "P0",
    subject: `紧急事项 ${i + 1}`,
    from: "boss@example.test",
    date: "2026-08-27T08:00:00+08:00",
    text: `正文 ${i + 1}`,
  }));
  const input = briefing(emails);
  input.cursor.end_inclusive = 42;
  const semantic = {
    ...analysis(input),
    actions: [
      ...Array.from({ length: 10 }, (_, i) => ({
        message_id: `<p0-${i + 1}@example.test>`,
        disposition: "suggest",
        description: `低优先级建议 ${i + 1}`,
        priority: "low",
        deadline: null,
        evidence_refs: [],
      })),
      {
        message_id: "<p0-11@example.test>",
        disposition: "create",
        description: "最优先待办动作",
        priority: "high",
        deadline: "2026-08-28",
        evidence_refs: [],
      },
    ],
  };
  const feishu = buildFeishuEnvelope({ briefing: input, analysis: semantic });
  const bodyText = feishu.card.body.elements.map((el) => el?.text?.content || "").join("\n");
  assert.match(bodyText, /紧急事项 20/);
  assert.doesNotMatch(bodyText, /紧急事项 21/);
  assert.match(bodyText, /…其余 2 封已折叠/);
  assert.match(bodyText, /最优先待办动作/);
});
