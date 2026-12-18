/**
 * T29 - one fixture, two entries, and the journeys that go wrong.
 *
 * T13/T14/T15 each prove an entry answers. This asks the question that only
 * exists because there is more than one: does the *same* request produce the
 * same answer, the same refusal and the same rows, whichever door it came
 * through? A divergence here is not a formatting difference -- an agent picks
 * one entry and stays there, so the entry it picked is the product as far as it
 * can tell.
 *
 * The second half is the journeys. Answering from knowledge is two domain
 * calls (search, then one bounded read) and one call when the caller already
 * holds an `entry_id`; those budgets are measured by the fixed trajectories in
 * `scripts/knowledge-v2/agent-eval.js`, which this file drives rather than
 * re-implements. What matters more is the recovery: an incomplete recall is
 * not "not in the library", a stale `expected_revision_id` is not permission
 * to write anyway, and an operation whose external effect is unknown is not an
 * invitation to try again.
 *
 * The last suite injects the failures the plans call out -- a write that dies
 * while the index is being built, and a database from the previous epoch --
 * and checks both halves of the outcome: what the data is, and what did not
 * happen.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";

import Fastify from "fastify";

import {
  SCOPE,
  makeAgent,
  runTrajectories,
  seedEvalHome,
} from "../../scripts/knowledge-v2/agent-eval.js";
import { ambientSigner, withMaintenanceGrant } from "../helpers/maintenance-grant.js";
import { withoutSqliteExperimentalWarning } from "../../scripts/test-diagnostics.js";
import { createDatabase } from "../../src/db/driver.js";
import { initLegacySchema } from "../../src/db/index.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";
import { validateKnowledgeOutput } from "../../src/knowledge/contracts.js";
import { createCursorService } from "../../src/knowledge/cursor.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createPrincipal } from "../../src/knowledge/policy.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { knowledgeRoutes } from "../../src/webui/routes/knowledge.js";
import { createLocalSessionService } from "../../src/workspace/local-session.js";

const ROOT = join(import.meta.dirname, "../..");
const CLI = join(ROOT, "bin", "zy-mail.js");
const HOST = "127.0.0.1:12347";
const SECRET = "t29-cursor-secret";
const AT = "2026-10-04T00:00:00.000Z";

let requestCounter = 0;
const nextRequestId = () => `req_t29${String(++requestCounter).padStart(8, "0")}`;
let trajectoryBuilds = 0;
const trajectoryState = { home: null, promise: null };

function loadTrajectoryRows() {
  if (!trajectoryState.promise) {
    trajectoryState.home = mkdtempSync(join(tmpdir(), "zymail-t29-journeys-"));
    trajectoryBuilds += 1;
    trajectoryState.promise = runTrajectories({ home: trajectoryState.home })
      .then(({ rows }) => new Map(rows.map((row) => [row.id, row])));
  }
  return trajectoryState.promise;
}

after(async () => {
  if (trajectoryState.promise) {
    try { await trajectoryState.promise; } catch { /* the owning suite reports the failure */ }
  }
  if (trajectoryState.home) rmSync(trajectoryState.home, { recursive: true, force: true });
});

/* ------------------------------------------------------------- fixtures */

/**
 * A home on disk, because the CLI is a process: an in-memory database would
 * prove the two in-process entries agree with each other and say nothing about
 * the third.
 */
