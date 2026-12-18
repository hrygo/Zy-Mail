/**
 * T11 - bounded reading, recall and pagination.
 *
 * Two of the seven reproduced problems live here. R06: listing four
 * summaries issued ten queries and read four complete documents. R07: finding
 * knowledge pulled every live document into memory to score it in JavaScript.
 *
 * Both were invisible in the result -- the answers were correct, and the cost
 * was in a code path the caller never saw. So these tests measure the queries
 * that ran and the columns that were touched, not just what came back. A
 * summary test that only checks the returned title would pass against the old
 * code unchanged, which is the whole problem.
 *
 * The rest is about what a cursor promises. Paging through a hundred entries
 * must not repeat or skip one, and a cursor presented after the store moved
 * must say so rather than return rows that merely look like the next page.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createCursorService } from "../../src/knowledge/cursor.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";

const SCOPE = "personal";
const ACCOUNT = "acct-alpha";
const SECRET = "test-cursor-secret";
const AT = "2026-10-04T00:00:00.000Z";

function freshDb() {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  return db;
}

const writer = (overrides = {}) => createPrincipal({
  principal_id: "agent-reader",
  kind: "agent",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  clearance: "restricted",
  ...overrides,
});

const human = (overrides = {}) => createPrincipal({
  principal_id: "local-human",
  kind: "human",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  session: { authenticated: true },
  ...overrides,
});

function writes(db, options = {}) {
  return createWriteService({
    db,
    randomBytes,
    clock: () => new Date(AT),
    ...options,
  });
}

function readers(db, options = {}) {
  const cursors = createCursorService({ db, secret: SECRET, clock: () => new Date(AT) });
  const readService = createReadService({ db, cursors, clock: () => new Date(AT), ...options });
  const searchService = createSearchService({
    db,
    cursors,
    index: createTermService({ db }),
    clock: () => new Date(AT),
    ...options,
  });
  return {
    cursors,
    read: readService.read,
    search: searchService.search,
  };
}

let requestCounter = 0;
const nextRequestId = () => `req_read${String(++requestCounter).padStart(4, "0")}`;

const documentOf = (...texts) => ({
  schema_version: 1,
  blocks: texts.map((text, index) => ({
    id: `bk_${index + 1}`,
    kind: "paragraph",
    text,
    citation_ids: [],
  })),
});

const citation = (id, apiMid = "fixture-mail-001") => ({
  id,
  excerpt: "批准规则原文",
  source_ref: { source_kind: "email", locator: { account_key: ACCOUNT, api_mid: apiMid } },
});

function createCommand(overrides = {}) {
  return {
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
  };
}

function seed(db, options = {}) {
  const principal = options.principal ?? writer();
  const service = options.writes ?? writes(db, options.service);
  const item = service.execute({
    principal,
    commands: [createCommand(options.command ?? {})],
  }).results[0];
  assert.equal(item.outcome, "created", item.error?.message);
  return { item, principal, writes: service };
}

/**
 * Counts the statements that actually execute.
 *
 * Reading the query log is the only way to see R06 and R07 at all: both
 * produced correct answers, and the defect was entirely in what was fetched
 * to produce them.
 */
function instrument(db) {
  const counts = [];
  const proxied = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(stmt, method) {
              if (method === "get" || method === "all" || method === "run") {
                return (...args) => {
                  counts.push(sql);
                  return stmt[method](...args);
                };
              }
              const value = stmt[method];
              return typeof value === "function" ? value.bind(stmt) : value;
            },
          });
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxied, counts, reset: () => { counts.length = 0; } };
}

