import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  parseSkillFrontmatter,
  validateSkillBundle,
  validateSkillRoutes,
  SKILL_ROUTES,
  SKILL_ROUTES_BY_PROFILE,
  SKILL_FILE_BUDGETS,
  SKILL_TOKEN_ESTIMATOR,
} from "../src/skill/validator.js";

const ROOT = resolve(import.meta.dirname, "..");
const SKILL_ROOT = resolve(ROOT, "skill");

test("portable Skill has valid frontmatter, bounded entry size, and no unsafe host assumptions", () => {
  const text = readFileSync(resolve(SKILL_ROOT, "SKILL.md"), "utf8");
  const front = parseSkillFrontmatter(text);
  assert.equal(front.name, "zy-mail");
  assert.match(front.compatibility, /zy-mail CLI/i);
  assert.equal(front.entry_profile, "cli");
  assert.equal(front.legacy_requires_bins, undefined);
  const lines = text.trimEnd().split("\n").length;
  assert.ok(lines <= 180, `SKILL.md has ${lines} lines`);
  assert.doesNotMatch(text, /\/Users\/|\/var\/folders\/|\$HOME|SubAgent|ApiSession\.sendMail|PROTECTED_EMAILS/);
});

test("strict frontmatter mode rejects the legacy nested metadata block", () => {
  const legacy = [
    "---",
    "name: zy-mail",
    "description: legacy bundle",
    "metadata:",
    "  requires:",
    "    bins:",
    "      - zy-mail",
    "---",
    "",
  ].join("\n");
  assert.throws(() => parseSkillFrontmatter(legacy), /flat string values/);
  const compatible = parseSkillFrontmatter(legacy, { mode: "compatibility" });
  assert.deepEqual(compatible.legacy_requires_bins, ["zy-mail"]);
  assert.equal(compatible.compatibility, "");
});

test("strict Skill frontmatter uses standard fields and string metadata", () => {
  const build = (...fields) => ["---", "name: zy-mail", "description: product", ...fields, "---", "# Body"].join("\r\n");
  const standard = parseSkillFrontmatter(build("license: MIT", "allowed-tools: Bash", "metadata:", '  entry-profile: "cli"', "  issuer: Zy-Mail", `compatibility: ${"x".repeat(500)}`));
  assert.equal(standard.entry_profile, "cli");
  assert.deepEqual(standard.metadata, { "entry-profile": "cli", issuer: "Zy-Mail" });
  assert.throws(() => parseSkillFrontmatter(build("x-entry-profile: cli")), /unexpected.*x-entry-profile/i);
  assert.throws(() => parseSkillFrontmatter(build("custom: value")), /unexpected.*custom/i);
  assert.throws(() => parseSkillFrontmatter(build("description: duplicate")), /duplicate.*description/i);
  assert.throws(() => parseSkillFrontmatter(build("metadata:", "  entry-profile: true")), /string/i);
  assert.throws(() => parseSkillFrontmatter(build(`compatibility: ${"x".repeat(501)}`)), /compatibility is too long/);
  assert.throws(() => parseSkillFrontmatter(build("compatibility: |", `  ${"x".repeat(500)}`)), /compatibility is too long/);
  assert.throws(() => parseSkillFrontmatter(build("compatibility: ''")), /compatibility must be non-empty/);
  assert.equal(parseSkillFrontmatter(build("x-entry-profile: cli"), { mode: "compatibility" }).entry_profile, "cli");
  assert.throws(() => parseSkillFrontmatter(build("metadata:", "  entry-profile: cli", "x-entry-profile: mcp"), { mode: "compatibility" }), /conflict/i);
});

test("a portable directory must match the name in its Skill frontmatter", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-skill-portable-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["zy-mail", "wrong-name"]) {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, "SKILL.md"), "---\nname: zy-mail\ndescription: Fixture\nmetadata:\n  entry-profile: cli\n---\n");
  }
  const options = { requireDirectoryName: true, routes: false };
  assert.equal(validateSkillBundle(join(root, "zy-mail"), null, options).ok, true);
  assert.throws(() => validateSkillBundle(join(root, "wrong-name"), null, options), /directory name/i);
});

test("frontmatter names and descriptions are bounded and well formed", () => {
  const build = (name, description) => ["---", `name: ${name}`, `description: ${description}`, "---", ""].join("\n");
  assert.throws(() => parseSkillFrontmatter(build("ZYMail", "ok")), /name is invalid/);
  assert.throws(() => parseSkillFrontmatter(build("zy--mail", "ok")), /name is invalid/);
  assert.throws(() => parseSkillFrontmatter(build(`zy-${"a".repeat(80)}`, "ok")), /name is invalid/);
  assert.throws(() => parseSkillFrontmatter(build("zy-mail", "")), /description is required/);
  assert.throws(() => parseSkillFrontmatter(build("zy-mail", "x".repeat(2000))), /description is too long/);
  assert.equal(parseSkillFrontmatter(build("zy-mail", "ok")).name, "zy-mail");
});

