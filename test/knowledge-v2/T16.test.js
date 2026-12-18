/**
 * T16 - the human journey: find it, read it, write it.
 *
 * T13 proved the four routes answer and refuse correctly. That is the
 * transport. This is the trip: a person opens the library, pages through it,
 * starts from nothing, and follows a citation back to the mail it came from.
 *
 * Each of those three is a place where a surface can be *technically* wired to
 * the right route and still unusable, so each is tested end to end over HTTP
 * rather than through the client:
 *
 *   - A library of 100 entries is only reachable if paging appends. Replacing
 *     the page instead would leave the last entry permanently invisible, and
 *     the bug looks exactly like an empty library on a slow network.
 *   - An empty library is the state a new installation is actually in. It has
 *     to be a starting point, not a dead end.
 *   - A citation is a promise that the quoted evidence can be re-read. That
 *     holds only if a readable source comes back, and only stays honest if a
 *     source that is gone is reported as gone instead of quietly rendered as
 *     an empty panel.
 *
 * The third case is the one that decides whether the drawer is telling the
 * truth, so it is asserted in both directions against the same request shape.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import Fastify from "fastify";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { validateKnowledgeOutput } from "../../src/knowledge/contracts.js";
import { createCursorService } from "../../src/knowledge/cursor.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createKnowledgeWriter } from "../../src/knowledge/source-capture.js";
import { createSourceTextReader } from "../../src/knowledge/source-text.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { knowledgeRoutes } from "../../src/webui/routes/knowledge.js";
import { createLocalSessionService } from "../../src/workspace/local-session.js";
import { createObjectStore } from "../../src/workspace/object-store.js";

const HOST = "127.0.0.1:12345";
const SCOPE = "personal";
const SECRET = "t16-cursor-secret";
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
    // The production wiring supplies a source reader; without one the `source`
    // view answers empty and this journey cannot be tested at all.
    readService: createReadService({ db, cursors, clock, readSourceText: createSourceTextReader({ db, objectRoot: overrides.objectRoot }) }),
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

describe("T16 human discovery, reading and creation journey", () => {
  it("builds and answers on a database that has no knowledge tables yet", () => {
    // The reader is constructed while the WebUI server is assembled, and the
    // product still runs the V1 schema until T23. An eager `prepare` against a
    // table that does not exist throws *there*, taking the mail and triage
    // surfaces down with it -- 177 tests did exactly that. So construction is
    // asserted separately from answering: building must always work, and a
    // database that cannot answer must answer "nothing to show" rather than
    // refuse to exist.
    const bare = createDatabase(":memory:");
    try {
      const read = createSourceTextReader({ db: bare, objectRoot: "/nonexistent" });
      assert.equal(typeof read, "function");
      assert.equal(read("sv_anything"), null);
    } finally {
      bare.close();
    }
  });

  it("reaches the last of a hundred entries by paging", async (t) => {
    const { app, cookie, writeService } = await fixture(t);
    const seeded = seedEntries(writeService, 100);

    // Paged the way the surface pages: follow `next_cursor` until the server
    // says there is nothing after this page, accumulating as you go.
    const seen = [];
    let pages = 0;
    let cursor = null;
    let complete = false;
    do {
      const page = assertSuccess(await post(app, "/api/knowledge/search", {
        scope_id: SCOPE,
        purpose: "browse",
        limit: 25,
        cursor,
      }, cookie), "knowledge_search");
      pages += 1;
      seen.push(...page.items.map((item) => item.entry_id));
      cursor = page.next_cursor;
      complete = page.search_complete;
    } while (cursor && pages < 10);

    assert.equal(complete, true, "paging stopped before the server said it was done");
    assert.equal(pages, 4, "100 entries at 25 per page is four pages");
    assert.equal(seen.length, 100, `paging surfaced ${seen.length} of 100 entries`);
    assert.equal(new Set(seen).size, 100, "paging repeated an entry across a page boundary");

    // The last entry seeded is the hardest one to reach: a surface that
    // replaces instead of appends never shows it.
    assert.ok(seen.includes(seeded.at(-1)), "the hundredth entry is unreachable by paging");
    for (const entryId of seeded) {
      assert.ok(seen.includes(entryId), `entry ${entryId} never appeared`);
    }
  });

  it("starts from an empty library and creates the first entry by hand", async (t) => {
    const { app, cookie } = await fixture(t);

    const empty = assertSuccess(await post(app, "/api/knowledge/search", {
      scope_id: SCOPE,
      purpose: "browse",
    }, cookie), "knowledge_search");
    assert.deepEqual(empty.items, [], "a fresh installation should list nothing");
    assert.equal(empty.next_cursor, null, "an empty result has no page after it");
    assert.equal(empty.search_complete, true, "an empty result is a complete answer, not a truncated one");

    // What a person types, with no id anywhere in it -- the V2 write contract
    // takes content and a locator, never an internal identifier.
    const written = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "手写结论",
        claim: "空库也能写下第一条",
        document: documentOf("第一条正文"),
        citations: [],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    }, cookie), "knowledge_write");
    assert.equal(written.results[0].outcome, "created", JSON.stringify(written.results[0].error));

    const entryId = written.results[0].entry_id;
    const listed = assertSuccess(await post(app, "/api/knowledge/search", {
      scope_id: SCOPE,
      purpose: "browse",
    }, cookie), "knowledge_search");
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].entry_id, entryId);
    assert.equal(listed.items[0].title, "手写结论");

    // And it reads back as the thing that was written, not as a title alone.
    const read = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [{ entry_id: entryId, view: "document" }],
    }, cookie), "knowledge_read");
    const item = read.items[0];
    assert.equal(item.view, "document");
    assert.equal(item.error, undefined, `the entry it just wrote must be readable: ${JSON.stringify(item.error)}`);
    assert.equal(item.summary.title, "手写结论");
    assert.equal(item.document.blocks[0].text, "第一条正文");
  });

  it("follows a citation to its source and admits when the source is gone", async (t) => {
    const NAMESPACE = "acct-t16";
    const API_MID = "mid-t16-source@example.test";
    const root = mkdtempSync(join(tmpdir(), "zymail-t16-source-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const { app, db, cookie } = await fixture(t, {
      seed({ db: database, services, clock, cursors }) {
        const objects = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
        const resources = createResourceService({ db: database, objects, root: join(root, "files") });
        database.prepare(
          `INSERT INTO emails
             (id, api_mid, subject, from_addr, to_addr, cc_addr, date, text_body,
              html_body, to_list, cc_list, direction, local_read_override)
           VALUES (1, ?, ?, ?, ?, '', ?, ?, NULL, '[]', '[]', 'inbound', 0)`,
        ).run(API_MID, "来源邮件", "sender@example.test", "me@example.test",
          "2026-10-04T09:00:00+08:00", "批准规则原文所在的那一段。");
        services.writeService = createKnowledgeWriter({
          db: database,
          resources,
          writeService: createWriteService({ db: database, randomBytes, clock }),
          accountNamespace: NAMESPACE,
        });
        services.readService = createReadService({
          db: database,
          cursors,
          clock,
          // The same root the capture wrote into, so the drawer reads the very
          // bytes this write produced rather than a fixture standing in for them.
          readSourceText: createSourceTextReader({ db: database, objectRoot: join(root, "objects") }),
        });
      },
    });

    const written = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "带引用的结论",
        claim: "结论的证据可以被重新读出",
        document: {
          schema_version: 1,
          blocks: [{ id: "bk_1", kind: "paragraph", text: "正文引用了来源", citation_ids: ["ct_1"] }],
        },
        citations: [{
          id: "ct_1",
          excerpt: "批准规则原文",
          source_ref: { source_kind: "email", locator: { account_key: NAMESPACE, api_mid: API_MID } },
        }],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    }, cookie), "knowledge_write");
    assert.equal(written.results[0].outcome, "created", JSON.stringify(written.results[0].error));

    const [citation] = JSON.parse(db.prepare(
      `SELECT r.citations_json FROM knowledge_entries AS e
         JOIN knowledge_revisions AS r ON r.revision_id = e.current_revision_id
        WHERE e.entry_id = ?`,
    ).get(written.results[0].entry_id).citations_json);
    assert.ok(citation, "citation missing");
    assert.ok(citation.source_version_id, "a captured citation must name a source version");

    // Clicking the citation: what the drawer opens on.
    const source = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [{ source_version_id: citation.source_version_id, view: "source" }],
    }, cookie), "knowledge_read");
    const sourceItem = source.items[0];
    assert.equal(sourceItem.view, "source");
    assert.equal(sourceItem.error, undefined, `a captured source must be readable: ${JSON.stringify(sourceItem.error)}`);
    // The source view is flat, and that is what the drawer reads directly.
    assert.equal(sourceItem.source_version_id, citation.source_version_id);
    assert.equal(sourceItem.verification, "captured");
    assert.equal(sourceItem.source_kind, "email");
    assert.match(sourceItem.text, /批准规则原文/);
    assert.equal(sourceItem.truncated, false);
    assert.equal(sourceItem.next_cursor, null);
    assert.deepEqual(sourceItem.warnings, []);

    // A source version that is not there. The whole command still succeeds --
    // one unavailable item must not cost the caller the others it asked for --
    // but this item says so rather than returning an empty panel that reads
    // like a source with no content.
    const mixed = assertSuccess(await post(app, "/api/knowledge/read", {
      scope_id: SCOPE,
      items: [
        { source_version_id: "sv_does_not_exist", view: "source" },
        { source_version_id: citation.source_version_id, view: "source" },
      ],
    }, cookie), "knowledge_read");
    assert.equal(mixed.items.length, 2, "one bad locator must not cancel the whole read");
    assert.equal(mixed.items[0].error?.code, "OBJECT_NOT_AVAILABLE");
    // The code is the drawer branches on, and it deliberately says "not
    // available" rather than "denied" -- a source that is gone must not be
    // distinguishable from one the caller was never allowed to see.
    assert.equal(mixed.items[0].error?.message, "Knowledge object is not available");
    assert.equal(mixed.items[1].error, undefined, "the readable source survives alongside the missing one");
  });
});
