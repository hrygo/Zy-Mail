/**
 * T26 -- the Skill, the help text and the human documents.
 *
 * Documentation is where a model decides what to call, so a stale document is
 * not a cosmetic problem: it is an instruction to use a tool that no longer
 * exists, or to pass a request in a shape the command refuses. Three kinds of
 * rot are checked here, and each is checked against the real source of truth
 * rather than against another copy of the prose.
 *
 * - Every JSON example the Skill ships is run through the same validator the
 *   CLI and the WebUI use. A doc example that the product would
 *   reject is a bug in the doc, not a stylistic slip.
 * - The published help is compared to the bundled registry it claims to
 *   publish, key by key.
 * - Anything the documents say about retired machinery has to be a negation,
 *   and the migrated error codes and `next_action` values have to exist in the
 *   real catalogues.
 *
 * The bundle is read from disk as it ships (`skill/`), so a
 * hand-edited generated file fails here rather than in a user's host.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { COMMAND_CATALOG } from "../../src/cli/command-catalog.js";
import { schemaForCommand, schemaForSubcommand } from "../../src/cli/command-schemas.js";
import { assertKnowledgeInput, bundleKnowledgeSchema } from "../../src/knowledge/contracts.js";
import { KNOWLEDGE_ERROR_CATALOG } from "../../src/knowledge/errors.js";
import { validatePublishedArtifact } from "../../scripts/validate-skill.js";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const KNOWLEDGE_TOOLS = Object.freeze([
  "knowledge_search",
  "knowledge_read",
  "knowledge_write",
  "knowledge_operation",
]);
function readProjectFile(relative) {
  return readFileSync(resolve(PROJECT_ROOT, relative), "utf8");
}

/** Every markdown file either shipped or about to be shipped. */
function skillMarkdownFiles() {
  const files = [];
  for (const tree of ["skill"]) {
    const root = resolve(PROJECT_ROOT, tree);
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const parent = entry.parentPath ?? entry.path ?? root;
      files.push(resolve(parent, entry.name).slice(PROJECT_ROOT.length + 1));
    }
  }
  return files.sort();
}

/** Every fenced block that declares which tool it is an example for. */
function annotatedJsonExamples(text) {
  const examples = [];
  const pattern = /```json[ \t]+([A-Za-z_]+)\n([\s\S]*?)```/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    examples.push({ tool: match[1], body: JSON.parse(match[2]), source: match[0] });
  }
  return examples;
}

function toolForSubcommand(subcommand) {
  return `knowledge_${subcommand}`;
}

