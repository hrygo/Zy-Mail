import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { newPublicId } from "../src/workspace/ids.js";
import { schemaForSubcommand, schemaIndex } from "../src/cli/command-schemas.js";

const repoRoot = resolve(import.meta.dirname, "..");
const bin = join(repoRoot, "bin", "zy-mail.js");
const home = mkdtempSync(join(tmpdir(), "zymail-cli-contract-"));

function run(args) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home },
  });
}

function runIn(cwd, args) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home },
  });
}

test("subcommand help renders the selected subcommand usage", () => {
  const viaHelp = run(["help", "draft", "send"]);
  assert.equal(viaHelp.status, 0);
  assert.match(viaHelp.stdout, /zy-mail draft send <dr_id>/);
  assert.match(viaHelp.stdout, /Input contract: zy-mail schema draft send/);

  const viaFlag = run(["draft", "send", "--help"]);
  assert.equal(viaFlag.status, 0);
  assert.match(viaFlag.stdout, /zy-mail draft send <dr_id>/);

  const unknown = run(["help", "draft", "frobnicate"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown subcommand/);
  assert.match(unknown.stderr, /Available:/);
  assert.match(unknown.stderr, /list, show, revision, events, create, prepare, prepare-template, revise, preview, send, cancel/);
});

test("send schema allows local attachment paths while draft keeps managed resources", () => {
  const send = schemaForSubcommand("send", "create").input_schema;
  const draft = schemaForSubcommand("draft", "create").input_schema;
  assert.match(send.properties.attachments.description, /本地绝对路径/);
  assert.match(send.properties.attachments.description, /--attach/);
  assert.doesNotMatch(draft.properties.attachments.description, /本地绝对路径/);
  assert.match(draft.properties.attachments.description, /email_attachment:<id>/);
});

test("chat-confirmed knowledge write publishes a single-command, explicit-agent contract", () => {
  const schema = schemaForSubcommand("knowledge", "write-confirmed").input_schema;
  assert.equal(schema.properties.commands.maxItems, 1);
  assert.equal(Object.hasOwn(schema.properties, "authorization_ref"), false);
  const narrowed = schema.properties.commands.items.allOf[1].properties.capture_context;
  assert.equal(narrowed.additionalProperties, false);
  assert.equal(narrowed.properties.mode.const, "explicit_agent");
});

test("documented --dry-run commands report no local write", () => {
  const dryRun = JSON.parse(run(["normalize-dates", "--dry-run", "--agent-json"]).stdout);
  assert.equal(dryRun.status, "ready");
  assert.equal(dryRun.side_effects.local_write, false);

  const realRun = JSON.parse(run(["normalize-dates", "--agent-json"]).stdout);
  assert.equal(realRun.status, "ready");
  assert.equal(realRun.side_effects.local_write, true);

  const migrateDryRun = JSON.parse(run(["migrate", "--dry-run", "--agent-json"]).stdout);
  assert.equal(migrateDryRun.side_effects.local_write, false);
});

test("relative --input resolves against the caller working directory", () => {
  const callerDir = mkdtempSync(join(tmpdir(), "zymail-cli-relative-"));
  try {
    writeFileSync(join(callerDir, "request.json"), JSON.stringify({
      request_id: newPublicId("req"),
      actor: "external_agent",
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: "Relative input",
      html_body: "<p>Relative input.</p>",
    }), "utf8");

    const result = runIn(callerDir, ["draft", "create", "--input", "request.json", "--agent-json"]);
    assert.equal(withoutSqliteExperimentalWarning(result.stderr), "", `unexpected stderr: ${result.stderr}`);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.status, "ready", result.stdout);
    assert.equal(payload.code, "DRAFT_CREATED");
  } finally {
    rmSync(callerDir, { recursive: true, force: true });
  }
});

