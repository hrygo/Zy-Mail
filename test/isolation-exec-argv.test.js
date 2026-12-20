import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { isolationExecArgv } from "../src/cli/exec-argv.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUN_ALL = readFileSync(resolve(ROOT, "scripts/pipeline/run-all.js"), "utf8");
const ENTRY = readFileSync(resolve(ROOT, "src/adapters/cli/script-runner.js"), "utf8");

/**
 * The isolation preload has to reach every process that does work.
 *
 * `scripts/agent-eval/sandbox/preload.mjs` refuses network, credentials and
 * reads of the real mailbox, and says why: "one confused turn that reached a
 * send path would then talk to the enterprise mailbox." That guarantee is only
 * as good as the process tree it actually covers.
 *
 * Node's `spawn` and `execFileSync` both drop `process.execArgv`, and `spawn`
 * silently ignores an `execArgv` option, so an unhooked child is
 * indistinguishable from a guarded one — nothing reports an error. The CLI
 * entry and the daily orchestrator each spawn a further generation, and four
 * of the orchestrator's children reach the network or send externally.
 */
test("only the flags that establish isolation are carried, and only with a value", () => {
  assert.deepEqual(isolationExecArgv(["--import", "./p.mjs"]), ["--import", "./p.mjs"]);
  assert.deepEqual(isolationExecArgv(["--import=./p.mjs"]), ["--import=./p.mjs"]);
  assert.deepEqual(isolationExecArgv(["--require", "./p.cjs"]), ["--require", "./p.cjs"]);
  // A flag with no path after it is not an isolation preload; carrying it alone
  // would make the child fail to start.
  assert.deepEqual(isolationExecArgv(["--import"]), []);
  assert.deepEqual(isolationExecArgv(["--import", "--inspect"]), []);
  // Blanket inheritance would make the child fight the parent for the port.
  assert.deepEqual(isolationExecArgv(["--inspect", "9229", "--enable-source-maps"]), []);
  assert.deepEqual(isolationExecArgv([]), []);
  assert.deepEqual(isolationExecArgv(["--import", "./a.mjs", "--inspect", "9229", "--import", "./b.mjs"]),
    ["--import", "./a.mjs", "--import", "./b.mjs"]);
});

test("a child launched with the carried flags really does load the preload", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zymail-execargv-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "argv.json");
  const probe = join(dir, "probe.mjs");
  writeFileSync(join(dir, "p.mjs"), "export {};\n", "utf8");
  writeFileSync(probe, [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync(process.env.PROBE_OUT, JSON.stringify(process.execArgv));',
    "",
  ].join("\n"), "utf8");
  execFileSync(process.execPath, ["--import", "./p.mjs", probe], {
    encoding: "utf8", cwd: dir, env: { ...process.env, PROBE_OUT: out },
  });
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), ["--import", "./p.mjs"]);
});

test("there is one implementation, and both spawn sites use it", () => {
  // Two copies of the flag list would drift, and the drift is invisible.
  assert.match(ENTRY, /import \{ isolationExecArgv \} from "\.\/exec-argv\.js";/u);
  assert.match(RUN_ALL, /import \{ isolationExecArgv \} from "\.\.\/\.\.\/src\/cli\/exec-argv\.js";/u);
  assert.doesNotMatch(ENTRY, /ISOLATION_EXEC_ARGV_FLAGS/u);
  assert.doesNotMatch(RUN_ALL, /ISOLATION_EXEC_ARGV_FLAGS/u);
  // The prefix goes ahead of the script, which is the only position that works.
  assert.match(ENTRY, /spawn\(process\.execPath, \[\.\.\.isolationExecArgv\(\), scriptPath/u);
  assert.match(RUN_ALL, /command === process\.execPath\s*\n\s*\?\s*\[\.\.\.isolationExecArgv\(\), \.\.\.commandArgs\]\s*\n\s*:\s*commandArgs;/u);
});

test("the orchestrator has no way to spawn a child that skips the prefix", () => {
  const direct = [...RUN_ALL.matchAll(/(?:execFileSync|spawnSync|spawn)\s*\(\s*process\.execPath/gu)];
  assert.deepEqual(direct, [], "a node spawn outside run() would lose the preload");
  for (const script of ["fetch-unread.js", "fetch-sent.js", "sync-tasks.js"]) {
    assert.ok(RUN_ALL.includes(`scripts/pipeline/${script}`), `${script} is no longer spawned at all`);
  }
  // The legacy notification service runs in the orchestrator's preloaded process.
  assert.match(RUN_ALL, /return sendLegacyDailyNotification\(db, \{/u);
  assert.doesNotMatch(RUN_ALL, /scripts\/pipeline\/send-feishu\.js/u);
});
