import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "bench-one-command.js");

/**
 * A stand-in checkout whose CLI refuses to run anywhere but its own root.
 *
 * The bench harness used to spawn both sides with `cwd` pinned to the
 * repository running the script, so the baseline binary executed from inside
 * the candidate's working tree. That is not a neutral detail: anything
 * resolved relative to cwd — config lookup, skill discovery, plugin roots —
 * then reads the *other* tree's files. It inflated a real difference into a
 * phantom one on `query search` (+1.626 ms CI [0.839, 2.412] measured, versus
 * +0.787 ms CI [-0.521, 2.094] once each side ran in its own tree).
 *
 * Encoding the requirement in the fake CLI turns that into a test: if the
 * harness ever pins one cwd for both sides again, every run exits non-zero and
 * the failure count says so, instead of the regression being rediscovered by
 * hand in a later measurement.
 */
function fakeCheckout(label) {
  // macOS puts temporary directories behind a symlink (`/var` →
  // `/private/var`), and `process.cwd()` reports the resolved path. Embedding
  // the unresolved path would make every run look like a cwd mismatch.
  const root = realpathSync(mkdtempSync(join(tmpdir(), `zymail-bench-${label}-`)));
  mkdirSync(join(root, "src", "db"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    join(root, "src", "db", "index.js"),
    [
      // The harness seeds through this module, so the stand-in has to accept a
      // prepared statement and a row insert. Nothing is stored: the point of
      // this checkout is to observe cwd, not to be a real mailbox.
      "const stmt = { run() {}, all() { return []; }, get() { return {}; } };",
      'export function getDb() { return { prepare() { return stmt; }, exec() {} }; }',
      "export function initSchema() {}",
      "export function closeDb() {}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "bin", "zy-mail.js"),
    [
      "// Exits 0 only when started from this checkout's own root.",
      `const expected = ${JSON.stringify(root)};`,
      "if (process.cwd() !== expected) {",
      '  process.stderr.write(`wrong cwd: ${process.cwd()}\\n`);',
      "  process.exit(3);",
      "}",
      'process.stdout.write("{\\"ok\\":true}\\n");',
      "",
    ].join("\n"),
  );
  return root;
}

test("each side of a command A/B runs in its own checkout, not a shared cwd", () => {
  const baseline = fakeCheckout("base");
  const candidate = fakeCheckout("cand");
  try {
    const result = spawnSync(
      process.execPath,
      [SCRIPT, baseline, candidate, "--rounds", "2", "--", "query", "search"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(result.status, 0, `bench failed: ${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.sides[0].failures, 0, "baseline ran outside its own checkout");
    assert.equal(report.sides[1].failures, 0, "candidate ran outside its own checkout");
  } finally {
    rmSync(baseline, { recursive: true, force: true });
    rmSync(candidate, { recursive: true, force: true });
  }
});

test("the bench refuses to run without both roots and a command", () => {
  const missing = spawnSync(process.execPath, [SCRIPT, ROOT, "--rounds", "1"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /usage: bench-one-command\.js/);
});
