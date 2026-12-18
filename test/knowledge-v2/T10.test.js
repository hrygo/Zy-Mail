/**
 * T10 - the four things you do to knowledge after it is written.
 *
 * Archive, restore, merge and verify all have the same failure mode: they are
 * the operations where it is tempting to edit history rather than add to it.
 * Un-archiving by setting a flag back, merging by pointing one row at another
 * and calling the second one done, verifying by bumping a date -- each of those
 * produces a database that looks right and a history that cannot be trusted.
 *
 * So every one of them writes a new revision. The old rows are never touched,
 * and who wrote what and when stays readable afterwards. Restoring an old
 * revision does not rewind the entry to it; it writes that content again as a
 * new head, with the old author still visible on both.
 *
 * Merging is the one that writes twice, and both halves have to land or neither
 * does. Half a merge is worse than no merge: a source that points at a target
 * whose content was never replaced reads as a completed consolidation that
 * silently lost an argument.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { describeContextLink } from "../../src/knowledge/lifecycle.js";

const SCOPE = "personal";
const ACCOUNT = "acct-alpha";

function freshDb() {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  return db;
}

const writer = (overrides = {}) => createPrincipal({
  principal_id: "agent-writer",
  kind: "agent",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  clearance: "restricted",
  ...overrides,
});

function service(db, options = {}) {
  return createWriteService({
    db,
    randomBytes,
    clock: () => new Date("2026-10-04T00:00:00.000Z"),
    ...options,
  });
}

const documentOf = (...texts) => ({
  schema_version: 1,
  blocks: texts.map((text, index) => ({
    id: `bk_${index + 1}`,
    kind: "paragraph",
    text,
    citation_ids: [],
  })),
});

let requestCounter = 0;
const nextRequestId = () => `req_lifecycle${String(++requestCounter).padStart(4, "0")}`;

const createCommand = (overrides = {}) => ({
  request_id: nextRequestId(),
  scope_id: SCOPE,
  action: "create",
  title: "部署窗口",
  claim: "发布只在工作日进行",
  document: documentOf("发布流程说明"),
  citations: [],
  kind: "rule",
  sensitivity: "normal",
  capture_context: { mode: "explicit_agent" },
  ...overrides,
});

const citation = (id, apiMid = "fixture-mail-001") => ({
  id,
  excerpt: "批准规则原文",
  source_ref: { source_kind: "email", locator: { account_key: ACCOUNT, api_mid: apiMid } },
});

const seeded = (db, options = {}) => {
  const principal = options.principal ?? writer();
  const writes = options.writes ?? service(db, options.service);
  const item = writes.execute({ principal, commands: [createCommand(options.command ?? {})] }).results[0];
  return { writes, principal, item };
};

const revisionRows = (db, entryId) => db.prepare(
  "SELECT revision_no, action, title, claim, created_by, content_hash FROM knowledge_revisions WHERE entry_id = ? ORDER BY revision_no",
).all(entryId);

const entryRow = (db, entryId) => db.prepare(
  "SELECT status, current_revision_id, version, merged_into_id, verified_at, identity_key FROM knowledge_entries WHERE entry_id = ?",
).get(entryId);

/**
 * A chain of already-merged entries: entry[i] points at entry[i + 1], and the
 * last one is still live. Inserted straight into the tables because the point
 * is a chain that exists, not how it was made.
 */