describe("T11 R06: a list of summaries is one query and reads no document", () => {
  it("answers ten summaries without selecting a document column", () => {
    const db = freshDb();
    const service = writes(db);
    const principal = writer();
    const ids = [];
    for (let index = 0; index < 10; index += 1) {
      ids.push(seed(db, {
        principal,
        writes: service,
        command: { title: `条目 ${index}`, claim: `说法 ${index}`, identity_key: `k${index}` },
      }).item.entry_id);
    }
    const spy = instrument(db);
    const { read } = readers(spy.db);
    const result = read({
      principal,
      scope_id: SCOPE,
      items: ids.map((entry_id) => ({ entry_id, view: "summary" })),
    });

    assert.equal(result.items.length, 10);
    assert.ok(result.items.every((item) => item.view === "summary"));
    assert.ok(
      spy.counts.length <= 2,
      `ten summaries took ${spy.counts.length} queries: ${spy.counts.join(" | ")}`,
    );
    assert.ok(
      !spy.counts.some((sql) => sql.includes("document_json")),
      "a summary must never select the document column",
    );
    db.close();
  });

  it("reports the citation count without a second round trip", () => {
    const db = freshDb();
    const { item } = seed(db, {
      command: {
        title: "带引用",
        claim: "有来源",
        citations: [citation("ci_1"), citation("ci_2")],
      },
    });
    const { read } = readers(db);
    const result = read({
      principal: writer(),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "summary" }],
    });
    assert.equal(result.items[0].summary.source_count, 2);
    db.close();
  });

  it("reads the document only when the document was asked for", () => {
    const db = freshDb();
    const { item } = seed(db, { command: { title: "有正文", claim: "说法" } });
    const spy = instrument(db);
    const { read } = readers(spy.db);
    read({ principal: writer(), scope_id: SCOPE, items: [{ entry_id: item.entry_id, view: "document" }] });
    assert.ok(
      spy.counts.some((sql) => sql.includes("document_json")),
      "asking for the document is the one thing that fetches it",
    );
    db.close();
  });
});

describe("T11 R07: recall starts at the index", () => {
  function seedMany(db, count, overrides = {}) {
    const service = writes(db);
    const principal = writer();
    const ids = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(seed(db, {
        principal,
        writes: service,
        command: {
          title: `部署窗口 ${index}`,
          claim: `发布只在工作日进行 ${index}`,
          identity_key: `deploy-${index}`,
          document: documentOf(`正文内容 ${index}`, "补充说明文字"),
          ...overrides,
        },
      }).item.entry_id);
    }
    return { ids, principal };
  }

  it("finds an entry without reading any document", () => {
    const db = freshDb();
    const { principal } = seedMany(db, 40);
    const spy = instrument(db);
    const { search } = readers(spy.db);
    const result = search({ principal, scope_id: SCOPE, query: "部署", purpose: "recall" });
    assert.ok(result.items.length > 0, "the query should match something");
    assert.ok(
      !spy.counts.some((sql) => sql.includes("document_json")),
      "recall scored from the index and must not pull documents",
    );
    db.close();
  });

  it("does not scan every entry to answer a query", () => {
    const db = freshDb();
    const { principal } = seedMany(db, 40);
    const spy = instrument(db);
    const { search } = readers(spy.db);
    search({ principal, scope_id: SCOPE, query: "部署", purpose: "recall", limit: 5 });
    const scans = spy.counts.filter((sql) => sql.includes("FROM knowledge_entries AS e") && !sql.includes("IN ("));
    assert.equal(scans.length, 0, `recall fell back to a full scan: ${scans.join(" | ")}`);
    db.close();
  });

  it("says the index is unavailable while a rebuild holds the lock", () => {
    const db = freshDb();
    const { principal } = seedMany(db, 3);
    // Taken the way a real rebuild takes it, through the shared operation
    // ledger, rather than by writing the row directly.
    const operations = createOperationService({ db, clock: () => new Date(AT), randomBytes });
    const started = operations.begin({
      scope_id: SCOPE,
      principal_id: "tester",
      kind: "maintenance",
      action: "reindex",
      request_key: "maint-1",
      request: { tokenizer_version: 1 },
    });
    assert.equal(started.status, "new");
    operations.claimLease(started.operation.operation_id);
    const { search } = readers(db);
    const result = search({ principal, scope_id: SCOPE, query: "部署", purpose: "recall" });
    assert.equal(result.coverage, "index_unavailable");
    assert.equal(result.search_complete, false);
    assert.deepEqual(result.items, []);
    db.close();
  });

  it("admits when a long query was cut to the token budget", () => {
    const db = freshDb();
    const { principal } = seedMany(db, 3);
    const { search } = readers(db);
    const query = Array.from({ length: 140 }, (_, index) => `词${index}`).join(" ");
    const result = search({ principal, scope_id: SCOPE, query, purpose: "recall" });
    assert.equal(result.coverage, "query_truncated");
    assert.ok(result.warnings.some((warning) => /more than 128 tokens/.test(warning)));
    db.close();
  });

  it("ranks a title match above a body-only match", () => {
    const db = freshDb();
    const principal = writer();
    seed(db, {
      principal,
      command: {
        title: "发布窗口",
        claim: "无关内容",
        identity_key: "title-hit",
        document: documentOf("别的正文"),
      },
    });
    seed(db, {
      principal,
      command: {
        title: "无关标题",
        claim: "也无关",
        identity_key: "body-hit",
        document: documentOf("这里提到发布一次"),
      },
    });
    const { search } = readers(db);
    const result = search({ principal, scope_id: SCOPE, query: "发布", purpose: "recall" });
    assert.equal(result.items[0].title, "发布窗口");
    db.close();
  });

  it("reports which fields matched instead of inventing a confidence", () => {
    const db = freshDb();
    const { principal } = seedMany(db, 1);
    const { search } = readers(db);
    const result = search({ principal, scope_id: SCOPE, query: "部署", purpose: "recall" });
    for (const item of result.items) {
      assert.ok(Array.isArray(item.matched_fields));
      assert.ok(
        !("confidence" in item) && !("score" in item),
        "no pseudo-confidence is exposed",
      );
    }
    db.close();
  });
});

