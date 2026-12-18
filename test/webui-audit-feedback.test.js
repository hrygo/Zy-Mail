import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { classify } from "../src/constants.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema, LEVEL_SUBQUERY } from "../src/db/index.js";
import {
  acceptClassificationSuggestion,
  listClassificationSuggestions,
  overrideClassification,
} from "../src/services/classification-service.js";
import { createPriorityRuleStore, priorityRuleStore } from "../src/services/priority-rule-store.js";
import { buildWebuiServer } from "../src/webui/server.js";

function createIsolatedRuleStore(label) {
  const directory = mkdtempSync(join(tmpdir(), `zymail-suggestion-${label}-`));
  let nextRuleId = 0;
  const store = createPriorityRuleStore({
    filePath: join(directory, "priority-rules.json"),
    configValue: { watched: { senders: [], keywords: [] } },
    clock: () => "2026-09-12T00:00:00.000Z",
    idFactory: () => `test-rule-${++nextRuleId}`,
  });
  return { directory, store };
}

// Bypasses overrideClassification to plant rows exactly as the pre-ISS-028
// pipeline left them in real databases (level-blind fingerprint, frozen level).
function insertRawSuggestion(db, { fingerprint, type, pattern, proposedLevel, evidenceCount = 3 }) {
  return db.prepare(`
    INSERT INTO classification_suggestions (fingerprint, suggestion_type, pattern, proposed_level, evidence_count, status)
    VALUES (?, ?, ?, ?, ?, 'pending')
  `).run(fingerprint, type, pattern, proposedLevel, evidenceCount).lastInsertRowid;
}