function buildMergeChain(db, length) {
  const at = "2026-10-04T00:00:00.000Z";
  const chain = [];
  db.transaction(() => {
    for (let index = 0; index < length; index += 1) {
      const entryId = `ke_chain_${index}`;
      const revisionId = `kr_chain_${index}`;
      chain.push({ entry_id: entryId, revision_id: revisionId });
      db.prepare(
        `INSERT INTO knowledge_entries
           (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id,
            version, index_version, created_at, updated_at)
         VALUES (?, ?, 'rule', ?, 'active', 'normal', ?, 1, 1, ?, ?)`,
      ).run(entryId, SCOPE, `chain-${index}`, revisionId, at, at);
      db.prepare(
        `INSERT INTO knowledge_revisions
           (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
            document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
         VALUES (?, ?, 1, NULL, 'create', ?, ?, '{"schema_version":1,"blocks":[]}', '[]', '{}',
            'sha256:c', 'sha256:r', 'tester', ?)`,
      ).run(revisionId, entryId, `链条 ${index}`, `链条 ${index}`, at);
    }
    // entry[i] points at entry[i + 1]; the last entry is the live head. Wired
    // after the inserts so each pointer can name an entry that already exists.
    for (let index = 0; index < length - 1; index += 1) {
      db.prepare("UPDATE knowledge_entries SET status = 'merged', merged_into_id = ? WHERE entry_id = ?")
        .run(chain[index + 1].entry_id, chain[index].entry_id);
    }
  })();
  return chain;
}

describe("T10 archiving adds to the history and takes the entry out of reach", () => {
  it("writes an archive revision instead of moving a flag", () => {
    const db = freshDb();
    const { writes, principal, item } = seeded(db);
    const archived = writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: item.entry_id,
        expected_revision_id: item.revision_id,
        reason: "流程已废弃",
      }],
    }).results[0];

    assert.equal(archived.outcome, "archived");
    const rows = revisionRows(db, item.entry_id);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.action), ["create", "archive"]);
    assert.equal(entryRow(db, item.entry_id).status, "archived");
    assert.equal(entryRow(db, item.entry_id).current_revision_id, archived.revision_id);
    db.close();
  });

  it("leaves every earlier revision exactly as it was written", () => {
    const db = freshDb();
    const { writes, principal, item } = seeded(db);
    const before = revisionRows(db, item.entry_id);
    writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: item.entry_id,
        expected_revision_id: item.revision_id,
        reason: "流程已废弃",
      }],
    });
    assert.deepEqual(revisionRows(db, item.entry_id).slice(0, 1), before, "archiving rewrites nothing that came before it");
    db.close();
  });

  it("stops an archived entry from answering a search", () => {
    const db = freshDb();
    const { writes, principal, item } = seeded(db, { command: { claim: "归档前仍可检索的措辞" } });
    assert.ok(db.prepare("SELECT 1 AS hit FROM knowledge_terms WHERE entry_id = ? AND token = ?").get(item.entry_id, "归档"));
    writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: item.entry_id,
        expected_revision_id: item.revision_id,
        reason: "流程已废弃",
      }],
    });
    assert.deepEqual(
      db.prepare("SELECT token FROM knowledge_terms WHERE entry_id = ?").all(item.entry_id),
      [],
      "archived knowledge must stop answering to its old wording",
    );
    db.close();
  });

  it("refuses to archive a revision that is not current", () => {
    const db = freshDb();
    const { writes, principal, item } = seeded(db);
    const result = writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: item.entry_id,
        expected_revision_id: "kr_not_current",
        reason: "流程已废弃",
      }],
    }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(result.error.code, "REVISION_CONFLICT");
    assert.equal(entryRow(db, item.entry_id).status, "active");
    db.close();
  });
});

