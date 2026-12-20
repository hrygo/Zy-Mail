import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { schemaForSubcommand } from "../src/cli/command-schemas.js";
import { PUBLIC_ID_PATTERN_SOURCE, isPublicId, newPublicId } from "../src/workspace/ids.js";

const PREFIXES = ["req", "rs", "dr", "kn", "kr", "sit", "ev", "kc"];

test("public id pattern accepts every prefix the workspace mints", () => {
  const pattern = new RegExp(PUBLIC_ID_PATTERN_SOURCE);
  for (const prefix of PREFIXES) {
    const id = newPublicId(prefix);
    assert.equal(pattern.test(id), true, `${id} must satisfy the shared pattern`);
    assert.equal(isPublicId(id, prefix), true);
  }
});

test("the advertised draft input schema accepts a request id the workspace mints", () => {
  const schema = schemaForSubcommand("draft", "create").input_schema;
  const pattern = new RegExp(schema.properties.request_id.pattern);
  assert.equal(pattern.test(newPublicId("req")), true);
});

test("the cli schema imports the shared pattern instead of redeclaring it", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../src/adapters/cli/command-schemas.js"), "utf8");
  assert.match(source, /PUBLIC_ID_PATTERN_SOURCE/);
  assert.equal(source.includes('"^[a-z][a-z0-9]_[a-z2-7]{26}$"'), false);
});