test("agent script resolves a relative ZYMAIL_HOME against the package root", () => {
  const callerDir = mkdtempSync(join(tmpdir(), "zymail-cli-relative-home-"));
  const relativeHome = basename(callerDir);
  try {
    const result = spawnSync(process.execPath, [bin, "capabilities", "--agent-json"], {
      cwd: callerDir,
      encoding: "utf8",
      env: { ...process.env, ZYMAIL_HOME: relativeHome },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.data.data_root, join(realpathSync(repoRoot), relativeHome, "data"));
  } finally {
    rmSync(callerDir, { recursive: true, force: true });
  }
});

test.after(() => rmSync(home, { recursive: true, force: true }));

test("legacy version and help commands remain usable", () => {
  const version = run(["--version"]);
  assert.equal(version.status, 0);
  assert.match(version.stdout, /^zy-mail v\d+\.\d+\.\d+/);

  const help = run(["help", "send"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--reply-to <mid>/);
  assert.match(help.stdout, /Zy-Mail UI 批准后，使用 draft send 投递/);
  assert.match(help.stdout, /旧 --approved、--approval-token 和 --force 路径均拒绝/);
});

test("doctor --agent-json emits exactly one stable envelope", () => {
  const result = run(["doctor", "--agent-json"]);
  assert.notEqual(result.stdout.trim(), "");
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.schema_version, 1);
  assert.equal(envelope.product, "zy-mail");
  assert.equal(envelope.command, "doctor");
  assert.ok(["ready", "needs_user_action", "failed"].includes(envelope.status));
  assert.equal(typeof envelope.side_effects.local_read, "boolean");
  assert.equal(envelope.side_effects.remote_read, false);
  assert.equal(envelope.data.status, "action_required");
});

test("legacy doctor --json keeps its report shape", () => {
  const result = run(["doctor", "--json"]);
  const report = JSON.parse(result.stdout);
  assert.ok(["ready", "action_required", "degraded"].includes(report.status));
  assert.ok(Array.isArray(report.checks));
});

// A schema whose required fields are not declared properties cannot be satisfied
// by any input. That defect shipped once (ISS-048 C3: `draft revise` required
// `expected_revision_id` while `additionalProperties` was false), so every
// published contract is now checked structurally rather than by example.
function schemaDefects(node, path, defects, inheritedProperties = null) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, index) => schemaDefects(item, `${path}[${index}]`, defects, inheritedProperties));
    return;
  }
  // A `oneOf` branch declares `required` while the properties live on the parent
  // object, so `required` is resolved against the nearest enclosing properties.
  // A branch that declares some of them of its own (the run-signed `source_ref`
  // form narrows `source_kind` and re-states `run_source_ref`) still inherits
  // the rest: in JSON Schema a subschema's `properties` adds to the enclosing
  // object's, it does not replace it.
  const properties = node.properties && typeof node.properties === "object"
    ? { ...(inheritedProperties || {}), ...node.properties }
    : inheritedProperties;
  if (Array.isArray(node.required)) {
    for (const field of node.required) {
      if (!properties || !Object.hasOwn(properties, field)) {
        defects.push(`${path}: required "${field}" is not a declared property`);
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "examples") continue;
    schemaDefects(value, `${path}.${key}`, defects, properties);
  }
}

test("every documented command contract is satisfiable", () => {
  const defects = [];
  const index = schemaIndex();
  assert.ok(Object.keys(index).length > 0);
  for (const [command, entry] of Object.entries(index)) {
    for (const subcommand of entry.subcommands) {
      const contract = schemaForSubcommand(command, subcommand);
      if (!contract?.input_schema) {
        defects.push(`${command} ${subcommand}: input schema is missing`);
        continue;
      }
      schemaDefects(contract.input_schema, `${command} ${subcommand}`, defects);
    }
  }
  assert.deepEqual(defects, []);
});