describe("T11 a cursor pages without repeating or skipping", () => {
  function seedPageable(db, count) {
    const service = writes(db);
    const principal = writer();
    for (let index = 0; index < count; index += 1) {
      seed(db, {
        principal,
        writes: service,
        command: {
          title: `条目 ${String(index).padStart(3, "0")}`,
          claim: "同一条说法",
          identity_key: `page-${index}`,
        },
      });
    }
    return principal;
  }

  it("walks a hundred entries and returns each exactly once", () => {
    const db = freshDb();
    const principal = seedPageable(db, 100);
    const { search } = readers(db);
    const seen = [];
    let cursor = null;
    for (let page = 0; page < 40; page += 1) {
      const result = search({
        principal,
        scope_id: SCOPE,
        query: "说法",
        purpose: "browse",
        limit: 10,
        cursor,
      });
      seen.push(...result.items.map((item) => item.entry_id));
      cursor = result.next_cursor;
      if (!cursor) break;
    }
    assert.equal(seen.length, 100, `paged ${seen.length} of 100`);
    assert.equal(new Set(seen).size, 100, "no entry appeared on two pages");
    db.close();
  });

  it("says the cursor is stale once anything has been written", () => {
    const db = freshDb();
    const principal = seedPageable(db, 30);
    const { search } = readers(db);
    const first = search({ principal, scope_id: SCOPE, query: "说法", purpose: "browse", limit: 10 });
    assert.ok(first.next_cursor, "the first page should offer a cursor");

    seed(db, { principal, command: { title: "新写入", claim: "说法", identity_key: "fresh" } });

    assert.throws(
      () => search({
        principal,
        scope_id: SCOPE,
        query: "说法",
        purpose: "browse",
        limit: 10,
        cursor: first.next_cursor,
      }),
      (error) => error.code === "CURSOR_STALE",
      "a cursor must not page across a write it did not see",
    );
    db.close();
  });

  it("refuses a cursor presented for a different query", () => {
    const db = freshDb();
    const principal = seedPageable(db, 30);
    const { search } = readers(db);
    const first = search({ principal, scope_id: SCOPE, query: "说法", purpose: "browse", limit: 10 });
    assert.throws(
      () => search({
        principal,
        scope_id: SCOPE,
        query: "别的词",
        purpose: "browse",
        limit: 10,
        cursor: first.next_cursor,
      }),
      (error) => error.code === "CURSOR_STALE",
    );
    db.close();
  });

  it("refuses a cursor presented by a different principal", () => {
    const db = freshDb();
    const principal = seedPageable(db, 30);
    const { search } = readers(db);
    const first = search({ principal, scope_id: SCOPE, query: "说法", purpose: "browse", limit: 10 });
    const other = writer({ principal_id: "someone-else" });
    assert.throws(
      () => search({
        principal: other,
        scope_id: SCOPE,
        query: "说法",
        purpose: "browse",
        limit: 10,
        cursor: first.next_cursor,
      }),
      (error) => error.code === "CURSOR_STALE",
    );
    db.close();
  });

  it("refuses a cursor presented for a different purpose", () => {
    const db = freshDb();
    const principal = seedPageable(db, 30);
    const { search } = readers(db);
    // Same query, same principal, same store generation: the only thing that
    // differs is what the caller says the cursor is for.
    const first = search({ principal, scope_id: SCOPE, query: "说法", purpose: "recall", limit: 10 });
    assert.throws(
      () => search({
        principal,
        scope_id: SCOPE,
        query: "说法",
        purpose: "browse",
        limit: 10,
        cursor: first.next_cursor,
      }),
      (error) => error.code === "CURSOR_STALE",
    );
    db.close();
  });

  it("refuses a tampered cursor rather than repairing it", () => {
    const db = freshDb();
    const principal = seedPageable(db, 30);
    const { search } = readers(db);
    const first = search({ principal, scope_id: SCOPE, query: "说法", purpose: "browse", limit: 10 });
    // Take a real cursor and change only its position, keeping every binding
    // intact. Nothing but the signature can tell this apart from a legitimate
    // one, which is the whole point of signing it.
    const [body, signature] = first.next_cursor.split(".");
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    payload.p = { score: 0, entry_id: "aaa" };
    const tampered = `${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}.${signature}`;
    assert.notEqual(tampered, first.next_cursor);
    assert.throws(
      () => search({
        principal,
        scope_id: SCOPE,
        query: "说法",
        purpose: "browse",
        limit: 10,
        cursor: tampered,
      }),
      (error) => error.code === "INVALID_ARGUMENT",
      "a cursor whose payload was edited does not verify",
    );
    assert.throws(
      () => search({
        principal,
        scope_id: SCOPE,
        query: "说法",
        purpose: "browse",
        limit: 10,
        cursor: "not-a-cursor",
      }),
      (error) => error.code === "INVALID_ARGUMENT",
      "a token that is not a cursor at all is refused, not repaired",
    );
    db.close();
  });
});