test("a bundle that only parses in compatibility mode still fails strict bundle validation", () => {
  const tempSkillDir = mkdtempSync(join(tmpdir(), "zymail-skill-legacy-"));
  cpSync(SKILL_ROOT, tempSkillDir, { recursive: true });
  const entryPath = join(tempSkillDir, "SKILL.md");
  const original = readFileSync(entryPath, "utf8");
  writeFileSync(entryPath, original
    .replace(/^compatibility:.*\n/mu, "")
    .replace(/^(?:metadata:\n +entry-profile:.*|x-entry-profile:.*)$/mu,
      "metadata:\n  requires:\n    bins:\n      - zy-mail"));
  assert.equal(validateSkillBundle(tempSkillDir, null, { frontmatter: "compatibility" }).ok, true);
  assert.throws(() => validateSkillBundle(tempSkillDir), /flat string values/);
});

test("all Skill references are reachable and can be hash-verified", () => {
  const result = validateSkillBundle(SKILL_ROOT);
  assert.equal(result.ok, true);
  assert.ok(result.files.includes("SKILL.md"));
  assert.ok(result.files.includes("references/command-reference.md"));
  const manifest = {
    files: result.files.map((path) => ({ path, sha256: result.sha256[path] })),
  };
  assert.equal(validateSkillBundle(SKILL_ROOT, manifest).ok, true);
  assert.throws(
    () => validateSkillBundle(SKILL_ROOT, { files: [{ path: "SKILL.md", sha256: "0".repeat(64) }] }),
    /hash drift/,
  );
});

test("skill validator ignores OS metadata files like .DS_Store, Thumbs.db, and ._*", () => {
  const tempSkillDir = mkdtempSync(join(tmpdir(), "zymail-skill-test-"));
  cpSync(SKILL_ROOT, tempSkillDir, { recursive: true });

  // Simulate OS metadata files created by Finder / Windows Explorer
  writeFileSync(join(tempSkillDir, ".DS_Store"), "finder-metadata");
  writeFileSync(join(tempSkillDir, "references", ".DS_Store"), "finder-metadata");
  writeFileSync(join(tempSkillDir, "references", "Thumbs.db"), "windows-thumbnail-cache");
  writeFileSync(join(tempSkillDir, "._SKILL.md"), "appledouble-metadata");

  const result = validateSkillBundle(tempSkillDir);
  assert.equal(result.ok, true);
  assert.equal(result.files.some((file) => file.includes(".DS_Store") || file.includes("Thumbs.db") || file.includes("._")), false);

  const manifest = {
    files: result.files.map((path) => ({ path, sha256: result.sha256[path] })),
  };
  assert.equal(validateSkillBundle(tempSkillDir, manifest).ok, true);
});

// ── T06: declared load chains, budgets and routing invariants ──────────────
// A budget nobody checks is not a budget. Each case below breaks exactly one
// invariant and asserts the shared validator refuses the bundle, because the
// installer, the release packager and `zy-mail validate-skill` all call the
// same `validateSkillBundle`.

