import { after, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnvironment } from "../scripts/lib/task-runner.js";

const testHome = mkdtempSync(join(tmpdir(), "zymail-classifier-"));
Object.assign(process.env, isolatedEnvironment(testHome, process.env));
after(() => rmSync(testHome, { recursive: true, force: true }));

const testConfig = {
  user: {
    name: "Test User",
    email: "test.user@example.test",
    emailUser: "test.user",
    feishuOpenId: "",
  },
  watched: {
    senders: ["legacy-sender@example.test"],
    keywords: ["legacy-keyword"],
  },
  larkCli: "lark-cli",
  feishu: null,
};
const priorityRuleLoad = mock.fn(() => ({ rules: [] }));
const priorityRuleStore = { load: priorityRuleLoad };

mock.module("../src/config.js", { namedExports: { config: testConfig } });
mock.module("../src/services/priority-rule-store.js", {
  namedExports: { priorityRuleStore },
});

const { htmlToText, findHeader, displayThreadSubject, normalizeSubject, syntheticId, classify, classifyEmail, classifyEmailDecision, MY_NAME, MY_EMAIL_USER, MY_EMAIL, WATCHED_SENDERS, KEYWORDS, normalizeRecipientAddress } = await import("../src/constants.js");

function priorityRule(overrides = {}) {
  return {
    id: "test-rule",
    enabled: true,
    type: "keyword",
    pattern: "priority",
    match: "contains",
    level: "P1",
    source: "user",
    ...overrides,
  };
}

describe("classify", () => {
  it("does not classify an ordinary recipient as P0", () => {
    // When an unrelated ordinary recipient is classified.
    const level = classify({ to: "someone@example.test", subject: "Ordinary message" });

    // Then an ordinary recipient remains a non-priority message.
    assert.equal(level, "P2");
  });

  it("classifies P0 when user is in To list and subject is not routine", () => {
    const to = `"Test, User" <${MY_EMAIL.toUpperCase()}>`;
    assert.equal(classify({ to, subject: "重要工作待办" }), "P0");
  });

  it("does not classify P0 when user is in To list but subject is routine weekly/monthly report", () => {
    const to = MY_EMAIL;
    assert.notEqual(classify({ to, subject: "部门工作周报示例" }), "P0");
    assert.notEqual(classify({ to, subject: "技术例会纪要汇总" }), "P0");
    assert.notEqual(classify({ to, subject: "年度评优获奖人员名单" }), "P0");
  });

  it("keeps P0 for routine-keyword subjects that still carry an actionable verb (routine filter must not kill real todos)", () => {
    const to = MY_EMAIL;
    assert.equal(classify({ to, subject: "请提交本月月度总结" }), "P0");
    assert.equal(classify({ to, subject: "评优结果公示——请于周五前确认" }), "P0");
    assert.equal(classify({ to, subject: "例会决议需你回复确认" }), "P0");
  });

  it("loads the default priority snapshot with safe store options", () => {
    priorityRuleLoad.mock.resetCalls();

    assert.equal(classify({ subject: "Ordinary message" }), "P2");
    assert.equal(priorityRuleLoad.mock.callCount(), 1);
    assert.deepEqual(priorityRuleLoad.mock.calls[0].arguments, [{ materialize: false, strict: false }]);
  });

  it("uses an explicitly injected snapshot without loading the store", () => {
    priorityRuleLoad.mock.resetCalls();

    assert.equal(
      classify({ from: "alerts@example.test", subject: "priority", priorityRules: [priorityRule()] }),
      "P1",
    );
    assert.equal(priorityRuleLoad.mock.callCount(), 0);
  });

  it("uses the first eligible fixed rule in snapshot order before applying watches", () => {
    const rules = [
      priorityRule({ id: "disabled", enabled: false, level: "P1", mode: "fixed" }),
      priorityRule({ id: "watch-match" }),
      priorityRule({ id: "ineligible", level: "P0", mode: "fixed" }),
      priorityRule({ id: "first-fixed", level: "P2", mode: "fixed" }),
      priorityRule({ id: "later-fixed", level: "P1", mode: "fixed" }),
    ];

    assert.equal(classify({ subject: "priority", priorityRules: rules }), "P2");
    assert.equal(classify({ to: MY_EMAIL, subject: "priority", priorityRules: rules }), "P0");
  });

  it("keeps direct-To default ahead of a matching watch", () => {
    assert.equal(
      classify({
        to: MY_EMAIL,
        from: "alerts@example.test",
        subject: "Ordinary message",
        priorityRules: [priorityRule({ type: "sender", match: "exact", pattern: "alerts@example.test", level: "P1" })],
      }),
      "P0",
    );
  });

  it("preserves the routine exception while still applying a matching rule", () => {
    assert.equal(
      classify({
        to: MY_EMAIL,
        from: "alerts@example.test",
        subject: "部门工作周报",
        priorityRules: [priorityRule({ type: "sender", match: "exact", pattern: "alerts@example.test", level: "P1" })],
      }),
      "P1",
    );
  });

  it("does not treat a CC-only recipient as direct-To protection", () => {
    assert.equal(
      classify({ to: "someone@example.test", cc: MY_EMAIL, subject: "Ordinary message", priorityRules: [] }),
      "P2",
    );
  });

  it("exports legacy watched lists without using them as runtime classification sources", () => {
    assert.deepEqual(WATCHED_SENDERS, ["legacy-sender@example.test"]);
    assert.deepEqual(KEYWORDS, ["legacy-keyword"]);
    assert.equal(classify({ from: "legacy-sender@example.test", subject: "legacy-keyword" }), "P2");
  });
});