function evalHome(t, { bulk = 3 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-t29-home-"));
  const seeded = seedEvalHome({ home, bulk });
  t.after(() => {
    seeded.db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, ...seeded };
}

async function httpEntry(t, db) {
  const clock = () => new Date(AT);
  const cursors = createCursorService({ db, secret: SECRET, clock });
  const sessionService = createLocalSessionService({ allowedHosts: [HOST], randomBytes });
  const app = Fastify({ logger: false });
  await app.register(knowledgeRoutes, {
    sessionService,
    searchService: createSearchService({ db, cursors, index: createTermService({ db }), clock }),
    readService: createReadService({ db, cursors, clock }),
    writeService: createWriteService({ db, randomBytes, clock }),
    operationService: createOperationService({ db, clock }),
  });
  await app.ready();
  t.after(() => app.close());
  const nonce = sessionService.issueBootstrapNonce(HOST);
  const { cookie } = sessionService.bootstrap({
    host: HOST,
    origin: `http://${HOST}`,
    fetchSite: "same-origin",
    contentType: "application/json",
    nonce,
    clientKind: "local",
  });
  const headers = {
    host: HOST,
    cookie,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    origin: `http://${HOST}`,
  };
  return {
    post: (url, payload) => app.inject({ method: "POST", url, headers, payload }),
    get: (url) => app.inject({ method: "GET", url, headers }),
  };
}

/**
 * The same payload with a human-issued grant on every command.
 *
 * The signer differs by entry on purpose: the CLI runs against the fixture home
 * and verifies with that home's key, while `createMcpRuntime` resolves its key
 * from the process environment even when the database is injected. A grant
 * signed with the wrong key is rejected as INVALID_ARGUMENT rather than as a
 * capability error, which is the trap this helper keeps visible.
 */
const grantedPayload = (home, payload, principalId = "local_cli", signer = null) => ({
  ...payload,
  commands: payload.commands.map((command) => withMaintenanceGrant({ home, command, principalId, signer })),
});

function cli(home, args) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
  });
  return { ...result, stderr: withoutSqliteExperimentalWarning(result.stderr) };
}

function cliInput(home, subcommand, payload, name) {
  const path = join(home, name);
  writeFileSync(path, JSON.stringify(payload));
  const result = cli(home, ["knowledge", subcommand, "--input", path]);
  return { result, envelope: JSON.parse(result.stdout) };
}

/** The receipt inside a write answer, whichever entry produced it. */
const receiptOf = (payload) => payload?.results?.[0] ?? null;

function staleRevise(fixture) {
  return {
    commands: [{
      request_id: nextRequestId(),
      scope_id: SCOPE,
      action: "revise",
      entry_id: fixture.conflicted_entry_id,
      expected_revision_id: fixture.stale_revision_id,
      patch: { claim: "用陈旧版本写下的结论" },
    }],
  };
}

const counts = (db) => ({
  entries: Number(db.prepare("SELECT COUNT(*) AS n FROM knowledge_entries").get().n),
  revisions: Number(db.prepare("SELECT COUNT(*) AS n FROM knowledge_revisions").get().n),
  terms: Number(db.prepare("SELECT COUNT(*) AS n FROM knowledge_terms").get().n),
  operations: Number(db.prepare("SELECT COUNT(*) AS n FROM workspace_operations").get().n),
});

/* ------------------------------------------------------------------ S73 */

