import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { COMMAND_CATALOG } from "../src/cli/command-catalog.js";
import { MAIL_QUERY_COMMANDS, mailQueryInputSchema } from "../src/operations/mail-query-spec.js";

const CLI = join(process.cwd(), "bin", "zy-mail.js");

function runCli(home, args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ...env },
    encoding: "utf8",
  });
  return result;
}

function agentJson(home, args) {
  const result = runCli(home, [...args, "--agent-json"]);
  return { result, envelope: JSON.parse(result.stdout), bytes: Buffer.byteLength(result.stdout) };
}

test("scoped help reports the selected subcommand's effects", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-effects-"));
  try {
    assert.deepEqual(agentJson(home, ["help", "knowledge", "write"]).envelope.data.help.side_effect_class,
      ["READ_LOCAL", "WRITE_LOCAL"]);
    assert.deepEqual(agentJson(home, ["help", "draft", "show"]).envelope.data.help.side_effect_class,
      ["READ_LOCAL"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query scoped help exposes the accepted flags of that subcommand", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-query-options-"));
  try {
    for (const subcommand of ["search", "show", "actions", "stats"]) {
      const help = agentJson(home, ["help", "query", subcommand]).envelope.data.help;
      const flags = help.options.map(({ flag }) => flag.split(" ")[0]);
      assert.deepEqual(flags, Object.keys(MAIL_QUERY_COMMANDS[subcommand].options));
      assert.equal(Object.hasOwn(help, "filters"), false,
        "group-wide filters must not be advertised for a specific subcommand");
    }
    const contacts = agentJson(home, ["help", "query", "contacts"]).envelope.data.help;
    assert.deepEqual(contacts.side_effect_class, ["READ_LOCAL"]);
    assert.deepEqual(contacts.flag_side_effect_class, { "--remote": ["READ_REMOTE"] });
    const delivery = agentJson(home, ["help", "query", "delivery"]).envelope.data.help;
    assert.deepEqual(delivery.side_effect_class, ["READ_LOCAL"]);
    assert.deepEqual(delivery.flag_side_effect_class, { "--reconcile": ["READ_REMOTE", "WRITE_LOCAL"] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("opt-in help returns the same complete schema as the schema command", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-inline-schema-"));
  try {
    const scoped = agentJson(home, ["knowledge", "write", "--help", "--with-schema"]).envelope.data.help;
    const published = agentJson(home, ["schema", "knowledge", "write"]).envelope.data.input_schema;
    assert.deepEqual(scoped.input_schema, published);
    assert.equal(scoped.schema_available, true);
    assert.deepEqual(agentJson(home, ["help", "knowledge", "write", "--with-schema"]).envelope.data.help.input_schema, published);
    const absent = agentJson(home, ["todo", "list", "--help", "--with-schema"]).envelope.data.help;
    assert.equal(absent.schema_available, false);
    assert.equal(Object.hasOwn(absent, "input_schema"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("human help does not invent an input file for flag-based commands", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-input-"));
  try {
    const result = runCli(home, ["help", "todo", "list"]);
    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /--input <request\.json>/);
    assert.match(result.stdout, /zy-mail todo list/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("human query help shows only options supported by the selected subcommand", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-query-human-"));
  try {
    const search = runCli(home, ["help", "query", "search"]);
    assert.match(search.stdout, /--paginate/);
    assert.match(search.stdout, /--keyword/);
    const stats = runCli(home, ["help", "query", "stats"]);
    assert.doesNotMatch(stats.stdout, /Filters:/);
    assert.doesNotMatch(stats.stdout, /--keyword/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("<command> --help --agent-json returns JSON instead of coloured text", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-json-"));
  try {
    const { result, envelope, bytes } = agentJson(home, ["query", "search", "--help"]);
    assert.equal(result.status, 0);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.code, "HELP_READY");
    assert.ok(bytes < 4096, `scoped help should stay small, got ${bytes} bytes`);
    const help = envelope.data.help;
    assert.equal(help.command, "query");
    assert.equal(help.subcommand, "search");
    assert.ok(Array.isArray(help.options));
    assert.ok(help.side_effect_class.includes("READ_LOCAL"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("scoped help identifies the supported todo operations and their effects", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-todo-"));
  try {
    assert.equal(agentJson(home, ["todo", "unclosed", "--help"]).envelope.data.help.supports_agent_json, true);
    for (const subcommand of ["close-replied", "clear"]) {
      const help = agentJson(home, ["todo", subcommand, "--help"]).envelope.data.help;
      assert.equal(help.supports_agent_json, true);
      assert.deepEqual(help.side_effect_class, ["READ_LOCAL", "WRITE_LOCAL"]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("attachment subcommand help lists only its own flags", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-attachment-"));
  try {
    const flags = (subcommand) => agentJson(home, ["attachment", subcommand, "--help"])
      .envelope.data.help.options.map(({ flag }) => flag.split(" ")[0]);
    assert.deepEqual(flags("register"), ["--id", "--email", "--all", "--agent-json"]);
    assert.deepEqual(flags("import"), ["--input", "--agent-json"]);
    assert.deepEqual(flags("repair"), ["--id", "--agent-json"]);
    assert.deepEqual(flags("text"), ["--id", "--run-id", "--evidence-session", "--offset", "--pages", "--max-chars", "--local-parse", "--agent-json"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("help <command> is scoped and far smaller than the full catalog", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-scoped-"));
  try {
    const scoped = agentJson(home, ["help", "query"]);
    const full = agentJson(home, ["help"]);
    assert.equal(scoped.envelope.status, "ready");
    assert.ok(
      scoped.bytes * 4 < full.bytes,
      `scoped help (${scoped.bytes}) should be far smaller than full (${full.bytes})`,
    );
    // Count against the catalog instead of a literal: a new command should not
    // need this test edited, and a command missing from `help` still fails.
    assert.equal(full.envelope.data.commands.length, COMMAND_CATALOG.length);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("machine help points at the published input schema instead of inlining it", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-schema-"));
  try {
    // One contract, one place. Scoped help used to inline the whole schema and
    // ended up larger than the schema it was quoting (16,646 B against 3,587 B
    // for `knowledge write`). The pointer is checked by resolving it: a
    // pointer that no longer resolves is a broken promise, not a smaller page.
    const query = agentJson(home, ["query", "search", "--help"]);
    assert.equal(query.envelope.data.help.schema_available, true);
    assert.equal(Object.hasOwn(query.envelope.data.help, "input_schema"), false,
      "the contract is published by `schema`, not repeated here");
    assert.equal(query.envelope.data.help.input_schema_command, "zy-mail schema query search --agent-json");
    const querySchema = agentJson(home, ["schema", "query", "search"]);
    assert.equal(querySchema.envelope.code, "SCHEMA_READY");
    assert.equal(querySchema.envelope.data.input_schema.additionalProperties, false);

    const draft = agentJson(home, ["draft", "create", "--help"]);
    assert.equal(draft.envelope.data.help.input_schema_command, "zy-mail schema draft create --agent-json");
    const draftSchema = agentJson(home, ["schema", "draft", "create"]);
    assert.ok(draftSchema.envelope.data.input_schema.required.includes("request_id"));

    // A subcommand whose catalog name carries its usage line must still yield a
    // runnable pointer.
    const submit = agentJson(home, ["pipeline", "analysis-submit", "--help"]);
    assert.equal(submit.envelope.data.help.input_schema_command,
      "zy-mail schema pipeline analysis-submit --agent-json");
    assert.equal(agentJson(home, ["schema", "pipeline", "analysis-submit"]).envelope.code, "SCHEMA_READY");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("unknown command and subcommand help fail with an actionable code", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-unknown-"));
  try {
    const unknownCommand = agentJson(home, ["help", "definitely-not-a-command"]);
    assert.equal(unknownCommand.result.status, 1);
    assert.equal(unknownCommand.envelope.status, "failed");
    assert.equal(unknownCommand.envelope.code, "HELP_UNAVAILABLE");
    assert.equal(unknownCommand.envelope.retryable, false);
    assert.ok(unknownCommand.envelope.data.help.available.length > 0);

    const unknownSub = agentJson(home, ["help", "query", "not-a-subcommand"]);
    assert.equal(unknownSub.result.status, 1);
    assert.equal(unknownSub.envelope.code, "HELP_UNAVAILABLE");
    assert.ok(unknownSub.envelope.data.help.available.includes("search"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("text help honours NO_COLOR so piped output stays parseable", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-nocolor-"));
  try {
    const result = runCli(home, ["query", "search", "--help"]);
    assert.equal(result.status, 0);
    assert.ok(
      !result.stdout.includes("\u001b["),
      "text help must not contain ANSI escapes",
    );
    assert.match(result.stdout, /zy-mail query search/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query schemas are published for every query subcommand", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-schema-query-"));
  try {
    const index = agentJson(home, ["schema"]);
    const published = index.envelope.data.index.query.subcommands;
    assert.deepEqual(
      [...published].sort(),
      Object.keys(MAIL_QUERY_COMMANDS).sort(),
    );

    const search = agentJson(home, ["schema", "query", "search"]);
    assert.equal(search.envelope.status, "ready");
    const schema = search.envelope.data.input_schema;
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.limit.maximum, 100);
    assert.equal(schema.properties.level.enum.length, 3);
    assert.equal(schema.properties.since.pattern, "^\\d{4}-\\d{2}-\\d{2}$");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("mailQueryInputSchema rejects unknown subcommands and stays strict", () => {
  assert.equal(mailQueryInputSchema("not-a-subcommand"), undefined);
  for (const subcommand of Object.keys(MAIL_QUERY_COMMANDS)) {
    const schema = mailQueryInputSchema(subcommand);
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
  }
});

test("the actions query publishes the replied-only filter and nothing else does", () => {
  const actions = mailQueryInputSchema("actions");
  assert.equal(actions.properties.replied_only?.type, "boolean");
  assert.equal(actions.properties.replied_only?.default, false);
  // `search` and `senders` share the base filter set, which must not carry an
  // actions-only predicate: publishing it there would teach an agent a filter
  // the handler would then ignore.
  for (const subcommand of ["search", "senders"]) {
    assert.equal(
      Object.hasOwn(mailQueryInputSchema(subcommand).properties, "replied_only"),
      false,
      `${subcommand} must not publish replied_only`,
    );
  }
});

/**
 * Every scoped help payload is measured, not just `query search`.
 *
 * The 4 KiB ceiling used to be asserted on one command out of the whole
 * surface, so it held exactly where it was written and nowhere else; six
 * payloads were over it, and every one of them was over because it inlined the
 * input schema. Scoped help now points at `schema <command> <subcommand>`
 * instead (see docs/specs/agent-entry-performance-report.md section 8), so the
 * ceiling holds for the whole surface and the exception table is empty.
 *
 * The mechanism stays because the pressure that produced it has not gone away:
 *
 *   - a new over-cap command fails here, by name;
 *   - a recorded one may not grow, so the floor cannot sink further;
 *   - one that drops back under the ceiling fails too, which is how a trim
 *     gets recorded rather than forgotten.
 */
const SCOPED_HELP_BYTES = 4096;
// Empty on purpose. The six payloads that used to sit here were over the cap
// because they inlined the input schema; scoped help now points at `schema`
// instead, and every reachable payload fits. A future breach is recorded here
// with the size it reached, not silently tolerated.
const RECORDED_OVER_CAP = new Map([]);

test("every scoped help payload is measured against the shared ceiling", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-surface-"));
  try {
    const full = agentJson(home, ["help"]);
    assert.equal(full.envelope.status, "ready");
    const groupNames = full.envelope.data.commands.map((command) => command.name || command.command);

    const surfaces = [];
    for (const group of groupNames) {
      const scoped = agentJson(home, ["help", group]);
      assert.equal(scoped.envelope.status, "ready");
      for (const entry of scoped.envelope.data.help.subcommands || []) {
        // A group lists its subcommands with their usage line attached, so the
        // label has to be the leading token rather than the whole string.
        const usage = typeof entry === "string" ? entry : (entry.name || entry.subcommand || entry.command);
        const name = String(usage || "").trim().split(/\s+/u)[0];
        if (name) surfaces.push([group, name]);
      }
    }
    assert.ok(surfaces.length > 50, `expected the whole scoped surface, got ${surfaces.length}`);

    const overCap = [];
    for (const [group, name] of surfaces) {
      const label = `${group} ${name}`;
      const { result, envelope, bytes } = agentJson(home, [group, name, "--help"]);
      assert.equal(result.status, 0, `${label} help exited ${result.status}`);
      assert.equal(envelope.code, "HELP_READY", `${label} help did not answer`);
      const recorded = RECORDED_OVER_CAP.get(label);
      const ceiling = recorded ?? SCOPED_HELP_BYTES;
      assert.ok(
        bytes <= ceiling,
        `${label} help is ${bytes} bytes, over its ${ceiling} byte ceiling`
          + (recorded ? " -- a recorded payload may not grow" : " -- not previously over the ceiling"),
      );
      if (bytes > SCOPED_HELP_BYTES) {
        assert.ok(recorded !== undefined, `${label} is newly over the ${SCOPED_HELP_BYTES} byte ceiling`);
        overCap.push(label);
      } else {
        assert.equal(recorded, undefined, `${label} is back under the ceiling; drop it from RECORDED_OVER_CAP`);
      }
    }
    assert.deepEqual(
      overCap.sort(),
      [...RECORDED_OVER_CAP.keys()].sort(),
      "the set of over-cap scoped help payloads changed",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("top-level machine help discovers flat and grouped schema names", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-help-published-schemas-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [command, slot] of [
    ["daily-workflow", "request"],
    ["patrol-card", "analysis"],
    ["recall", "create"],
  ]) {
    const compact = agentJson(home, [command, "--help"]).envelope.data.help;
    const expanded = agentJson(home, ["help", command, "--with-schema"]).envelope.data.help;
    assert.equal(compact.schema_available, true);
    assert.deepEqual(compact.available_schemas, [slot]);
    assert.equal(compact.input_schema_command, `zy-mail schema ${command} ${slot} --agent-json`);
    assert.equal(Object.hasOwn(compact, "input_schema"), false);
    const published = agentJson(home, ["schema", command, slot]).envelope.data.input_schema;
    assert.deepEqual(expanded.input_schema, published);
  }
  const group = agentJson(home, ["query", "--help", "--with-schema"]).envelope.data.help;
  assert.equal(group.schema_available, true);
  assert.ok(group.available_schemas.includes("search"));
  assert.ok(group.available_schemas.includes("threads"));
  assert.equal(Object.hasOwn(group, "input_schema_command"), false);
  assert.equal(Object.hasOwn(group, "input_schema"), false);
});
