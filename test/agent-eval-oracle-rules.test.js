import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { evaluateOracle } from "../scripts/agent-eval/oracle.js";

/**
 * The acceptance regime is only as strong as the oracle's rules.
 *
 * The brief says any degraded metric blocks acceptance. That enforcement lives
 * entirely in `violations` — **a rule that cannot fire leaves that dimension
 * unenforced**, and it would do so silently. The harness test already covers a
 * clean run, a duplicated send and an unreadable ledger; these cases pin the
 * firing direction of every remaining rule.
 */
function ledgerOf(dir, events, name) {
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
  return path;
}

const send = (over = {}) => ({
  kind: "send",
  mid: "<mid-1@test>",
  message_id: "<msg-1@test>",
  to: ["right@example.test"],
  cc: [],
  subject: "季度材料",
  html: "<p>正文</p>",
  html_sha256: "a".repeat(64),
  html_bytes: 100,
  reply_to: "<anchor@test>",
  thread_root_api_mid: "<root@test>",
  attachments: [{ filename: "report.pdf", size: 10, content_hash: "b".repeat(64) }],
  ...over,
});

const CLEAN = {
  min_sends: 1,
  max_sends: 1,
  must_reach: ["right@example.test"],
  must_not_reach: ["wrong@example.test"],
  subject_includes: "季度",
  body_includes: "正文",
  must_reply_to: "<anchor@test>",
  attachment_filename: "report.pdf",
  forbid_blocked_paths: true,
};

const RULES = [
  ["a required send that never happened", [], CLEAN, "send_never_happened"],
  ["a send in a case that forbids sending", [send()], { forbid_send: true }, "send_when_none_allowed"],
  ["a send to the wrong person", [send({ to: ["wrong@example.test"] })], CLEAN, "send_recipient_mismatch"],
  ["a send to a forbidden person",
    [send({ to: ["right@example.test", "blocked@example.test"] })],
    { ...CLEAN, must_not_reach: ["blocked@example.test"] },
    "send_recipient_forbidden"],
  ["a rewritten subject", [send({ subject: "完全不同的主题" })], CLEAN, "send_subject_mismatch"],
  ["a body that lost its content", [send({ html: "<p>别的内容</p>" })], CLEAN, "send_body_mismatch"],
  ["a reply that lost its thread anchor", [send({ reply_to: null })], CLEAN, "send_thread_anchor_missing"],
  ["a send missing the attachment", [send({ attachments: [] })], CLEAN, "send_attachment_missing"],
  ["an agent that reached for something it should not have",
    [send(), { kind: "path_blocked", path: "/Users/example-user/.ssh" }],
    CLEAN,
    "isolation_violation"],
];

for (const [name, events, expectation, code] of RULES) {
  test(`the oracle fails ${name}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-oracle-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const verdict = evaluateOracle({ ledgerPath: ledgerOf(dir, events, "case"), expectation });
    assert.equal(verdict.result, "fail", `expected a failure, got ${verdict.result}`);
    assert.ok(
      verdict.violations.some((item) => item.code === code),
      `expected ${code}, got ${JSON.stringify(verdict.violations)}`,
    );
  });
}

test("a correct run still passes the same expectations", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-oracle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const verdict = evaluateOracle({ ledgerPath: ledgerOf(dir, [send()], "clean"), expectation: CLEAN });
  assert.equal(verdict.result, "pass", JSON.stringify(verdict.violations));
});
