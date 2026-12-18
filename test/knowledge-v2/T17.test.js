/**
 * T17 - correcting knowledge, and what happens when two people do it at once.
 *
 * T16 proved the journey works when nothing goes wrong. This is the task where
 * things go wrong, and each of the three ways they go wrong here destroys
 * something a person cannot get back:
 *
 *   - An edit that sends the whole entry back turns a title fix into a content
 *     rewrite, and the paragraph and the citations are gone. The patch contract
 *     is what prevents it, and it is only meaningful if a test actually omits
 *     the untouched fields.
 *   - A retry after a dropped connection writes the conclusion twice. This is
 *     the failure a person cannot detect: both writes succeed, the second one
 *     looks like the first, and the store now holds two entries claiming the
 *     same conclusion with two different histories.
 *   - Two windows, one entry. Last write wins is not a merge strategy, it is a
 *     way of losing work while reporting success -- so a stale revision has to
 *     come back as a conflict, and recovering from it has to leave the history
 *     intact rather than erasing the version that was overwritten.
 *
 * All three run against the real write service over HTTP. A mock of the write
 * service would agree with whatever the editor happens to send, which is
 * precisely the thing under test.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import Fastify from "fastify";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { validateKnowledgeOutput } from "../../src/knowledge/contracts.js";
import { createCursorService } from "../../src/knowledge/cursor.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { knowledgeRoutes } from "../../src/webui/routes/knowledge.js";
import { createLocalSessionService } from "../../src/workspace/local-session.js";

const HOST = "127.0.0.1:12345";
const SCOPE = "personal";
const SECRET = "t17-cursor-secret";
const AT = "2026-10-04T00:00:00.000Z";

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
const nextRequestId = () => `req_t16${String(++requestCounter).padStart(8, "0")}`;

const HUMAN_PRINCIPAL = {
  principal_id: "person",
  kind: "human",
  // `human` capture is the one mode that insists on an authenticated human,
  // so a person at the keyboard is not the same thing as an agent writing.
  authenticated: true,
  scopes: [SCOPE],
  capabilities: ["knowledge_read", "knowledge_write"],
  clearance: "restricted",
};

async function fixture(t, overrides = {}) {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  const clock = () => new Date(AT);
  const cursors = createCursorService({ db, secret: SECRET, clock });
  const sessionService = createLocalSessionService({ allowedHosts: [HOST], randomBytes });
  const services = {
    sessionService,
    searchService: createSearchService({ db, cursors, index: createTermService({ db }), clock }),
    // No source reader: this task never opens a source view, and T16 already
    // proved what one returns.
    readService: createReadService({ db, cursors, clock }),
    writeService: createWriteService({ db, randomBytes, clock }),
    operationService: createOperationService({ db, clock }),
    ...overrides.services,
  };
  if (overrides.seed) overrides.seed({ db, services, clock, cursors });
  const app = Fastify({ logger: false });
  await app.register(knowledgeRoutes, services);
  await app.ready();
  t.after(async () => {
    await app.close();
    db.close();
  });

  const nonce = sessionService.issueBootstrapNonce(HOST);
  const { cookie } = sessionService.bootstrap({
    host: HOST,
    origin: `http://${HOST}`,
    fetchSite: "same-origin",
    contentType: "application/json",
    nonce,
    clientKind: "local",
  });

  return { app, db, cookie, ...services };
}

function headers(cookie) {
  return {
    host: HOST,
    cookie,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    origin: `http://${HOST}`,
  };
}

const post = (app, url, payload, cookie) => app.inject({
  method: "POST", url, headers: headers(cookie), payload,
});

function assertSuccess(response, tool, status = 200) {
  assert.equal(response.statusCode, status);
  const result = validateKnowledgeOutput(tool, response.json());
  assert.ok(result.valid, `response fails ${tool} contract: ${JSON.stringify(result.errors)}`);
  return response.json();
}

/** Seeds `count` entries the way a person's own notes arrive over time. */
function seedEntries(writeService, count) {
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const item = writeService.execute({
      principal: HUMAN_PRINCIPAL,
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: `条目 ${String(index + 1).padStart(3, "0")}`,
        claim: `第 ${index + 1} 条结论`,
        document: documentOf(`第 ${index + 1} 条正文`),
        citations: [],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    }).results[0];
    assert.equal(item.outcome, "created", item.error?.message);
    ids.push(item.entry_id);
  }
  return ids;
}


/** A request id that is stable across the retry it exists to survive. */
function retryId(tag) {
  return `req_t17${tag}${"0".repeat(16)}`;
}

