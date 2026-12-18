/**
 * T14 - `zy-mail knowledge`, and the claim that it is the same four tools.
 *
 * The CLI is the easiest place for a product to grow a second opinion. Its
 * services, its schemas and its authorisation all live elsewhere, and the only
 * thing this file can check is whether it actually reaches them. So most of
 * what follows compares the CLI against the path HTTP takes rather than
 * against a fixed expectation: the same input has to produce the same answer,
 * and the only way to know that is to run both.
 *
 * Two things are checked because they are the ways a CLI can quietly become
 * its own product. It must not migrate: asked about a database from another
 * epoch, it reports MIGRATION_REQUIRED and leaves the file alone. And asking it
 * for an operation receipt must be the cheapest possible read -- a receipt is
 * a ledger entry, and looking one up is not a reason to repair anything.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { COMMAND_CATALOG, getCommand } from "../../src/cli/command-catalog.js";
import { schemaForCommand, schemaForSubcommand } from "../../src/cli/command-schemas.js";
import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2, readSchemaState } from "../../src/db/schema-v2.js";
import { initLegacySchema } from "../../src/db/index.js";
import { withMaintenanceGrant } from "../helpers/maintenance-grant.js";
import { createCurrentSchemaV2 } from "../helpers/v2-current.js";
import {
  assertKnowledgeOutput,
  KNOWLEDGE_TOOLS,
  validateKnowledgeOutput,
} from "../../src/knowledge/contracts.js";
import { createOperationService } from "../../src/knowledge/operations.js";
import { createLocalCliPrincipal, createLocalKnowledgePrincipal } from "../../src/knowledge/policy.js";
import { createReadService } from "../../src/knowledge/read.js";
import { createSearchService } from "../../src/knowledge/search.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { createWriteService } from "../../src/knowledge/write.js";
import { generateCommandReference } from "../../scripts/generate-command-reference.js";
import { withoutSqliteExperimentalWarning } from "../../scripts/test-diagnostics.js";

const ROOT = resolve(import.meta.dirname, "../..");
const CLI = resolve(ROOT, "bin/zy-mail.js");
const SCOPE = "personal";
let requestCounter = 0;
const nextRequestId = () => `req_t14${String(++requestCounter).padStart(8, "0")}`;

const documentOf = (text) => ({
  schema_version: 1,
  blocks: [{ id: "bk_1", kind: "paragraph", text, citation_ids: [] }],
});

const granted = (home, text) => withMaintenanceGrant({ home, command: createCommand(text) });

const createCommand = (text) => ({
  request_id: nextRequestId(),
  scope_id: SCOPE,
  action: "create",
  title: "部署窗口",
  claim: "发布只在工作日进行",
  document: documentOf(text),
  citations: [],
  kind: "rule",
  sensitivity: "normal",
  capture_context: { mode: "explicit_agent" },
});

function createHome({ epoch = 2 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-t14-cli-"));
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = createDatabase(join(dataDir, "mail.db"));
  if (epoch === 2) createCurrentSchemaV2(db, { appVersion: "test" });
  else initLegacySchema(db);
  db.close();
  return home;
}

function writeInput(home, value, name = "request.json") {
  const path = join(home, name);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  return path;
}

function run(home, args, { env = {} } = {}) {
  const result = spawnSync(process.execPath, [CLI, "knowledge", ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ...env },
  });
  result.stderr = withoutSqliteExperimentalWarning(result.stderr);
  return result;
}

function receipt(result) {
  assert.equal(result.stderr, "", `unexpected stderr: ${result.stderr}`);
  assert.ok(result.stdout.trim(), "the CLI must emit exactly one JSON receipt");
  return JSON.parse(result.stdout);
}

/** What a database is made of, as opposed to what it contains right now. */
function shapeOf(dbPath) {
  const db = createDatabase(dbPath);
  try {
    return {
      epoch: readSchemaState(db),
      tables: db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      ).all().map((row) => row.name),
    };
  } finally {
    db.close();
  }
}