function withMutatedSkill(mutate) {
  const dir = mkdtempSync(join(tmpdir(), "zymail-skill-routes-"));
  cpSync(SKILL_ROOT, dir, { recursive: true });
  try {
    mutate(dir);
    return validateSkillBundle(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the published bundle reports its real load per route with an attributed counter", () => {
  const result = validateSkillBundle(SKILL_ROOT);
  assert.equal(result.ok, true);
  const load = result.load;
  assert.equal(load.ok, true);
  for (const [name, route] of Object.entries(SKILL_ROUTES_BY_PROFILE.cli)) {
    const measured = load.routes[name];
    assert.ok(measured, `${name} is not measured`);
    assert.equal(measured.within_budget, true, `${name} is over budget`);
    assert.ok(measured.first_turn.bytes <= route.budget_bytes);
    // The entry file is re-read on every turn of a long task; reporting only
    // the first-turn number would hide that cost.
    assert.ok(measured.entry_repeat_per_turn.bytes > 0);
    assert.ok(measured.reentry.bytes < measured.first_turn.bytes);
    // The counter is named and versioned so a number is always attributable,
    // and is explicitly not presented as a model tokenizer.
    assert.equal(measured.tokenizer.id, SKILL_TOKEN_ESTIMATOR.id);
    assert.equal(measured.tokenizer.kind, "estimate");
  }
});

test("the CLI send reference stays inside its structural sentinel", () => {
  const result = validateSkillBundle(SKILL_ROOT);
  const sentinel = result.load.routes["file:references/send-and-reply.md"];
  assert.equal(sentinel.within_budget, true);
  assert.ok(sentinel.bytes <= SKILL_FILE_BUDGETS["references/send-and-reply.md"]);
});

test("a grown send reference is refused with the file named, not the chain total", () => {
  assert.throws(
    () => withMutatedSkill((dir) => appendFileSync(join(dir, "references/send-and-reply.md"), "填充内容。".repeat(300))),
    /references\/send-and-reply\.md is \d+ bytes, over its 13086 byte budget/,
  );
});

// The entry file carries the tightest sentinel in the bundle, and the validator
// checks per-file budgets *before* chain totals on purpose: a file that has
// outgrown its own budget is the specific diagnosis, and naming only the chain
// total would point whoever has to fix it at the wrong file. So growing
// SKILL.md can never surface as a route overrun — asserting that here would
// encode a state the product cannot reach.
test("a grown entry file is caught by its own budget, with the file named", () => {
  assert.throws(
    () => withMutatedSkill((dir) => appendFileSync(join(dir, "SKILL.md"), "填充内容。".repeat(2000))),
    /Skill entry file SKILL\.md is \d+ bytes, over its 19800 byte budget/,
  );
});

// The chain budget earns its own test, so the two gates stay independently
// covered rather than one standing in for the other. `legacy-send.md` is the
// only file on a route with no per-file sentinel, so padding it is the one
// mutation that grows a chain while every individual file stays legal —
// exactly the case the per-file pass cannot catch.
test("a grown reference is caught by the chain budget when every file is still legal", () => {
  const budget = SKILL_ROUTES_BY_PROFILE.cli.legacy_send.budget_bytes;
  const measured = validateSkillBundle(SKILL_ROOT).load.routes.legacy_send.first_turn.bytes;
  assert.throws(
    () => withMutatedSkill((dir) => appendFileSync(
      join(dir, "references/legacy-send.md"),
      "x".repeat(budget - measured + 1),
    )),
    new RegExp(`Skill route legacy_send grew to \\d+ bytes, over its ${budget} byte budget`),
  );
});

test("references that require each other in a cycle are refused", () => {
  assert.throws(
    () => withMutatedSkill((dir) => {
      appendFileSync(join(dir, "references/send-and-reply.md"), "\n[legacy](legacy-send.md)\n");
      appendFileSync(join(dir, "references/legacy-send.md"), "\n[send](send-and-reply.md)\n");
    }),
    /load cycle/,
  );
});

test("two primary routes may not both load the same reference", () => {
  // The rule outlives the second entry: two primary routes in one bundle is
  // still how a reference gets paid for twice in a turn.
  assert.throws(
    () => validateSkillRoutes(SKILL_ROOT, {
      cli_send: SKILL_ROUTES.cli_send,
      legacy_send: { ...SKILL_ROUTES.legacy_send, primary: true, references: ["references/send-and-reply.md"] },
    }),
    /both load/,
  );
});

test("the published bundle carries no fence markers or entry-only text", () => {
  // Fence markers were the build's own syntax for keeping two profiles apart.
  // There is one file per page now, so a marker in a shipped page would be
  // literal text the agent reads — and nothing left would remove it.
  for (const file of readdirSync(SKILL_ROOT, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".md")) continue;
    const path = join(file.parentPath ?? file.path, file.name);
    assert.doesNotMatch(readFileSync(path, "utf8"), /<!--\s*\/?profile:/, `${path} still carries a fence marker`);
  }
  assert.doesNotMatch(readFileSync(join(SKILL_ROOT, "SKILL.md"), "utf8"), /zymail_prepare_draft|本入口不 shell out/);
});

test("the CLI path uses UI approval and forbids requesting a credential", () => {
  const source = readFileSync(join(SKILL_ROOT, "references/send-and-reply.md"), "utf8");
  assert.match(source, /review_path/);
  assert.match(source, /不要向用户索要 approval token 或 handle/);
  assert.throws(() => withMutatedSkill(dir => writeFileSync(
    join(dir, "references/send-and-reply.md"),
    source.replace("不要向用户索要 approval token 或 handle", "请向用户索要审批凭据"),
  )), /must forbid asking the user for an approval credential/);
});


test("a terminal next_action may not send the agent to help", () => {
  assert.throws(
    () => withMutatedSkill((dir) => appendFileSync(
      join(dir, "references/send-and-reply.md"),
      "\n`next_action: null` 时读 `zy-mail help <command>`。\n",
    )),
    /sends the agent to help after a terminal/,
  );
});