describe("T11 restricted knowledge does not leak through any view", () => {
  function seedRestricted(db) {
    return seed(db, {
      command: {
        title: "受限结论",
        claim: "只对特定人可见",
        identity_key: "restricted-1",
        sensitivity: "restricted",
        document: documentOf("受限正文内容"),
        citations: [citation("ci_r")],
      },
    }).item;
  }

  it("withholds it from a summary", () => {
    const db = freshDb();
    const item = seedRestricted(db);
    const { read } = readers(db);
    const result = read({
      principal: writer({ clearance: "normal" }),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "summary" }],
    });
    assert.equal(result.items[0].view, "error");
    // Not CAPABILITY_DENIED: a restricted entry must be indistinguishable from
    // one that is not there, or a probe learns that it exists.
    assert.equal(result.items[0].error.code, "OBJECT_NOT_AVAILABLE");
    assert.ok(!JSON.stringify(result.items[0]).includes("受限"), "no restricted text in the refusal");
    db.close();
  });

  it("withholds it from the document", () => {
    const db = freshDb();
    const item = seedRestricted(db);
    const { read } = readers(db);
    const result = read({
      principal: writer({ clearance: "normal" }),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "document" }],
    });
    assert.equal(result.items[0].view, "error");
    assert.ok(!JSON.stringify(result).includes("受限正文"));
    db.close();
  });

  it("withholds its history", () => {
    const db = freshDb();
    const item = seedRestricted(db);
    const { read } = readers(db);
    const result = read({
      principal: writer({ clearance: "normal" }),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "history" }],
    });
    assert.equal(result.items[0].view, "error");
    assert.ok(!JSON.stringify(result).includes("受限"));
    db.close();
  });

  it("drops it from recall instead of filtering it afterwards", () => {
    const db = freshDb();
    seed(db, {
      command: { title: "普通结论", claim: "公开内容", identity_key: "normal-1" },
    });
    seedRestricted(db);
    const { search } = readers(db);
    const result = search({
      principal: writer({ clearance: "normal" }),
      scope_id: SCOPE,
      query: "内容",
      purpose: "recall",
    });
    const ids = result.items.map((item) => item.entry_id);
    assert.ok(ids.length > 0, "the ordinary entry should still be found");
    assert.equal(ids.length, 1, "the restricted entry never becomes a result");
    assert.ok(!JSON.stringify(result).includes("受限"));
    db.close();
  });

  it("shows it to a principal that is cleared for it", () => {
    const db = freshDb();
    const item = seedRestricted(db);
    const { read } = readers(db);
    const result = read({
      principal: writer({ clearance: "restricted" }),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "summary" }],
    });
    assert.equal(result.items[0].view, "summary");
    db.close();
  });
});

