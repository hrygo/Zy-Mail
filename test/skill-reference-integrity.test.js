import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";

import { COMMAND_CATALOG } from "../src/cli/command-catalog.js";

const ROOT = resolve(import.meta.dirname, "..");
const SKILL = join(ROOT, "skill");

const COMMANDS = new Set(COMMAND_CATALOG.map((command) => command.name));
const SUBCOMMANDS = new Map(COMMAND_CATALOG.map((command) => [
  command.name,
  new Set((command.subcommands ?? []).map((sub) => sub.name.split(" ")[0])),
]));

function markdownFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? markdownFiles(path) : [path];
  }).filter((path) => path.endsWith(".md"));
}

/**
 * The Skill is the agent's map. A link or a command name that does not exist
 * sends the agent somewhere dead, and it pays for that in a round trip before
 * it can tell the map was wrong.
 *
 * Both directions have been proven to fail on demand: injecting a dangling
 * link and an unknown command into a reference page makes each assertion fail.
 * The subcommand check is included only because it reports nothing on the
 * current 20 pages — a checker that cries wolf gets switched off, and it would
 * take the two real checks with it.
 */
test("every Skill reference link resolves", () => {
  const dangling = [];
  for (const file of markdownFiles(SKILL)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\]\(([^)#:]+\.md)(?:#[^)]*)?\)/g)) {
      if (!existsSync(resolve(dirname(file), match[1]))) {
        dangling.push(`${relative(ROOT, file)} -> ${match[1]}`);
      }
    }
  }
  assert.deepEqual(dangling, [], `\n${dangling.join("\n")}`);
});

test("each shipped reference is reachable from the entry Skill", () => {
  {
    const bundle = SKILL;
    const visited = new Set();
    const pending = [join(bundle, "SKILL.md")];
    while (pending.length > 0) {
      const file = pending.pop();
      if (visited.has(file)) continue;
      visited.add(file);
      for (const match of readFileSync(file, "utf8").matchAll(/\]\(([^)#:]+\.md)(?:#[^)]*)?\)/g)) {
        const target = resolve(dirname(file), match[1]);
        if (existsSync(target)) pending.push(target);
      }
    }
    const unreachable = markdownFiles(join(bundle, "references"))
      .filter((file) => !visited.has(file))
      .map((file) => relative(ROOT, file));
    assert.deepEqual(unreachable, [], `${relative(ROOT, bundle)} ships unreachable instructions`);
  }
});

test("the Skill declares the entry it describes", () => {
  // The distributed copy is the maintenance source now, so nothing but this
  // assertion stops a frontmatter edit from advertising an entry the product
  // does not have.
  const frontmatter = readFileSync(join(SKILL, "SKILL.md"), "utf8").split("---")[1] ?? "";
  assert.match(frontmatter, /^metadata:\s*\n +entry-profile:\s*cli$/mu);
  assert.doesNotMatch(frontmatter, /^x-entry-profile:/mu);
  assert.match(frontmatter, /^compatibility:\s*\S/mu);
});

test("every command the Skill names exists", () => {
  const unknown = [];
  for (const file of markdownFiles(SKILL)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/zy-mail ([a-z][a-z-]*)/g)) {
      if (!COMMANDS.has(match[1])) {
        unknown.push(`${relative(ROOT, file)} -> zy-mail ${match[1]}`);
      }
    }
  }
  assert.deepEqual(unknown, [], `\n${unknown.join("\n")}`);
});

test("every two-word command the Skill names has that subcommand", () => {
  const unknown = [];
  for (const file of markdownFiles(SKILL)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/zy-mail ([a-z][a-z-]*) ([a-z][a-z-]*)/g)) {
      const known = SUBCOMMANDS.get(match[1]);
      if (known && known.size > 0 && !known.has(match[2])) {
        unknown.push(`${relative(ROOT, file)} -> zy-mail ${match[1]} ${match[2]}`);
      }
    }
  }
  assert.deepEqual(unknown, [], `\n${unknown.join("\n")}`);
});