describe("htmlToText", () => {
  it("converts basic HTML to text", () => {
    assert.equal(htmlToText("<p>Hello <b>world</b></p>"), "Hello world");
  });

  it("converts br to newline", () => {
    assert.equal(htmlToText("a<br>b<br/>c<br />d"), "a\nb\nc\nd");
  });

  it("decodes entities", () => {
    assert.equal(htmlToText("a&nbsp;b"), "a b");
    assert.equal(htmlToText("it&apos;s"), "it's");
    assert.equal(htmlToText("&#65;&#66;&#67;"), "ABC");
  });

  it("handles empty/null input", () => {
    assert.equal(htmlToText(null), "");
    assert.equal(htmlToText(undefined), "");
    assert.equal(htmlToText(""), "");
  });

  it("preserves block structure", () => {
    assert.equal(htmlToText("<div>line1</div><div>line2</div>"), "line1\nline2");
  });

  it("collapses excessive newlines", () => {
    assert.equal(htmlToText("<p>a</p><p></p><p></p><p>b</p>"), "a\n\nb");
  });

  it("preserves JSON and code blocks while removing explicit style markup", () => {
    assert.equal(
      htmlToText('<style>.hidden { display: none; }</style><p>API response: {"status":"failed","code":500}</p>'),
      'API response: {"status":"failed","code":500}',
    );
    assert.equal(
      htmlToText("<p>function build() { return { ok: true }; }</p>"),
      "function build() { return { ok: true }; }",
    );
  });
});

describe("findHeader", () => {
  it("finds header by lowercase name", () => {
    assert.equal(findHeader([{ key: "message-id", value: "<abc>" }], "message-id"), "<abc>");
  });

  it("returns null for missing header", () => {
    assert.equal(findHeader([], "x"), null);
    assert.equal(findHeader(null, "x"), null);
  });

  it("handles mixed-case keys", () => {
    assert.equal(findHeader([{ key: "Message-Id", value: "<xyz>" }], "message-id"), "<xyz>");
    assert.equal(findHeader([{ key: "Message-Id", value: "<xyz>" }], "MESSAGE-ID"), "<xyz>");
  });
});

describe("normalizeSubject", () => {
  it("strips Re: prefix", () => {
    assert.equal(normalizeSubject("Re: Test subject"), "test subject");
  });

  it("strips Chinese prefixes", () => {
    assert.equal(normalizeSubject("回复：测试主题"), "测试主题");
  });

  it("strips nested prefixes", () => {
    assert.equal(normalizeSubject("Re: Re: Fw: Original"), "original");
  });

  it("handles empty input", () => {
    assert.equal(normalizeSubject(""), "");
    assert.equal(normalizeSubject(null), "");
  });
});

describe("normalizeRecipientAddress", () => {
  it("returns a bare email unchanged", () => {
    assert.equal(normalizeRecipientAddress("recipient1@example.test"), "recipient1@example.test");
  });

  it("extracts the address from a display-name format", () => {
    assert.equal(normalizeRecipientAddress("收件人甲 <recipient1@example.test>"), "recipient1@example.test");
  });

  it("lowercases a bare email", () => {
    assert.equal(normalizeRecipientAddress("RECIPIENT1@example.test"), "recipient1@example.test");
  });

  it("returns null for an un-bracketed display name with spaces", () => {
    assert.equal(normalizeRecipientAddress("收件人甲 recipient1@example.test"), null);
  });

  it("returns null for a non-email string", () => {
    assert.equal(normalizeRecipientAddress("not-an-email"), null);
  });
});

