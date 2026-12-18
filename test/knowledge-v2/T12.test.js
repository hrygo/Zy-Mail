/**
 * T12 - one answer to "what does this context know".
 *
 * The context pack, the agent context and the daily digest each used to decide
 * for themselves what knowledge a caller could see. They drifted, and the
 * drift was invisible until you compared two of them for the same question.
 *
 * So the tests here are mostly about agreement. The permission set a context
 * pack exposes is compared against the permission set search exposes, entry by
 * entry, for the same principal -- if those ever differ, that is a leak in one
 * direction and a broken promise in the other.
 *
 * The other half is about what a context is allowed to put in front of an
 * agent that is about to act. Retired knowledge is not injected, but it is
 * still counted: "this context has no history" and "this context's history is
 * hidden from you" are different situations and only one of them is true.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { createAgentContextService } from "../../src/workspace/agent-context.js";
import { createAuditService } from "../../src/workspace/audit.js";
import { createContextPackService } from "../../src/workspace/context-pack.js";
import { createContextService } from "../../src/workspace/contexts.js";
import { isKnowledgeEntryId, newPublicId } from "../../src/workspace/ids.js";
import { createKnowledgeInjection } from "../../src/workspace/knowledge-injection.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createCursorService } from "../../src/knowledge/cursor.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";

const SCOPE = "personal";
const SECRET = "t12-secret";
const AT = "2026-10-04T00:00:00.000Z";

function freshDb() {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  return db;
}

const writer = (overrides = {}) => createPrincipal({
  principal_id: "agent-context",
  kind: "agent",
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  clearance: "restricted",
  ...overrides,
});

let counter = 0;
const nextRequestId = () => newPublicId("req");
const newContextId = () => newPublicId("ctx");

const documentOf = (...texts) => ({
  schema_version: 1,
  blocks: texts.map((text, index) => ({
    id: `bk_${index + 1}`,
    kind: "paragraph",
    text,
    citation_ids: [],
  })),
});

function makeWrites(db) {
  return createWriteService({ db, randomBytes, clock: () => new Date(AT) });
}

function makeContexts(db) {
  return createContextService({
    db,
    audit: createAuditService({ db, clock: () => AT }),
    clock: () => Date.parse(AT),
  });
}

function makeInjection(db) {
  return createKnowledgeInjection({ db, clock: () => new Date(AT) });
}

function makeSearch(db) {
  return createSearchService({
    db,
    cursors: createCursorService({ db, secret: SECRET, clock: () => new Date(AT) }),
    index: createTermService({ db }),
    clock: () => new Date(AT),
  });
}

function seed(db, overrides = {}) {
  const service = overrides.writes ?? makeWrites(db);
  const principal = overrides.principal ?? writer();
  const item = service.execute({
    principal,
    commands: [{
      request_id: nextRequestId(),
      scope_id: SCOPE,
      action: "create",
      title: "现行结论",
      claim: "一条说法",
      document: documentOf("正文"),
      citations: [],
      kind: "rule",
      sensitivity: "normal",
      capture_context: { mode: "explicit_agent" },
      ...overrides.command,
    }],
  }).results[0];
  assert.equal(item.outcome, "created", item.error?.message);
  return { item, principal, writes: service };
}

function archive(db, item, principal) {
  return makeWrites(db).execute({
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
}

function merge(db, principal, { from, into, title = "合并后的结论" }) {
  return makeWrites(db).execute({
    principal,
    commands: [{
      request_id: nextRequestId(),
      scope_id: SCOPE,
      action: "merge",
      entry_id: from.entry_id,
      expected_revision_id: from.revision_id,
      into_entry_id: into.entry_id,
      into_expected_revision_id: into.revision_id,
      replacement: { title, claim: `${title}的说法`, document: documentOf("正文"), citations: [] },
      reason: "两条说的是同一件事",
    }],
  }).results[0];
}

/**
 * A context whose knowledge links arrived by migration, not by a live write.
 *
 * The scenario this stands in for is "旧context链接导入后可定位原知识/合并目标":
 * the rows are already in `context_knowledge` when T12 runs. Driving them
 * through `contexts.link()` instead would be testing the context write path,
 * which is still on the epoch-1 ledger -- not what this task is about.
 */
