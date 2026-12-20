/**
 * T13 - the four knowledge routes, and what they are allowed to say.
 *
 * A route is the only place where a refusal and a result have to look like the
 * same kind of thing. Everything below is about that: the four tools the
 * manifest declares answer on their declared paths, every answer they produce
 * -- success or refusal -- satisfies the published schema, and the identifiers
 * a refusal carries are the ones the caller was already allowed to see.
 *
 * The last of those is the one worth stating. A 403 or a 404 that carries an
 * `entry_id` is an existence oracle: it turns "you may not read this" into "this
 * exists", which is the same leak with a different status code. `errors.js`
 * already refuses to hand identifiers to an unauthorized caller; these tests
 * pin that the route actually asks the question rather than forwarding whatever
 * the service happened to attach.
 *
 * Most of this runs against real services on a real schema. The few catalogue
 * entries a well-behaved request never produces -- a version conflict inside a
 * batch is reported in the receipt, not thrown -- are reached with a service
 * that raises them directly, because what is under test there is the
 * translation and nothing else.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import Fastify from "fastify";

import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { validateKnowledgeOutput } from "../../src/knowledge/contracts.js";
import { createCursorService } from "../../src/knowledge/cursor.js";
import { KnowledgeError } from "../../src/knowledge/errors.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createResourceService } from "../../src/knowledge/resources.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createKnowledgeWriter } from "../../src/knowledge/source-capture.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { knowledgeRoutes } from "../../src/webui/routes/knowledge.js";
import { createLocalSessionService } from "../../src/workspace/local-session.js";
import { createObjectStore } from "../../src/workspace/object-store.js";

const HOST = "127.0.0.1:12345";
const SCOPE = "personal";
const SECRET = "t13-cursor-secret";
const AT = "2026-10-04T00:00:00.000Z";

// `error.schema.json` closes `details` to exactly these.
const SAFE_DETAIL_KEYS = ["current_revision_id", "entry_id", "operation_id", "retry_after_ms"];
const NEXT_ACTIONS = JSON.parse(
 readFileSync(resolve(import.meta.dirname, "../../schemas/knowledge-v2/error.schema.json"), "utf8"),
).properties.next_action.enum;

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
const nextRequestId = () => `req_t13${String(++requestCounter).padStart(8, "0")}`;

async function fixture(t, overrides = {}) {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  const clock = () => new Date(AT);
  const cursors = createCursorService({ db, secret: SECRET, clock });
  const sessionService = createLocalSessionService({ allowedHosts: [HOST], randomBytes });
  const services = {
    sessionService,
    searchService: createSearchService({ db, cursors, index: createTermService({ db }), clock }),
    readService: createReadService({ db, cursors, clock }),
    writeService: createWriteService({ db, randomBytes, clock }),
    operationService: createOperationService({ db, clock }),
    ...overrides.services,
  };
  // Lets a case swap in a different `writeService` or seed rows before the
  // routes close over them. Everything else about the fixture is unchanged, so
  // a case that does not need this cannot accidentally depend on it.
  if (overrides.seed) overrides.seed({ db, services, clock });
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

function headers(cookie, extra = {}) {
  return {
    host: HOST,
    cookie,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    origin: `http://${HOST}`,
    ...extra,
  };
}

const post = (app, url, payload, cookie, extra) => app.inject({
  method: "POST", url, headers: headers(cookie, extra), payload,
});

const get = (app, url, cookie, extra) => app.inject({
  method: "GET", url, headers: headers(cookie, extra),
});

function createEntry(writeService, overrides = {}) {
  const item = writeService.execute({
    principal: {
      principal_id: "seeder",
      kind: "agent",
      scopes: [SCOPE],
      capabilities: ["knowledge_read", "knowledge_write"],
      clearance: "restricted",
    },
    commands: [{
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
    }],
  }).results[0];
  assert.equal(item.outcome, "created", item.error?.message);
  return item;
}

/**
 * Every refusal has to be the shape the manifest promises, whichever layer
 * produced it. A caller that can parse one error can then parse all of them.
 */
