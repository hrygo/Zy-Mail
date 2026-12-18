import assert from "node:assert/strict";
import test from "node:test";

import { ArgumentError, parseStrictArgs } from "../src/operations/args.js";

const SEARCH_SPEC = {
  options: {
    "--keyword": { type: "string", maxLength: 512 },
    "--keyword-mode": { type: "enum", values: ["phrase", "all_words"], default: "phrase" },
    "--from": { type: "string", maxLength: 320 },
    "--to": { type: "string", maxLength: 320 },
    "--since": { type: "date" },
    "--until": { type: "date" },
    "--level": { type: "enum", values: ["P0", "P1", "P2"] },
    "--has-action": { type: "boolean", default: false },
    "--include-body": { type: "boolean", default: false },
    "--direction": { type: "enum", values: ["inbound", "outbound"] },
    "--limit": { type: "integer", min: 1, max: 100, default: 30 },
    "--max-chars": { type: "integer", min: 1, max: 20000 },
    "--full": { type: "boolean", default: false },
  },
};

function rejects(tokens, spec = SEARCH_SPEC, message = /.*/s) {
  assert.throws(() => parseStrictArgs(tokens, spec), (error) => {
    assert.ok(error instanceof ArgumentError, `expected ArgumentError, got ${error}`);
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, message);
    return true;
  });
}

test("strict args reject unknown options instead of ignoring them", () => {
  rejects(["--bogus-option", "audit"], SEARCH_SPEC, /unknown option --bogus-option/);
  rejects(["--bogus"], SEARCH_SPEC, /unknown option --bogus/);
});

test("strict args reject out-of-range and non-numeric limits", () => {
  rejects(["--limit", "-1"], SEARCH_SPEC, /--limit must be >= 1/);
  rejects(["--limit", "0"], SEARCH_SPEC, /--limit must be >= 1/);
  rejects(["--limit", "101"], SEARCH_SPEC, /--limit must be <= 100/);
  rejects(["--limit", "abc"], SEARCH_SPEC, /--limit must be an integer/);
  rejects(["--limit", "10oops"], SEARCH_SPEC, /--limit must be an integer/);
  rejects(["--limit", "1.5"], SEARCH_SPEC, /--limit must be an integer/);
  rejects(["--max-chars", "20001"], SEARCH_SPEC, /--max-chars must be <= 20000/);
});

test("strict args accept boundaries and default values", () => {
  const low = parseStrictArgs(["--limit", "1"], SEARCH_SPEC);
  assert.equal(low.values["--limit"], 1);
  const high = parseStrictArgs(["--limit", "100"], SEARCH_SPEC);
  assert.equal(high.values["--limit"], 100);
  const defaults = parseStrictArgs([], SEARCH_SPEC);
  assert.equal(defaults.values["--limit"], 30);
  assert.equal(defaults.values["--keyword-mode"], "phrase");
  assert.equal(defaults.values["--full"], false);
  assert.equal(defaults.values["--has-action"], false);
});

test("strict args reject missing values, duplicates and bad enums", () => {
  rejects(["--limit"], SEARCH_SPEC, /--limit requires a value/);
  rejects(["--keyword", "--limit", "5"], SEARCH_SPEC, /--keyword requires a value/);
  rejects(["--limit", "5", "--limit", "6"], SEARCH_SPEC, /--limit was provided more than once/);
  rejects(["--level", "P3"], SEARCH_SPEC, /--level must be one of P0, P1, P2/);
  rejects(["--direction", "sideways"], SEARCH_SPEC, /--direction must be one of inbound, outbound/);
});

test("strict args validate real calendar dates", () => {
  rejects(["--since", "2026-13-01"], SEARCH_SPEC, /--since is not a real calendar date/);
  rejects(["--since", "2026-02-30"], SEARCH_SPEC, /--since is not a real calendar date/);
  rejects(["--since", "2026-9-1"], SEARCH_SPEC, /--since must be YYYY-MM-DD/);
  const ok = parseStrictArgs(["--since", "2026-02-28", "--until", "2026-12-31"], SEARCH_SPEC);
  assert.equal(ok.values["--since"], "2026-02-28");
  assert.equal(ok.values["--until"], "2026-12-31");
});

test("strict args support --name=value and boolean literals", () => {
  const inline = parseStrictArgs(["--limit=7", "--full"], SEARCH_SPEC);
  assert.equal(inline.values["--limit"], 7);
  assert.equal(inline.values["--full"], true);
  const literal = parseStrictArgs(["--full=false"], SEARCH_SPEC);
  assert.equal(literal.values["--full"], false);
  rejects(["--full=maybe"], SEARCH_SPEC, /--full accepts only true or false/);
});

test("strict args enforce positional slots", () => {
  const spec = {
    options: { "--limit": { type: "integer", min: 1, max: 100, default: 30 } },
    positionals: [{ name: "id", type: "integer", min: 1, required: true }],
  };
  const ok = parseStrictArgs(["42", "--limit", "5"], spec);
  assert.equal(ok.positionals.id, 42);
  assert.equal(ok.values["--limit"], 5);
  rejects([], spec, /id is required/);
  rejects(["abc"], spec, /id must be an integer/);
  rejects(["1", "2"], spec, /unexpected argument "2"/);
});

test("strict args report the offending path and allowed options", () => {
  try {
    parseStrictArgs(["--nope"], SEARCH_SPEC);
    assert.fail("expected a throw");
  } catch (error) {
    assert.equal(error.path, "--nope");
    assert.ok(Array.isArray(error.details.allowed));
    assert.ok(error.details.allowed.includes("--limit"));
  }
});