function migratedContext(db, entryIds) {
  const contextId = newContextId();
  const at = new Date(AT).toISOString();
  db.prepare(
    "INSERT INTO office_contexts (context_id, version, kind, title, summary, status, created_at, updated_at) VALUES (?, 1, 'project', '导入的上下文', '', 'active', ?, ?)",
  ).run(contextId, at, at);
  const insert = db.prepare("INSERT INTO context_knowledge (context_id, entry_id, created_at) VALUES (?, ?, ?)");
  for (const entryId of entryIds) insert.run(contextId, entryId, at);
  return { contextId, contexts: makeContexts(db) };
}

describe("T12 a context injects live knowledge and counts the rest", () => {
  it("injects an active entry", () => {
    const db = freshDb();
    const { item, principal } = seed(db);
    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: [item.entry_id],
    });
    assert.deepEqual(result.injected.map((row) => row.entry_id), [item.entry_id]);
    assert.equal(result.coverage, "complete");
    db.close();
  });

  it("does not inject an archived entry but still counts it", () => {
    const db = freshDb();
    const { item, principal } = seed(db);
    archive(db, item, principal);
    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: [item.entry_id],
    });
    assert.deepEqual(result.injected, []);
    assert.equal(result.withheld.archived, 1, "the history is visible even though the content is not");
    db.close();
  });

  it("does not inject an expired entry unless asked", () => {
    const db = freshDb();
    const { item, principal } = seed(db, {
      command: { valid_until: "2020-01-01T00:00:00.000Z" },
    });
    const injection = makeInjection(db);
    const hidden = injection.inject({ principal, scope_id: SCOPE, entry_ids: [item.entry_id] });
    assert.deepEqual(hidden.injected, []);
    assert.equal(hidden.withheld.expired, 1);
    const shown = injection.inject({
      principal, scope_id: SCOPE, entry_ids: [item.entry_id], include_expired: true,
    });
    assert.equal(shown.injected.length, 1);
    db.close();
  });

  it("follows a merged entry to where its content went", () => {
    const db = freshDb();
    const principal = writer();
    const { item: source } = seed(db, { principal, command: { title: "来源", identity_key: "src-12" } });
    const { item: target } = seed(db, { principal, command: { title: "目标", identity_key: "dst-12" } });
    makeWrites(db).execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "merge",
        entry_id: source.entry_id,
        expected_revision_id: source.revision_id,
        into_entry_id: target.entry_id,
        into_expected_revision_id: target.revision_id,
        replacement: {
          title: "合并后的结论",
          claim: "合并后的说法",
          document: documentOf("正文"),
          citations: [],
        },
        reason: "两条说的是同一件事",
      }],
    });
    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: [source.entry_id],
    });
    assert.deepEqual(result.redirects, [{
      from_entry_id: source.entry_id,
      into_entry_id: target.entry_id,
      depth: 1,
    }]);
    assert.deepEqual(result.injected.map((row) => row.entry_id), [target.entry_id]);
    db.close();
  });

  it("injects the merged target once even when both are linked", () => {
    const db = freshDb();
    const principal = writer();
    const { item: source } = seed(db, { principal, command: { title: "来源", identity_key: "src-13" } });
    const { item: target } = seed(db, { principal, command: { title: "目标", identity_key: "dst-13" } });
    makeWrites(db).execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "merge",
        entry_id: source.entry_id,
        expected_revision_id: source.revision_id,
        into_entry_id: target.entry_id,
        into_expected_revision_id: target.revision_id,
        replacement: {
          title: "合并后的结论",
          claim: "合并后的说法",
          document: documentOf("正文"),
          citations: [],
        },
        reason: "两条说的是同一件事",
      }],
    });
    const result = makeInjection(db).inject({
      principal,
      scope_id: SCOPE,
      entry_ids: [source.entry_id, target.entry_id],
    });
    const ids = result.injected.map((row) => row.entry_id);
    assert.equal(ids.length, 1, "a merge must not put the same knowledge in the context twice");
    assert.equal(ids[0], target.entry_id);
    db.close();
  });

  it("follows a chain of merges to the entry that still holds the content", () => {
    const db = freshDb();
    const principal = writer();
    const { item: a } = seed(db, { principal, command: { title: "A", identity_key: "chain-a" } });
    const { item: b } = seed(db, { principal, command: { title: "B", identity_key: "chain-b" } });
    const { item: c } = seed(db, { principal, command: { title: "C", identity_key: "chain-c" } });

    // A -> B, then B -> C. Following only the first hop would land on B,
    // which is itself merged and holds no current content.
    const first = merge(db, principal, { from: a, into: b, title: "A 并入 B" });
    assert.equal(first.outcome, "merged", first.error?.message);
    const bAfterMerge = db.prepare("SELECT current_revision_id FROM knowledge_entries WHERE entry_id = ?").get(b.entry_id);
    const refreshedB = { entry_id: b.entry_id, revision_id: bAfterMerge.current_revision_id };
    const second = merge(db, principal, { from: refreshedB, into: c, title: "A 并入 C" });
    assert.equal(second.outcome, "merged", second.error?.message);

    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: [a.entry_id],
    });
    assert.deepEqual(result.injected.map((row) => row.entry_id), [c.entry_id]);
    assert.equal(result.redirects.at(-1).into_entry_id, c.entry_id);
    assert.ok(result.redirects.at(-1).depth >= 2, `expected a multi-hop redirect, got ${JSON.stringify(result.redirects)}`);
    db.close();
  });

  it("does not follow a merge into something the caller may not read", () => {
    const db = freshDb();
    const privileged = writer();
    const { item: open } = seed(db, { principal: privileged, command: { title: "公开", identity_key: "hop-open" } });
    const { item: closed } = seed(db, {
      principal: privileged,
      command: { title: "受限", identity_key: "hop-closed", sensitivity: "restricted" },
    });
    merge(db, privileged, { from: open, into: closed, title: "并入受限" });

    const result = makeInjection(db).inject({
      principal: writer({ clearance: "normal" }),
      scope_id: SCOPE,
      entry_ids: [open.entry_id],
    });
    assert.deepEqual(result.injected, []);
    assert.deepEqual(result.redirects, [], "the merge target must not be announced to someone who cannot read it");
    assert.equal(result.withheld.not_visible, 1, "it must read as 'not there', not as 'hidden over there'");
    db.close();
  });

  it("reports a merge whose destination no longer holds content as a dead end", () => {
    const db = freshDb();
    const principal = writer();
    const { item: source } = seed(db, { principal, command: { title: "来源", identity_key: "dead-src" } });
    const { item: target } = seed(db, { principal, command: { title: "目标", identity_key: "dead-dst" } });
    merge(db, principal, { from: source, into: target, title: "并入后归档" });
    const targetRevision = db.prepare("SELECT current_revision_id FROM knowledge_entries WHERE entry_id = ?").get(target.entry_id);
    archive(db, { entry_id: target.entry_id, revision_id: targetRevision.current_revision_id }, principal);

    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: [source.entry_id],
    });
    assert.deepEqual(result.injected, []);
    assert.deepEqual(result.redirects, [], "a chain that ends in archived content is not a destination");
    assert.equal(result.withheld.archived, 1);
    db.close();
  });
});