describe("T10 restoring moves history forward rather than back", () => {
  function archivedPair(db, options = {}) {
    const { writes, principal, item } = seeded(db, options);
    writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: item.entry_id,
        expected_revision_id: item.revision_id,
        reason: "流程已废弃",
      }],
    });
    return { writes, principal, item, archived: entryRow(db, item.entry_id) };
  }

  const restoreCommand = (item, archived, overrides = {}) => ({
    request_id: nextRequestId(),
    scope_id: SCOPE,
    action: "restore",
    entry_id: item.entry_id,
    expected_revision_id: archived.current_revision_id,
    restore_revision_id: item.revision_id,
    reason: "流程重新启用",
    ...overrides,
  });

  it("writes the old content again as a new head", () => {
    const db = freshDb();
    const { writes, principal, item, archived } = archivedPair(db);
    const restored = writes.execute({ principal, commands: [restoreCommand(item, archived)] }).results[0];

    assert.equal(restored.outcome, "restored");
    assert.notEqual(restored.revision_id, item.revision_id, "restore adds a revision, it does not rewind to one");
    const head = db.prepare("SELECT claim FROM knowledge_revisions WHERE revision_id = ?").get(restored.revision_id);
    assert.equal(head.claim, "发布只在工作日进行");
    assert.equal(entryRow(db, item.entry_id).status, "active");
    db.close();
  });

  it("leaves the restored revision itself untouched, author and all", () => {
    const db = freshDb();
    const { writes, principal, item, archived } = archivedPair(db);
    const original = db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id = ?").get(item.revision_id);
    writes.execute({ principal, commands: [restoreCommand(item, archived)] });
    assert.deepEqual(
      db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id = ?").get(item.revision_id),
      original,
      "the revision that was restored is still the row it was the day it was written",
    );
    db.close();
  });

  it("records who originally wrote the content being restored", () => {
    const db = freshDb();
    const { writes, principal, item, archived } = archivedPair(db);
    const restored = writes.execute({ principal, commands: [restoreCommand(item, archived)] }).results[0];

    const state = JSON.parse(db.prepare("SELECT state_json FROM knowledge_revisions WHERE revision_id = ?").get(restored.revision_id).state_json);
    assert.equal(state.restored_from.revision_id, item.revision_id);
    assert.equal(state.restored_from.created_by, "agent-writer");
    assert.ok(state.restored_from.created_at);
    assert.equal(
      db.prepare("SELECT created_by FROM knowledge_revisions WHERE revision_id = ?").get(restored.revision_id).created_by,
      "agent-writer",
      "who restored it is also on the record",
    );
    db.close();
  });

  it("makes a restored entry searchable again", () => {
    const db = freshDb();
    const { writes, principal, item, archived } = archivedPair(db, { command: { claim: "恢复后重新可检索" } });
    const restored = writes.execute({ principal, commands: [restoreCommand(item, archived)] }).results[0];
    assert.ok(db.prepare("SELECT 1 AS hit FROM knowledge_terms WHERE entry_id = ? AND token = ?").get(item.entry_id, "恢复"));
    assert.equal(entryRow(db, item.entry_id).current_revision_id, restored.revision_id);
    db.close();
  });

  it("refuses to restore a revision belonging to another entry", () => {
    const db = freshDb();
    const { writes, principal, item, archived } = archivedPair(db);
    const other = seeded(db, { command: { title: "另一条", identity_key: "other" } });
    const result = writes.execute({
      principal,
      commands: [restoreCommand(item, archived, { restore_revision_id: other.item.revision_id })],
    }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(entryRow(db, item.entry_id).status, "archived");
    db.close();
  });
});