describe("T26 文档与真实契约：示例、帮助与 Schema 同源", () => {
  it("runs every shipped JSON example through the real knowledge validator", () => {
    for (const relative of ["skill/references/knowledge-capture.md"]) {
      const examples = annotatedJsonExamples(readProjectFile(relative));
      const tools = examples.map((example) => example.tool);
      for (const tool of KNOWLEDGE_TOOLS) {
        assert.ok(tools.includes(tool), `${relative} must ship a ${tool} example`);
      }
      for (const example of examples) {
        assert.ok(
          KNOWLEDGE_TOOLS.includes(example.tool),
          `${relative} declares an example for an unknown tool: ${example.tool}`,
        );
        assert.doesNotThrow(
          () => assertKnowledgeInput(example.tool, example.body),
          `${relative}: the ${example.tool} example must pass the real validator`,
        );
      }
    }
  });

  it("publishes exactly the registry it claims to publish, and every published example validates", () => {
    const command = schemaForCommand("knowledge");
    assert.equal(command.schema_available, true);
    assert.deepEqual([...command.available].sort(), ["operation", "projection", "read", "search", "write", "write-confirmed"]);

    const helpHome = mkdtempSync(resolve(tmpdir(), "zymail-knowledge-help-"));
    try {
      const envelope = JSON.parse(execFileSync(process.execPath, [
        resolve(PROJECT_ROOT, "bin/zy-mail.js"), "knowledge", "--help", "--agent-json",
      ], {
        cwd: PROJECT_ROOT,
        env: { ...process.env, HOME: helpHome, ZYMAIL_HOME: helpHome },
        encoding: "utf8",
      }));
      assert.equal(envelope.status, "ready");
      assert.equal(envelope.code, "HELP_READY");
      const help = envelope.data.help;
      assert.equal(help.command, "knowledge");
      assert.equal(help.usage, "zy-mail knowledge <command>");
      assert.deepEqual(help.subcommands.map(({ name }) => name).sort(), [
        "operation --id <operation_id> | --scope <scope_id> --action <action> --request-id <request_id>",
        "projection --entry <entry_id>",
        "read --input <request.json>",
        "search --input <request.json>",
        "write --input <request.json>",
        "write-confirmed --input <request.json>",
      ]);
      for (const subcommand of ["search", "read", "write", "write-confirmed", "operation", "projection"]) {
        assert.match(help.help, new RegExp(`\\b${subcommand}\\b`, "u"),
          `the published help must name knowledge ${subcommand}`);
      }
    } finally {
      rmSync(helpHome, { recursive: true, force: true });
    }

    for (const subcommand of ["search", "read", "write", "operation"]) {
      const published = schemaForSubcommand("knowledge", subcommand);
      assert.ok(published, `knowledge ${subcommand} must publish an input schema`);
      assert.deepEqual(
        published.input_schema,
        bundleKnowledgeSchema(subcommand),
        `knowledge ${subcommand} must publish the bundled registry verbatim`,
      );
      for (const example of published.examples) {
        assert.doesNotThrow(
          () => assertKnowledgeInput(toolForSubcommand(subcommand), example.input),
          `the published ${subcommand} example must pass the real validator`,
        );
      }
    }
  });

  it("never recommends a retired command, and only mentions retired machinery to deny it", () => {
    const retired = [
      "knowledge find",
      "knowledge candidates",
      "knowledge candidate",
      "knowledge review",
      "knowledge reindex",
      "knowledge approve",
      "knowledge_candidates",
      "knowledge_review",
    ];
    const files = skillMarkdownFiles();
    // Exact on purpose: it is a tripwire, so adding a file to the Skill walks
    // past this line deliberately instead of quietly widening what a green run
    // claims to have scanned. One tree now, not two.
    assert.equal(files.length, 24, `expected the shipped Skill to be 24 markdown files, found ${files.length}`);
    for (const relative of files) {
      const text = readProjectFile(relative);
      for (const phrase of retired) {
        assert.equal(text.includes(phrase), false, `${relative} must not recommend ${phrase}`);
      }
      // A bare `find` was the old lookup tool; the four tools replaced it.
      assert.equal(/`find`/.test(text), false, `${relative} must not reference the retired find tool`);
      for (const line of text.split("\n")) {
        if (/候选审核|影子执行|自动投影/.test(line)) {
          assert.match(
            line,
            /不|没有|无|退役/,
            `${relative}: retired machinery may only be mentioned to deny it, got: ${line.trim()}`,
          );
        }
      }
      // `--input` is a file path. A JSON literal after it is a request the CLI
      // would refuse before reading anything.
      assert.equal(/--input\s*\{/.test(text), false, `${relative} must not pass inline JSON to --input`);
    }
  });

  it("keeps the human guides on the V2 contract", () => {
    const userGuide = readProjectFile("docs/USER_GUIDE.md");
    for (const retired of ["Knowledge Projection", "Direct Analysis", "影子运行"]) {
      assert.equal(userGuide.includes(retired), false, `docs/USER_GUIDE.md must not describe ${retired} as live`);
    }
    assert.ok(
      userGuide.includes("zy-mail knowledge search\\|read\\|write\\|write-confirmed\\|operation\\|projection"),
      "docs/USER_GUIDE.md must name the knowledge tools and chat-confirmed adapter",
    );
    for (const tool of ["search", "read", "write", "write-confirmed", "operation"]) {
      assert.ok(userGuide.includes(tool), `docs/USER_GUIDE.md must mention knowledge ${tool}`);
    }
    assert.match(userGuide, /没有候选审核或影子执行/);

  });
});

describe("T26 发布件：profile 同步、bundle 校验与迁移边界", () => {
  it("passes the published-artifact validation", () => {
    // The Skill is one tree: `skill/` is both the maintenance source and the
    // artifact, so there is no generated copy left to compare it against. What
    // still has to hold is that the artifact validates as it ships.
    const report = validatePublishedArtifact({ releaseRoot: PROJECT_ROOT });
    assert.equal(
      report.ok,
      true,
      JSON.stringify({
        errors: report.errors,
        forbidden_content: report.forbidden_content,
        sensitive: Array.isArray(report.sensitive_content) ? report.sensitive_content.slice(0, 3) : report.sensitive_content,
        skill: report.skill.ok,
      }),
    );
    assert.equal(report.skill.ok, true);
    assert.equal(report.contracts.ok, true);
  });

  it("documents the one-way switch and hands out an executable recovery action", () => {
    // One file: the shipped Skill is the only copy of this guidance, so there
    // is no generated twin left for a hand edit to diverge from.
    const published = readProjectFile("skill/references/knowledge-capture.md");

    for (const needle of ["MIGRATION_REQUIRED", "ACTIVATION_STATE_CONFLICT", "逆转换", "快照"]) {
      assert.ok(published.includes(needle), `the published Skill must state ${needle}`);
    }
    assert.match(published, /首次 V2 写入之前/);
    assert.match(published, /首次 V2 写入之后/);

    // Every error code and next_action named in the recovery table must exist
    // in the real contract; a doc-only action would be an instruction to do
    // something no entry understands.
    const section = published.split("## 错误与恢复")[1].split("\n## ")[0];
    assert.ok(section, "the Skill must publish an error-recovery section");
    const nextActions = new Set(
      JSON.parse(readProjectFile("schemas/knowledge-v2/error.schema.json")).properties.next_action.enum,
    );
    let rows = 0;
    for (const line of section.split("\n")) {
      if (!line.startsWith("| `")) continue;
      const columns = line.split("|").map((value) => value.trim());
      const codes = columns[1].replaceAll("`", "");
      const action = columns[2].replaceAll("`", "");
      for (const code of codes.split("/").map((value) => value.trim()).filter(Boolean)) {
        assert.ok(
          Object.hasOwn(KNOWLEDGE_ERROR_CATALOG, code),
          `the Skill names an error code the product does not have: ${code}`,
        );
      }
      assert.ok(nextActions.has(action), `the Skill names a next_action the schema does not allow: ${action}`);
      rows += 1;
    }
    assert.ok(rows >= 8, "the recovery table must cover the codes an operator actually meets");
  });

  it("keeps the knowledge tools and chat-confirmed adapter reachable from catalogue help", () => {
    const entry = COMMAND_CATALOG.find((item) => item.name === "knowledge");
    assert.ok(entry);
    const subcommands = entry.subcommands.map((item) => item.name.split(" ")[0]);
    assert.deepEqual([...subcommands].sort(), ["operation", "projection", "read", "search", "write", "write-confirmed"]);
    // The capability summary is the floor every subcommand shares; both write
    // adapters declare their side effects per subcommand.
    assert.equal(entry.sideEffectClass.includes("READ_LOCAL"), true);
    assert.deepEqual(entry.subcommandSideEffectClass.write, ["READ_LOCAL", "WRITE_LOCAL"]);
    assert.deepEqual(entry.subcommandSideEffectClass["write-confirmed"], ["READ_LOCAL", "WRITE_LOCAL"]);
    assert.deepEqual(entry.subcommandSideEffectClass.projection, ["READ_LOCAL"]);
  });
});