describe("T12 a context and a search agree about who can see what", () => {
  it("gives the same permission set for the same question", () => {
    const db = freshDb();
    const principal = writer({ clearance: "normal" });
    seed(db, { principal, command: { title: "公开结论", claim: "同词", identity_key: "open-1" } });
    // Seeded by a principal that is actually allowed to write it: a normal
    // clearance may not mint restricted knowledge. The reader under test is
    // still the normal one -- that is the whole point of the comparison.
    seed(db, {
      principal: writer(),
      command: { title: "受限结论", claim: "同词", identity_key: "closed-1", sensitivity: "restricted" },
    });
    const openIds = seed(db, { principal, command: { title: "另一条", claim: "同词", identity_key: "open-2" } }).item;

    const searched = makeSearch(db).search({
      principal, scope_id: SCOPE, query: "同词", purpose: "recall",
    });
    const searchedIds = new Set(searched.items.map((row) => row.entry_id));

    const { contextId, contexts } = migratedContext(db, [openIds.entry_id]);
    const injected = contexts.injectKnowledge({
      principal, scope_id: SCOPE, context_id: contextId,
    });
    const injectedIds = new Set(injected.injected.map((row) => row.entry_id));

    for (const entryId of injectedIds) {
      assert.ok(searchedIds.has(entryId), `${entryId} was injected but not searchable under the same policy`);
    }
    assert.equal(injected.withheld.not_visible, 0);
    db.close();
  });

  it("does not reveal that an unauthorised entry exists", () => {
    const db = freshDb();
    const clears = writer({ clearance: "restricted" });
    const { item: restricted } = seed(db, {
      principal: clears,
      command: { title: "受限", identity_key: "leak-1", sensitivity: "restricted" },
    });
    const result = makeInjection(db).inject({
      principal: writer({ clearance: "normal" }),
      scope_id: SCOPE,
      entry_ids: [restricted.entry_id, "ke_does_not_exist_at_all"],
    });
    assert.deepEqual(result.injected, []);
    assert.equal(result.withheld.not_visible, 2, "absent and unauthorised must be indistinguishable");
    db.close();
  });

  it("keeps an expired recipient group out of anything executable", () => {
    const db = freshDb();
    const { item, principal } = seed(db, {
      principal: writer(),
      command: {
        title: "财务对口人",
        claim: "发给财务组",
        identity_key: "group-1",
        kind: "recipient_group",
        valid_until: "2020-01-01T00:00:00.000Z",
      },
    });
    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: [item.entry_id],
    });
    assert.deepEqual(result.injected, [], "an expired group must never reach a send path");
    assert.equal(result.withheld.expired, 1);
    db.close();
  });
});