describe("Classification Feedback, Suggestions & Action Item Auditing (Subproject F)", () => {
  it("Classification override and reset maintain audit trail and correct fallback priority", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction)
      VALUES ('Important Alert', 'alert@example.invalid', 'Alerts', 'me@example.invalid', ?, 'inbound')
    `).run(now).lastInsertRowid;

    // Initial rule classification: P2
    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P2', 'rule')").run(id);

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      // 1. Override to P0
      const resOverride = await app.inject({
        method: "POST",
        url: `/api/emails/${id}/classification/override`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { level: "P0", reason: "Critical system alert" },
      });
      assert.equal(resOverride.statusCode, 200);
      assert.equal(resOverride.json().newLevel, "P0");
      assert.equal(resOverride.json().previousLevel, "P2");

      // Verify effective classification is now P0
      const current = db.prepare(`SELECT level, classified_by FROM ${LEVEL_SUBQUERY} c WHERE c.email_id = ?`).get(id);
      assert.equal(current.level, "P0");
      assert.equal(current.classified_by, "user");

      // Verify audit feedback table
      const feedback = db.prepare("SELECT * FROM classification_feedback WHERE email_id = ?").all(id);
      assert.equal(feedback.length, 1);
      assert.equal(feedback[0].event_type, "override");
      assert.equal(feedback[0].previous_level, "P2");
      assert.equal(feedback[0].new_level, "P0");

      // 2. Reset classification
      const resReset = await app.inject({
        method: "POST",
        url: `/api/emails/${id}/classification/reset`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: {},
      });
      assert.equal(resReset.statusCode, 200);
      assert.equal(resReset.json().resetLevel, "P2");

      // Verify effective classification fell back to P2 (rule)
      const afterReset = db.prepare(`SELECT level, classified_by FROM ${LEVEL_SUBQUERY} c WHERE c.email_id = ?`).get(id);
      assert.equal(afterReset.level, "P2");
      assert.equal(afterReset.classified_by, "rule");

      // Verify reset audit event
      const allFeedback = db.prepare("SELECT * FROM classification_feedback WHERE email_id = ? ORDER BY id ASC").all(id);
      assert.equal(allFeedback.length, 2);
      assert.equal(allFeedback[1].event_type, "reset");
      assert.equal(allFeedback[1].previous_level, "P0");
      assert.equal(allFeedback[1].new_level, "P2");
    } finally {
      await app.close();
      db.close();
    }
  });

  function insertEmail(db, { subject, fromAddr }) {
    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction)
      VALUES (?, ?, 'VIP', 'me@example.invalid', ?, 'inbound')
    `).run(subject, fromAddr, now).lastInsertRowid;
    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P2', 'rule')").run(id);
    return id;
  }

  async function overrideViaApi(app, id, level) {
    const res = await app.inject({
      method: "POST",
      url: `/api/emails/${id}/classification/override`,
      headers: { "x-zymail-ui": "1", "content-type": "application/json" },
      payload: { level },
    });
    assert.equal(res.statusCode, 200);
    return res;
  }

  // ISS-028 regression suite: watched_sender suggestions must only carry the
  // level the accept path can realize (P1), need three consistent corrections,
  // and must actually drive classify() once accepted.
  it("Three consistent P1 corrections trigger a P1 watched_sender suggestion; two do not; accept makes classify() return P1", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "iss028-vip@example.invalid";
    const id1 = insertEmail(db, { subject: 'Email 1', fromAddr: sender });
    const id2 = insertEmail(db, { subject: 'Email 2', fromAddr: sender });
    const id3 = insertEmail(db, { subject: 'Email 3', fromAddr: sender });

    // An isolated rule store, like the sibling cases in this file. Without it
    // the route consults the operator's real rules file, which makes the result
    // machine-dependent and lets the accept below write a real rule there.
    const { store } = createIsolatedRuleStore("three-corrections");
    const app = await buildWebuiServer({ db, backgroundSync: false, priorityRuleStore: store });

    try {
      // First correction -> 1 evidence, no candidate
      await overrideViaApi(app, id1, "P1");
      assert.equal(db.prepare("SELECT * FROM classification_suggestions").all().length, 0);

      // Second correction -> 2 evidence, still below the three-correction threshold
      await overrideViaApi(app, id2, "P1");
      assert.equal(db.prepare("SELECT * FROM classification_suggestions").all().length, 0);

      // Third correction -> candidate with the achievable level P1
      await overrideViaApi(app, id3, "P1");
      const suggestions = db.prepare("SELECT * FROM classification_suggestions").all();
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0].pattern, sender);
      assert.equal(suggestions[0].suggestion_type, "watched_sender");
      assert.equal(suggestions[0].proposed_level, "P1");
      assert.equal(suggestions[0].evidence_count, 3);
      assert.equal(suggestions[0].status, "pending");
      assert.equal(suggestions[0].fingerprint, `watched_sender:${sender}:P1`);

      // Query via GET /api/classification-suggestions
      const resList = await app.inject({ method: "GET", url: "/api/classification-suggestions" });
      assert.equal(resList.statusCode, 200);
      assert.equal(resList.json().suggestions.length, 1);

      const resAccept = await app.inject({
        method: "POST",
        url: `/api/classification-suggestions/${suggestions[0].id}/accept`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: {},
      });
      assert.equal(resAccept.statusCode, 200);
      assert.equal(resAccept.json().status, "accepted");
      assert.equal(
        db.prepare("SELECT status FROM classification_suggestions WHERE id = ?").get(suggestions[0].id).status,
        "accepted",
      );

      // Authoritative classify() must return P1 for matching mail post-accept.
      // The rules must come from THIS case's isolated store: classify() falls
      // back to the operator's global rule file when `priorityRules` is omitted,
      // so a bare call would assert against real user data, not this fixture.
      const acceptedRules = store.load({ materialize: false, strict: false }).rules;
      assert.equal(
        classify({ to: "", cc: "", from: sender, subject: "例行通知", text: "", priorityRules: acceptedRules }),
        "P1",
      );
    } finally {
      await app.close();
      db.close();
    }
  });

  // buildWebuiServer({ priorityRuleStore }) exists so a caller can supply a
  // non-default rule store. Every classification route must honour it. When a
  // route silently falls back to the process-global store, the operator's real
  // rules file decides the answer — machine-dependent behaviour that also lets
  // the accept path write a real rule into it. Each probe below shadows the
  // candidate inside the injected store; a route that forwards the store
  // suppresses/fails-closed, a route that does not consults the empty global
  // store and lets the suggestion through.
  it("Classification routes honour the injected priorityRuleStore instead of the process-global one", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "store-forward-probe@example.invalid";
    const shadowRule = {
      enabled: true,
      type: "sender",
      pattern: sender,
      match: "exact",
      level: "P2",
      source: "user",
    };

    const { store } = createIsolatedRuleStore("route-forwarding");
    store.append(shadowRule);

    const app = await buildWebuiServer({ db, backgroundSync: false, priorityRuleStore: store });

    try {
      // 1. GET /api/classification-suggestions must filter against the injected
      //    store, where a P2 rule shadows the P1 candidate.
      const pendingId = insertRawSuggestion(db, {
        fingerprint: `watched_sender:${sender}:P1`,
        type: "watched_sender",
        pattern: sender,
        proposedLevel: "P1",
      });
      const resList = await app.inject({ method: "GET", url: "/api/classification-suggestions" });
      assert.equal(resList.statusCode, 200);
      assert.equal(resList.json().suggestions.length, 0);

      // 2. POST .../accept must re-check realizability against the injected
      //    store: 409 + no rule written, not a 200 into the global store.
      const resAccept = await app.inject({
        method: "POST",
        url: `/api/classification-suggestions/${pendingId}/accept`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: {},
      });
      assert.equal(resAccept.statusCode, 409);
      assert.equal(resAccept.json().code, "SUGGESTION_NOT_REALIZABLE");
      assert.equal(
        db.prepare("SELECT status FROM classification_suggestions WHERE id = ?").get(pendingId).status,
        "rejected",
      );

      // 3. POST override must not mint a candidate the injected store shadows.
      const ids = [1, 2, 3].map((n) => insertEmail(db, { subject: `Probe ${n}`, fromAddr: sender }));
      for (const id of ids) await overrideViaApi(app, id, "P1");
      assert.equal(
        db.prepare("SELECT * FROM classification_suggestions WHERE status = 'pending'").all().length,
        0,
      );
    } finally {
      await app.close();
      db.close();
    }
  });

  it("P0 corrections never generate a watched_sender suggestion", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "iss028-p0@example.invalid";
    const ids = [1, 2, 3, 4].map((n) => insertEmail(db, { subject: `Email ${n}`, fromAddr: sender }));

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      // Even far past the evidence threshold, P0 is not expressible through the
      // watched_sender accept path, so no candidate may be created.
      for (const id of ids) await overrideViaApi(app, id, "P0");
      assert.equal(db.prepare("SELECT * FROM classification_suggestions").all().length, 0);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("Level-aware fingerprint keeps P0 and P1 evidence separate and never freezes an unachievable level", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "iss028-mixed@example.invalid";
    const ids = [1, 2, 3, 4, 5].map((n) => insertEmail(db, { subject: `Email ${n}`, fromAddr: sender }));

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      // Interleaved P0/P1 corrections: only the three P1 corrections count
      // toward the watched_sender:P1 candidate; P0 evidence neither creates a
      // row nor inflates the P1 evidence count.
      await overrideViaApi(app, ids[0], "P0");
      await overrideViaApi(app, ids[1], "P1");
      await overrideViaApi(app, ids[2], "P0");
      await overrideViaApi(app, ids[3], "P1");
      assert.equal(db.prepare("SELECT * FROM classification_suggestions").all().length, 0);

      await overrideViaApi(app, ids[4], "P1");
      const suggestions = db.prepare("SELECT * FROM classification_suggestions").all();
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0].proposed_level, "P1");
      assert.equal(suggestions[0].evidence_count, 3);
      assert.equal(suggestions[0].fingerprint, `watched_sender:${sender}:P1`);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("Rejected candidate stays rejected; later evidence only updates counts", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "iss028-rejected@example.invalid";
    const ids = [1, 2, 3, 4].map((n) => insertEmail(db, { subject: `Email ${n}`, fromAddr: sender }));

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      for (const id of ids.slice(0, 3)) await overrideViaApi(app, id, "P1");
      const created = db.prepare("SELECT * FROM classification_suggestions").all();
      assert.equal(created.length, 1);
      assert.equal(created[0].status, "pending");

      const resReject = await app.inject({
        method: "POST",
        url: `/api/classification-suggestions/${created[0].id}/reject`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: {},
      });
      assert.equal(resReject.statusCode, 200);
      assert.equal(resReject.json().status, "rejected");
      const rejected = db.prepare(
        "SELECT status, decided_at FROM classification_suggestions WHERE id = ?",
      ).get(created[0].id);
      assert.equal(rejected.status, "rejected");
      assert.ok(rejected.decided_at);

      // Further consistent evidence must not auto re-prompt the user.
      await overrideViaApi(app, ids[3], "P1");
      const after = db.prepare(
        "SELECT status, evidence_count, decided_at FROM classification_suggestions WHERE id = ?",
      ).get(created[0].id);
      assert.equal(after.status, "rejected");
      assert.equal(after.evidence_count, 4);
      assert.ok(after.decided_at);
      assert.equal(db.prepare("SELECT * FROM classification_suggestions").all().length, 1);

      const resList = await app.inject({ method: "GET", url: "/api/classification-suggestions" });
      assert.equal(resList.json().suggestions.length, 0);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("Candidate is skipped when the authoritative model cannot realize the proposed level", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "iss028-shadowed@example.invalid";
    const ids = [1, 2, 3].map((n) => insertEmail(db, { subject: `Email ${n}`, fromAddr: sender }));

    // An earlier exact sender rule classifies this mailbox as P2, so appending
    // the suggested P1 rule would not yield P1 — the candidate must not be
    // created even though the evidence threshold is met.
    const shadowingStore = {
      load: () => ({
        rules: [{
          id: "shadow-rule",
          enabled: true,
          type: "sender",
          pattern: sender,
          match: "exact",
          level: "P2",
          source: "user",
        }],
      }),
      append: () => {
        throw new Error("append must not be reached in this test");
      },
    };
    const emptyStore = { load: () => ({ rules: [] }) };

    try {
      for (const id of ids) {
        overrideClassification(db, { emailId: id, level: "P1", store: shadowingStore });
      }
      assert.equal(db.prepare("SELECT * FROM classification_suggestions").all().length, 0);

      // Same evidence with a store that does not shadow the candidate → the
      // candidate is realizable and gets created.
      const extraId = insertEmail(db, { subject: "Email 4", fromAddr: sender });
      overrideClassification(db, { emailId: extraId, level: "P1", store: emptyStore });
      const suggestions = db.prepare("SELECT * FROM classification_suggestions").all();
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0].proposed_level, "P1");
      assert.equal(suggestions[0].evidence_count, 4);
    } finally {
      db.close();
    }
  });

  it("Legacy pending P0 suggestion (old fingerprint) is hidden from the pending list and accept fails closed with 409", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "legacy-p0-fingerprint@example.invalid";
    const suggestionId = insertRawSuggestion(db, {
      fingerprint: `watched_sender:${sender}`,
      type: "watched_sender",
      pattern: sender,
      proposedLevel: "P0",
    });

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      const resList = await app.inject({ method: "GET", url: "/api/classification-suggestions" });
      assert.equal(resList.statusCode, 200);
      assert.deepEqual(resList.json().suggestions.map((row) => row.id), []);

      const resAccept = await app.inject({
        method: "POST",
        url: `/api/classification-suggestions/${suggestionId}/accept`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: {},
      });
      assert.equal(resAccept.statusCode, 409);
      assert.equal(resAccept.json().code, "SUGGESTION_NOT_REALIZABLE");

      const row = db.prepare("SELECT status, decided_at FROM classification_suggestions WHERE id = ?").get(suggestionId);
      assert.equal(row.status, "rejected");
      assert.ok(row.decided_at);

      const rules = priorityRuleStore.load({ materialize: false, strict: false }).rules;
      assert.equal(rules.filter((rule) => String(rule.pattern).toLowerCase() === sender).length, 0);

      const resListAfter = await app.inject({ method: "GET", url: "/api/classification-suggestions" });
      assert.deepEqual(resListAfter.json().suggestions.map((item) => item.id), []);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("accept() on an unrealizable stored suggestion marks it rejected without writing any rule", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const { directory, store } = createIsolatedRuleStore("unrealizable");

    try {
      const sender = "legacy-p0-isolated@example.invalid";
      const suggestionId = insertRawSuggestion(db, {
        fingerprint: `watched_sender:${sender}`,
        type: "watched_sender",
        pattern: sender,
        proposedLevel: "P0",
      });

      assert.equal(listClassificationSuggestions(db, { store }).length, 0);

      assert.throws(
        () => acceptClassificationSuggestion(db, suggestionId, { store }),
        (error) => error.statusCode === 409 && error.code === "SUGGESTION_NOT_REALIZABLE",
      );

      const row = db.prepare("SELECT status, decided_at FROM classification_suggestions WHERE id = ?").get(suggestionId);
      assert.equal(row.status, "rejected");
      assert.ok(row.decided_at);
      assert.deepEqual(store.load().rules, []);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("Realizable P1 suggestion: accept succeeds, writes the P1 rule, and classify() returns P1", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const { directory, store } = createIsolatedRuleStore("realizable");

    try {
      const sender = "iss028-accept-p1@example.invalid";
      const suggestionId = insertRawSuggestion(db, {
        fingerprint: `watched_sender:${sender}:P1`,
        type: "watched_sender",
        pattern: sender,
        proposedLevel: "P1",
      });

      const listed = listClassificationSuggestions(db, { store });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, suggestionId);

      const result = acceptClassificationSuggestion(db, suggestionId, { store });
      assert.equal(result.status, "accepted");
      assert.equal(
        db.prepare("SELECT status FROM classification_suggestions WHERE id = ?").get(suggestionId).status,
        "accepted",
      );

      const rules = store.load().rules;
      assert.equal(rules.length, 1);
      assert.equal(rules[0].type, "sender");
      assert.equal(rules[0].pattern, sender);
      assert.equal(rules[0].match, "exact");
      assert.equal(rules[0].level, "P1");

      assert.equal(
        classify({ to: "", cc: "", from: sender, subject: "例行通知", text: "", priorityRules: rules }),
        "P1",
      );
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("Pending suggestion shadowed by an earlier rule stays suppressed in the list and fails closed on accept", () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const sender = "iss028-shadow-accept@example.invalid";
    let appendReached = false;
    const shadowingStore = {
      load: () => ({
        rules: [{
          id: "shadow-rule",
          enabled: true,
          type: "sender",
          pattern: sender,
          match: "exact",
          level: "P2",
          source: "user",
        }],
      }),
      append: () => {
        appendReached = true;
      },
    };

    try {
      const suggestionId = insertRawSuggestion(db, {
        fingerprint: `watched_sender:${sender}:P1`,
        type: "watched_sender",
        pattern: sender,
        proposedLevel: "P1",
      });

      assert.equal(listClassificationSuggestions(db, { store: shadowingStore }).length, 0);

      assert.throws(
        () => acceptClassificationSuggestion(db, suggestionId, { store: shadowingStore }),
        (error) => error.statusCode === 409 && error.code === "SUGGESTION_NOT_REALIZABLE",
      );
      assert.equal(appendReached, false);
      assert.equal(
        db.prepare("SELECT status FROM classification_suggestions WHERE id = ?").get(suggestionId).status,
        "rejected",
      );
    } finally {
      db.close();
    }
  });

  it("Action items CRUD supports optimistic locking and writes audit events", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const now = new Date().toISOString();
    const emailId = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction)
      VALUES ('Project Plan', 'lead@example.invalid', 'Lead', 'me@example.invalid', ?, 'inbound')
    `).run(now).lastInsertRowid;

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      // 1. Create action item
      const resCreate = await app.inject({
        method: "POST",
        url: `/api/emails/${emailId}/actions`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { description: "Submit Q3 review", deadline: "2026-08-31", priority: "high" },
      });
      assert.equal(resCreate.statusCode, 200);
      const created = resCreate.json().actionItem;
      assert.equal(created.description, "Submit Q3 review");
      assert.equal(created.version, 0);

      // Verify create audit event
      const events1 = db.prepare("SELECT * FROM action_item_events WHERE action_item_id = ?").all(created.id);
      assert.equal(events1.length, 1);
      assert.equal(events1[0].event_type, "create");

      // 2. PATCH without a version is rejected before any write
      const resNoVersion = await app.inject({
        method: "PATCH",
        url: `/api/action-items/${created.id}`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { description: "Missing version" },
      });
      assert.equal(resNoVersion.statusCode, 400);
      assert.equal(resNoVersion.json().code, "MISSING_VERSION");

      // 3. Update with a stale version reports the current version
      const resConflict = await app.inject({
        method: "PATCH",
        url: `/api/action-items/${created.id}`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { description: "Updated review", version: 99 },
      });
      assert.equal(resConflict.statusCode, 409);
      assert.equal(resConflict.json().code, "VERSION_CONFLICT");
      assert.equal(resConflict.json().details.current_version, 0);

      // 4. Update with correct version 0
      const resUpdate = await app.inject({
        method: "PATCH",
        url: `/api/action-items/${created.id}`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { description: "Updated review", status: "done", version: 0 },
      });
      assert.equal(resUpdate.statusCode, 200);
      const updated = resUpdate.json().actionItem;
      assert.equal(updated.description, "Updated review");
      assert.equal(updated.status, "done");
      assert.equal(updated.version, 1);

      // Verify complete audit event
      const events2 = db.prepare("SELECT * FROM action_item_events WHERE action_item_id = ? ORDER BY id ASC").all(created.id);
      assert.equal(events2.length, 2);
      assert.equal(events2[1].event_type, "complete");

      // 5. Illegal done -> skipped transition is rejected by the dispatcher
      const resIllegal = await app.inject({
        method: "PATCH",
        url: `/api/action-items/${created.id}`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { status: "skipped", version: 1 },
      });
      assert.equal(resIllegal.statusCode, 400);
      assert.equal(resIllegal.json().code, "INVALID_TRANSITION");

      // 6. Compat /complete requires a version and produces the same bump + event
      const resParityCreate = await app.inject({
        method: "POST",
        url: `/api/emails/${emailId}/actions`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { description: "Parity action" },
      });
      const parityId = resParityCreate.json().actionItem.id;

      const resCompleteNoVersion = await app.inject({
        method: "POST",
        url: `/api/action-items/${parityId}/complete`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: {},
      });
      assert.equal(resCompleteNoVersion.statusCode, 400);
      assert.equal(resCompleteNoVersion.json().code, "MISSING_VERSION");

      const resComplete = await app.inject({
        method: "POST",
        url: `/api/action-items/${parityId}/complete`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { version: 0 },
      });
      assert.equal(resComplete.statusCode, 200);
      assert.equal(resComplete.json().actionItem.status, "done");
      assert.equal(resComplete.json().actionItem.version, 1);

      const parityEvents = db.prepare("SELECT event_type FROM action_item_events WHERE action_item_id = ? ORDER BY id ASC").all(parityId);
      assert.deepEqual(parityEvents.map((event) => event.event_type), ["create", "complete"]);

      // 7. Delete action item; audit history must survive the hard delete
      const resDelete = await app.inject({
        method: "DELETE",
        url: `/api/action-items/${created.id}`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { version: 1 },
      });
      assert.equal(resDelete.statusCode, 200);
      assert.equal(resDelete.json().success, true);

      const itemAfter = db.prepare("SELECT * FROM action_items WHERE id = ?").get(created.id);
      assert.equal(itemAfter, undefined);

      const survivingEvents = db.prepare("SELECT event_type FROM action_item_events WHERE action_item_id = ? ORDER BY id ASC").all(created.id);
      assert.deepEqual(survivingEvents.map((event) => event.event_type), ["create", "complete", "delete"]);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      await app.close();
      db.close();
    }
  });
});