describe("T10 a merge writes both entries or neither", () => {
  const mergeCommand = (source, target, overrides = {}) => ({
    request_id: nextRequestId(),
    scope_id: SCOPE,
    action: "merge",
    entry_id: source.entry_id,
    expected_revision_id: source.revision_id,
    into_entry_id: target.entry_id,
    into_expected_revision_id: target.revision_id,
    replacement: {
      title: "合并后的结论",
      claim: "把两条说法合成一条",
      document: documentOf("合并后的正文"),
      citations: [],
    },
    reason: "两条说的是同一件事",
    ...overrides,
  });

  function twoEntries(db) {
    const first = seeded(db, { command: { title: "来源条目", claim: "来源的说法", identity_key: "source-key" } });
    const second = seeded(db, { command: { title: "目标条目", claim: "目标的说法", identity_key: "target-key" } });
    return { writes: first.writes, principal: first.principal, source: first.item, target: second.item };
  }

  it("points the source at the target and writes the replacement into the target", () => {
    const db = freshDb();
    const { writes, principal, source, target } = twoEntries(db);
    const merged = writes.execute({ principal, commands: [mergeCommand(source, target)] }).results[0];
    assert.equal(merged.outcome, "merged");
    assert.equal(entryRow(db, source.entry_id).status, "merged");
    assert.equal(entryRow(db, source.entry_id).merged_into_id, target.entry_id);
    assert.equal(entryRow(db, target.entry_id).current_revision_id, merged.revision_id);
    assert.equal(
      db.prepare("SELECT claim FROM knowledge_revisions WHERE revision_id = ?").get(merged.revision_id).claim,
      "把两条说法合成一条",
    );
    db.close();
  });

  it("writes a merge revision on both entries", () => {
    const db = freshDb();
    const { writes, principal, source, target } = twoEntries(db);
    writes.execute({ principal, commands: [mergeCommand(source, target)] });
    assert.deepEqual(revisionRows(db, source.entry_id).map((row) => row.action), ["create", "merge"]);
    assert.deepEqual(revisionRows(db, target.entry_id).map((row) => row.action), ["create", "merge"]);
    db.close();
  });

  it("keeps the target's identity while replacing its content", () => {
    const db = freshDb();
    const { writes, principal, source, target } = twoEntries(db);
    writes.execute({ principal, commands: [mergeCommand(source, target)] });
    assert.equal(entryRow(db, target.entry_id).identity_key, "target-key", "a merge replaces what it says, not who it is");
    assert.equal(entryRow(db, source.entry_id).identity_key, "source-key", "the source keeps the identity it had");
    db.close();
  });

  it("writes nothing when the source has moved on", () => {
    const db = freshDb();
    const { writes, principal, source, target } = twoEntries(db);
    const result = writes.execute({
      principal,
      commands: [mergeCommand(source, target, { expected_revision_id: "kr_stale_source" })],
    }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(result.error.code, "REVISION_CONFLICT");
    assert.equal(entryRow(db, source.entry_id).status, "active");
    assert.equal(entryRow(db, source.entry_id).merged_into_id, null);
    assert.equal(entryRow(db, target.entry_id).current_revision_id, target.revision_id);
    db.close();
  });

  it("writes nothing when the target has moved on", () => {
    const db = freshDb();
    const { writes, principal, source, target } = twoEntries(db);
    const result = writes.execute({
      principal,
      commands: [mergeCommand(source, target, { into_expected_revision_id: "kr_stale_target" })],
    }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(result.error.code, "REVISION_CONFLICT");
    assert.equal(entryRow(db, source.entry_id).status, "active", "half a merge is worse than none");
    assert.equal(entryRow(db, target.entry_id).current_revision_id, target.revision_id);
    assert.equal(revisionRows(db, target.entry_id).length, 1);
    db.close();
  });

  it("refuses to merge an entry into itself", () => {
    const db = freshDb();
    const { writes, principal, source } = twoEntries(db);
    const result = writes.execute({ principal, commands: [mergeCommand(source, source)] }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(entryRow(db, source.entry_id).status, "active");
    db.close();
  });

  it("stops answering a search from the source once it has been merged", () => {
    const db = freshDb();
    const { writes, principal, source, target } = twoEntries(db);
    assert.ok(db.prepare("SELECT 1 AS hit FROM knowledge_terms WHERE entry_id = ? AND token = ?").get(source.entry_id, "来源"));
    writes.execute({ principal, commands: [mergeCommand(source, target)] });
    assert.deepEqual(db.prepare("SELECT token FROM knowledge_terms WHERE entry_id = ?").all(source.entry_id), []);
    db.close();
  });

  it("refuses a merge that would close a loop", () => {
    const db = freshDb();
    const { writes, principal, source, target } = twoEntries(db);
    writes.execute({ principal, commands: [mergeCommand(source, target)] });
    const back = writes.execute({
      principal,
      commands: [mergeCommand(
        { entry_id: target.entry_id, revision_id: entryRow(db, target.entry_id).current_revision_id },
        { entry_id: source.entry_id, revision_id: entryRow(db, source.entry_id).current_revision_id },
      )],
    }).results[0];
    assert.equal(back.outcome, "failed");
    assert.equal(back.error.code, "INVALID_ARGUMENT", "a loop is refused as a loop, not caught by the self-merge constraint by accident");
    assert.equal(entryRow(db, target.entry_id).status, "active");
    db.close();
  });

  it("refuses a merge across scopes", () => {
    const db = freshDb();
    const { writes, principal, source } = twoEntries(db);
    db.prepare("UPDATE knowledge_entries SET scope_id = 'other-scope' WHERE entry_id = ?").run(source.entry_id);
    const other = seeded(db, { command: { title: "别的范围", identity_key: "other-scope-key" } });
    const result = writes.execute({ principal, commands: [mergeCommand(source, other.item)] }).results[0];
    assert.equal(result.outcome, "failed");
    db.close();
  });

  it("refuses a merge that would run the chain past its depth limit", () => {
    const db = freshDb();
    // Eleven entries leaves the head nine hops from the live end, which is one
    // hop past MAX_MERGE_CHAIN. A shorter chain would be refused for some other
    // reason and would not be testing the limit at all.
    const chain = buildMergeChain(db, 11);
    const stranger = seeded(db, { command: { title: "链外条目", identity_key: "stranger" } });
    const result = stranger.writes.execute({
      principal: writer(),
      commands: [mergeCommand(stranger.item, chain[0])],
    }).results[0];
    assert.equal(result.outcome, "failed", "walking a chain that deep is refused rather than followed");
    assert.equal(result.error.code, "INVALID_ARGUMENT", "refused for the depth, not for a revision conflict on the far end");
    assert.equal(entryRow(db, stranger.item.entry_id).status, "active");
    db.close();
  });
});

describe("T10 verification checks something before it stamps a date", () => {
  const verifyCommand = (item, overrides = {}) => ({
    request_id: nextRequestId(),
    scope_id: SCOPE,
    action: "verify",
    entry_id: item.entry_id,
    expected_revision_id: item.revision_id,
    reason: "复核来源",
    ...overrides,
  });

  const localRecord = (subject) => ({ canonical: { api_mid: "fixture-mail-001", subject } });

  it("verifies an entry whose sources still resolve to the same content", () => {
    const db = freshDb();
    const { writes, principal, item } = seeded(db, {
      service: { resolveLocal: () => localRecord("原文") },
      command: { citations: [citation("ci_1")] },
    });
    const verified = writes.execute({ principal, commands: [verifyCommand(item)] }).results[0];
    assert.equal(verified.outcome, "verified");
    assert.ok(entryRow(db, item.entry_id).verified_at, "the entry records when it was last checked");
    assert.equal(revisionRows(db, item.entry_id).at(-1).action, "verify", "and the check is itself a revision");
    db.close();
  });

  it("refuses to verify when the source no longer says what was cited", () => {
    const db = freshDb();
    let subject = "原文";
    const { writes, principal, item } = seeded(db, {
      service: { resolveLocal: () => localRecord(subject) },
      command: { citations: [citation("ci_1")] },
    });
    subject = "已经被改过的内容";
    const result = writes.execute({ principal, commands: [verifyCommand(item)] }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(result.error.code, "SOURCE_FINGERPRINT_MISMATCH");
    assert.equal(result.error.next_action, "repair_source");
    assert.equal(entryRow(db, item.entry_id).verified_at, null, "a failed check stamps nothing");
    db.close();
  });
});

describe("T10 verification needs either a source or a person", () => {
  const verifyCommand = (item, overrides = {}) => ({
    request_id: nextRequestId(),
    scope_id: SCOPE,
    action: "verify",
    entry_id: item.entry_id,
    expected_revision_id: item.revision_id,
    reason: "复核来源",
    ...overrides,
  });

  it("refuses to verify an entry that has nothing to check and no human", () => {
    const db = freshDb();
    const { writes, principal, item } = seeded(db);
    const result = writes.execute({ principal, commands: [verifyCommand(item)] }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(result.error.code, "CAPABILITY_DENIED");
    assert.equal(entryRow(db, item.entry_id).verified_at, null);
    db.close();
  });

  it("accepts a real human confirmation where there is no source to check", () => {
    const db = freshDb();
    const human = createPrincipal({
      principal_id: "local-human",
      kind: "human",
      scopes: [SCOPE],
      capabilities: ["knowledge_read", "knowledge_write"],
      session: { authenticated: true },
    });
    const { writes, principal, item } = seeded(db, { principal: human });
    const verified = writes.execute({ principal, commands: [verifyCommand(item)] }).results[0];
    assert.equal(verified.outcome, "verified");
    assert.ok(entryRow(db, item.entry_id).verified_at);
    db.close();
  });

  it("will not verify an entry that is no longer live", () => {
    const db = freshDb();
    // Seeded with a citation on purpose: without one, an agent principal would
    // be turned away for having nothing to check, and the archive would never
    // be the reason the verify failed.
    const { writes, principal, item } = seeded(db, { command: { citations: [citation("ci_1")] } });
    writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: item.entry_id,
        expected_revision_id: item.revision_id,
        reason: "流程已废弃",
      }],
    });
    const archived = entryRow(db, item.entry_id);
    const result = writes.execute({
      principal,
      commands: [verifyCommand(item, { expected_revision_id: archived.current_revision_id })],
    }).results[0];
    assert.equal(result.outcome, "failed");
    assert.equal(result.error.code, "INVALID_ARGUMENT");
    db.close();
  });
});

describe("T10 a context link says what happened to the entry it points at", () => {
  it("presents an archived entry as archived", () => {
    const db = freshDb();
    const { writes, principal, item } = seeded(db);
    writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: item.entry_id,
        expected_revision_id: item.revision_id,
        reason: "流程已废弃",
      }],
    });
    const link = describeContextLink(db, item.entry_id);
    assert.equal(link.status, "archived");
    assert.equal(link.resolvable, false);
    assert.match(link.label, /已归档/);
    db.close();
  });

  it("presents a merged entry as pointing at where it went", () => {
    const db = freshDb();
    const principal = writer();
    const source = seeded(db, { principal, command: { title: "来源", identity_key: "src" } });
    const target = seeded(db, { principal, command: { title: "目标", identity_key: "dst" } });
    source.writes.execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "merge",
        entry_id: source.item.entry_id,
        expected_revision_id: source.item.revision_id,
        into_entry_id: target.item.entry_id,
        into_expected_revision_id: target.item.revision_id,
        replacement: {
          title: "合并后的结论",
          claim: "合并后的说法",
          document: documentOf("正文"),
          citations: [],
        },
        reason: "两条说的是同一件事",
      }],
    });
    const link = describeContextLink(db, source.item.entry_id);
    assert.equal(link.status, "merged");
    assert.equal(link.merged_into_id, target.item.entry_id);
    assert.match(link.label, /已合并/);
    db.close();
  });

  it("presents a live entry as itself", () => {
    const db = freshDb();
    const { item } = seeded(db);
    const link = describeContextLink(db, item.entry_id);
    assert.equal(link.status, "active");
    assert.equal(link.resolvable, true);
    assert.equal(link.merged_into_id, null);
    db.close();
  });

  it("reports an entry that is not there as not there", () => {
    const db = freshDb();
    const link = describeContextLink(db, "ke_missing");
    assert.equal(link.status, "absent");
    assert.equal(link.resolvable, false);
    db.close();
  });
});
