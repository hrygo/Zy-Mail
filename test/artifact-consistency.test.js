import assert from "node:assert/strict";
import test from "node:test";

import {
  assertArtifactConsistency,
} from "../src/artifacts/consistency.js";
import { buildActionItems, buildFeishuEnvelope, buildMarkdownArtifact } from "../src/artifacts/builders.js";

function input() {
  const briefing = {
    schema_version: 2,
    pipeline: "patrol",
    source: "local-db",
    run_id: "patrol-consistency-test",
    cursor: { start_exclusive: 1, end_inclusive: 2, committed: true },
    generated_at: "2026-08-27T09:00:00+08:00",
    new_count: 1,
    emails: [{ mail_index: 2, message_id: "<one@example.test>", level: "P1", subject: "One", from: "one@example.test", date: "2026-08-27", text: "data" }],
  };
  const analysis = {
    schema_version: 1,
    pipeline: "patrol",
    run_id: briefing.run_id,
    counts: { total: 1, p0: 0, p1: 1, p2: 0 },
    summary: "One item.",
    messages: [{ message_id: "<one@example.test>", facts: ["One fact"], interpretation: "Review it.", action_state: "required" }],
    connections: [],
    actions: [{ message_id: "<one@example.test>", description: "Review One", deadline: null, priority: "normal" }],
  };
  return { briefing, analysis };
}

test("a validated analysis yields mutually consistent artifacts", () => {
  const value = input();
  assert.doesNotThrow(() => assertArtifactConsistency({
    briefing: value.briefing,
    analysis: value.analysis,
    markdown: buildMarkdownArtifact(value),
    feishu: buildFeishuEnvelope(value),
    actionItems: buildActionItems(value),
  }));
});

test("artifact consistency rejects a mismatched run id", () => {
  const value = input();
  const feishu = buildFeishuEnvelope(value);
  feishu.run_id = "patrol-other-run";
  assert.throws(
    () => assertArtifactConsistency({ briefing: value.briefing, analysis: value.analysis, markdown: buildMarkdownArtifact(value), feishu, actionItems: buildActionItems(value) }),
    (error) => error.code === "ARTIFACT_CONSISTENCY_FAILED",
  );
});

test("artifact consistency rejects an action item outside the briefing", () => {
  const value = input();
  const actionItems = buildActionItems(value);
  actionItems[0].message_id = "<outside@example.test>";
  assert.throws(
    () => assertArtifactConsistency({ briefing: value.briefing, analysis: value.analysis, markdown: buildMarkdownArtifact(value), feishu: buildFeishuEnvelope(value), actionItems }),
    (error) => error.code === "ARTIFACT_CONSISTENCY_FAILED",
  );
});
