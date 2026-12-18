import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const scriptsRoot = join(root, "scripts");

function scriptFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...scriptFiles(path));
    else if (/\.(?:js|mjs|cjs|sh)$/.test(entry)) out.push(path);
  }
  return out;
}

/**
 * An absolute home directory baked into a committed script.
 *
 * Fifteen files under `scripts/probes/` carried the literal
 * `/Users/<one developer>/Documents/Zy-Mail` as the root they imported and
 * spawned from. They passed on that machine and could only fail anywhere else,
 * which is the worst shape for a release gate: `run-probes.js` is step 8 of
 * `npm run verify`, and CI runs `npm run verify` on Linux, macOS and Windows.
 * On a checkout at any other path the dynamic `import()` of every one of those
 * probes resolves to nothing.
 *
 * The failure was invisible for a second reason. One of those probes was also
 * asserting against a fixture the hardcoded root could not reach, so its
 * green lines were reading an empty baseline -- see
 * `probe-attachment-idempotency.mjs`.
 *
 * Only `scripts/` is scanned. `test/` legitimately contains `/Users/...`
 * strings as fixtures for path blocking and redaction, and one src comment
 * uses `/Users/alice/` as an illustration; neither is a machine path, and
 * neither can break a checkout somewhere else.
 */
const HOME_PATH_PATTERN = /(?:\/Users\/[^/\s"']+|\/home\/[^/\s"']+|[A-Za-z]:\\+Users\\+[^\\\s"']+)/u;

test("no committed script hardcodes a home directory", () => {
  const offenders = [];
  for (const path of scriptFiles(scriptsRoot)) {
    const source = readFileSync(path, "utf8");
    source.split("\n").forEach((line, index) => {
      if (HOME_PATH_PATTERN.test(line)) {
        offenders.push(`${relative(root, path)}:${index + 1} ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `scripts must resolve their own location:\n${offenders.join("\n")}`);
});

test("every probe that needs the repository root derives it from its own URL", () => {
  const probeRoot = join(scriptsRoot, "probes");
  const offenders = [];
  for (const entry of readdirSync(probeRoot)) {
    if (!entry.startsWith("probe-") || !entry.endsWith(".mjs")) continue;
    const source = readFileSync(join(probeRoot, entry), "utf8");
    const declaresRoot = /\bconst (?:ROOT|REPO)\s*=/.test(source);
    if (!declaresRoot) continue;
    if (!/import\.meta\.url/.test(source)) {
      offenders.push(`${entry} declares a root without deriving it from import.meta.url`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("probe runner uses one bounded batch and retains every failure", async () => {
  const { runProbes } = await import("../scripts/lib/probe-runner.js");
  const root = mkdtempSync(join(tmpdir(), "zymail-probe-runner-"));
  try {
    const probeDir = join(root, "probes");
    const logDir = join(root, "logs");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(probeDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    const names = ["probe-a.mjs", "probe-b.mjs", "probe-c.mjs"];
    for (const name of names) writeFileSync(join(probeDir, name), "");
    for (const name of names) writeFileSync(join(logDir, `${name}.log`), `result for ${name}\n`);
    let scheduled = null;
    const result = await runProbes({
      probeDir,
      log: () => {},
      error: () => {},
      run: async (tasks, options) => {
        scheduled = { tasks, options };
        return tasks.map((task, index) => ({ name: task.name,
          exit_code: index === 1 || index === 2 ? 1 : 0,
          log_path: join(logDir, `${names[index]}.log`), duration_s: 0.01 }));
      },
    });
    assert.equal(scheduled.tasks.length, 3);
    assert.equal(scheduled.options.concurrency, 4);
    assert.equal(scheduled.options.isolated, true);
    assert.deepEqual(result.failures, ["probe-b.mjs", "probe-c.mjs"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
