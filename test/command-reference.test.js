import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { COMMAND_CATALOG } from "../src/cli/command-catalog.js";
import { commandReferencesMatch, generateCommandReference } from "../scripts/generate-command-reference.js";

const ROOT = resolve(import.meta.dirname, "..");
const OUTPUT = resolve(ROOT, "skill/references/command-reference.md");

test("checked-in command reference is generated from the catalog", () => {
  const reference = readFileSync(OUTPUT, "utf8");
  assert.equal(reference, generateCommandReference(COMMAND_CATALOG));
  for (const command of COMMAND_CATALOG) {
    assert.match(reference, new RegExp(`## zy-mail ${command.name}`));
    assert.match(reference, new RegExp(command.supportsAgentJson ? "supports --agent-json: yes" : "supports --agent-json: no"));
  }
});

test("command reference comparison accepts CRLF checkouts but rejects content drift", () => {
  const generated = generateCommandReference(COMMAND_CATALOG);
  const crlfCheckout = generated.replaceAll("\n", "\r\n");
  assert.equal(commandReferencesMatch(crlfCheckout, generated), true);
  assert.equal(commandReferencesMatch(`${crlfCheckout}stale`, generated), false);
});
