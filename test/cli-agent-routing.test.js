import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("thread dry-run reports its audit file as a local write", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-thread-audit-"));
  try {
    mkdirSync(join(home, "data"));
    const seed = `import { createDatabase } from "./src/db/driver.js";
import { initSchema } from "./src/db/index.js";
const db = createDatabase(process.env.ZYMAIL_HOME + "/data/mail.db");
initSchema(db); db.close();`;
    const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", seed], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, ZYMAIL_HOME: home }, encoding: "utf8",
    });
    assert.equal(seeded.status, 0, seeded.stderr);
    for (const args of [["sync-threads", "--local"], ["backfill-threads"]]) {
      const result = spawnSync(process.execPath, [join(process.cwd(), "bin", "zy-mail.js"), ...args, "--dry-run", "--agent-json"], {
        cwd: process.cwd(), env: { ...process.env, HOME: home, ZYMAIL_HOME: home, NO_COLOR: "1" }, encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      const envelope = JSON.parse(result.stdout);
      assert.equal(envelope.side_effects.local_write, true);
      assert.equal(existsSync(envelope.data.audit_path), true);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an interrupted child does not invite replay of a possible write", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-child-failure-"));
  const repo = process.cwd();
  try {
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "scripts", "pipeline"), { recursive: true });
    copyFileSync(join(repo, "bin", "zy-mail.js"), join(root, "bin", "zy-mail.js"));
    copyFileSync(join(repo, "package.json"), join(root, "package.json"));
    for (const dir of ["src", "contracts", "node_modules"]) symlinkSync(join(repo, dir), join(root, dir), "junction");
    for (const file of ["check-node.js", "validate-skill.js"]) symlinkSync(join(repo, "scripts", file), join(root, "scripts", file), "file");
    for (const file of ["query-emails.js", "sync-threads.js"]) {
      writeFileSync(join(root, "scripts", "pipeline", file), 'if (process.argv.includes("--fixture-receipt")) console.log(JSON.stringify({code:"FIXTURE_REJECTED",error:"Rejected"})); process.exit(1);\n');
    }
    const run = (args) => {
      const result = spawnSync(process.execPath, [join(root, "bin", "zy-mail.js"), ...args, "--agent-json"], {
        cwd: root, env: { ...process.env, HOME: root, ZYMAIL_HOME: join(root, "home"), NO_COLOR: "1" }, encoding: "utf8",
      });
      assert.equal(result.status, 1, result.stderr);
      return JSON.parse(result.stdout);
    };
    const readFailure = run(["query", "search"]);
    assert.equal(readFailure.retryable, true);
    assert.notEqual(readFailure.code, "COMMAND_OUTCOME_UNKNOWN");
    const writeFailure = run(["sync-threads", "--local"]);
    assert.equal(writeFailure.retryable, false);
    assert.equal(writeFailure.code, "COMMAND_OUTCOME_UNKNOWN");
    assert.equal(writeFailure.next_action.code, "CHECK_OPERATION_STATUS");
    assert.match(writeFailure.message, /unknown/i);
    const explicit = run(["sync-threads", "--fixture-receipt"]);
    assert.equal(explicit.code, "FIXTURE_REJECTED");
    assert.equal(explicit.next_action, null);
    for (const flag of ["--reconcile=true", "--reconcile=false"]) {
      const delivery = run(["query", "delivery", flag]);
      assert.equal(delivery.side_effects.local_write, true);
      assert.equal(delivery.side_effects.remote_read, true);
      assert.equal(delivery.retryable, false);
      assert.equal(delivery.code, "COMMAND_OUTCOME_UNKNOWN");
    }
    assert.equal(run(["query", "contacts", "--remote=true"]).side_effects.remote_read, true);
    const preload = join(root, "spawn-failure.mjs");
    writeFileSync(preload, `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
childProcess.spawn = () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  process.nextTick(() => child.emit("error", Object.assign(new Error("fixture spawn failed"), { code: "EACCES" })));
  return child;
};
syncBuiltinESMExports();\n`);
    const failedSpawn = spawnSync(process.execPath, ["--import", preload, join(root, "bin", "zy-mail.js"), "sync-threads", "--agent-json"], {
      cwd: root, env: { ...process.env, HOME: root, ZYMAIL_HOME: join(root, "home"), NO_COLOR: "1" }, encoding: "utf8",
    });
    assert.equal(failedSpawn.status, 1, failedSpawn.stderr);
    assert.notEqual(JSON.parse(failedSpawn.stdout).code, "COMMAND_OUTCOME_UNKNOWN");
    const dryRun = run(["sync-threads", "--local", "--dry-run"]);
    assert.equal(dryRun.side_effects.local_write, true);
    assert.equal(dryRun.retryable, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pipeline aliases validate before dispatch and inline paths keep caller cwd", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-routing-"));
  const repo = process.cwd();
  try {
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "scripts", "pipeline"), { recursive: true });
    mkdirSync(join(root, "caller"));
    copyFileSync(join(repo, "bin", "zy-mail.js"), join(root, "bin", "zy-mail.js"));
    copyFileSync(join(repo, "package.json"), join(root, "package.json"));
    for (const dir of ["src", "contracts", "node_modules"]) symlinkSync(join(repo, dir), join(root, dir), "junction");
    for (const file of ["check-node.js", "validate-skill.js"]) symlinkSync(join(repo, "scripts", file), join(root, "scripts", file), "file");
    const child = 'console.log(JSON.stringify({status:"ready",received:process.argv.slice(2)}));\n';
    for (const file of ["run-all.js", "query-emails.js"]) writeFileSync(join(root, "scripts", "pipeline", file), child);
    const run = (args) => {
      const result = spawnSync(process.execPath, [join(root, "bin", "zy-mail.js"), ...args, "--agent-json"], {
        cwd: join(root, "caller"), env: { ...process.env, HOME: root, ZYMAIL_HOME: join(root, "home"), NO_COLOR: "1" }, encoding: "utf8",
      });
      return { result, envelope: JSON.parse(result.stdout) };
    };
    for (const args of [["deploy", "--dry-run"], ["mechanical", "--unknown"], ["daily", "--fetch", "--fetch"], ["init", "--fetch", "--no-fetch"], ["daily", "--fetch=1"], ["init", "2026-10-01", "2026-10-02"]]) {
      const { result, envelope } = run(args);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(envelope.code, "INVALID_ARGUMENT");
      assert.deepEqual(Object.values(envelope.side_effects), [false, false, false, false, false, false]);
    }
    assert.deepEqual(run(["daily", "2026-10-01", "--fetch"]).envelope.data.received, ["--mechanical", "--fetch", "2026-10-01"]);
    assert.deepEqual(run(["init", "--no-fetch"]).envelope.data.received, ["--init"]);
    assert.deepEqual(run(["mechanical", "--init", "--no-fetch"]).envelope.data.received, ["--mechanical", "--init"]);
    assert.deepEqual(run(["deploy", "--init"]).envelope.data.received, ["--deploy", "--init"]);
    const caller = realpathSync(join(root, "caller"));
    const received = run(["query", "search", "--input=relative.json", "--output", "relative.txt", "--attach=a.pdf,b.pdf", "--input=-", "--backup=/absolute.json"]).envelope.data.received;
    assert.deepEqual(received, ["search", `--input=${join(caller, "relative.json")}`, "--output", join(caller, "relative.txt"), `--attach=${join(caller, "a.pdf")},${join(caller, "b.pdf")}`, "--input=-", "--backup=/absolute.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