describe("T12 preparing a context reads and does nothing else", () => {
  it("writes nothing while assembling a context", () => {
    const db = freshDb();
    const { item, principal } = seed(db);
    const before = db.prepare("SELECT COUNT(*) AS n FROM workspace_events").get().n;
    const revisionsBefore = db.prepare("SELECT COUNT(*) AS n FROM knowledge_revisions").get().n;
    makeInjection(db).inject({ principal, scope_id: SCOPE, entry_ids: [item.entry_id] });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_events").get().n, before);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM knowledge_revisions").get().n,
      revisionsBefore,
      "preparing a context must not write knowledge",
    );
    db.close();
  });

  it("warns when a cited source can no longer be opened", () => {
    const db = freshDb();
    const { item, principal } = seed(db, {
      command: {
        citations: [{
          id: "ci_gone",
          excerpt: "原文",
          source_ref: { source_kind: "email", locator: { account_key: "acct-alpha", api_mid: "m-1" } },
        }],
      },
    });
    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: [item.entry_id],
    });
    assert.equal(result.injected.length, 1);
    assert.ok(
      result.warnings.some((warning) => /could not be resolved/.test(warning)),
      `expected a missing-source warning, got ${JSON.stringify(result.warnings)}`,
    );
    db.close();
  });

  it("stays inside its entry budget and says so", () => {
    const db = freshDb();
    const principal = writer();
    const ids = [];
    for (let index = 0; index < 6; index += 1) {
      ids.push(seed(db, {
        principal,
        command: { title: `条目 ${index}`, identity_key: `budget-${index}` },
      }).item.entry_id);
    }
    const result = makeInjection(db).inject({
      principal, scope_id: SCOPE, entry_ids: ids, max_entries: 2,
    });
    assert.equal(result.injected.length, 2);
    assert.equal(result.coverage, "budget_limited");
    db.close();
  });
});

describe("T12 a context link survives what happened to its entry", () => {
  it("still resolves a link whose entry was merged", () => {
    const db = freshDb();
    const principal = writer();
    const { item: source } = seed(db, { principal, command: { title: "来源", identity_key: "src-14" } });
    const { item: target } = seed(db, { principal, command: { title: "目标", identity_key: "dst-14" } });
    const { contextId, contexts } = migratedContext(db, [source.entry_id]);

    makeWrites(db).execute({
      principal,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "merge",
        entry_id: source.entry_id,
        expected_revision_id: source.revision_id,
        into_entry_id: target.entry_id,
        into_expected_revision_id: target.revision_id,
        replacement: {
          title: "合并后的结论",
          claim: "合并后的说法",
          document: documentOf("正文"),
          citations: [],
        },
        reason: "两条说的是同一件事",
      }],
    });

    const detail = contexts.get({ context_id: contextId });
    assert.equal(detail.linked_knowledge.length, 1, "the link is history and history stays");
    assert.equal(detail.linked_knowledge[0].status, "merged");
    assert.equal(detail.linked_knowledge[0].merged_into_id, target.entry_id);

    const injected = contexts.injectKnowledge({ principal, scope_id: SCOPE, context_id: contextId });
    assert.deepEqual(injected.injected.map((row) => row.entry_id), [target.entry_id]);
    db.close();
  });

  it("lets the agent context reach the same answer as the pack", () => {
    const db = freshDb();
    const principal = writer();
    const { item } = seed(db);
    const { contextId, contexts } = migratedContext(db, [item.entry_id]);
    const fromContext = contexts.injectKnowledge({
      principal, scope_id: SCOPE, context_id: contextId,
    });
    const fromAgent = createAgentContextService({ db, clock: () => new Date(AT) })
      .readKnowledge({ principal, scope_id: SCOPE, entry_ids: [item.entry_id] });
    assert.deepEqual(
      fromAgent.injected.map((row) => row.entry_id),
      fromContext.injected.map((row) => row.entry_id),
    );
    db.close();
  });

  it("refuses an agent request that names no entries", () => {
    const db = freshDb();
    const service = createAgentContextService({ db, clock: () => new Date(AT) });
    assert.throws(
      () => service.readKnowledge({ principal: writer(), scope_id: SCOPE, entry_ids: [] }),
      (error) => error.code === "AGENT_CONTEXT_KNOWLEDGE_SELECTOR_REQUIRED",
    );
    db.close();
  });
});

