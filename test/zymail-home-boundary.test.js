import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "bin", "zy-mail.js");

/**
 * ZYMAIL_HOME is a privacy boundary, not a convenience.
 *
 * `process.env.ZYMAIL_HOME || default` treats "" as absent, so a harness that
 * computed an empty value silently got `~/.zymail` — the operator's real
 * mailbox. Every command then answered confidently from real mail, which is
 * precisely what pointing the variable elsewhere was meant to prevent, and
 * nothing anywhere reported a problem.
 *
 * This is not hypothetical: a broken test fixture that failed to set the
 * variable returned real recipient names and corporate addresses in its output
 * while the run still looked green.
 */
const run = (zYmailHome, extraEnv = {}) => {
  const env = { ...process.env, NO_COLOR: "1", ZYMAIL_POLICY_TEST: "1", ...extraEnv };
  if (zYmailHome === undefined) delete env.ZYMAIL_HOME;
  else env.ZYMAIL_HOME = zYmailHome;
  try {
    const stdout = execFileSync(process.execPath, [CLI, "query", "stats", "--agent-json"], {
      encoding: "utf8", cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout };
  } catch (error) {
    return { ok: false, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
};

test("an explicitly empty ZYMAIL_HOME refuses instead of reading the real mailbox", () => {
  for (const value of ["", "   "]) {
    const result = run(value);
    assert.equal(result.ok, false, `ZYMAIL_HOME=${JSON.stringify(value)} must not succeed`);
    // The message has to name the variable and the path being refused, or the
    // reader cannot tell a misconfiguration from a broken install.
    assert.match(result.stderr, /ZYMAIL_HOME/u);
    assert.match(result.stderr, /is set but empty/u);
    assert.ok(
      result.stderr.includes(join(homedir(), ".zymail")),
      "the refusal must name the real mailbox it declined to use",
    );
  }
});

test("the refusal is a real stop, not an empty success envelope", () => {
  // Before the fix this returned status "ready" carrying the real mailbox's own
  // counts. Asserting on the absence of a parsed envelope keeps that from
  // coming back as a quiet success.
  const result = run("");
  const parsed = (() => {
    try { return JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))); } catch { return null; }
  })();
  assert.equal(parsed, null, "an empty ZYMAIL_HOME must not produce a success envelope");
});

test("a real directory and an unset variable both still work", () => {
  // A non-existent directory fails on its own terms, which is the behaviour
  // that was already correct and must not change.
  const empty = run(join(tmpdir(), "zymail-home-boundary-absent"));
  assert.equal(empty.ok, false);
  assert.match(empty.stdout + empty.stderr, /DB_NOT_INITIALIZED|not initialized/u);

  // Unset keeps the documented default, and resolution must not need a mailbox.
  // ZYMAIL_HOME is removed explicitly rather than inherited: the test runner
  // sets it for the whole suite to isolate every other case, so relying on the
  // ambient environment made this assertion unsatisfiable — the child saw the
  // runner's temp home and could never observe the default.
  const { ZYMAIL_HOME: _ignoredHome, ...inheritedEnv } = process.env;
  const home = execFileSync(process.execPath, ["--input-type=module", "-e",
    'const { paths } = await import("./src/paths.js"); console.log(paths.home);'],
  { encoding: "utf8", cwd: ROOT, env: { ...inheritedEnv, NO_COLOR: "1" } });
  assert.equal(home.trim(), join(homedir(), ".zymail"));
});
