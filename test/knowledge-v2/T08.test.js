/**
 * T08 - an index of the current knowledge, and an honest answer when it is stale.
 *
 * R05 is the failure this task exists to close. The old search matched an old
 * revision's wording, so a note that had been rewritten still came back for a
 * phrase that no longer appeared anywhere in it -- an agent reads the result,
 * believes the current knowledge says it, and acts on a deleted conclusion.
 * The fix is structural rather than clever: terms belong to one entry and one
 * current revision, replacing them is one transaction, and an entry whose
 * index was built by a different tokenizer says it is unavailable instead of
 * quietly falling back to reading every body in the database.
 *
 * The tokenizer is pinned to version 1 and its output is a pure function of the
 * text, because an index that cannot be rebuilt to the same bytes cannot be
 * verified after a rebuild.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { rebuildIndex, reindexMain, verifyIndex } from "../../scripts/knowledge-v2/reindex.js";
import { MAX_TOKEN_LENGTH, TOKENIZER_VERSION, tokenizeText } from "../../src/knowledge/tokenizer.js";
import { createTermService } from "../../src/knowledge/terms.js";

const NOW = "2026-10-04T00:00:00.000Z";
const SCOPE = "personal";

function freshDb() {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  return db;
}

function terms(db) {
  return createTermService({ db, randomBytes });
}

const documentOf = (...texts) => JSON.stringify({
  schema_version: 1,
  blocks: texts.map((text, index) => ({
    id: `bk_${index + 1}`,
    kind: "paragraph",
    text,
    citation_ids: [],
  })),
});

/**
 * An entry plus its first revision. `knowledge_revisions.entry_id` is an
 * immediate foreign key while the entry's pointer back is deferred, so the
 * order here is the order the database requires.
 */
function seedEntry(db, {
  entryId = "ke_alpha",
  title = "标题",
  claim = "结论",
  body = "",
  status = "active",
  revisionId = "kr_r1",
  revisionNo = 1,
} = {}) {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO knowledge_entries
       (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id, version, created_at, updated_at)
     VALUES (?, ?, 'rule', ?, ?, 'normal', ?, 1, ?, ?)`,
    ).run(entryId, SCOPE, `identity-${entryId}`, status, revisionId, NOW, NOW);
    db.prepare(
      `INSERT INTO knowledge_revisions
       (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
        document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
     VALUES (?, ?, ?, NULL, 'create', ?, ?, ?, '[]', '{}', 'sha256:c0', 'sha256:r0', 'tester', ?)`,
    ).run(revisionId, entryId, revisionNo, title, claim, documentOf(body), NOW);
  })();
  return { entryId, revisionId };
}

/** Add a newer revision and make it current, the way a write would. */
function reviseEntry(db, entryId, { revisionId, revisionNo, title = "标题", claim = "结论", body = "" }) {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO knowledge_revisions
       (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
        document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
     VALUES (?, ?, ?, (SELECT current_revision_id FROM knowledge_entries WHERE entry_id = ?),
        'revise', ?, ?, ?, '[]', '{}', 'sha256:c1', 'sha256:r1', 'tester', ?)`,
    ).run(revisionId, entryId, revisionNo, entryId, title, claim, documentOf(body), NOW);
    db.prepare("UPDATE knowledge_entries SET current_revision_id = ?, updated_at = ? WHERE entry_id = ?")
      .run(revisionId, NOW, entryId);
  })();
  return revisionId;
}

const tokenList = (text) => tokenizeText(text).map((token) => token.token);