describe("T29 S73 one fixture, two entries", () => {
  it("answers the same recall, read and receipt through HTTP and the CLI", async (t) => {
    const { home, db, fixture } = evalHome(t);
    const http = await httpEntry(t, db);

    const searchQuery = { scope_id: SCOPE, purpose: "recall", query: "回退窗口", limit: 10 };
    const viaHttp = (await http.post("/api/knowledge/search", searchQuery)).json();
    const viaCli = cliInput(home, "search", searchQuery, "search.json").envelope.data;
    assert.equal(viaHttp.items[0].entry_id, fixture.cited_entry_id, "the fixture must be recalled");
    assert.deepEqual(viaCli, viaHttp, "the CLI and HTTP disagree about the same recall");

    // Reading the same entry: the evidence has to come back identically, which
    // is the whole point of a citation.
    const readQuery = { scope_id: SCOPE, items: [{ entry_id: fixture.cited_entry_id, view: "document" }] };
    const readHttp = (await http.post("/api/knowledge/read", readQuery)).json();
    const readCli = cliInput(home, "read", readQuery, "read.json").envelope.data;
    assert.equal(readHttp.items[0].citations.length, 1, "the fixture must carry its citation");
    assert.deepEqual(readCli, readHttp, "the CLI and HTTP disagree about the same document");

    // A receipt is read from one ledger, so both entries must return the same
    // thing for the same operation id.
    const written = (await http.post("/api/knowledge/write", {
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "create",
        title: "两入口一致的结论",
        claim: "同一次写入在两个入口上返回同一份回执",
        document: { schema_version: 1, blocks: [{ id: "bk_1", kind: "paragraph", text: "正文", citation_ids: [] }] },
        citations: [],
        kind: "fact",
        sensitivity: "normal",
        capture_context: { mode: "human" },
      }],
    })).json();
    const operationId = receiptOf(written).operation_id;
    const opHttp = (await http.get(`/api/operations/${operationId}`)).json();
    const opCli = cli(home, ["knowledge", "operation", "--id", operationId]);
    assert.equal(opCli.stderr, "", `unexpected stderr: ${opCli.stderr}`);
    const opViaCli = JSON.parse(opCli.stdout).data;
    assert.deepEqual(opViaCli, opHttp, "the CLI and HTTP disagree about the same receipt");
    for (const [name, payload] of [["http", opHttp], ["cli", opViaCli]]) {
      assert.deepEqual(validateKnowledgeOutput("knowledge_operation", payload).errors, [], `${name} receipt fails its schema`);
    }
  });

  it("refuses the same stale write, with the same code and next action", async (t) => {
    const { home, db, fixture } = evalHome(t);
    const http = await httpEntry(t, db);
    const before_ = counts(db);

    const writeHttp = (await http.post("/api/knowledge/write", staleRevise(fixture))).json();
    const cliRun = cliInput(home, "write", grantedPayload(home, staleRevise(fixture)), "conflict.json");

    const receipts = [
      ["http", writeHttp],
      ["cli", cliRun.envelope.data],
    ];
    for (const [name, payload] of receipts) {
      assert.deepEqual(validateKnowledgeOutput("knowledge_write", payload).errors, [], `${name} receipt fails its schema`);
      const receipt = receiptOf(payload);
      assert.equal(receipt.outcome, "failed", `${name} accepted a stale revision`);
      assert.equal(receipt.error.code, "REVISION_CONFLICT", `${name} reported another code`);
      assert.equal(receipt.error.retryable, false, `${name} called a version conflict retryable`);
      assert.equal(receipt.error.next_action, "read_current_and_rebase", `${name} named the wrong next action`);
    }

    // Envelope-level: a total failure must not be announced as ready.
    assert.equal(cliRun.envelope.code, "KNOWLEDGE_WRITE_FAILED");
    assert.equal(cliRun.result.status, 2, "the CLI exit code must agree with its envelope");

    // And the refused writes changed no knowledge: an attempt is recorded, a
    // revision is not.
    const after_ = counts(db);
    assert.equal(after_.entries, before_.entries);
    assert.equal(after_.revisions, before_.revisions);
    assert.equal(after_.terms, before_.terms);
    assert.equal(after_.operations - before_.operations, 2, "each refused attempt is still an audited attempt");
  });

  it("ends with one entry whichever entry wrote it first", async (t) => {
    const { home, db } = evalHome(t);
    const http = await httpEntry(t, db);
    const command = () => ({
      request_id: nextRequestId(),
      scope_id: SCOPE,
      action: "create",
      title: "两入口汇合的结论",
      claim: "同一条结论只能占一行",
      document: { schema_version: 1, blocks: [{ id: "bk_1", kind: "paragraph", text: "同一条正文", citation_ids: [] }] },
      citations: [],
      kind: "fact",
      sensitivity: "normal",
      capture_context: { mode: "human" },
    });

    const first = receiptOf((await http.post("/api/knowledge/write", { commands: [command()] })).json());
    const second = receiptOf(cliInput(home, "write",
      grantedPayload(home, { commands: [command()] }), "dedup.json").envelope.data);
    assert.equal(first.outcome, "created", JSON.stringify(first.error ?? {}));
    assert.equal(second.outcome, "no_change");
    const ids = new Set([first.entry_id, second.entry_id]);
    assert.equal(ids.size, 1, "one conclusion reached the store as more than one entry");
    assert.equal(
      Number(db.prepare(
        `SELECT COUNT(DISTINCT e.entry_id) AS n
           FROM knowledge_entries AS e
           JOIN knowledge_revisions AS r ON r.entry_id = e.entry_id
          WHERE r.title = ? AND e.status = 'active'`,
      ).get("两入口汇合的结论").n),
      1,
      "the same conclusion occupies more than one row",
    );
  });
});