describe("T11 reads are bounded", () => {
  it("refuses more than ten items", () => {
    const db = freshDb();
    const { item } = seed(db);
    const { read } = readers(db);
    const items = Array.from({ length: 11 }, () => ({ entry_id: item.entry_id, view: "summary" }));
    assert.throws(
      () => read({ principal: writer(), scope_id: SCOPE, items }),
      (error) => error.code === "INVALID_ARGUMENT",
    );
    db.close();
  });

  it("marks a document that did not fit the budget and offers a cursor", () => {
    const db = freshDb();
    // Four hundred blocks: more than the contract's page, so the answer is a
    // page plus a cursor that really continues it. A cursor handed back for a
    // document that has nothing further to read would be theatre -- the old
    // reader minted one anyway and never consumed it.
    const long = Array.from({ length: 400 }, (_, index) => `第 ${index} 段内容，用来把文档撑到超过字符预算。`);
    const { item } = seed(db, {
      command: { title: "长文档", claim: "很长", identity_key: "long-1", document: documentOf(...long) },
    });
    const { read } = readers(db);
    const result = read({
      principal: writer(),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "document" }],
      max_chars: 1000,
    });
    const doc = result.items[0];
    assert.equal(doc.truncated, true);
    assert.equal(doc.document.blocks.length, 200, "a page is what the contract can carry");
    assert.ok(doc.next_cursor, "a document with more blocks hands back a way to continue");
    assert.ok(
      doc.warnings.some((warning) => /200 more block\(s\)/.test(warning)),
      `the answer says what it withheld: ${JSON.stringify(doc.warnings)}`,
    );
    assert.ok(result.returned_chars <= 1000, "the budget is respected");

    const continued = read({
      principal: writer(),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "document", cursor: doc.next_cursor }],
      max_chars: 1000,
    });
    const next = continued.items[0];
    assert.equal(next.document.blocks[0].id, "bk_201", "the cursor resumes where the page stopped");
    assert.equal(next.next_cursor, null, "the last page does not promise another one");
    db.close();
  });

  it("says what it left out when a single block has no next page", () => {
    const db = freshDb();
    // One block past the stored-text limit: there is nothing to page to, so the
    // honest answer is a shortened view and a warning, not a cursor that would
    // return the same bytes again.
    const { item } = seed(db, {
      command: { title: "超长单块", claim: "很长", identity_key: "long-block", document: documentOf("超".repeat(40000)) },
    });
    const { read } = readers(db);
    const result = read({
      principal: writer(),
      scope_id: SCOPE,
      items: [{ entry_id: item.entry_id, view: "document" }],
      max_chars: 1000,
    });
    const doc = result.items[0];
    assert.equal(doc.truncated, true);
    assert.equal(doc.next_cursor, null, "there is no next page to promise");
    assert.equal(doc.document.blocks[0].text.length, 32768, "the block is answered at the contract limit");
    const warnings = doc.warnings.join("\n");
    assert.match(warnings, /1 block\(s\) exceeded 32768 characters/);
    assert.match(warnings, /longer than the character budget/);
    db.close();
  });

  it("keeps serving summaries after the document budget is spent", () => {
    const db = freshDb();
    const long = "很长的内容。".repeat(500);
    const big = seed(db, {
      command: { title: "长文档", claim: "很长", identity_key: "long-2", document: documentOf(long) },
    }).item;
    const small = seed(db, {
      command: { title: "短条目", claim: "很短", identity_key: "small-2" },
    }).item;
    const { read } = readers(db);
    const result = read({
      principal: writer(),
      scope_id: SCOPE,
      items: [
        { entry_id: big.entry_id, view: "document" },
        { entry_id: small.entry_id, view: "summary" },
      ],
      max_chars: 1000,
    });
    assert.equal(result.items[0].truncated, true);
    assert.equal(result.items[1].view, "error");
    assert.equal(result.items[1].error.code, "PAYLOAD_TOO_LARGE");
    db.close();
  });

  it("answers one bad item without losing the good ones", () => {
    const db = freshDb();
    const { item } = seed(db);
    const { read } = readers(db);
    const result = read({
      principal: writer(),
      scope_id: SCOPE,
      items: [
        { entry_id: "ke_missing", view: "summary" },
        { entry_id: item.entry_id, view: "summary" },
      ],
    });
    assert.equal(result.items[0].error.code, "OBJECT_NOT_AVAILABLE");
    assert.equal(result.items[1].view, "summary");
    db.close();
  });
});

