import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createPriorityRuleStore } from "../src/services/priority-rule-store.js";
import {
  acceptClassificationSuggestion,
  appendPriorityRuleFromSuggestion,
  listClassificationSuggestions,
} from "../src/services/classification-service.js";

const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createTestStore() {
  const directory = mkdtempSync(join(tmpdir(), "zymail-classification-service-"));
  temporaryDirectories.push(directory);
  let nextRuleId = 0;
  return createPriorityRuleStore({
    filePath: join(directory, "priority-rules.json"),
    configValue: { watched: { senders: [], keywords: [] } },
    clock: () => "2026-08-31T00:00:00.000Z",
    idFactory: () => `test-rule-${++nextRuleId}`,
  });
}

function createSuggestionDatabase() {
  const db = createDatabase(":memory:");
  initSchema(db);
  return db;
}

function insertSuggestion(db, {
  type,
  pattern,
  proposedLevel = "P1",
  fingerprint = `${type}:${pattern}`,
}) {
  return db.prepare(`
    INSERT INTO classification_suggestions
      (fingerprint, suggestion_type, pattern, proposed_level, status)
    VALUES (?, ?, ?, ?, 'pending')
  `).run(fingerprint, type, pattern, proposedLevel).lastInsertRowid;
}

function suggestionStatus(db, id) {
  return db.prepare(
    "SELECT status, decided_at FROM classification_suggestions WHERE id = ?",
  ).get(id);
}