describe("T12 a knowledge entry id is whatever the writer minted", () => {
  it("accepts both live prefixes and nothing else", () => {
    assert.equal(isKnowledgeEntryId(newPublicId("kn")), true);
    assert.equal(isKnowledgeEntryId(newPublicId("ke")), true);
    // A resource id has the same shape. Shape alone must not be enough.
    assert.equal(isKnowledgeEntryId(newPublicId("rs")), false);
    assert.equal(isKnowledgeEntryId(newPublicId("kr")), false);
    assert.equal(isKnowledgeEntryId("ke_too_short"), false);
    assert.equal(isKnowledgeEntryId(""), false);
    assert.equal(isKnowledgeEntryId(null), false);
  });
});

describe("T12 the context pack and the search answer the same question alike", () => {
  function makePack(db) {
    const unused = () => { throw new Error("this pack asked for a selector it was not given"); };
    return createContextPackService({
      db,
      agentContextService: { readEmail: unused, readThread: unused },
      situationService: { get: unused },
      contextService: { get: unused },
      readService: createReadService({ db, clock: () => new Date(AT) }),
    });
  }

  it("hands over nothing the same principal could not search", () => {
    const db = freshDb();
    const privileged = writer();
    const open = seed(db, { principal: privileged, command: { title: "公开结论", claim: "同词", identity_key: "pack-open" } }).item;
    const alsoOpen = seed(db, { principal: privileged, command: { title: "另一条", claim: "同词", identity_key: "pack-open-2" } }).item;
    const closed = seed(db, {
      principal: privileged,
      command: { title: "受限结论", claim: "同词", identity_key: "pack-closed", sensitivity: "restricted" },
    }).item;

    const reader = writer({ clearance: "normal" });
    const searched = makeSearch(db).search({ principal: reader, scope_id: SCOPE, query: "同词", purpose: "recall" });
    const searchable = new Set(searched.items.map((row) => row.entry_id));

    const pack = makePack(db).getContextPack({
      principal: reader,
      scope_id: SCOPE,
      knowledge_entry_ids: [open.entry_id, alsoOpen.entry_id, closed.entry_id],
    });
    const returned = pack.knowledge.items.filter((row) => row.view === "document").map((row) => row.entry_id);

    for (const entryId of returned) {
      assert.ok(searchable.has(entryId), `${entryId} came back from the pack but not from the search`);
    }
    assert.equal(searchable.has(closed.entry_id), false, "the restricted entry is not searchable in the first place");
    assert.equal(returned.includes(closed.entry_id), false);
    assert.equal(returned.length, 2, "both readable entries should still come back -- this is not a pack that returns nothing");
    db.close();
  });

  it("refuses an unreadable entry explicitly rather than dropping it", () => {
    const db = freshDb();
    const privileged = writer();
    const closed = seed(db, {
      principal: privileged,
      command: { title: "受限", claim: "同词", identity_key: "pack-closed-only", sensitivity: "restricted" },
    }).item;

    const pack = makePack(db).getContextPack({
      principal: writer({ clearance: "normal" }),
      scope_id: SCOPE,
      knowledge_entry_ids: [closed.entry_id],
    });

    assert.equal(pack.knowledge.items.length, 1, "the caller asked for one entry and gets one answer");
    assert.equal(pack.knowledge.items[0].view, "error");
    assert.equal(pack.knowledge.items[0].error.code, "OBJECT_NOT_AVAILABLE");
    assert.equal(JSON.stringify(pack).includes("受限"), false, "a refusal must not quote what it refused");
    db.close();
  });

  it("will not answer a knowledge selector without an identity to answer for", () => {
    const db = freshDb();
    const { item } = seed(db);
    assert.throws(
      () => makePack(db).getContextPack({ knowledge_entry_ids: [item.entry_id] }),
      (error) => error.code === "CONTEXT_PACK_PRINCIPAL_REQUIRED",
    );
    db.close();
  });
});
