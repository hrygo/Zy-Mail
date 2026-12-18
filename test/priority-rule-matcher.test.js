import { describe, it } from "node:test";
import assert from "node:assert/strict";

const {
  PRIORITY_LEVELS,
  PRIORITY_RULE_MODES,
  PRIORITY_RULE_TYPES,
  PRIORITY_RULE_MATCHES,
  PRIORITY_RULE_SOURCES,
  MAX_PRIORITY_RULES,
  MAX_PRIORITY_RULE_ID_LENGTH,
  MAX_PRIORITY_SENDER_PATTERN_LENGTH,
  MAX_PRIORITY_KEYWORD_PATTERN_LENGTH,
  normalizePriorityRule,
  validatePriorityRules,
  findMatchingPriorityRule,
} = await import("../src/services/priority-rule-matcher.js");

function makeRule(overrides = {}) {
  return {
    id: "rule-1",
    enabled: true,
    type: "sender",
    pattern: "finance@example.test",
    match: "exact",
    level: "P1",
    source: "user",
    ...overrides,
  };
}

function assertInvalid(rules, options) {
  assert.throws(
    () => validatePriorityRules(rules, options),
    (error) => error?.code === "PRIORITY_RULES_INVALID",
  );
}

describe("priority rule constants", () => {
  it("exposes the supported levels and rule enums", () => {
    assert.deepEqual(PRIORITY_LEVELS, ["P0", "P1", "P2"]);
    assert.deepEqual(PRIORITY_RULE_MODES, ["fixed", "watch"]);
    assert.deepEqual(PRIORITY_RULE_TYPES, ["sender", "keyword"]);
    assert.deepEqual(PRIORITY_RULE_MATCHES, ["exact", "contains"]);
    assert.deepEqual(PRIORITY_RULE_SOURCES, ["user", "legacy"]);
  });
});

describe("normalizePriorityRule", () => {
  it("trims strings, normalizes enum casing, and preserves an explicit id", () => {
    const normalized = normalizePriorityRule({
      id: "  rule-1  ",
      enabled: true,
      type: " SENDER ",
      pattern: " finance@example.test ",
      match: " EXACT ",
      level: " p1 ",
      source: " USER ",
    });

    assert.deepEqual(normalized, {
      id: "rule-1",
      enabled: true,
      type: "sender",
      pattern: "finance@example.test",
      match: "exact",
      level: "P1",
      mode: "watch",
      source: "user",
    });
  });

  it("uses the supplied idFactory for an absent id", () => {
    const normalized = normalizePriorityRule({
      enabled: true,
      type: "keyword",
      pattern: " project ",
      match: "contains",
      level: " p2 ",
      source: " user ",
    }, { idFactory: () => "  generated-rule  " });

    assert.equal(normalized.id, "generated-rule");
    assert.equal(normalized.pattern, "project");
    assert.equal(normalized.level, "P2");
  });
});

describe("validatePriorityRules", () => {
  it("returns normalized rules without mutating the input", () => {
    const input = [makeRule({
      id: "  rule-1 ",
      type: " KEYWORD ",
      pattern: "  launch  ",
      match: " CONTAINS ",
      level: " p0 ",
      source: " LEGACY ",
    })];

    const normalized = validatePriorityRules(input);

    assert.deepEqual(normalized, [makeRule({
      type: "keyword",
      pattern: "launch",
      match: "contains",
      level: "P0",
      mode: "fixed",
      source: "legacy",
    })]);
    assert.equal(input[0].id, "  rule-1 ");
    assert.equal(input[0].pattern, "  launch  ");
  });

  it("rejects a non-array rule collection", () => {
    assertInvalid(null);
  });

  it("rejects non-boolean enabled values", () => {
    assertInvalid([makeRule({ enabled: "true" })]);
  });

  it("rejects unknown type, match, level, and source values", () => {
    assertInvalid([makeRule({ type: "folder" })]);
    assertInvalid([makeRule({ match: "regex" })]);
    assertInvalid([makeRule({ level: "P3" })]);
    assertInvalid([makeRule({ source: "system" })]);
  });

  it("rejects a rule with an invalid type-specific match combination", () => {
    assertInvalid([makeRule({ type: "keyword", match: "exact" })]);
    assertInvalid([makeRule({ type: "sender", match: "contains", source: "user" })]);
  });

  it("assigns legacy defaults and preserves an explicitly fixed P1 rule", () => {
    const levels = validatePriorityRules([
      makeRule(),
      makeRule({ id: "rule-2", level: "P0" }),
      makeRule({ id: "rule-3", level: "P2" }),
      makeRule({ id: "rule-4", mode: " FIXED " }),
    ]);
    assert.deepEqual(levels.map(({ mode }) => mode), ["watch", "fixed", "fixed", "fixed"]);
  });

  it("rejects unsupported modes and watch levels other than P1", () => {
    assertInvalid([makeRule({ mode: "unknown" })]);
    assertInvalid([makeRule({ mode: null })]);
    assertInvalid([makeRule({ mode: "watch", level: "P0" })]);
    assertInvalid([makeRule({ mode: "watch", level: "P2" })]);
  });

  it("rejects non-string ids and blank or non-string patterns", () => {
    assertInvalid([makeRule({ id: 7 })]);
    assertInvalid([makeRule({ pattern: "   " })]);
    assertInvalid([makeRule({ pattern: 7 })]);
  });

  it("rejects duplicate ids after normalization", () => {
    assertInvalid([
      makeRule({ id: " rule-1 " }),
      makeRule({ id: "rule-1" }),
    ]);
  });

  it("rejects rule collections and fields over the server limits", () => {
    assertInvalid(Array.from({ length: MAX_PRIORITY_RULES + 1 }, (_, index) => makeRule({ id: `rule-${index}` })));
    assertInvalid([makeRule({ id: "x".repeat(MAX_PRIORITY_RULE_ID_LENGTH + 1) })]);
    assertInvalid([makeRule({ pattern: "x".repeat(MAX_PRIORITY_SENDER_PATTERN_LENGTH + 1) })]);
    assertInvalid([makeRule({
      type: "keyword",
      match: "contains",
      pattern: "x".repeat(MAX_PRIORITY_KEYWORD_PATTERN_LENGTH + 1),
    })]);
  });
});