describe("T08 one tokenizer, pinned to one version", () => {
  it("reads full-width and half-width characters as the same token", () => {
    assert.deepEqual(tokenList("ＡＢＣ"), tokenList("abc"), "NFKC normalisation is what makes these one search");
  });

  it("reads an English word the same whatever its case", () => {
    assert.deepEqual(tokenList("Deploy the Deployer"), tokenList("deploy the deployer"));
  });

  it("emits Chinese unigrams and bigrams", () => {
    const tokens = tokenList("知识模块");
    for (const expected of ["知", "识", "模", "块", "知识", "识模", "模块"]) {
      assert.ok(tokens.includes(expected), `${expected} should be searchable`);
    }
  });

  it("never lets a Chinese bigram cross punctuation", () => {
    const tokens = tokenList("知识，模块");
    assert.ok(!tokens.includes("识模"), "a bigram that spans a comma is two words pretending to be one");
    assert.ok(tokens.includes("知识"));
    assert.ok(tokens.includes("模块"));
    assert.ok(!tokens.includes("知，"));
  });

  it("treats an email address as one identity token", () => {
    const tokens = tokenList("发给 Someone@Example.com 请确认");
    assert.ok(tokens.includes("email:someone@example.com"));
    assert.ok(!tokens.includes("someone"), "splitting an address loses the identity it encodes");
    assert.ok(!tokens.includes("example"));
  });

  it("produces the same tokens for the same text every time", () => {
    const text = "部署 Knowledge 模块 v2，联系人 someone@example.com";
    assert.deepEqual(tokenList(text), tokenList(text));
    assert.deepEqual(tokenList(text), tokenList(`${text}。`), "trailing punctuation changes nothing");
  });

  it("counts a repeated word once per field with its frequency", () => {
    const tokens = tokenizeText("deploy deploy deploy");
    assert.deepEqual(tokens, [{ token: "deploy", tf: 3 }]);
  });

  it("drops a token longer than the limit instead of storing an unbounded key", () => {
    const long = "a".repeat(MAX_TOKEN_LENGTH + 1);
    assert.deepEqual(tokenList(long), []);
    assert.deepEqual(tokenList("a".repeat(MAX_TOKEN_LENGTH)), ["a".repeat(MAX_TOKEN_LENGTH)]);
  });

  it("pins the version so an index can say which tokenizer built it", () => {
    assert.equal(TOKENIZER_VERSION, 1);
  });

  it("produces nothing for text that is empty or only separators", () => {
    assert.deepEqual(tokenList(""), []);
    assert.deepEqual(tokenList("，。！ ——"), []);
  });
});

describe("T08 an entry is indexed from its current revision and nothing else", () => {
  it("stops matching a word that only the old revision contained", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "保留旧措辞以备后用" });
    const index = terms(db);
    index.indexEntry(entryId, revisionId);
    assert.equal(index.lookup("旧措").length, 1, "the first revision is searchable");

    const second = reviseEntry(db, entryId, { revisionId: "kr_r2", revisionNo: 2, claim: "新结论", body: "全部重写不再保留" });
    index.indexEntry(entryId, second);

    assert.equal(index.lookup("旧措").length, 0, "a deleted conclusion must stop answering to its own wording");
    assert.equal(index.lookup("重写").length, 1);
    assert.deepEqual(index.lookup("重写").map((row) => row.revision_id), [second]);
    db.close();
  });

  it("refuses to index a revision that is not the entry's current one", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "原始正文" });
    reviseEntry(db, entryId, { revisionId: "kr_r2", revisionNo: 2, body: "改写正文" });
    const index = terms(db);
    assert.throws(
      () => index.indexEntry(entryId, revisionId),
      (error) => error.code === "REVISION_CONFLICT",
      "indexing history would let a deleted conclusion answer a search again",
    );
    assert.equal(index.tokensFor(entryId).length, 0);
    db.close();
  });

  it("refuses to index an archived entry", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "正文" });
    db.prepare("UPDATE knowledge_entries SET status = 'archived' WHERE entry_id = ?").run(entryId);
    const index = terms(db);
    assert.throws(() => index.indexEntry(entryId, revisionId), (error) => error.code === "INVALID_ARGUMENT");
    db.close();
  });

  it("refuses to index a draft, and rebuilds it as deliberately empty", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { status: "draft", body: "草稿正文" });
    const index = terms(db);
    // The write path must never reach this call for a draft: the DDL admits
    // terms only for active entries, so indexing one is a hard failure.
    assert.throws(() => index.indexEntry(entryId, revisionId), (error) => error.code === "INVALID_ARGUMENT");
    const rebuilt = index.rebuildEntry(entryId);
    assert.equal(rebuilt.skipped, true);
    assert.equal(rebuilt.tokens, 0);
    assert.deepEqual(index.tokensFor(entryId), [], "a draft answers no question");
    assert.equal(
      db.prepare("SELECT index_version FROM knowledge_entries WHERE entry_id = ?").get(entryId).index_version,
      TOKENIZER_VERSION,
      "the absence must read as a decision, not as a forgotten index",
    );
    db.close();
  });

  it("removes every term of an entry in one step", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "原始正文" });
    const index = terms(db);
    index.indexEntry(entryId, revisionId);
    assert.ok(index.tokensFor(entryId).length > 0);
    index.removeEntry(entryId);
    assert.deepEqual(index.tokensFor(entryId), []);
    assert.ok(db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries WHERE entry_id = ?").get(entryId));
    db.close();
  });

  it("counts a word once per field rather than once per entry", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { title: "deploy", claim: "deploy", body: "deploy deploy" });
    const index = terms(db);
    index.indexEntry(entryId, revisionId);
    const rows = index.lookup("deploy");
    assert.deepEqual(rows.map((row) => row.field).sort(), ["body", "claim", "title"]);
    assert.equal(rows.find((row) => row.field === "body").tf, 2);
    assert.equal(rows.find((row) => row.field === "title").tf, 1);
    db.close();
  });

  it("leaves no term behind when the same entry is indexed twice", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "重复索引" });
    const index = terms(db);
    index.indexEntry(entryId, revisionId);
    const once = index.tokensFor(entryId).length;
    index.indexEntry(entryId, revisionId);
    assert.equal(index.tokensFor(entryId).length, once);
    db.close();
  });
});