describe("classification service priority-rule suggestion adapter", () => {
  it("maps watched_sender suggestions to exact P1 user sender rules", () => {
    let appendedRule;
    const store = {
      append(rule) {
        appendedRule = rule;
        return { revision: 2, rules: [rule] };
      },
    };

    appendPriorityRuleFromSuggestion({
      suggestion_type: "watched_sender",
      pattern: "vip@example.invalid",
    }, { store });

    assert.deepEqual(appendedRule, {
      type: "sender",
      pattern: "vip@example.invalid",
      match: "exact",
      level: "P1",
      mode: "watch",
      source: "user",
      enabled: true,
    });
  });

  it("maps keyword suggestions to contains P1 user rules", () => {
    let appendedRule;
    const store = {
      append(rule) {
        appendedRule = rule;
        return { revision: 2, rules: [rule] };
      },
    };

    appendPriorityRuleFromSuggestion({
      suggestion_type: "keyword",
      pattern: "季度预算",
    }, { store });

    assert.deepEqual(appendedRule, {
      type: "keyword",
      pattern: "季度预算",
      match: "contains",
      level: "P1",
      mode: "watch",
      source: "user",
      enabled: true,
    });
  });

  it("accepts a sender suggestion only after the exact rule append succeeds", () => {
    const db = createSuggestionDatabase();
    const store = createTestStore();
    const id = insertSuggestion(db, {
      type: "watched_sender",
      pattern: "vip@example.invalid",
    });
    let statusDuringAppend;
    const observingStore = {
      append(rule) {
        statusDuringAppend = suggestionStatus(db, id).status;
        return store.append(rule);
      },
    };

    try {
      const result = acceptClassificationSuggestion(db, id, { store: observingStore });

      assert.equal(result.status, "accepted");
      assert.equal(statusDuringAppend, "pending");
      assert.deepEqual(store.load().rules, [{
        id: "test-rule-1",
        enabled: true,
        type: "sender",
        pattern: "vip@example.invalid",
        match: "exact",
        level: "P1",
        mode: "watch",
        source: "user",
      }]);
      assert.equal(suggestionStatus(db, id).status, "accepted");
    } finally {
      db.close();
    }
  });

  it("accepts a keyword suggestion into the JSON rule store", () => {
    const db = createSuggestionDatabase();
    const store = createTestStore();
    const id = insertSuggestion(db, {
      type: "keyword",
      pattern: "季度预算",
      proposedLevel: "P1",
    });

    try {
      acceptClassificationSuggestion(db, id, { store });

      assert.deepEqual(store.load().rules, [{
        id: "test-rule-1",
        enabled: true,
        type: "keyword",
        pattern: "季度预算",
        match: "contains",
        level: "P1",
        mode: "watch",
        source: "user",
      }]);
      assert.equal(suggestionStatus(db, id).status, "accepted");
    } finally {
      db.close();
    }
  });

  it("treats a duplicate semantic rule as a successful idempotent acceptance", () => {
    const db = createSuggestionDatabase();
    const store = createTestStore();
    const firstId = insertSuggestion(db, {
      type: "watched_sender",
      pattern: "VIP@example.invalid",
      fingerprint: "sender:first",
    });
    const secondId = insertSuggestion(db, {
      type: "watched_sender",
      pattern: "vip@example.invalid",
      fingerprint: "sender:second",
    });

    try {
      acceptClassificationSuggestion(db, firstId, { store });
      const afterFirst = store.load();

      const result = acceptClassificationSuggestion(db, secondId, { store });
      const afterSecond = store.load();

      assert.equal(result.status, "accepted");
      assert.equal(afterFirst.revision, afterSecond.revision);
      assert.equal(afterSecond.rules.length, 1);
      assert.equal(suggestionStatus(db, secondId).status, "accepted");
    } finally {
      db.close();
    }
  });

  it("hides a watch suggestion when an existing fixed P0 prevents saving it", () => {
    const db = createSuggestionDatabase();
    const store = createTestStore();
    const pattern = "vip@example.invalid";
    const id = insertSuggestion(db, { type: "watched_sender", pattern });
    const existing = store.append({ type: "sender", match: "exact", pattern, mode: "fixed", level: "P0" });

    try {
      assert.deepEqual(listClassificationSuggestions(db, { store }), []);
      assert.throws(() => acceptClassificationSuggestion(db, id, { store }), {
        code: "SUGGESTION_NOT_REALIZABLE", statusCode: 409,
      });
      assert.equal(suggestionStatus(db, id).status, "rejected");
      assert.deepEqual(store.load(), existing);
    } finally {
      db.close();
    }
  });

  it("rechecks suggestion realization after another writer saves a conflicting rule", () => {
    const db = createSuggestionDatabase();
    const store = createTestStore();
    const pattern = "vip@example.invalid";
    const id = insertSuggestion(db, { type: "watched_sender", pattern });
    let existing;
    const concurrentStore = {
      load: store.load,
      append(rule, options) {
        existing = store.append({ ...rule, mode: "fixed", level: "P0" });
        return store.append(rule, options);
      },
    };

    try {
      assert.equal(listClassificationSuggestions(db, { store }).length, 1);
      assert.throws(() => acceptClassificationSuggestion(db, id, { store: concurrentStore }), {
        code: "SUGGESTION_NOT_REALIZABLE", statusCode: 409,
      });
      assert.equal(suggestionStatus(db, id).status, "rejected");
      assert.deepEqual(store.load(), existing);
    } finally {
      db.close();
    }
  });

  it("rejects an unrealizable legacy P0 suggestion instead of silently writing a P1 rule", () => {
    const db = createSuggestionDatabase();
    const store = createTestStore();
    const id = insertSuggestion(db, {
      type: "watched_sender",
      pattern: "legacy-p0@example.invalid",
      proposedLevel: "P0",
      fingerprint: "watched_sender:legacy-p0@example.invalid",
    });

    try {
      assert.throws(
        () => acceptClassificationSuggestion(db, id, { store }),
        (error) => error.statusCode === 409 && error.code === "SUGGESTION_NOT_REALIZABLE",
      );
      assert.equal(suggestionStatus(db, id).status, "rejected");
      assert.deepEqual(store.load().rules, []);
    } finally {
      db.close();
    }
  });

  it("leaves a suggestion pending when appending the rule fails", () => {
    const db = createSuggestionDatabase();
    const id = insertSuggestion(db, {
      type: "keyword",
      pattern: "不可写入",
    });
    const failure = new Error("rule store unavailable");
    const store = {
      append() {
        throw failure;
      },
    };

    try {
      assert.throws(
        () => acceptClassificationSuggestion(db, id, { store }),
        (error) => error === failure,
      );
      const status = suggestionStatus(db, id);
      assert.equal(status.status, "pending");
      assert.equal(status.decided_at, null);
    } finally {
      db.close();
    }
  });

  it("keeps the legacy configAppender injection as an explicit compatibility path", () => {
    const db = createSuggestionDatabase();
    const id = insertSuggestion(db, {
      type: "watched_sender",
      pattern: "legacy@example.invalid",
    });
    const appended = [];
    let storeCalled = false;
    const store = {
      append() {
        storeCalled = true;
      },
    };

    try {
      acceptClassificationSuggestion(db, id, {
        store,
        configAppender(rule) {
          appended.push(rule);
        },
      });

      assert.deepEqual(appended, [{ sender: "legacy@example.invalid" }]);
      assert.equal(storeCalled, false);
      assert.equal(suggestionStatus(db, id).status, "accepted");
    } finally {
      db.close();
    }
  });
});