test("knowledge projection publishes its read-only entry lookup", () => {
  const schema = schemaForSubcommand("knowledge", "projection").input_schema;
  assert.equal(schema.properties.entry_id.type, "string");
  assert.deepEqual(schema.required, ["entry_id"]);
  const help = run(["help", "knowledge", "projection"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--entry/);
});

test("daily analysis paging publishes its byte-budget and cursor contract", () => {
  const schema = schemaForSubcommand("pipeline", "analysis-read").input_schema;
  assert.deepEqual(schema.required, ["run_id", "report_date"]);
  assert.deepEqual(schema.properties.section.enum, ["content", "evidence", "handoff"]);
  assert.equal(schema.properties.max_bytes.maximum, 65536);
  const help = run(["pipeline", "analysis-read", "--help", "--agent-json"]);
  const payload = JSON.parse(help.stdout);
  assert.equal(payload.data.help.input_schema_command, "zy-mail schema pipeline analysis-read --agent-json");
  assert.deepEqual(payload.data.help.side_effect_class, ["READ_LOCAL"]);
});

test("daily analysis accepts full analysis or ordered semantic decisions", () => {
  const schema = schemaForSubcommand("pipeline", "analysis-submit").input_schema;
  assert.deepEqual(schema.oneOf.map(shape => shape.required), [["analysis"], ["semantic"]]);
  assert.deepEqual(schema.properties.semantic.properties.messages.items.required,
    ["mail_index", "facts", "interpretation", "action_state", "knowledge_assessment"]);
});

test("bin/zy-mail.js keeps heavy command-schema and doctor/install helpers lazy-loaded", () => {
  const entrySource = readFileSync(new URL("../bin/zy-mail.js", import.meta.url), "utf8");
  const staticImports = [...entrySource.matchAll(/^import[\s\S]*?from\s+["']([^"']+)["'];/gm)].map((m) => m[1]);
  for (const forbidden of [
    "../src/cli/command-schemas.js",
    "../scripts/validate-skill.js",
    "../src/platform/skills/",
    "../src/platform/open-url.js",
    "../src/platform/paths.js",
    "../src/install/result.js",
  ]) {
    assert.equal(
      staticImports.some((spec) => spec === forbidden || spec.startsWith(forbidden)),
      false,
      `bin/zy-mail.js must lazy-load ${forbidden} instead of importing it statically`,
    );
  }
});

test("native command-result-v1 agent commands dispatch in-process without spawning a child node", () => {
  const preloadDir = mkdtempSync(join(tmpdir(), "zymail-no-spawn-"));
  const preload = join(preloadDir, "forbid-spawn.mjs");
  const env = { ...process.env, HOME: preloadDir, ZYMAIL_HOME: preloadDir, NO_COLOR: "1" };
  try {
    writeFileSync(preload, `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
childProcess.spawn = () => {
  throw new Error("unexpected child_process.spawn during in-process agent dispatch");
};
syncBuiltinESMExports();
`, "utf8");
    mkdirSync(join(preloadDir, "data"));
    writeFileSync(join(preloadDir, "config.toml"), "# isolated agent CLI fixture\n");
    writeFileSync(join(preloadDir, "selection.json"), '{"email_id":1}');
    writeFileSync(join(preloadDir, "search.json"), '{"scope_id":"personal","purpose":"recall","query":"fixture"}');
    const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { createDatabase } from "./src/db/driver.js";
      import { initSchema } from "./src/db/index.js";
      import { paths } from "./src/paths.js";
      const db = createDatabase(paths.db);
      try {
        initSchema(db);
        db.exec("INSERT INTO emails (id, message_id, subject, text_body) VALUES (1, '<fixture@example.test>', 'Fixture', 'Hello fixture')");
      } finally {
        db.close();
      }
    `], { cwd: repoRoot, env, encoding: "utf8" });
    assert.equal(seeded.status, 0, seeded.stderr);

    for (const [args, expectedCode, exitCode, input] of [
      [["capabilities"], "CAPABILITIES_READY", 0],
      [["identity"], "IDENTITY_READY", 0],
      [["daily-workflow", "--input", "-"], "DAILY_WORKFLOW_READY", 0, '{"action":"status"}'],
      [["daily-workflow", "--input", "-"], "SOURCE_NOT_AVAILABLE", 1,
        '{"action":"read","section":"report","run_id":"daily-wf-2026-11-26-00000000-0000-4000-8000-000000000001"}'],
      [["daily-workflow"], "INVALID_ARGUMENT", 1],
      [["template", "list"], "TEMPLATE_LIST_READY", 0],
      [["context", "pack", "--input", "selection.json"], "CONTEXT_PACK_READY", 0],
      [["draft", "list"], "DRAFT_LIST_READY", 0],
      [["knowledge", "search", "--input", "search.json"], "KNOWLEDGE_READY", 0],
      [["mail", "context", "--email", "1"], "MAIL_CONTEXT_READY", 0],
      [["situation", "list"], "SITUATION_LIST_READY", 0],
      [["todo", "list"], "TODO_LIST_READY", 0],
      [["topic", "list"], "TOPIC_LIST_READY", 0],
    ]) {
      const result = spawnSync(process.execPath, ["--import", preload, bin, ...args, "--agent-json"], {
        cwd: preloadDir,
        encoding: "utf8",
        env,
        input,
      });
      assert.equal(result.status, exitCode, args.join(" ") + "\n" + result.stdout + result.stderr);
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.schema_version, 1, args.join(" "));
      assert.equal(envelope.product, "zy-mail", args.join(" "));
      assert.equal(envelope.command, args[0], args.join(" "));
      assert.equal(envelope.code, expectedCode, args.join(" "));
      assert.equal(envelope.side_effects.local_write, false, args.join(" "));
      assert.equal(envelope.side_effects.remote_write, false, args.join(" "));
    }
  } finally {
    rmSync(preloadDir, { recursive: true, force: true });
  }
});

test("agent write subcommands retain child interruption receipts", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "zymail-child-write-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const preload = join(fixture, "interrupt-write.mjs");
  writeFileSync(preload, `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = (node, args, options) => spawn(node, ["-e", "process.exitCode = 3;"], options);
syncBuiltinESMExports();
`, "utf8");

  for (const args of [
    ["draft", "send"],
    ["knowledge", "write-confirmed"],
    ["situation", "update"],
    ["template", "render"],
    ["todo", "done"],
    ["topic", "create"],
  ]) {
    const result = spawnSync(process.execPath, ["--import", preload, bin, ...args, "--agent-json"], {
      cwd: fixture,
      env: { ...process.env, HOME: fixture, ZYMAIL_HOME: fixture, NO_COLOR: "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1, args.join(" ") + "\n" + result.stdout + result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.code, "COMMAND_OUTCOME_UNKNOWN", args.join(" "));
    assert.equal(envelope.retryable, false, args.join(" "));
    assert.equal(envelope.next_action.code, "CHECK_OPERATION_STATUS", args.join(" "));
  }
});

test("daily workflow keeps its write interruption receipt and forwards the original request", () => {
  const fixture = mkdtempSync(join(tmpdir(), "zymail-daily-interrupted-"));
  const preload = join(fixture, "interrupt-write.mjs");
  writeFileSync(preload, `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = (node, args, options) => spawn(node, ["-e",
  "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], fs.readFileSync(0)); process.exitCode = 3;",
  ${JSON.stringify(join(fixture, "received.json"))}
], options);
syncBuiltinESMExports();
`, "utf8");
  const request = '{ "action": "begin", "max_bytes": 65536 }\n';
  writeFileSync(join(fixture, "request.json"), request, "utf8");
  try {
    const result = spawnSync(process.execPath, ["--import", preload, bin,
      "daily-workflow", "--input", "request.json", "--agent-json"], {
      cwd: fixture,
      env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.code, "COMMAND_OUTCOME_UNKNOWN");
    assert.equal(envelope.retryable, false);
    assert.equal(envelope.next_action.code, "CHECK_OPERATION_STATUS");
    assert.equal(readFileSync(join(fixture, "received.json"), "utf8"), request);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