describe("T14 knowledge CLI", () => {
  it("answers from the same contract HTTP is held to", async (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const written = receipt(run(home, ["write", "--input", writeInput(home, { commands: [granted(home, "发布流程说明")] })]));
    assert.equal(written.status, "ready", written.message);
    // The write envelope's codes are shared with MCP (plan 06 §1). They were
    // not: the CLI called a successful write `KNOWLEDGE_READY` and a totally
    // failed one `KNOWLEDGE_READY` as well, while MCP distinguished
    // KNOWLEDGE_WRITE_READY / _PARTIAL / _FAILED.
    assert.equal(written.code, "KNOWLEDGE_WRITE_READY");
    assert.deepEqual(validateKnowledgeOutput("knowledge_write", written.data).errors, []);

    // The same input through the service graph the HTTP route is handed. The
    // CLI is an adapter; if this drifts, the two entries have become two
    // products and the CLI is the one nobody is comparing.
    const db = createDatabase(join(home, "data", "mail.db"));
    t.after(() => db.close());
    const direct = createWriteService({ db }).execute({
      principal: createLocalKnowledgePrincipal({ session: { authenticated: true } }),
      commands: [granted(home, "发布流程说明")],
    });

    const viaCli = receipt(run(home, ["read", "--input", writeInput(home, {
      scope_id: SCOPE,
      items: [{ entry_id: written.data.results[0].entry_id, view: "document" }],
    }, "read.json")]));
    const viaService = await createReadService({ db }).read({
      principal: createLocalCliPrincipal(),
      scope_id: SCOPE,
      items: [{ entry_id: direct.results[0].entry_id, view: "document" }],
    });
    assert.deepEqual(
      viaCli.data.items[0].document,
      viaService.items[0].document,
      "CLI and the service graph must return the same document",
    );

    const searched = receipt(run(home, ["search", "--input", writeInput(home, {
      scope_id: SCOPE, query: "部署", purpose: "recall",
    }, "search.json")]));
    assert.deepEqual(validateKnowledgeOutput("knowledge_search", searched.data).errors, []);
    assert.equal(searched.data.items.length, 1);

    const directSearch = await createSearchService({ db, index: createTermService({ db }) }).search({
      principal: createLocalCliPrincipal(),
      scope_id: SCOPE,
      query: "部署",
      purpose: "recall",
    });
    assert.deepEqual(
      searched.data.items.map((item) => item.entry_id),
      directSearch.items.map((item) => item.entry_id),
      "CLI and the service graph must recall the same entries",
    );
  });

  it("repeats a request without writing twice, and says so", async (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));

    // Same request_id, deliberately: this is what makes it a replay.
    const command = withMaintenanceGrant({ home, command: { ...createCommand("回退流程说明"), request_id: nextRequestId() } });
    const input = writeInput(home, { commands: [command] }, "replay.json");

    const first = receipt(run(home, ["write", "--input", input]));
    assert.equal(first.status, "ready");
    assert.equal(first.data.results[0].outcome, "created");

    const second = receipt(run(home, ["write", "--input", input]));
    // A replay is not an error and not a second write. The exit code says the
    // command succeeded; the receipt says nothing changed.
    assert.equal(second.status, "ready", second.message);
    assert.equal(second.code, "KNOWLEDGE_WRITE_READY");
    assert.equal(second.data.results[0].outcome, "replayed");
    assert.deepEqual(second.data.results[0].changed_fields, [], "a replay changes nothing");

    const db = createDatabase(join(home, "data", "mail.db"));
    t.after(() => db.close());
    assert.equal(
      Number(db.prepare("SELECT COUNT(*) AS n FROM knowledge_entries").get().n),
      1,
      "a replay must not create a second entry",
    );
  });

  it("uses a chat-confirmed single write, captures its local email, and replays without another entry", async (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, "config.toml"), '[user]\nemail="fixture@example.test"\n');
    const db = createDatabase(join(home, "data", "mail.db"));
    db.prepare("INSERT INTO emails (api_mid,subject,text_body,direction) VALUES (?,?,?,'inbound')")
      .run("fixture-mail", "模板通知", "采购模板从下周开始适用。");
    db.close();
    const command = createCommand("采购模板从下周开始适用。");
    command.document.blocks[0].citation_ids = ["ct_template"];
    command.citations = [{ id:"ct_template", excerpt:"采购模板从下周开始适用。",
      source_ref:{source_kind:"email",locator:{api_mid:"fixture-mail"}} }];
    const input = writeInput(home, { commands: [command] });
    const first = receipt(run(home, ["write-confirmed", "--input", input]));
    assert.equal(first.status, "ready", JSON.stringify(first));
    assert.equal(first.code, "KNOWLEDGE_WRITE_READY");
    assert.equal(first.data.results[0].outcome, "created");
    assert.deepEqual(validateKnowledgeOutput("knowledge_write", first.data).errors, []);
    assert.equal(first.side_effects.local_write, true);
    assert.equal(first.side_effects.remote_write, false);
    // Recover with only the original input, even if the first invocation's stdout is lost.
    const selector = ["operation", "--scope", command.scope_id, "--action", command.action, "--request-id", command.request_id];
    const recovered = receipt(run(home, selector));
    assert.equal(recovered.data.operation_id, first.data.results[0].operation_id);
    assert.equal(recovered.data.status, "succeeded");
    assert.equal(recovered.data.result.outcome, "created");
    assert.equal(recovered.side_effects.local_write, false);
    const otherAction = receipt(run(home, ["operation", "--scope", command.scope_id, "--action", "revise", "--request-id", command.request_id]));
    assert.equal(otherAction.code, "OBJECT_NOT_AVAILABLE");
    const otherScope = receipt(run(home, ["operation", "--scope", "other", "--action", command.action, "--request-id", command.request_id]));
    assert.equal(otherScope.code, "OBJECT_NOT_AVAILABLE");
    const mixed = receipt(run(home, [...selector, "--id", recovered.data.operation_id]));
    assert.ok(["INVALID_ARGUMENT", "INPUT_INVALID"].includes(mixed.code));
    const partial = receipt(run(home, ["operation", "--scope", command.scope_id, "--request-id", command.request_id]));
    assert.ok(["INVALID_ARGUMENT", "INPUT_INVALID"].includes(partial.code));

    const replay = receipt(run(home, ["write-confirmed", "--input", input]));
    assert.equal(replay.data.results[0].outcome, "replayed");
    const check = createDatabase(join(home, "data", "mail.db"));
    t.after(() => check.close());
    assert.equal(Number(check.prepare("SELECT COUNT(*) AS n FROM knowledge_entries").get().n), 1);
    const source = check.prepare("SELECT verification,resource_id FROM knowledge_sources").get();
    assert.equal(source.verification, "captured");
    assert.ok(source.resource_id);
    assert.doesNotMatch(JSON.stringify(check.prepare("SELECT * FROM workspace_operations").all()), /maintenance_grant_ref|agent_chat:local_cli/);
    const operation = receipt(run(home, ["operation", "--id", first.data.results[0].operation_id]));
    assert.equal(operation.status, "ready", JSON.stringify(operation));
  });

  it("reports a live knowledge lease as pending and resumes the same key after it expires", (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const command = createCommand("只有本地事务提交后才算成功");
    command.document.blocks[0].citation_ids = ["ct_recovery"];
    command.citations = [{ id: "ct_recovery", excerpt: command.document.blocks[0].text,
      source_ref: { source_kind: "email", locator: { api_mid: "fixture-recovery" } } }];
    const input = writeInput(home, { commands: [command] });
    writeFileSync(join(home, "config.toml"), '[user]\nemail="fixture@example.test"\n');
    const db = createDatabase(join(home, "data", "mail.db"));
    t.after(() => db.close());
    db.prepare("INSERT INTO emails (api_mid,subject,text_body,direction) VALUES (?,?,?,'inbound')")
      .run("fixture-recovery", "恢复测试", command.document.blocks[0].text);
    const operations = createOperationService({ db });
    const { operation } = operations.begin({
      scope_id: command.scope_id,
      principal_id: createLocalCliPrincipal().principal_id,
      kind: "knowledge_write",
      action: command.action,
      request_key: command.request_id,
      request: command,
    });
    const id = operation.operation_id;
    const lease = operations.claimLease(id, { lease_ttl_ms: 60_000 });
    const args = ["write-confirmed", "--input", input];
    const result = run(home, args);
    const pending = receipt(result);
    assert.equal(result.status, 10, JSON.stringify(pending));
    assert.equal(pending.status, "blocked");
    assert.equal(pending.code, "KNOWLEDGE_WRITE_PENDING");
    assert.equal(pending.retryable, true);
    assert.equal(pending.next_action.code, "retry_same_request");
    const item = pending.data.results[0];
    assert.equal(item.outcome, "pending");
    assert.equal(item.error.code, "IDEMPOTENCY_IN_PROGRESS");
    assert.equal(item.error.details.operation_id, id);
    assert.ok(item.error.details.retry_after_ms > 0);
    assert.deepEqual(pending.next_action.args, { operation_ids: [id], retry_after_ms: item.error.details.retry_after_ms });
    assert.equal(pending.data.side_effects.local_write, false);
    assert.equal(operations.get(id).attempt, lease.attempt);
    const byKey = receipt(run(home, [
      "operation", "--scope", command.scope_id, "--action", command.action, "--request-id", command.request_id,
    ]));
    assert.equal(byKey.data.status, "running");
    assert.equal(byKey.data.operation_id, id);
    assert.ok(byKey.data.retry_after_ms > 0);

    db.prepare("UPDATE workspace_operations SET lease_expires_at = ? WHERE operation_id = ?")
      .run("2000-01-01T00:00:00.000Z", id);
    const finished = run(home, args);
    const stored = receipt(finished);
    assert.equal(finished.status, 0, JSON.stringify(stored));
    assert.equal(stored.data.results[0].operation_id, id);
    assert.equal(stored.data.results[0].outcome, "created");
    assert.equal(stored.data.results[0].citations[0].verification, "captured");
    assert.equal(operations.get(id).status, "succeeded");
    assert.equal(operations.get(id).attempt, 2);
    assert.throws(() => operations.succeed(id, lease.lease_token, { result: {} }), { code: "OPERATION_FENCED" });
    assert.equal(receipt(run(home, args)).data.results[0].outcome, "replayed");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge_entries").get().n, 1);
  });

  it("closes a known no-effect exhausted write and preserves an unknown effect for reconciliation", (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const db = createDatabase(join(home, "data", "mail.db"));
    t.after(() => db.close());
    const operations = createOperationService({ db, maxAttempts: 1 });
    for (const effectState of ["none", "unknown"]) {
      const command = createCommand(`核对 ${effectState}`);
      const { operation } = operations.begin({
        scope_id: command.scope_id,
        principal_id: createLocalCliPrincipal().principal_id,
        kind: "knowledge_write",
        action: command.action,
        request_key: command.request_id,
        request: command,
      });
      const id = operation.operation_id;
      const lease = operations.claimLease(id);
      if (effectState === "unknown") {
        operations.fail(id, lease.lease_token, { code: "UNKNOWN_EXTERNAL_EFFECT", effect_state: "unknown" });
      } else {
        db.prepare("UPDATE workspace_operations SET lease_expires_at=? WHERE operation_id=?")
          .run("2000-01-01T00:00:00.000Z", id);
      }
      const runResult = run(home, ["write-confirmed", "--input", writeInput(home, { commands: [command] })]);
      const result = receipt(runResult);
      const item = result.data.results[0];
      assert.equal(item.operation_id, id);
      if (effectState === "none") {
        assert.equal(runResult.status, 2);
        assert.equal(result.code, "KNOWLEDGE_WRITE_FAILED");
        assert.equal(item.outcome, "failed");
        assert.equal(operations.get(id).status, "failed");
        assert.equal(operations.get(id).lease_token, null);
      } else {
        assert.equal(runResult.status, 10);
        assert.equal(result.code, "KNOWLEDGE_WRITE_NEEDS_ACTION");
        assert.equal(result.retryable, false);
        assert.equal(result.next_action.code, "reconcile_effect");
        assert.equal(item.outcome, "needs_action");
        assert.equal(item.error.code, "UNKNOWN_EXTERNAL_EFFECT");
      }
      assert.equal(operations.get(id).attempt, 1);
      assert.equal(operations.get(id).effect_state, effectState);
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge_entries").get().n, 0);
  });

  it("reports attachment locator errors and uncaptured citations through the CLI", (t) => {
    const home=createHome();t.after(()=>rmSync(home,{recursive:true,force:true}));
    writeFileSync(join(home,"config.toml"),'[user]\nemail="fixture@example.test"\n');
    const db=createDatabase(join(home,"data","mail.db"));
    db.prepare("INSERT INTO emails (api_mid,subject,text_body,direction) VALUES (?,?,?,'inbound')").run("fixture-mail","通知","真实示例正文");db.close();
    const command=createCommand("真实示例正文");
    command.document.blocks[0].citation_ids=["ct_attachment"];
    command.citations=[{id:"ct_attachment",excerpt:"示例正文",source_ref:{source_kind:"attachment",locator:{api_mid:"fixture-mail"}}}];
    const first=receipt(run(home,["write-confirmed","--input",writeInput(home,{commands:[command]})]));
    assert.equal(first.data.results[0].error.code,"SOURCE_LOCATOR_INVALID");
    assert.equal(first.data.results[0].error.next_action,"fix_locator");
    assert.deepEqual(first.data.results[0].error.details.missing_fields,["remote_id"]);
    const sourceFailure = receipt(run(home, ["operation", "--id", first.data.results[0].operation_id]));
    assert.equal(sourceFailure.data.status, "failed");
    assert.equal(sourceFailure.data.effect_state, "none");
    command.request_id=nextRequestId();command.citations[0].source_ref.locator.remote_id="missing-attachment";
    const second=receipt(run(home,["write-confirmed","--input",writeInput(home,{commands:[command]})]));
    assert.equal(second.data.results[0].outcome,"created");
    assert.equal(second.data.results[0].citations[0].verification,"missing");
    assert.ok(second.data.results[0].warnings.some(w=>w.includes("ct_attachment")));
    assert.equal(validateKnowledgeOutput("knowledge_write",second.data).valid,true);
  });

  it("refuses a database from another epoch instead of migrating it", async (t) => {
    const home = createHome({ epoch: 1 });
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dbPath = join(home, "data", "mail.db");
    const before = shapeOf(dbPath);

    const result = receipt(run(home, ["search", "--input", writeInput(home, {
      scope_id: SCOPE, query: "部署", purpose: "recall",
    })]));
    assert.equal(result.status, "failed");
    assert.equal(result.code, "MIGRATION_REQUIRED");
    assert.deepEqual(result.next_action, { code: "run_migration" });
    assert.equal(result.retryable, false);

    // A read must not have repaired anything on its way to refusing. Opening a
    // database does set its journal mode, so this compares what was built
    // rather than the bytes: a refusal that quietly ran either baseline would
    // change the schema, and a V2 baseline would change the epoch.
    assert.deepEqual(shapeOf(dbPath), before, "a refused command must not alter the schema");
  });

  it("does not migrate while looking up an operation receipt", async (t) => {
    const home = createHome({ epoch: 1 });
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const result = receipt(run(home, ["operation", "--id", "op_aaaaaaaaaaaaaaaaaaaaaaaaaa"]));
    assert.equal(result.code, "MIGRATION_REQUIRED");
    assert.equal(result.side_effects.local_write, false);
  });

  it("names a missing operation rather than inventing one", async (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const result = receipt(run(home, ["operation", "--id", "op_aaaaaaaaaaaaaaaaaaaaaaaaaa"]));
    assert.equal(result.status, "failed");
    // There is no receipt to return, and the answer says so rather than
    // handing back an empty one that reads like an operation that did nothing.
    assert.equal(result.code, "OBJECT_NOT_AVAILABLE");
    assert.equal(result.retryable, false);
    assert.deepEqual(result.data, {}, "a missing operation must not produce a fabricated receipt");
  });

  it("refuses an input file that is not a plain, small, valid UTF-8 JSON document", async (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const link = join(home, "link.json");
    const target = writeInput(home, { scope_id: SCOPE, query: "部署" }, "target.json");
    symlinkSync(target, link);
    const symlinked = receipt(run(home, ["search", "--input", link]));
    assert.equal(symlinked.status, "failed");
    assert.equal(symlinked.code, "INVALID_ARGUMENT");

    const binary = join(home, "bad-utf8.json");
    writeFileSync(binary, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
    const invalidUtf8 = receipt(run(home, ["search", "--input", binary]));
    assert.equal(invalidUtf8.status, "failed");
    assert.equal(invalidUtf8.code, "INVALID_ARGUMENT");

    const oversized = join(home, "big.json");
    writeFileSync(oversized, `{"query":"${"x".repeat(1024 * 1024 + 16)}"}`);
    assert.ok(lstatSync(oversized).size > 1024 * 1024);
    const tooLarge = receipt(run(home, ["search", "--input", oversized]));
    assert.equal(tooLarge.status, "failed");
    assert.equal(tooLarge.code, "PAYLOAD_TOO_LARGE");
  });

  it("refuses arguments before it opens the database", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "zymail-t14-cli-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    for (const args of [
      ["find", "--input", "/dev/null"],
      ["create", "--input", "/dev/null"],
      ["revise", "kn_aaaaaaaaaaaaaaaaaaaaaaaaaa", "--input", "/dev/null"],
      ["show", "kn_aaaaaaaaaaaaaaaaaaaaaaaaaa"],
      ["search"],
      ["search", "--input", "-"],
      ["search", "--input", "/dev/null", "--limit", "5"],
      ["operation"],
    ]) {
      const result = receipt(run(home, args));
      assert.equal(result.status, "failed", `expected ${args.join(" ")} to be refused`);
      assert.equal(result.code, "INVALID_ARGUMENT", `expected ${args.join(" ")} to be an argument error`);
    }
    assert.equal(existsSync(join(home, "data", "mail.db")), false, "a refused command must not create a database");
  });

  it("keeps stdout to one JSON receipt and stderr empty", async (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const result = run(home, ["read", "--input", writeInput(home, {
      scope_id: SCOPE, items: [{ entry_id: "kn_aaaaaaaaaaaaaaaaaaaaaaaaaa", view: "document" }],
    })]);
    const parsed = receipt(result);
    // Nothing here is written for a human to read, so a missing entry is
    // reported where it was asked for rather than as a command failure.
    assert.equal(parsed.status, "ready");
    assert.equal(parsed.data.items[0].error.code, "OBJECT_NOT_AVAILABLE");
    assert.equal(result.stderr, "", "diagnostics belong in the receipt, not beside it");
    assert.equal(result.stdout.trimEnd().split("\n").length, 1, "stdout carries exactly one document");
  });

  it("publishes knowledge tools, the chat-confirmed adapter and projection status", () => {
    const knowledge = getCommand("knowledge");
    assert.deepEqual(knowledge.subcommands.map(({ name }) => name), [
      "search --input <request.json>",
      "read --input <request.json>",
      "write --input <request.json>",
      "write-confirmed --input <request.json>",
      "operation --id <operation_id> | --scope <scope_id> --action <action> --request-id <request_id>",
      "projection --entry <entry_id>",
    ]);
    assert.equal(COMMAND_CATALOG.filter(({ name }) => name === "knowledge").length, 1);
    assert.deepEqual(schemaForCommand("knowledge").available, ["search", "read", "write", "write-confirmed", "projection", "operation"]);
    for (const retired of ["create", "revise", "find", "list", "show", "revision"]) {
      assert.equal(schemaForSubcommand("knowledge", retired), undefined, `${retired} must not be published`);
    }
    // The manifest is what says the CLI and HTTP are one tool rather than two.
    for (const tool of KNOWLEDGE_TOOLS) {
      assert.equal(tool.cli.command, "knowledge");
      assert.ok(schemaForSubcommand("knowledge", tool.cli.action), `${tool.name} needs a CLI schema`);
    }
    assert.doesNotMatch(
      readFileSync(resolve(ROOT, "skill/references/command-reference.md"), "utf8"),
      /knowledge (?:create|revise|find|list|show|revision)\b/,
    );
    assert.equal(
      readFileSync(resolve(ROOT, "skill/references/command-reference.md"), "utf8"),
      generateCommandReference(COMMAND_CATALOG),
    );
    assert.doesNotMatch(
      readFileSync(resolve(ROOT, "scripts/pipeline/knowledge.js"), "utf8"),
      /from ["'][^"']*(?:api-session|playwright)/i,
    );
  });

  it("holds every CLI answer to the published output schema", async (t) => {
    const home = createHome();
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const written = receipt(run(home, ["write", "--input", writeInput(home, { commands: [granted(home, "校验流程")] })]));
    for (const [tool, payload] of [
      ["knowledge_write", written.data],
      ["knowledge_search", receipt(run(home, ["search", "--input", writeInput(home, {
        scope_id: SCOPE, query: "部署", purpose: "recall",
      }, "s.json")])).data],
      ["knowledge_read", receipt(run(home, ["read", "--input", writeInput(home, {
        scope_id: SCOPE, items: [{ entry_id: written.data.results[0].entry_id, view: "summary" }],
      }, "r.json")])).data],
    ]) {
      assert.deepEqual(validateKnowledgeOutput(tool, payload).errors, [], `${tool} output must satisfy its schema`);
      assert.doesNotThrow(() => assertKnowledgeOutput(tool, payload));
    }
  });
});