describe("displayThreadSubject", () => {
  it("preserves display casing while removing prefixes and collapsing whitespace", () => {
    assert.equal(displayThreadSubject(" Re: 回复：  Project   Update "), "Project Update");
  });

  it("returns empty output for empty input", () => {
    assert.equal(displayThreadSubject(""), "");
  });

  it("keeps normalized output lowercase for legacy callers", () => {
    assert.equal(normalizeSubject(" Re: 回复：  Project   Update "), "project update");
  });
});

describe("syntheticId", () => {
  it("is deterministic", () => {
    assert.equal(
      syntheticId("test", "from@example.test", "2026-01-01"),
      syntheticId("test", "from@example.test", "2026-01-01"),
    );
  });

  it("differs for different inputs", () => {
    assert.notEqual(
      syntheticId("test1", "from@example.test", "2026-01-01"),
      syntheticId("test2", "from@example.test", "2026-01-01"),
    );
  });
});

describe("classifyEmail", () => {
  it("handles standard object format with arrays", () => {
    const to = MY_EMAIL;
    assert.equal(classifyEmail({ to_list: [to], subject: "待办" }), "P0");
  });

  it("handles stringified JSON to_list", () => {
    const to = MY_EMAIL;
    assert.equal(classifyEmail({ to_list: JSON.stringify([to]), subject: "待办" }), "P0");
  });

  it("falls back to standard to string", () => {
    const to = MY_EMAIL;
    assert.equal(classifyEmail({ to, subject: "待办" }), "P0");
  });

  it("uses complete to_list and cc_list values and forwards the explicit snapshot", () => {
    const rules = [priorityRule({ pattern: "project-x", level: "P1" })];

    assert.equal(
      classifyEmail({
        to: "truncated@example.test",
        to_list: JSON.stringify(["someone@example.test", MY_EMAIL]),
        cc: "truncated@example.test",
        cc_list: JSON.stringify(["copy@example.test", MY_NAME]),
        subject: "Ordinary message",
      }, { priorityRules: [] }),
      "P0",
    );
    assert.equal(
      classifyEmail({
        to_list: ["someone@example.test"],
        cc_list: [MY_NAME],
        subject: "project-x",
      }, { priorityRules: rules }),
      "P1",
    );
  });

  it("returns P2 for null/undefined input", () => {
    assert.equal(classifyEmail(null), "P2");
    assert.equal(classifyEmail(undefined), "P2");
  });
});