describe("T17 correcting knowledge, conflicts, history and merge", () => {
  it("a title-only revise leaves the claim, the body and the citations alone", async (t) => {
    const { app, cookie, db } = await fixture(t);
    // A citation may only name a source version that exists, so the version is
    // seeded first. `unverifiable` is the honest state for a row with no
    // captured bytes behind it, and it needs no resource to satisfy the schema.
    db.prepare(
      `INSERT INTO knowledge_sources
         (source_version_id, source_key, source_kind, fingerprint, canonicalization_version,
          verification, sensitivity, locator_json, provenance_json, created_by, created_at)
       VALUES ('sv_seed_one', 'email:t17-seed', 'email', 'sha256:t17', 1,
               'unverifiable', 'normal', '{}', '{}', 'tester', '2026-10-04T00:00:00.000Z')`,
    ).run();

    const created = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "原标题",
        claim: "发布只在工作日进行",
        document: {
          schema_version: 1,
          blocks: [
            { id: "bk_1", kind: "paragraph", text: "第一段：发布流程说明", citation_ids: ["ct_1"] },
            { id: "bk_2", kind: "paragraph", text: "第二段：回退流程说明", citation_ids: [] },
          ],
        },
        citations: [{ id: "ct_1", excerpt: "批准规则原文", source_version_id: "sv_seed_one" }],
        kind: "rule",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    }, cookie), "knowledge_write");
    assert.equal(created.results[0].outcome, "created", JSON.stringify(created.results[0].error));

    // The patch names the title and nothing else. If the store treated an
    // omitted field as "now empty", the paragraph and the citation would be gone
    // and the person would be looking at a title with nothing under it.
    const revised = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "revise",
        entry_id: created.results[0].entry_id,
        expected_revision_id: created.results[0].revision_id,
        patch: { title: "改过的标题" },
      }],
    }, cookie), "knowledge_write");
    assert.equal(revised.results[0].outcome, "revised", JSON.stringify(revised.results[0].error));
    assert.deepEqual(
      revised.results[0].changed_fields,
      ["title"],
      "the receipt must report what changed, so a no-op edit is distinguishable from a rewrite",
    );

    const read = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [{ entry_id: created.results[0].entry_id, view: "document" }],
    }, cookie), "knowledge_read");
    const item = read.items[0];
    assert.equal(item.summary.title, "改过的标题");
    assert.equal(item.summary.claim, "发布只在工作日进行", "the claim survived a title edit");
    assert.deepEqual(
      item.document.blocks.map((block) => block.text),
      ["第一段：发布流程说明", "第二段：回退流程说明"],
      "both paragraphs survived, with their ids",
    );
    assert.deepEqual(
      item.document.blocks.map((block) => block.id),
      ["bk_1", "bk_2"],
      "block identity is stable across an edit that did not touch the body",
    );
    assert.deepEqual(item.document.blocks[0].citation_ids, ["ct_1"], "the citation stayed attached to its block");
    assert.equal(item.citations.length, 1, "the citation survived a title edit");
    assert.equal(item.citations[0].source_version_id, "sv_seed_one");
    assert.equal(item.citations[0].excerpt, "批准规则原文");
  });

  it("a retry after a dropped connection does not write the entry twice", async (t) => {
    const { app, cookie, db } = await fixture(t);

    const command = {
      request_id: retryId("a"),
      scope_id: SCOPE,
      action: "create",
      title: "只应存在一条",
      claim: "断网重试不得产生第二条",
      document: documentOf("唯一的一条正文"),
      citations: [],
      kind: "fact",
      sensitivity: "normal",
      capture_context: { mode: "human" },
    };

    // The first attempt's outcome never reached the caller -- the connection
    // dropped -- so the second attempt carries the identical request id. This is
    // the shape a person produces by pressing save twice.
    const first = assertSuccess(await post(app, "/api/knowledge/write", { commands: [command] }, cookie),
      "knowledge_write");
    assert.equal(first.results[0].outcome, "created");

    const second = assertSuccess(await post(app, "/api/knowledge/write", { commands: [command] }, cookie),
      "knowledge_write");
    assert.equal(second.results[0].outcome, "replayed", "the second attempt must replay, not create");
    assert.equal(second.results[0].entry_id, first.results[0].entry_id);

    const { total } = db.prepare("SELECT COUNT(*) AS total FROM knowledge_entries").get();
    assert.equal(total, 1, "a retry wrote a second entry");

    // And the retry did not write a second revision either: the version counter
    // is what a person would notice if the retry had gone through.
    const { revisions } = db.prepare("SELECT COUNT(*) AS revisions FROM knowledge_revisions").get();
    assert.equal(revisions, 1, "a retry wrote a second revision");

    // A different payload under the same id is a contradiction, not a retry.
    // Reporting it as a replay would tell the caller their new content was saved.
    const contradictory = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{ ...command, title: "换了标题" }],
    }, cookie), "knowledge_write");
    assert.notEqual(
      contradictory.results[0].outcome,
      "replayed",
      "a different payload under a used request id must not be reported as a replay",
    );
  });

  it("two windows on one entry: the loser is told, and restoring writes a new version", async (t) => {
    const { app, cookie } = await fixture(t);

    const created = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "两人同时编辑",
        claim: "第一版结论",
        document: documentOf("第一版正文"),
        citations: [],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    }, cookie), "knowledge_write");
    const entryId = created.results[0].entry_id;
    const firstRevision = created.results[0].revision_id;

    // Window A saves against the revision both windows opened on.
    const windowA = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "revise",
        entry_id: entryId,
        expected_revision_id: firstRevision,
        patch: { claim: "A 窗口写下的结论" },
      }],
    }, cookie), "knowledge_write");
    assert.equal(windowA.results[0].outcome, "revised");
    const currentRevision = windowA.results[0].revision_id;

    // Window B still holds the revision it opened on. It must be refused, and
    // the refusal has to name the revision that is current now -- otherwise the
    // person cannot tell what to rebase onto.
    const conflict = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "revise",
        entry_id: entryId,
        expected_revision_id: firstRevision,
        patch: { claim: "B 窗口写下的结论" },
      }],
    }, cookie), "knowledge_write");
    const failure = conflict.results[0];
    assert.equal(failure.outcome, "failed");
    assert.equal(failure.error.code, "REVISION_CONFLICT");
    assert.equal(failure.error.next_action, "read_current_and_rebase");
    assert.equal(
      failure.error.details.current_revision_id,
      currentRevision,
      "the conflict must name the revision the person has to rebase onto",
    );
    assert.equal(failure.error.details.entry_id, entryId);

    // A's work is what is stored. B was not silently merged and not silently
    // discarded -- it was refused, and the store is exactly what A wrote.
    const afterConflict = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [{ entry_id: entryId, view: "document" }],
    }, cookie), "knowledge_read");
    assert.equal(afterConflict.items[0].summary.claim, "A 窗口写下的结论");

    // Rebasing and saving produces a third revision, not a replacement of the
    // second. The version count is the evidence that history survived.
    const rebased = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "revise",
        entry_id: entryId,
        expected_revision_id: currentRevision,
        patch: { claim: "B 窗口重试后写下的结论" },
      }],
    }, cookie), "knowledge_write");
    assert.equal(rebased.results[0].outcome, "revised");
    assert.equal(rebased.results[0].version, 3, "the third save is version 3, so nothing was overwritten in place");

    const history = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [{ entry_id: entryId, view: "history" }],
    }, cookie), "knowledge_read");
    const revisions = history.items[0].revisions;
    assert.equal(revisions.length, 3, "all three revisions are still in the history");
    assert.deepEqual(
      revisions.map((revision) => revision.revision_no).sort((a, b) => a - b),
      [1, 2, 3],
    );

    // Restoring an earlier revision is a new revision carrying the old content.
    // It is not an undo: the history is the record of what was decided, and an
    // undo that erases the decision is a way of lying about it.
    const restoreTarget = revisions.find((revision) => revision.revision_no === 1);
    const restored = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "restore",
        entry_id: entryId,
        expected_revision_id: rebased.results[0].revision_id,
        restore_revision_id: restoreTarget.revision_id,
        reason: "复核后决定回到第一版的结论",
      }],
    }, cookie), "knowledge_write");
    assert.equal(restored.results[0].outcome, "restored", JSON.stringify(restored.results[0].error));

    const afterRestore = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [{ entry_id: entryId, view: "document" }],
    }, cookie), "knowledge_read");
    assert.equal(afterRestore.items[0].summary.claim, "第一版结论", "the restored content is the old content");

    const historyAfter = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [{ entry_id: entryId, view: "history" }],
    }, cookie), "knowledge_read");
    assert.equal(
      historyAfter.items[0].revisions.length,
      4,
      "restoring added a revision rather than removing the ones in between",
    );
    const actions = historyAfter.items[0].revisions.map((revision) => revision.action);
    assert.ok(actions.includes("restore"), "the history says a restore happened");
  });

  it("the receipt carries the summary, so the panel need not read it back", async (t) => {
    const { app, cookie } = await fixture(t);

    const created = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "带回执摘要的条目",
        claim: "写完就该知道现在是什么样",
        document: documentOf("正文"),
        citations: [],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
      // The contract has advertised this since T01, and the implementation
      // accepted the field and discarded it. A caller that asks to be told the
      // state it should now believe, and is not told, has to go and ask again --
      // and a second read can disagree with the write it is checking.
      return_view: "summary",
    }, cookie), "knowledge_write");

    const summary = created.results[0].summary;
    assert.ok(summary, "a write asked for a summary did not get one");
    assert.equal(summary.entry_id, created.results[0].entry_id);
    assert.equal(summary.revision_id, created.results[0].revision_id);
    assert.equal(summary.title, "带回执摘要的条目");
    assert.equal(summary.claim, "写完就该知道现在是什么样");
    assert.equal(summary.status, "active");
    assert.equal(summary.version, 1);

    // And it is the summary of what is stored, not an echo of what this command
    // happened to carry. Another writer renames the entry first; a revise that
    // touches only the claim must still come back with the new title, because
    // the panel is about to render the summary as the row.
    const renamed = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "revise",
        entry_id: created.results[0].entry_id,
        expected_revision_id: created.results[0].revision_id,
        patch: { title: "被别处改过的标题" },
      }],
    }, cookie), "knowledge_write");

    const againCommand = {
      request_id: nextRequestId(),
      scope_id: SCOPE,
      action: "revise",
      entry_id: created.results[0].entry_id,
      expected_revision_id: renamed.results[0].revision_id,
      patch: { claim: "第二次写下的结论" },
    };
    const again = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [againCommand],
      return_view: "summary",
    }, cookie), "knowledge_write");
    assert.equal(
      again.results[0].summary.title,
      "被别处改过的标题",
      "the summary reflects the stored revision, not the fields this command happened to send",
    );
    assert.equal(again.results[0].summary.claim, "第二次写下的结论");

    // A replay reports what an earlier call did, so it must not hand back a
    // summary: it cannot know the entry has not moved since.
    const replayed = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [againCommand],
      return_view: "summary",
    }, cookie), "knowledge_write");
    assert.equal(replayed.results[0].outcome, "replayed");
    assert.equal(
      replayed.results[0].summary,
      undefined,
      "a replay must not claim to be the current state of the entry",
    );
  });

  it("archiving needs the revision it was decided against, and the reason is kept", async (t) => {
    const { app, cookie, db } = await fixture(t);

    const created = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "要归档的条目",
        claim: "它已经不成立了",
        document: documentOf("正文"),
        citations: [],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    }, cookie), "knowledge_write");
    const entryId = created.results[0].entry_id;

    const stale = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: entryId,
        expected_revision_id: "kr_not_the_current_one",
        reason: "已经不成立",
      }],
    }, cookie), "knowledge_write");
    assert.equal(stale.results[0].error.code, "REVISION_CONFLICT", "a stale tab must not archive a revised entry");

    const archived = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "archive",
        entry_id: entryId,
        expected_revision_id: created.results[0].revision_id,
        reason: "流程已变更，这条结论不再成立",
      }],
    }, cookie), "knowledge_write");
    assert.equal(archived.results[0].outcome, "archived", JSON.stringify(archived.results[0].error));

    // Archived entries leave the index, so an ordinary listing cannot find it --
    // but the row is still there, and the reason travelled with the decision.
    const { status } = db.prepare("SELECT status FROM knowledge_entries WHERE entry_id = ?").get(entryId);
    assert.equal(status, "archived");
    const listed = assertSuccess(await post(app, "/api/knowledge/search", {
      scope_id: SCOPE,
      purpose: "browse",
      status: ["archived"],
    }, cookie), "knowledge_search");
    assert.equal(listed.items.length, 1, "an archived entry is still listable, on request");
    assert.equal(listed.items[0].entry_id, entryId);

    // Matched on the reason itself rather than on the entry: two archive
    // commands name this entry -- the stale one that was refused and the real
    // one -- and only the real one carries the reason a person would need to
    // read the decision back later.
    const recorded = db.prepare(
      `SELECT COUNT(*) AS n FROM workspace_operations
        WHERE action = 'archive' AND request_json LIKE '%流程已变更%'`,
    ).get();
    assert.equal(
      recorded.n,
      1,
      "the reason reached the ledger exactly once, so the decision can be read back later",
    );
  });
});