function assertToolError(response, tool, { status, code }) {
  assert.equal(response.statusCode, status, `${code}: unexpected status`);
  assert.equal(response.headers["cache-control"], "no-store");
  const body = response.json();
  assert.ok(validateKnowledgeOutput(tool, body).valid, `${code}: envelope fails tool-error schema`);
  assert.equal(body.schema_version, 2);
  assert.equal(body.error.code, code, `expected ${code}, got ${body.error.code}`);
  assert.equal(typeof body.error.message, "string");
  assert.equal(typeof body.error.retryable, "boolean");
  assert.ok(NEXT_ACTIONS.includes(body.error.next_action), `unexpected next_action ${body.error.next_action}`);
  for (const key of Object.keys(body.error.details)) {
    assert.ok(SAFE_DETAIL_KEYS.includes(key), `details leaked ${key}`);
  }
  return body;
}

function assertSuccess(response, tool, status = 200) {
  assert.equal(response.statusCode, status);
  const result = validateKnowledgeOutput(tool, response.json());
  assert.ok(result.valid, `response fails ${tool} contract: ${JSON.stringify(result.errors)}`);
  return response.json();
}

describe("T13 knowledge routes", () => {
  it("serves exactly the four tools the manifest declares", async (t) => {
    const { app, cookie, writeService } = await fixture(t);
    const entry = createEntry(writeService);

    const search = assertSuccess(await post(app, "/api/knowledge/search",
      { scope_id: SCOPE, query: "部署", purpose: "recall" }, cookie), "knowledge_search");
    assert.equal(search.items.length, 1);
    assert.equal(search.items[0].entry_id, entry.entry_id);

    const read = assertSuccess(await post(app, "/api/knowledge/read",
      { scope_id: SCOPE, items: [{ entry_id: entry.entry_id, view: "document" }] }, cookie), "knowledge_read");
    assert.equal(read.items.length, 1);

    const written = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "回退窗口",
        claim: "回退只在非工作日进行",
        document: documentOf("回退流程说明"),
        citations: [],
        kind: "rule",
        sensitivity: "normal",
        capture_context: { mode: "explicit_agent" },
      }],
    }, cookie), "knowledge_write");
    assert.equal(written.results[0].outcome, "created");

    assertToolError(await get(app, "/api/operations/op_does_not_exist", cookie),
      "knowledge_operation", { status: 404, code: "OBJECT_NOT_AVAILABLE" });
  });

  it("carries a cited email into managed storage over HTTP", async (t) => {
    // T06 proves the capture at the domain boundary. What only a route can
    // prove is that the capability survives the trip: the route is handed the
    // writer rather than the bare write service, and a citation naming a real
    // mailbox row comes back captured instead of as a reference the caller is
    // left to resolve some other way.
    const NAMESPACE = "acct-t13";
    const API_MID = "mid-t13-capture@example.test";
    const root = mkdtempSync(join(tmpdir(), "zymail-t13-capture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const { app, db, cookie } = await fixture(t, {
      seed({ db: database, services, clock }) {
        const objects = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
        const resources = createResourceService({ db: database, objects, root: join(root, "files") });
        database.prepare(
          `INSERT INTO emails
             (id, api_mid, subject, from_addr, to_addr, cc_addr, date, text_body,
              html_body, to_list, cc_list, direction, local_read_override)
           VALUES (1, ?, ?, ?, ?, '', ?, ?, NULL, '[]', '[]', 'inbound', 0)`,
        ).run(API_MID, "Capture subject", "sender@example.test", "me@example.test",
          "2026-10-04T09:00:00+08:00", "The body a human approved.");
        services.writeService = createKnowledgeWriter({
          db: database,
          resources,
          writeService: createWriteService({ db: database, randomBytes, clock }),
          accountNamespace: NAMESPACE,
        });
      },
    });

    const written = assertSuccess(await post(app, "/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "捕获窗口",
        claim: "引用邮件时来源必须落到托管存储",
        document: {
          schema_version: 1,
          blocks: [{ id: "bk_1", kind: "paragraph", text: "捕获流程说明", citation_ids: ["ct_1"] }],
        },
        citations: [{
          id: "ct_1",
          excerpt: "批准规则原文",
          source_ref: { source_kind: "email", locator: { account_key: NAMESPACE, api_mid: API_MID } },
        }],
        kind: "rule",
        sensitivity: "normal",
        capture_context: { mode: "explicit_agent" },
      }],
    }, cookie), "knowledge_write");

    assert.equal(written.results[0].outcome, "created", JSON.stringify(written.results[0].error));

    const [citation] = JSON.parse(db.prepare(
      `SELECT r.citations_json FROM knowledge_entries AS e
         JOIN knowledge_revisions AS r ON r.revision_id = e.current_revision_id
        WHERE e.entry_id = ?`,
    ).get(written.results[0].entry_id).citations_json);
    const stored = db.prepare(
      "SELECT verification, resource_id, captured_at FROM knowledge_sources WHERE source_version_id = ?",
    ).get(citation.source_version_id);

    assert.equal(stored.verification, "captured");
    assert.ok(stored.resource_id, "a captured version must name the resource holding the bytes");
    assert.ok(stored.captured_at, "a captured version must carry a real capture time");
  });

  it("takes the caller's identity from the session and nothing else", async (t) => {
    const { app, cookie } = await fixture(t);

    assertToolError(await post(app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, null),
      "knowledge_search", { status: 401, code: "LOCAL_SESSION_REQUIRED" });

    // A body that names its own scope gets no wider than the one scope this
    // installation declares it owns.
    const scoped = assertSuccess(await post(app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, cookie),
      "knowledge_search");
    assert.equal(scoped.items.length, 0);

    // The raw session cookie never reaches the domain layer, and a request
    // without the WebUI marker is refused before identity is even considered.
    assertToolError(await post(app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, cookie,
      { "x-zymail-ui": "0" }), "knowledge_search", { status: 403, code: "SAME_ORIGIN_REQUIRED" });
    assertToolError(await app.inject({
      method: "POST",
      url: "/api/knowledge/search",
      headers: { host: HOST, "content-type": "application/json", "x-zymail-ui": "1" },
      payload: { scope_id: SCOPE, purpose: "recall" },
    }), "knowledge_search", { status: 401, code: "LOCAL_SESSION_REQUIRED" });
  });

  it("answers a foreign host with a refusal, not with data", async (t) => {
    const { app, cookie } = await fixture(t);
    const response = await app.inject({
      method: "POST",
      url: "/api/knowledge/search",
      headers: { host: "evil.example.com", cookie, "content-type": "application/json", "x-zymail-ui": "1" },
      payload: { scope_id: SCOPE, purpose: "recall" },
    });
    assertToolError(response, "knowledge_search", { status: 403, code: "INVALID_HOST" });
  });

  it("holds the published error codes to their published statuses", async (t) => {
    const raise = (code, details = {}) => ({
      search: () => { throw new KnowledgeError(code, { details }); },
    });
    const cases = [
      ["INVALID_ARGUMENT", 422],
      ["CAPABILITY_DENIED", 403],
      ["REVISION_CONFLICT", 409],
      ["IDEMPOTENCY_CONFLICT", 409],
      ["SOURCE_FINGERPRINT_MISMATCH", 409],
      ["SENSITIVITY_DOWNGRADE_FORBIDDEN", 422],
      ["DAILY_CAPTURE_LIMIT", 422],
      ["CURSOR_STALE", 409],
      ["UNKNOWN_EXTERNAL_EFFECT", 409],
      ["MIGRATION_REQUIRED", 409],
      ["INDEX_UNAVAILABLE", 503],
      ["OPERATION_FENCED", 409],
    ];
    for (const [code, status] of cases) {
      const { app, cookie } = await fixture(t, { services: { searchService: raise(code) } });
      assertToolError(await post(app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, cookie),
        "knowledge_search", { status, code });
    }
  });

  it("returns identifiers only to a caller that could already see the object", async (t) => {
    const ids = { entry_id: "kn_alpha", current_revision_id: "rev_alpha" };

    const denied = await fixture(t, {
      services: { searchService: { search: () => { throw new KnowledgeError("CAPABILITY_DENIED", { details: ids }); } } },
    });
    assert.deepEqual(
      assertToolError(await post(denied.app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, denied.cookie),
        "knowledge_search", { status: 403, code: "CAPABILITY_DENIED" }).error.details,
      {},
      "a 403 must not confirm the object exists",
    );

    const missing = await fixture(t, {
      services: { searchService: { search: () => { throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: ids }); } } },
    });
    assert.deepEqual(
      assertToolError(await post(missing.app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, missing.cookie),
        "knowledge_search", { status: 404, code: "OBJECT_NOT_AVAILABLE" }).error.details,
      {},
      "a 404 must not confirm the object exists",
    );

    // A conflict is a refusal about doing something to an object the caller
    // reached, so the identifiers are what make `read_current_and_rebase`
    // actionable.
    const conflict = await fixture(t, {
      services: { searchService: { search: () => { throw new KnowledgeError("REVISION_CONFLICT", { details: ids }); } } },
    });
    const body = assertToolError(await post(conflict.app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, conflict.cookie),
      "knowledge_search", { status: 409, code: "REVISION_CONFLICT" });
    assert.equal(body.error.next_action, "read_current_and_rebase");
    assert.deepEqual(body.error.details, ids);
  });

  it("never echoes an identifier the schema does not publish", async (t) => {
    // `lifecycle.js` attaches `source_version_id` to a source failure. It is
    // not in `error.schema.json`, which closes `details`, so a route that
    // forwards details verbatim answers with a body no client can parse.
    const { app, cookie } = await fixture(t, {
      services: {
        searchService: {
          search: () => {
            throw new KnowledgeError("SOURCE_NOT_AVAILABLE", {
              details: { entry_id: "kn_alpha", source_version_id: "sv_secret" },
            });
          },
        },
      },
    });
    const body = assertToolError(await post(app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, cookie),
      "knowledge_search", { status: 422, code: "SOURCE_NOT_AVAILABLE" });
    assert.deepEqual(body.error.details, { entry_id: "kn_alpha" });
  });

  it("takes the status from the catalogue rather than from the failure", async (t) => {
    const { app, cookie } = await fixture(t, {
      services: {
        searchService: {
          search: () => Object.assign(new Error("boom"), { status: 204, statusCode: 200, knowledgeCode: "INDEX_UNAVAILABLE" }),
        },
      },
    });
    assertToolError(await post(app, "/api/knowledge/search", { scope_id: SCOPE, purpose: "recall" }, cookie),
      "knowledge_search", { status: 500, code: "COMMAND_FAILED" });
  });

  it("refuses an oversized or unreadable body instead of truncating it", async (t) => {
    const { app, cookie } = await fixture(t);

    const huge = { scope_id: SCOPE, query: "x".repeat(1024 * 1024 + 64) };
    assertToolError(await post(app, "/api/knowledge/search", huge, cookie),
      "knowledge_search", { status: 413, code: "PAYLOAD_TOO_LARGE" });

    const malformed = await app.inject({
      method: "POST",
      url: "/api/knowledge/search",
      headers: headers(cookie),
      payload: "{ not json",
    });
    assertToolError(malformed, "knowledge_search", { status: 422, code: "INVALID_ARGUMENT" });

    assertToolError(await post(app, "/api/knowledge/write", { commands: [] }, cookie),
      "knowledge_write", { status: 422, code: "INVALID_ARGUMENT" });
    assertToolError(await post(app, "/api/knowledge/write", { commands: [] }, cookie,
      { "content-type": "text/plain" }), "knowledge_write", { status: 403, code: "SAME_ORIGIN_REQUIRED" });
  });

  it("keeps knowledge decisions out of the transport", async (t) => {
    const { app, cookie } = await fixture(t);
    // A scope this installation does not own is refused the same way a missing
    // one is: distinguishing them would confirm the existence of a namespace
    // the caller was never shown.
    assertToolError(await post(app, "/api/knowledge/search", { scope_id: "other", purpose: "recall" }, cookie),
      "knowledge_search", { status: 404, code: "OBJECT_NOT_AVAILABLE" });

    // Comments are stripped first: the file explains which layer owns these
    // decisions, and naming that in prose is not doing it.
    const source = readFileSync(resolve(import.meta.dirname, "../../src/adapters/sidecar/routes/knowledge.js"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    assert.doesNotMatch(source, /\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bJOIN\b/i,
      "the route must not contain knowledge SQL");
    assert.doesNotMatch(source, /\bdb\b\s*\.\s*(prepare|exec|run|all|get)\b/,
      "the route must not touch a database handle");
    assert.doesNotMatch(source, /sensitivity|clearance|allowed_actions|capture_mode/,
      "authorisation rules belong to the policy layer, not the transport");
  });
});