/* ------------------------------------------------------------ S74 / S75 */

describe("T29 S74/S75 the journeys stay inside their call budget", () => {
  const state = { rows: null };

  before(async () => {
    // Seeding 2,100 entries is the expensive part; both journey suites read
    // the same immutable result and clean its home once at file teardown.
    state.rows = await loadTrajectoryRows();
  });

  const row = (id) => {
    const found = state.rows.get(id);
    assert.ok(found, `${id} did not run`);
    return found;
  };

  it("answers a question in two calls and reads a known entry in one", () => {
    const answer = row("Answer a question from knowledge");
    assert.equal(answer.domain_calls, 2, `the recall journey spent ${answer.domain_calls} calls`);
    assert.equal(answer.within_budget, true);
    assert.equal(row("Read an entry the caller already identified").domain_calls, 1);
  });

  it("returns summaries first and evidence second, never the whole library", async (t) => {
    const { home, db, fixture } = evalHome(t);
    const agent = makeAgent({ home });
    t.after(() => agent.cleanup());

    const search = agent.search({ scope_id: SCOPE, purpose: "recall", query: "回退窗口", limit: 10 });
    const page = search.envelope.data;
    const item = page.items.find((candidate) => candidate.entry_id === fixture.cited_entry_id);
    assert.ok(item, `the fixture entry is not in the page: ${JSON.stringify(page.items.map((i) => i.title))}`);
    assert.equal(item.entry_id, fixture.cited_entry_id);
    assert.equal(item.source_count, 1, "the summary must say the answer has evidence");
    assert.equal(item.document, undefined, "a summary must not carry a document");
    // This sentence exists only in the entry's body, never in its title, claim
    // or any summary field. A search that shipped it would be putting every
    // entry it scanned into the model's context.
    const bodyOnly = "这句只在正文里";
    assert.equal(
      search.stdout.includes(bodyOnly),
      false,
      "the recall answer carried document text",
    );

    const read = agent.read({
      scope_id: SCOPE,
      items: [{ entry_id: fixture.cited_entry_id, view: "document" }],
      max_chars: 2000,
    });
    const document = read.envelope.data.items[0];
    assert.equal(document.view, "document");
    assert.equal(document.summary.revision_id, fixture.cited_revision_id, "the read must name the exact revision");
    assert.equal(document.citations.length, 1, "the read must return the evidence");
    assert.ok(document.document.blocks[0].text.includes(bodyOnly), "the read must return the body the search withheld");
    assert.ok(document.document.blocks[0].text.length <= 2000, "the read ignored its character budget");

    const { n } = db.prepare("SELECT COUNT(*) AS n FROM knowledge_entries WHERE status = 'active'").get();
    assert.ok(n >= 1);
  });
});

/* ------------------------------------------------------------------ S76 */