describe("T08 an index built by another tokenizer says so", () => {
  it("calls an entry current only when the index version matches", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "正文" });
    const index = terms(db);
    assert.equal(index.entryState(entryId).status, "unindexed");
    index.indexEntry(entryId, revisionId);
    assert.equal(index.entryState(entryId).status, "current");
    assert.equal(index.entryState(entryId).index_version, TOKENIZER_VERSION);
    db.close();
  });

  it("calls an entry unavailable when the index version is not this one", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "正文" });
    const index = terms(db);
    index.indexEntry(entryId, revisionId);
    db.prepare("UPDATE knowledge_entries SET index_version = ? WHERE entry_id = ?").run(99, entryId);
    const state = index.entryState(entryId);
    assert.equal(state.status, "unavailable");
    assert.equal(state.index_version, 99);
    db.close();
  });

  it("does not answer a lookup from an entry whose index is unavailable", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "过期索引" });
    const index = terms(db);
    index.indexEntry(entryId, revisionId);
    db.prepare("UPDATE knowledge_entries SET index_version = 0 WHERE entry_id = ?").run(entryId);
    const found = index.lookup("过期", { requireCurrent: true });
    assert.deepEqual(found, [], "an entry that cannot be trusted must not be returned as if it could");
    db.close();
  });

  it("reports an absent entry as absent rather than unavailable", () => {
    const db = freshDb();
    assert.equal(terms(db).entryState("ke_missing").status, "absent");
    db.close();
  });
});

describe("T08 a rebuild is repeatable and leaves the database the shape it found", () => {
  const tableNames = (db) => db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);

  const indexFingerprint = (db) => db.prepare(
    "SELECT token, entry_id, revision_id, field, tf FROM knowledge_terms ORDER BY token, entry_id, field",
  ).all().map((row) => `${row.token}\x00${row.entry_id}\x00${row.revision_id}\x00${row.field}\x00${row.tf}`).join("\n");

  function seeded() {
    const db = freshDb();
    seedEntry(db, { entryId: "ke_alpha", body: "知识模块重构" });
    seedEntry(db, { entryId: "ke_beta", body: "部署流程", revisionId: "kr_b1" });
    reviseEntry(db, "ke_beta", { revisionId: "kr_b2", revisionNo: 2, body: "部署流程已更新" });
    db.prepare("UPDATE knowledge_entries SET status = 'archived' WHERE entry_id = 'ke_beta'").run();
    return db;
  }

  it("produces exactly the same index when run twice", () => {
    const db = seeded();
    const first = rebuildIndex({ db });
    const afterFirst = indexFingerprint(db);
    const second = rebuildIndex({ db });
    assert.equal(indexFingerprint(db), afterFirst, "a rebuild that changes its own output cannot be verified");
    assert.equal(second.tokens, first.tokens);
    assert.equal(second.bytes, first.bytes);
    db.close();
  });

  it("creates no tables, no FTS and no index metadata", () => {
    const db = seeded();
    const before = tableNames(db);
    const result = rebuildIndex({ db });
    assert.deepEqual(tableNames(db), before, "51 tables in, 51 tables out");
    assert.equal(result.tables_before, result.tables_after);
    assert.ok(!before.includes("index_meta"));
    assert.ok(!before.some((name) => name.startsWith("knowledge_terms_fts")));
    const virtual = db.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND sql LIKE '%VIRTUAL TABLE%'").get();
    assert.equal(virtual.total, 0);
    db.close();
  });

  it("indexes the current revision and leaves an archived entry with no terms", () => {
    const db = seeded();
    rebuildIndex({ db });
    const index = terms(db);
    assert.ok(index.lookup("重构").length > 0);
    assert.deepEqual(index.tokensFor("ke_beta"), [], "an archived entry keeps no searchable wording");
    assert.equal(index.entryState("ke_beta").index_version, TOKENIZER_VERSION);
    db.close();
  });

  it("drops the terms of an entry that was searchable and only later archived", () => {
    const db = freshDb();
    const { entryId } = seedEntry(db, { entryId: "ke_gamma", body: "曾经可搜的措辞" });
    rebuildIndex({ db });
    assert.ok(terms(db).tokensFor(entryId).length > 0);
    db.prepare("UPDATE knowledge_entries SET status = 'archived' WHERE entry_id = ?").run(entryId);
    rebuildIndex({ db });
    assert.deepEqual(terms(db).tokensFor(entryId), [], "an archived entry must stop answering to its old wording");
    db.close();
  });

  it("reports what the rebuild cost", () => {
    const db = seeded();
    const result = rebuildIndex({ db });
    assert.equal(result.entries, 2);
    assert.ok(result.tokens > 0);
    assert.ok(result.bytes > 0);
    assert.ok(Number.isFinite(result.elapsed_ms) && result.elapsed_ms >= 0);
    db.close();
  });

  it("reads entries in batches instead of holding every body at once", () => {
    const db = seeded();
    const sizes = [];
    rebuildIndex({ db, batchSize: 1, onBatch: (count) => sizes.push(count) });
    assert.ok(sizes.length >= 2, "one batch per entry when the batch size is one");
    assert.ok(Math.max(...sizes) <= 1);
    db.close();
  });

  it("refuses to run outside maintenance mode", () => {
    const db = seeded();
    assert.throws(() => reindexMain({ db, argv: [] }), (error) => error.code === "INVALID_ARGUMENT");
    assert.throws(() => reindexMain({ db, argv: ["--reindex"] }), (error) => error.code === "INVALID_ARGUMENT");
    db.close();
  });

  it("runs when maintenance mode is asked for explicitly", () => {
    const db = seeded();
    const result = reindexMain({ db, argv: ["--maintenance", "--reindex"] });
    assert.equal(result.entries, 2);
    db.close();
  });
});

