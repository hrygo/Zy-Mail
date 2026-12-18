import assert from "node:assert/strict";
import test from "node:test";
import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";

const warning = "(node:123) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n";
const hint = "(Use `node --trace-warnings ...` to show where the warning was created)\n";

test("known SQLite runtime diagnostics are accepted with LF, CRLF, or no hint", () => {
  for (const stderr of ["", warning, warning + hint, (warning + hint).replaceAll("\n", "\r\n")]) {
    assert.equal(withoutSqliteExperimentalWarning(stderr), "");
  }
});

test("errors and unrelated warnings remain visible around a SQLite diagnostic", () => {
  const other = "(node:456) ExperimentalWarning: Some other feature is experimental\n";
  const error = "Error: database migration failed\n";
  assert.equal(withoutSqliteExperimentalWarning(other + warning + hint + error), other + error);
  assert.equal(withoutSqliteExperimentalWarning(error + warning + hint), error);
  assert.equal(withoutSqliteExperimentalWarning(other + hint), other + hint);
  assert.equal(withoutSqliteExperimentalWarning("prefix " + warning), "prefix " + warning);
});