describe("T29 S76 recovery, and the retries that must not happen", () => {
  const state = { rows: null };

  before(async () => {
    state.rows = await loadTrajectoryRows();
  });

  it("refines an incomplete recall instead of answering from it", () => {
    assert.equal(trajectoryBuilds, 1, "the two journey suites rebuilt the 2100-entry fixture");
    const refined = state.rows.get("Refine an incomplete recall instead of answering from it");
    assert.ok(refined?.ok, refined?.detail);
    assert.equal(refined.within_budget, true, refined.detail);
  });

  it("rebases after a conflict and refuses to write the stale version twice", async (t) => {
    const { home, db, fixture } = evalHome(t);
    const harness = state.rows.get("Rebase after a revision conflict");
    assert.ok(harness?.ok, harness?.detail);

    // The harness ran its own home; do the same trajectory's last step here so
    // the blind-retry rule is asserted against a store this test can inspect.
    const agent = makeAgent({ home });
    t.after(() => agent.cleanup());
    const stale = staleRevise(fixture);
    const staleRequestId = stale.commands[0].request_id;
    const granted = (payload) => ({
      ...payload,
      commands: payload.commands.map((command) => withMaintenanceGrant({ home, command })),
    });
    const first = agent.write(granted(stale)).envelope.data.results[0];
    assert.equal(first.error.code, "REVISION_CONFLICT");

    const current = agent.read({
      scope_id: SCOPE,
      items: [{ entry_id: fixture.conflicted_entry_id, view: "document" }],
    }).envelope.data.items[0];
    assert.equal(current.summary.revision_id, fixture.moved_revision_id);

    // The blind retry: the same request id, the new revision. Idempotency is
    // keyed on the request, so reusing it with different content is a
    // conflict the caller has to see rather than a second write.
    const blind = agent.write(granted({
      commands: [{ ...stale.commands[0], expected_revision_id: current.summary.revision_id }],
    })).envelope.data.results[0];
    assert.equal(staleRequestId, blind.request_id, "the retry must reuse the original key");
    assert.equal(blind.error?.code ?? blind.outcome, "IDEMPOTENCY_CONFLICT", JSON.stringify(blind));

    const replay = agent.write(granted({
      commands: [{
        request_id: nextRequestId(),
        scope_id: SCOPE,
        action: "revise",
        entry_id: fixture.conflicted_entry_id,
        expected_revision_id: current.summary.revision_id,
        patch: { claim: "读到当前版本后重新提交的结论" },
      }],
    })).envelope.data.results[0];
    assert.equal(replay.outcome, "revised", JSON.stringify(replay.error ?? {}));
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) AS n FROM knowledge_entries WHERE entry_id = ?").get(fixture.conflicted_entry_id).n),
      1,
      "recovering from a conflict created a second entry",
    );
    assert.ok(
      Number(db.prepare("SELECT COUNT(*) AS n FROM workspace_operations WHERE error_code = 'REVISION_CONFLICT'").get().n) >= 1,
      "the refused attempt must be recorded as a conflict",
    );
  });

  it("stops on an operation whose external effect is unknown", async (t) => {
    const { home, db } = evalHome(t);
    const operations = createOperationService({ db, clock: () => new Date(AT) });
    const begun = operations.begin({
      scope_id: SCOPE,
      principal_id: "local_cli",
      kind: "delivery",
      action: "send_mail",
      request_key: "t29-unknown-effect",
      request: { kind: "delivery", action: "send_mail", request_key: "t29-unknown-effect" },
    });
    const operationId = begun.operation.operation_id;
    const lease = operations.claimLease(operationId);
    operations.fail(operationId, lease.lease_token, {
      code: "UNKNOWN_EXTERNAL_EFFECT",
      effect_state: "unknown",
    });

    const result = operations.operationResult(operationId);
    assert.equal(result.status, "needs_action");
    assert.equal(result.effect_state, "unknown");
    assert.equal(result.error.next_action, "reconcile_effect");

    // Claiming it again is how an unconfirmed delivery becomes a second
    // delivery, so the ledger refuses to hand out another lease.
    assert.throws(
      () => operations.claimLease(operationId),
      (error) => error.code === "UNKNOWN_EXTERNAL_EFFECT",
      "an unknown external effect was claimed again",
    );

    // And the agent-facing read says the same thing, so a trajectory that
    // reads before acting stops here.
    const seen = cli(home, ["knowledge", "operation", "--id", operationId]);
    const observed = JSON.parse(seen.stdout).data;
    assert.equal(observed.status, "needs_action");
    assert.equal(observed.effect_state, "unknown");
    assert.equal(observed.error.next_action, "reconcile_effect");
    assert.doesNotMatch(seen.stdout, /retry_same_request/, "an unknown effect invited a resend");
  });

  it("stops at a denial instead of retrying into it", () => {
    const denied = state.rows.get("Refuse to write without authority");
    assert.ok(denied?.ok, denied?.detail);
    assert.equal(denied.domain_calls, 1, "a denial was attempted more than once");
  });
});