describe("classifyEmailDecision", () => {
  it("requires the complete To mailbox for direct mail and fixed P0", () => {
    const priorityRules = [priorityRule({ level: "P0" })];
    const toValues = [
      MY_NAME,
      MY_EMAIL_USER,
      `${MY_EMAIL}.invalid`,
      `"${MY_EMAIL}" <other@example.test>`,
      [`${MY_EMAIL}, Example <other@example.test>`],
    ];
    for (const to of toValues) {
      const email = { to, cc: MY_EMAIL, subject: "priority" };
      const result = classifyEmailDecision(email, { priorityRules });
      assert.equal(result.level, "P2", JSON.stringify(to));
      assert.equal(result.reason_code, "system_default", JSON.stringify(to));
    }
    const directReport = classifyEmailDecision({
      to_list: JSON.stringify([{ address: MY_EMAIL.toUpperCase(), name: MY_NAME }]),
      subject: "priority 工作周报",
    }, { priorityRules });
    assert.equal(directReport.level, "P0");
    assert.equal(directReport.reason_code, "priority_fixed");
    assert.equal(directReport.system_level, "P2");
    assert.equal(directReport.rule_id, "test-rule");
    assert.match(directReport.reasoning, /主题或正文包含“priority”/);
  });

  it("records why a fixed rule changes a direct default and why a watch raises P2", () => {
    const fixed = classifyEmailDecision({ to: [MY_EMAIL], subject: "priority" }, {
      priorityRules: [priorityRule({ mode: "fixed", level: "P2" })],
    });
    assert.equal(fixed.level, "P2");
    assert.equal(fixed.system_level, "P0");
    assert.equal(fixed.reason_code, "priority_fixed");
    assert.match(fixed.reasoning, /系统默认 P0/);

    const watch = classifyEmailDecision({ to: [MY_EMAIL], subject: "priority 工作周报" }, {
      priorityRules: [priorityRule()],
    });
    assert.equal(watch.level, "P1");
    assert.equal(watch.system_level, "P2");
    assert.equal(watch.reason_code, "priority_watch");
    assert.equal(watch.rule_id, "test-rule");
    assert.match(watch.reasoning, /例行.+包含“priority”/);
  });

  it("records direct, routine and remaining system defaults", () => {
    for (const [email, expectedLevel, expectedCode] of [
      [{ to: [MY_EMAIL], subject: "请反馈" }, "P0", "system_direct"],
      [{ to: [MY_EMAIL], subject: "工作周报" }, "P2", "system_routine"],
      [{ cc: [MY_EMAIL], subject: "普通邮件" }, "P2", "system_default"],
    ]) {
      const decision = classifyEmailDecision(email, { priorityRules: [] });
      assert.equal(decision.level, expectedLevel);
      assert.equal(decision.system_level, expectedLevel);
      assert.equal(decision.reason_code, expectedCode);
    }
  });

  it("builds the keyword search text once across fixed and watch rules", () => {
    let bodyReads = 0;
    const text = { toString() { bodyReads += 1; return "BoDy Tail"; } };
    const unusedRules = Array.from({ length: 198 }, (_, index) => priorityRule({
      id: `unmatched-${index}`,
      mode: index % 2 === 0 ? "fixed" : "watch",
      pattern: `unused-${index}`,
    }));
    const priorityRules = [
      ...unusedRules,
      priorityRule({ id: "first-watch", pattern: "TOPIC body" }),
      priorityRule({ id: "second-watch", pattern: "body tail" }),
    ];
    const decision = classifyEmailDecision({ from: "colleague@example.test", subject: "Topic", text }, { priorityRules });
    assert.equal(decision.rule_id, "first-watch");
    assert.equal(decision.reason_code, "priority_watch");
    assert.equal(bodyReads, 1);
  });

  it("does not build keyword search text for direct mail without eligible keyword rules", () => {
    const text = { toString() { assert.fail("should not read the body for sender matching"); } };
    const priorityRules = [priorityRule({
      type: "sender", match: "exact", pattern: "other@example.test", mode: "fixed",
    })];
    const decision = classifyEmailDecision({ from: "colleague@example.test", to: [MY_EMAIL], text }, { priorityRules });
    assert.equal(decision.level, "P0");
    assert.equal(decision.reason_code, "system_direct");
  });

  it("retains matching on stored sender names and HTML-only mail bodies", () => {
    const mail = { from_name: "预算组", from_addr: "team@example.test", html_body: "<p>季度预算</p>" };
    const senderWatch = priorityRule({ type: "sender", match: "contains", pattern: "预算组", source: "legacy" });
    const bodyWatch = priorityRule({ pattern: "季度预算" });
    assert.match(classifyEmailDecision(mail, { priorityRules: [senderWatch] }).reasoning, /发件人包含“预算组”/);
    assert.match(classifyEmailDecision(mail, { priorityRules: [bodyWatch] }).reasoning, /主题或正文包含“季度预算”/);
  });

  it("falls back to stored recipient headers when the structured list is empty", () => {
    const emptyLists = ["[]", [], ["", " "], JSON.stringify([{ address: "" }])];
    for (const to_list of emptyLists) {
      const decision = classifyEmailDecision({ to_list, to_addr: MY_EMAIL }, { priorityRules: [] });
      assert.equal(decision.level, "P0", JSON.stringify(to_list));
      assert.equal(decision.reason_code, "system_direct");
    }
    const ccOnly = classifyEmailDecision({ cc_list: [], cc_addr: MY_EMAIL }, { priorityRules: [] });
    assert.equal(ccOnly.level, "P2");
  });

  it("classifies spam before matching fixed or watch rules", () => {
    const decision = classifyEmailDecision({
      from: "newsletter@example.invalid",
      to: [MY_EMAIL],
      subject: "priority",
      htmlBody: "<a>unsubscribe</a>",
    }, { priorityRules: [priorityRule({ level: "P0" }), priorityRule()] });
    assert.equal(decision.level, "P2");
    assert.equal(decision.reason_code, "spam");
    assert.equal(decision.intent, "spam");
    assert.equal(decision.confidence, 0.7);
    assert.equal(decision.rule_id, undefined);
  });
});