describe("T08 writes are refused while the index is being rebuilt", () => {
  function startMaintenance(db, operationId = "op_reindex") {
    db.prepare(
      `INSERT INTO workspace_operations
         (operation_id, scope_id, principal_id, kind, action, request_key, request_hash,
          status, effect_state, request_json, attempt, max_attempts,
          lease_token, lease_expires_at, created_at, updated_at)
       VALUES (?, 'personal', 'principal-local', 'maintenance', 'reindex', ?, 'sha256:m',
        'running', 'none', '{}', 1, 1, 'lease_active', '2999-01-01T00:00:00.000Z', ?, ?)`,
    ).run(operationId, `req_${operationId}`, NOW, NOW);
    return operationId;
  }

  it("refuses to index an entry while a rebuild holds the lock", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "正文" });
    const index = terms(db);
    startMaintenance(db);
    assert.throws(
      () => index.indexEntry(entryId, revisionId),
      (error) => error.code === "INDEX_UNAVAILABLE",
      "indexing into an index that is being replaced is how stale wording comes back",
    );
    db.close();
  });

  it("lets writes through again once the maintenance operation is finished", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "正文" });
    const index = terms(db);
    const operationId = startMaintenance(db);
    assert.throws(() => index.indexEntry(entryId, revisionId));
    db.prepare("UPDATE workspace_operations SET status = 'succeeded', lease_token = NULL, lease_expires_at = NULL WHERE operation_id = ?")
      .run(operationId);
    index.indexEntry(entryId, revisionId);
    assert.ok(index.tokensFor(entryId).length > 0);
    db.close();
  });

  it("reports the maintenance window as the reason a lookup cannot be trusted", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "维护期间" });
    const index = terms(db);
    index.indexEntry(entryId, revisionId);
    startMaintenance(db);
    assert.equal(index.entryState(entryId).maintenance, true);
    db.close();
  });
});

describe("T08 a rebuild is verified rather than assumed", () => {
  it("passes on an index it just built", () => {
    const db = freshDb();
    seedEntry(db, { body: "可验证的索引" });
    rebuildIndex({ db });
    const report = verifyIndex({ db });
    assert.deepEqual(report, { ok: true, mismatched_entries: [], stale_terms: [] });
    db.close();
  });

  it("names an entry whose index was not built by this tokenizer", () => {
    const db = freshDb();
    const { entryId } = seedEntry(db, { body: "版本不符" });
    rebuildIndex({ db });
    db.prepare("UPDATE knowledge_entries SET index_version = 7 WHERE entry_id = ?").run(entryId);
    const report = verifyIndex({ db });
    assert.equal(report.ok, false);
    assert.deepEqual(report.mismatched_entries, [entryId]);
    db.close();
  });

  it("names terms left pointing at a revision the entry has moved past", () => {
    const db = freshDb();
    const { entryId, revisionId } = seedEntry(db, { body: "残留词条" });
    reviseEntry(db, entryId, { revisionId: "kr_r2", revisionNo: 2, body: "残留词条仍在" });
    rebuildIndex({ db });
    db.prepare("UPDATE knowledge_terms SET revision_id = ? WHERE entry_id = ?").run(revisionId, entryId);
    const report = verifyIndex({ db });
    assert.equal(report.ok, false);
    assert.deepEqual(report.stale_terms, [{ entry_id: entryId, revision_id: revisionId }]);
    db.close();
  });
});
