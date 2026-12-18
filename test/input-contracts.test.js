import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { schemaForSubcommand, schemaIndex, introspectionEntries } from "../src/cli/command-schemas.js";
import {
  TOPIC_INPUT_CONTRACTS,
} from "../src/contracts/input-fields.js";
import { bundleKnowledgeSchema } from "../src/knowledge/contracts.js";
import { createSchemaV2 } from "../src/db/schema-v2.js";
import { createDatabase } from "../src/db/driver.js";
import { newPublicId } from "../src/workspace/ids.js";

const repoRoot = resolve(import.meta.dirname, "..");
const bin = join(repoRoot, "bin", "zy-mail.js");
const home = mkdtempSync(join(tmpdir(), "zymail-input-contracts-"));

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home },
  });
}

function writeInput(name, value) {
  const path = join(home, name);
  writeFileSync(path, JSON.stringify(value, null, 2));
  return path;
}

/**
 * The knowledge tools speak schema epoch 2 and refuse any other epoch with
 * MIGRATION_REQUIRED before they look at the request. A test about the
 * *request* therefore has to stand on an epoch-2 database, or it only ever
 * measures the migration gate.
 */
function epoch2Home() {
  const dir = mkdtempSync(join(tmpdir(), "zymail-input-contracts-v2-"));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const db = createDatabase(join(dataDir, "mail.db"));
  createSchemaV2(db, { appVersion: "test" });
  db.close();
  return dir;
}

function runIn(dir, args) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: dir },
  });
}

function publishedFields(command, subcommand) {
  const contract = schemaForSubcommand(command, subcommand);
  assert.ok(contract?.input_schema, `${command} ${subcommand} must publish an input schema`);
  return Object.keys(contract.input_schema.properties || {}).sort();
}

// 发布的 schema 与 CLI/服务实际接受的字段必须同源。契约一旦漂移，Agent 会按
// schema 提交却被拒绝，只能退回试错式探索 —— 这正是要消除的执行成本。
test("published topic schemas match the CLI allowlists", () => {
  for (const [subcommand, contract] of Object.entries(TOPIC_INPUT_CONTRACTS)) {
    assert.deepEqual(publishedFields("topic", subcommand), [...contract.allowed].sort(), `topic ${subcommand}`);
  }
});

test("published knowledge schemas are the bundled V2 registry, verbatim", () => {
  // Not "the same field names" -- the same document. A field-by-field
  // comparison is exactly what let the published copy drift from the registry
  // the CLI validates against: `purpose` accepted `dedupe` here and
  // `deduplicate` there, and `status`/`tags`/`cursor`/`max_chars` were
  // published as absent while the command honoured them.
  for (const subcommand of ["search", "read", "write", "operation"]) {
    assert.deepEqual(
      schemaForSubcommand("knowledge", subcommand).input_schema,
      bundleKnowledgeSchema(subcommand),
      `knowledge ${subcommand} must publish the bundled ${subcommand} schema`,
    );
  }
  // And no `$ref` survives bundling: a published `$ref` the reader cannot
  // resolve constrains nothing while looking as though it does.
  for (const subcommand of ["search", "read", "write", "operation"]) {
    const published = JSON.stringify(schemaForSubcommand("knowledge", subcommand).input_schema);
    assert.equal(published.includes("zymail.local"), false, `knowledge ${subcommand} must not publish an unresolvable $ref`);
  }
});

test("schema index advertises the slot write entrypoints", () => {
  const index = schemaIndex();
  // A superset, not an equality. The index advertises every subcommand that has
  // a schema, which now includes flag-only reads like `list` and `timeline`.
  // Those take no request file, so they have no entry in the input-contract map
  // -- the two describe different things, and pinning them to the same list
  // only asserted that neither had grown.
  for (const subcommand of Object.keys(TOPIC_INPUT_CONTRACTS)) {
    assert.ok(index.topic.subcommands.includes(subcommand), `topic ${subcommand} should be advertised`);
  }
  for (const subcommand of ["search", "read", "write", "operation"]) {
    assert.ok(index.knowledge.subcommands.includes(subcommand));
  }
  assert.ok(introspectionEntries().includes("topic link"));
});

test("help only advertises input contracts that exist", () => {
  const published = run(["help", "topic", "link"]);
  assert.equal(published.status, 0);
  assert.match(published.stdout, /Input contract: zy-mail schema topic link/);

  const unpublished = run(["help", "situation", "create"]);
  assert.equal(unpublished.status, 0);
  assert.match(unpublished.stdout, /未发布 JSON Schema/);
  assert.doesNotMatch(unpublished.stdout, /Input contract: zy-mail schema situation create/);
});

test("missing schema responses list a reachable alternative", () => {
  const result = JSON.parse(run(["schema", "situation", "create", "--agent-json"]).stdout);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "SCHEMA_UNAVAILABLE");
  assert.ok(result.data.introspectable.includes("topic link"));
  assert.equal(result.next_action.code, "SCHEMA_NOT_PUBLISHED");
  assert.match(result.next_action.command, /zy-mail help situation create/);
});

test("topic link rejects context_id inside the request file", () => {
  const input = writeInput("topic-link-with-context.json", {
    context_id: newPublicId("ctx"),
    request_id: newPublicId("req"),
    actor: "agent:codex",
    expected_version: 1,
    target: { type: "knowledge", id: newPublicId("kn") },
  });
  const result = JSON.parse(run(["topic", "link", newPublicId("ctx"), "--input", input, "--agent-json"]).stdout);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "TOPIC_INPUT_INVALID");
});

test("knowledge write rejects fields outside the published schema", () => {
  const v2Home = epoch2Home();
  const input = join(v2Home, "knowledge-unknown-field.json");
  writeFileSync(input, JSON.stringify({
    commands: [{
      request_id: newPublicId("req"),
      scope_id: "personal",
      action: "create",
      title: "标题",
      claim: "标题",
      document: { schema_version: 1, blocks: [] },
      citations: [],
      kind: "analysis",
      sensitivity: "normal",
      capture_context: { mode: "explicit_agent" },
      // `recipients` belonged to the retired V1 create/revise shape. The V2
      // registry closes the command object, so a carry-over field is refused
      // rather than silently dropped -- a dropped field is a conclusion the
      // Agent believed it recorded and did not.
      recipients: ["a@example.com"],
    }],
  }, null, 2));
  const result = JSON.parse(runIn(v2Home, ["knowledge", "write", "--input", input, "--agent-json"]).stdout);
  assert.equal(result.status, "failed");
  assert.equal(result.code, "INVALID_ARGUMENT");
});

// `schema`/`help` 复用契约模块，但不应因此把用户配置加载拖进每条只读命令：
// 缺配置时的 [config] 提示是噪音，也会污染只读命令的 stderr。
test("read-only commands stay free of config-loading notices", () => {
  const version = run(["version"]);
  assert.equal(version.status, 0);
  assert.doesNotMatch(`${version.stdout}${version.stderr}`, /\[config\]/);

  const schema = run(["schema", "draft", "create", "--agent-json"]);
  assert.equal(schema.status, 0);
  assert.doesNotMatch(schema.stderr, /\[config\]/);
});