/* ------------------------------------------------------- fault injection */

describe("T29 a failure inside the write leaves no half knowledge", () => {
  /** A database whose index insert blows up, standing in for a disk error. */
  function failingIndex(db) {
    return new Proxy(db, {
      get(target, property) {
        if (property === "prepare") {
          return (sql) => {
            if (/INSERT\s+INTO\s+knowledge_terms/i.test(sql)) throw new Error("injected index failure");
            return target.prepare(sql);
          };
        }
        const value = target[property];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  it("rolls the entry, the revision and the index back together", (t) => {
    const db = createDatabase(":memory:");
    createSchemaV2(db, { appVersion: "t29" });
    t.after(() => db.close());
    const before_ = counts(db);
    const principal = createPrincipal({
      principal_id: "local_cli",
      kind: "human",
      scopes: [SCOPE],
      capabilities: ["knowledge_read", "knowledge_write"],
      session: { authenticated: true },
    });
    const writes = createWriteService({
      db: failingIndex(db),
      randomBytes,
      clock: () => new Date(AT),
    });
    let threw = null;
    let receipt = null;
    try {
      receipt = writes.execute({
        principal,
        commands: [{
          request_id: nextRequestId(),
          scope_id: SCOPE,
          action: "create",
          title: "索引失败时不得留下半条",
          claim: "索引写入失败必须整体回滚",
          document: { schema_version: 1, blocks: [{ id: "bk_1", kind: "paragraph", text: "正文", citation_ids: [] }] },
          citations: [],
          kind: "fact",
          sensitivity: "normal",
          capture_context: { mode: "human" },
        }],
      }).results[0];
    } catch (error) {
      threw = error;
    }
    assert.ok(threw || receipt?.outcome === "failed", "a broken index must not be reported as a success");
    const after_ = counts(db);
    assert.equal(after_.entries, before_.entries, "a rolled-back write left an entry");
    assert.equal(after_.revisions, before_.revisions, "a rolled-back write left a revision");
    assert.equal(after_.terms, before_.terms, "a rolled-back write left index rows");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM knowledge_revisions WHERE title = ?").get("索引失败时不得留下半条").n,
      0,
    );
    // The attempt itself is recorded: the ledger is what makes the next
    // caller's request_id mean something.
    const settle = db.prepare("SELECT status, effect_state FROM workspace_operations").all();
    for (const row of settle) {
      assert.notEqual(row.status, "succeeded", "a failed write was recorded as succeeded");
    }
  });

  it("refuses a database from the previous epoch without touching it", (t) => {
    const home = mkdtempSync(join(tmpdir(), "zymail-t29-legacy-"));
    const dbPath = join(home, "data", "mail.db");
    mkdirSync(join(home, "data"), { recursive: true });
    const legacy = createDatabase(dbPath);
    initLegacySchema(legacy, { appVersion: "1.17.14" });
    const tablesBefore = legacy
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    legacy.close();
    const before_ = statSync(dbPath).size;
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const search = cli(home, ["knowledge", "search", "--input", (() => {
      const path = join(home, "search.json");
      writeFileSync(path, JSON.stringify({ scope_id: SCOPE, purpose: "recall", query: "任意" }));
      return path;
    })()]);
    assert.equal(search.status, 2, "an epoch-1 database must be refused, not migrated");
    const envelope = JSON.parse(search.stdout);
    assert.equal(envelope.code, "MIGRATION_REQUIRED", search.stdout);
    assert.equal(envelope.next_action.code, "run_migration");

    assert.equal(statSync(dbPath).size, before_, "the refused command rewrote the old database");
    const reopened = createDatabase(dbPath);
    const tablesAfter = reopened
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    reopened.close();
    assert.deepEqual(tablesAfter, tablesBefore, "the refused command created or dropped tables");
    assert.equal(tablesAfter.includes("knowledge_terms"), false, "epoch-2 tables appeared in an old database");
  });
});
