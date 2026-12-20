import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
// The delivery/approval implementations moved into the application layer in
// P3-04; the legacy `src/services/` paths are thin compatibility facades.
const DELIVERY = readFileSync(resolve(ROOT, "src/application/draft/draft-delivery-use-case.js"), "utf8");
const APPROVAL = readFileSync(resolve(ROOT, "src/application/draft/draft-approval-use-case.js"), "utf8");

/**
 * One stranded draft, four ways in.
 *
 * `recordOutcome` validates every field it is handed, and refuses the draft
 * outright when a field does not fit. A refusal there means no receipt, so the
 * draft stays in `sending` — where `draft cancel` refuses it and a resend would
 * duplicate. The delivery layer is therefore the only place that can guarantee
 * a value is acceptable before it is persisted.
 *
 * It does so with two different strategies, and this file exists to prove the
 * gap between them cannot open:
 *
 *   - `error_detail` is sanitised, because a truncated message is still useful.
 *   - identifiers are nulled out, because half an identifier is worse than none.
 *   - `error_code` is never derived from an upstream string at all.
 *
 * A checker that cries wolf gets switched off, so each rule below is paired
 * with a case that must be rejected — otherwise "everything passes" could just
 * mean the regex never matched anything.
 */
const constantOf = (source, name) => {
  const match = source.match(new RegExp(`const ${name} = (.+);`));
  assert.ok(match, `missing const ${name}`);
  return match[1].trim();
};
const numberOf = (source, name) => Number(constantOf(source, name));
const regexpOf = (source, name) => new RegExp(constantOf(source, name).replace(/^\/|\/[a-z]*$/g, ""));

const SAFE_IDENTIFIER = regexpOf(DELIVERY, "SAFE_IDENTIFIER");
const SAFE_FAILURE = regexpOf(DELIVERY, "SAFE_FAILURE");
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
const PATH_PATTERN = /[\\/]/u;
const UNPERSISTABLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

const MAX_IDENTIFIER_LENGTH = numberOf(APPROVAL, "MAX_IDENTIFIER_LENGTH");
const MAX_ERROR_CODE_LENGTH = numberOf(APPROVAL, "MAX_ERROR_CODE_LENGTH");
const MAX_RETRY_HINT = numberOf(APPROVAL, "MAX_RETRY_HINT");
const DELIVERY_RETRY_HINT = numberOf(DELIVERY, "MAX_RETRY_HINT");

test("the delivery layer's bounds are never looser than the ones it persists into", () => {
  const identifierMax = Number(SAFE_IDENTIFIER.source.match(/\{1,(\d+)\}/)?.[1] ?? 0);
  const failureMax = Number(SAFE_FAILURE.source.match(/\{1,(\d+)\}/)?.[1] ?? 0);
  assert.ok(identifierMax > 0, "the identifier bound must actually be parsed");
  assert.ok(failureMax > 0, "the failure-code bound must actually be parsed");
  assert.ok(identifierMax <= MAX_IDENTIFIER_LENGTH, `${identifierMax} > ${MAX_IDENTIFIER_LENGTH}`);
  assert.ok(failureMax <= MAX_ERROR_CODE_LENGTH, `${failureMax} > ${MAX_ERROR_CODE_LENGTH}`);
  assert.equal(DELIVERY_RETRY_HINT, MAX_RETRY_HINT);
});

test("every character the delivery layer accepts is one the approval layer also accepts", () => {
  const alphabet = "ABCabc019@._:+<>=-/\\ !\"'#%^&*()[]{}|~`?$;'\n\t\u0000\u001b\u007f中";
  const rejected = [...alphabet].filter(
    (ch) => SAFE_IDENTIFIER.test(ch) && (PATH_PATTERN.test(ch) || UNPERSISTABLE.test(ch)),
  );
  assert.deepEqual(rejected, []);
  // Teeth: the characters that must never survive.
  assert.equal(SAFE_IDENTIFIER.test("/"), false);
  assert.equal(SAFE_IDENTIFIER.test("\\"), false);
  assert.equal(SAFE_IDENTIFIER.test("\u001b"), false);
  assert.equal(SAFE_IDENTIFIER.test("a".repeat(600)), false);
  assert.equal(SAFE_IDENTIFIER.test("<abc.def@mail.example.com>"), true);
});

test("no delivery error code is ever built from an upstream string", () => {
  const literals = [...new Set([...DELIVERY.matchAll(/\berrorCode:\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]))];
  assert.ok(literals.length > 0, "the scan must find the literals, or it proves nothing");
  for (const code of literals) {
    assert.ok(CODE_PATTERN.test(code), `${code} would be refused by normalizeErrorCode`);
    assert.ok(code.length <= MAX_ERROR_CODE_LENGTH, `${code} exceeds ${MAX_ERROR_CODE_LENGTH}`);
  }
  // Teeth.
  assert.equal(CODE_PATTERN.test("ERR/FAIL"), false);
  assert.equal(CODE_PATTERN.test("DRAFT_DELIVERY_VERIFY_FAILED"), true);

  // The one non-literal is a local ternary; every branch must still be a literal
  // or null, or an upstream message would reach recordOutcome as an error code.
  const definition = DELIVERY.match(/const errorCode = ([\s\S]*?");/);
  assert.ok(definition, "expected a computed errorCode binding");
  const branches = definition[1]
    .replace(/"[A-Za-z0-9][A-Za-z0-9._:-]*"/g, "")
    .replace(/\bnull\b|\bverified\b/g, "")
    .replace(/attachmentMaterialization\?\.status|identifiers\.sentApiMid|identifiers\.sentRfcMessageId/g, "")
    .replace(/[?:()\s.=!|&<>]/g, "");
  assert.equal(branches, "", `unexpected expression in errorCode: ${JSON.stringify(branches)}`);
});