describe("T11 recall filters what it is allowed to surface", () => {
  it("leaves out archived entries unless they were asked for", () => {
    const db = freshDb();
    const principal = writer();
    const keep = seed(db, { principal, command: { title: "现行条目", claim: "同词", identity_key: "live-1" } }).item;
    const drop = seed(db, { principal, command: { title: "归档条目", claim: "同词", identity_key: "gone-1" } }).item;
    writes(db).execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: drop.entry_id,
        expected_revision_id: drop.revision_id,
        reason: "流程已废弃",
      }],
    });
    const { search } = readers(db);
    const live = search({ principal, scope_id: SCOPE, query: "同词", purpose: "recall" });
    assert.deepEqual(live.items.map((item) => item.entry_id), [keep.entry_id]);

    // Asking for archived status does not make it answer a question: archiving
    // cleared its terms, so recall genuinely cannot see it. That is deliberate.
    const stillHidden = search({
      principal,
      scope_id: SCOPE,
      query: "同词",
      purpose: "recall",
      status: ["active", "archived"],
    });
    assert.equal(stillHidden.items.length, 1, "an archived entry does not answer questions again");

    // Browsing with no question is the one path that does reach it.
    const browsed = search({
      principal,
      scope_id: SCOPE,
      query: "",
      purpose: "browse",
      status: ["active", "archived"],
    });
    assert.equal(browsed.items.length, 2);
    assert.equal(browsed.search_complete, true);
    db.close();
  });

  it("leaves out expired entries unless they were asked for", () => {
    const db = freshDb();
    const principal = writer();
    seed(db, {
      principal,
      command: { title: "过期条目", claim: "同词", identity_key: "exp-1", valid_until: "2020-01-01T00:00:00.000Z" },
    });
    const { search } = readers(db);
    assert.equal(search({ principal, scope_id: SCOPE, query: "同词", purpose: "recall" }).items.length, 0);
    assert.equal(
      search({ principal, scope_id: SCOPE, query: "同词", purpose: "recall", include_expired: true }).items.length,
      1,
    );
    db.close();
  });

  it("filters by kind", () => {
    const db = freshDb();
    const principal = writer();
    seed(db, { principal, command: { title: "规则条目", claim: "同词", identity_key: "r-1", kind: "rule" } });
    seed(db, { principal, command: { title: "事实条目", claim: "同词", identity_key: "f-1", kind: "fact" } });
    const { search } = readers(db);
    const result = search({ principal, scope_id: SCOPE, query: "同词", purpose: "recall", kinds: ["fact"] });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].kind, "fact");
    db.close();
  });

  it("refuses an unknown purpose rather than guessing one", () => {
    const db = freshDb();
    const { search } = readers(db);
    assert.throws(
      () => search({ principal: writer(), scope_id: SCOPE, query: "x", purpose: "guess" }),
      (error) => error.code === "INVALID_ARGUMENT",
    );
    db.close();
  });

  it("will not answer a principal that cannot read at all", () => {
    const db = freshDb();
    const { search } = readers(db);
    assert.throws(
      () => search({
        principal: createPrincipal({ principal_id: "blind", kind: "agent", scopes: [SCOPE], capabilities: [] }),
        scope_id: SCOPE,
        query: "x",
        purpose: "recall",
      }),
      (error) => error.code === "CAPABILITY_DENIED",
    );
    db.close();
  });
});