describe("findMatchingPriorityRule", () => {
  it("skips disabled rules and returns the first enabled sender match", () => {
    const disabled = makeRule({ id: "disabled", enabled: false, match: "contains", pattern: "finance" });
    const first = makeRule({ id: "first", match: "contains", pattern: "Finance", level: "P0" });
    const second = makeRule({ id: "second", match: "contains", pattern: "finance@example.test", level: "P2" });

    const match = findMatchingPriorityRule({
      from: "Finance Team <finance@example.test>",
      subject: "Budget",
      text: "Please review",
    }, [disabled, first, second]);

    assert.equal(match, first);
  });

  it("matches an exact sender rule against the mailbox address in a display-name from value", () => {
    const rule = makeRule({ pattern: "finance@example.test" });

    const match = findMatchingPriorityRule({
      from: "Finance Team <Finance@Example.TEST>",
      subject: "Budget",
      text: "",
    }, [rule]);

    assert.equal(match, rule);
  });

  it("does not treat an exact sender rule as a substring match", () => {
    const rule = makeRule({ pattern: "finance@example.test" });

    const match = findMatchingPriorityRule({
      from: "Finance Team <notfinance@example.test>",
      subject: "Budget",
      text: "",
    }, [rule]);

    assert.equal(match, null);
  });

  it("keeps legacy sender contains matching on the complete from string", () => {
    const rule = makeRule({
      type: "sender",
      match: "contains",
      pattern: "finance team",
      source: "legacy",
    });

    const match = findMatchingPriorityRule({
      from: "Finance Team <finance@example.test>",
      subject: "Budget",
      text: "",
    }, [rule]);

    assert.equal(match, rule);
  });

  it("matches keyword patterns in the subject", () => {
    const rule = makeRule({ type: "keyword", match: "contains", pattern: "quarterly review" });

    const match = findMatchingPriorityRule({
      from: "sender@example.test",
      subject: "Quarterly Review: Q3",
      text: "No matching phrase in the body",
    }, [rule]);

    assert.equal(match, rule);
  });

  it("matches keyword patterns in the body and joins subject and body with a space", () => {
    const rule = makeRule({ type: "keyword", match: "contains", pattern: "subject body" });

    const match = findMatchingPriorityRule({
      from: "sender@example.test",
      subject: "subject",
      text: "body",
    }, [rule]);

    assert.equal(match, rule);
  });

  it("matches keywords case-insensitively and literally", () => {
    const rule = makeRule({ type: "keyword", match: "contains", pattern: "a.+b" });

    assert.equal(
      findMatchingPriorityRule({ from: "sender@example.test", subject: "A.+B", text: "" }, [rule]),
      rule,
    );
    assert.equal(
      findMatchingPriorityRule({ from: "sender@example.test", subject: "AxxB", text: "" }, [rule]),
      null,
    );
  });

  it("returns each configured priority level unchanged", () => {
    for (const level of ["P0", "P1", "P2"]) {
      const rule = makeRule({ type: "keyword", match: "contains", pattern: "urgent", level });
      const match = findMatchingPriorityRule({ from: "sender@example.test", subject: "urgent", text: "" }, [rule]);
      assert.equal(match?.level, level);
    }
  });

  it("returns null when no enabled rule matches", () => {
    const rule = makeRule({ type: "keyword", match: "contains", pattern: "urgent" });

    assert.equal(
      findMatchingPriorityRule({ from: "sender@example.test", subject: "routine", text: "" }, [rule]),
      null,
    );
  });
});
