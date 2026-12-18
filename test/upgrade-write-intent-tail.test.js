import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { loadSourceCatalog } from "../src/upgrade/catalog.js";
import { inspectInstallUpgrade } from "../src/install/upgrade.js";
import { readUpgradeJournal } from "../src/upgrade/journal.js";
import { commandFileHash } from "./helpers/upgrade-command-fixture.js";
import { withInterrupted, preflightArgs } from "./helpers/upgrade-resume-fixture.js";

const read = path => JSON.parse(readFileSync(path, "utf8"));
// Public snapshots ship the current reviewed source only. The write-intent tail
// is route-independent, so it runs against that in-window V2 source.
const currentSource = { sourceVersion: loadSourceCatalog().releases.at(-1).version, variant: "fresh" };

function interruptHook(jobRoot, markerPath, openedPath, journalPath, cut) {
  const hook = join(jobRoot, `write-intent-tail-${cut}.mjs`);
  writeFileSync(hook, `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const cut=${JSON.stringify(cut)};
const journal=${JSON.stringify(journalPath)};
const marker=${JSON.stringify(markerPath)};
const opened=${JSON.stringify(openedPath)};
const rename=fs.renameSync;
fs.renameSync=(...args)=>{
  const result=rename(...args);
  const target=args[1];
  if(cut==="write_intent_begin" && target===journal) {
    const state=JSON.parse(fs.readFileSync(journal,"utf8"));
    if(state.intent?.phase==="write_intent") process.kill(process.pid,"SIGKILL");
  }
  if(cut==="open_marker" && target===marker &&
     JSON.parse(fs.readFileSync(marker,"utf8")).status==="writes_enabled") {
    process.kill(process.pid,"SIGKILL");
  }
  if(cut==="opened_receipt" && target===opened) process.kill(process.pid,"SIGKILL");
  if(cut==="write_intent_complete" && target===journal) {
    const state=JSON.parse(fs.readFileSync(journal,"utf8"));
    if(state.phase==="write_intent" && !state.intent) process.kill(process.pid,"SIGKILL");
  }
  return result;
};
syncBuiltinESMExports();
`);
  return hook;
}

async function runToTailInterruption(ctx, cut) {
  const { adapters: ignored, ...args } = ctx.args;
  const markerPath = ctx.paths.activation_marker;
  const openedPath = join(ctx.jobRoot, "opened.json");
  const journalPath = join(ctx.jobRoot, "journal.json");
  const hook = interruptHook(ctx.jobRoot, markerPath, openedPath, journalPath, cut);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import {runInstallUpgrade} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-coordinator.js"))};
const result=await runInstallUpgrade({...${JSON.stringify(args)},adapters:{
  stopService:async()=>({ok:true,active:false}),
  inspectService:async()=>({active:false,registered:false,enabled:false}),
  startService:async()=>({ok:true,active:true,registered:true,enabled:true,healthy:true}),
  installSkill:async()=>({status:"skipped"}),
}});
console.log(JSON.stringify(result));
`], { cwd: ctx.runtimeRoot, env: { ...process.env, ZYMAIL_HOME: ctx.paths.home,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hook}` },
    encoding: "utf8", timeout: 120_000 });
  // open_marker / opened_receipt kill inside candidate open-writes, which the
  // coordinator surfaces as a failed candidate phase (no SIGKILL at top level).
  // write_intent begin/complete kills land on the parent journal rename.
  if (cut === "open_marker" || cut === "opened_receipt") {
    assert.equal(child.signal, null, `${cut}: child should exit, got ${child.stdout}${child.stderr}`);
    const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
    assert.equal(result.status, "failed", `${cut}: ${JSON.stringify(result)}`);
    assert.equal(result.phase, "recovery_required");
  } else {
    assert.equal(child.signal, "SIGKILL", `${cut}: expected SIGKILL, got ${child.stdout}${child.stderr}`);
  }
  const loaded = readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot });
  assert.ok(loaded.writeIntent.present, `${cut}: durable write intent must survive the kill`);
  assert.equal(loaded.writeIntent.valid, true, `${cut}: surviving write intent must stay verifiable`);
  assert.equal(loaded.journal.write_intent, true, `${cut}: journal flag must not be cleared by the kill`);
  return loaded;
}

for (const cut of ["write_intent_begin", "open_marker", "opened_receipt", "write_intent_complete"]) {
  test(`${cut} preserves active data behind recovery_required without restoring the old pair`, async () => {
    await withInterrupted(async ctx => {
      await runToTailInterruption(ctx, cut);
      const markerStatus = read(ctx.paths.activation_marker).status;
      assert.ok(["accepted", "writes_enabled"].includes(markerStatus),
        `unexpected marker status after ${cut}: ${markerStatus}`);
      const before = commandFileHash(ctx.paths.db);
      const gateExisted = existsSync(ctx.paths.maintenance_marker);
      const result = await ctx.runInstallUpgrade(ctx.args);
      // write_intent and later never auto-resumes to completion: the active
      // database may already have business writes, so recovery stays preserved.
      assert.equal(result.status, "failed", `${cut}: ${JSON.stringify(result)}`);
      assert.equal(result.phase, "recovery_required");
      assert.match(result.code, /^UPGRADE_/);
      assert.equal(result.rollback_allowed, false);
      assert.equal(commandFileHash(ctx.paths.db), before);
      assert.equal(read(ctx.paths.activation_marker).status, markerStatus);
      assert.equal(existsSync(ctx.paths.maintenance_marker), gateExisted);
      assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
    }, { deadParent: true, ...currentSource });
  });
}

test("post-intent business rows survive tail recovery without redelivery", async () => {
  await withInterrupted(async ctx => {
    await runToTailInterruption(ctx, "write_intent_begin");
    const revisionId = "kr_tail_resume";
    const deliveryId = "dl_tail_resume";
    let retainedRevision;
    let retainedAttempt;
    const db = createDatabase(ctx.paths.db);
    try {
      const prior = db.prepare("SELECT * FROM knowledge_revisions ORDER BY entry_id,revision_no DESC LIMIT 1").get();
      assert.ok(prior, "tail resume needs a seeded knowledge revision chain");
      const revision = { ...prior, revision_id: revisionId, parent_revision_id: prior.revision_id,
        revision_no: prior.revision_no + 1, action: "revise", title: "post-intent tail write",
        created_at: "2026-10-05T12:00:00.000Z" };
      const template = db.prepare("SELECT * FROM mail_delivery_attempts WHERE stage='unknown' LIMIT 1").get();
      assert.ok(template?.draft_id, "tail resume needs a seeded approval/unknown chain");
      const attempt = { ...template, delivery_id: deliveryId, request_id: "req_tail_resume",
        created_at: "2026-10-05T12:00:00.000Z", updated_at: "2026-10-05T12:00:00.000Z" };
      db.transaction(() => {
        for (const [table, row] of [["knowledge_revisions", revision], ["mail_delivery_attempts", attempt]]) {
          const keys = Object.keys(row);
          db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
            .run(...keys.map(key => row[key]));
        }
        db.prepare("UPDATE knowledge_entries SET current_revision_id=?,version=version+1 WHERE entry_id=?")
          .run(revisionId, prior.entry_id);
        db.prepare("UPDATE emails SET subject=? WHERE id=1").run("tail interruption write");
      })();
      retainedRevision = db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id=?").get(revisionId);
      retainedAttempt = db.prepare("SELECT * FROM mail_delivery_attempts WHERE delivery_id=?").get(deliveryId);
    } finally { db.close(); }
    const changed = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(commandFileHash(ctx.paths.db), changed);
    const check = createDatabase(ctx.paths.db, { readonly: true });
    try {
      assert.deepEqual(check.prepare("SELECT * FROM knowledge_revisions WHERE revision_id=?").get(revisionId),
        retainedRevision);
      assert.deepEqual(check.prepare("SELECT * FROM mail_delivery_attempts WHERE delivery_id=?").get(deliveryId),
        retainedAttempt);
      assert.equal(check.prepare("SELECT COUNT(*) AS count FROM mail_delivery_attempts WHERE request_id=?")
        .get("req_tail_resume").count, 1, "tail recovery must not repeat an unknown delivery");
    } finally { check.close(); }
  }, { deadParent: true, ...currentSource });
});

test("write-intent evidence conflicts stay preserved behind the gate", async () => {
  await withInterrupted(async ctx => {
    await runToTailInterruption(ctx, "write_intent_begin");
    const journalPath = join(ctx.jobRoot, "journal.json");
    const raw = readFileSync(journalPath, "utf8");
    assert.ok(raw.includes('"write_intent"'));
    // Corrupt the checksum without repairing it: inspection must stay read-only
    // and refuse to authorize any restoration.
    const corrupted = raw.slice(0, -2);
    writeFileSync(journalPath, corrupted);
    const intentPath = join(ctx.jobRoot, "write-intent.json");
    const intentRaw = readFileSync(intentPath, "utf8");
    writeFileSync(intentPath, intentRaw.slice(0, -2));
    const before = commandFileHash(ctx.paths.db);
    const gateExisted = existsSync(ctx.paths.maintenance_marker);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.match(result.code, /^UPGRADE_/);
    assert.equal(result.phase, "recovery_required");
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(existsSync(ctx.paths.maintenance_marker), gateExisted);
    assert.equal(readFileSync(journalPath, "utf8"), corrupted);
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
  }, { deadParent: true, ...currentSource });
});

test("a partial journal write keeps prior intent recoverable and the torn file read-only", async () => {
  await withInterrupted(async ctx => {
    await runToTailInterruption(ctx, "write_intent_begin");
    const journalPath = join(ctx.jobRoot, "journal.json");
    const before = readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot });
    assert.equal(before.journal.phase, "accepted");
    assert.equal(before.journal.intent?.phase, "write_intent");
    const raw = readFileSync(journalPath, "utf8");
    // A torn write: only the first half of the bytes reached disk.
    const torn = raw.slice(0, Math.floor(raw.length / 2));
    writeFileSync(journalPath, torn);
    const loaded = readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot });
    assert.equal(loaded.journal, null);
    assert.equal(loaded.code, "UPGRADE_RECOVERY_REQUIRED");
    const dbBefore = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(commandFileHash(ctx.paths.db), dbBefore);
    assert.equal(readFileSync(journalPath, "utf8"), torn, "inspection is read-only");
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
  }, { deadParent: true, ...currentSource });
});

test("a retained write-intent tail blocks competing jobs and read-only preflight", async () => {
  await withInterrupted(async ctx => {
    await runToTailInterruption(ctx, "write_intent_begin");
    const before = commandFileHash(ctx.paths.db);
    const competing = await ctx.runInstallUpgrade({ ...ctx.args, jobId: `up_${basename(ctx.jobRoot)}_tail` });
    assert.equal(competing.status, "failed");
    assert.match(competing.code ?? "", /^UPGRADE_/);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(
      existsSync(join(ctx.paths.home, "data", "upgrade", "jobs", `up_${basename(ctx.jobRoot)}_tail`, "journal.json")),
      false);
    // A write-intent tail is not a resumable pre-cutover job: preflight must
    // refuse with recovery_required instead of offering a resume handle.
    await assert.rejects(() => inspectInstallUpgrade(preflightArgs(ctx)),
      error => /^UPGRADE_/.test(error.code));
    assert.equal(commandFileHash(ctx.paths.db), before);
  }, { deadParent: true, ...currentSource });
});

for (const cut of ["completed_begin"]) {
  test(`${cut} preserves active data behind recovery_required without inventing completion`, async () => {
    await withInterrupted(async ctx => {
      const { adapters: ignored, ...args } = ctx.args;
      const journalPath = join(ctx.jobRoot, "journal.json");
      const completedPath = join(ctx.jobRoot, "completion.json");
      const hook = join(ctx.jobRoot, `completed-tail-${cut}.mjs`);
      writeFileSync(hook, `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const cut=${JSON.stringify(cut)};
const journal=${JSON.stringify(journalPath)};
const completed=${JSON.stringify(completedPath)};
const rename=fs.renameSync;
fs.renameSync=(...args)=>{
  const result=rename(...args);
  const target=args[1];
  if(cut==="completed_begin" && target===journal) {
    const state=JSON.parse(fs.readFileSync(journal,"utf8"));
    if(state.intent?.phase==="completed") process.kill(process.pid,"SIGKILL");
  }
  if(cut==="completion_receipt" && target===completed) process.kill(process.pid,"SIGKILL");
  return result;
};
syncBuiltinESMExports();
`);
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import {runInstallUpgrade} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-coordinator.js"))};
const result=await runInstallUpgrade({...${JSON.stringify(args)},adapters:{
  stopService:async()=>({ok:true,active:false}),
  inspectService:async()=>({active:false,registered:false,enabled:false}),
  startService:async()=>({ok:true,active:true,registered:true,enabled:true,healthy:true}),
  installSkill:async()=>({status:"skipped"}),
}});
console.log(JSON.stringify(result));
`], { cwd: ctx.runtimeRoot, env: { ...process.env, ZYMAIL_HOME: ctx.paths.home,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hook}` },
        encoding: "utf8", timeout: 120_000 });
      // completed_begin kills on the parent journal rename; completion_receipt
      // kills during the sealed completion write, surfaced as a failed run.
      if (cut === "completed_begin") {
        assert.equal(child.signal, "SIGKILL", child.stdout + child.stderr);
      } else {
        assert.equal(child.signal, null, child.stdout + child.stderr);
        const interrupted = JSON.parse(child.stdout.trim().split("\n").at(-1));
        assert.equal(interrupted.status, "failed");
        assert.equal(interrupted.phase, "recovery_required");
      }
      const loaded = readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot });
      assert.ok(loaded.writeIntent.present);
      assert.equal(loaded.writeIntent.valid, true);
      const before = commandFileHash(ctx.paths.db);
      const gateExisted = existsSync(ctx.paths.maintenance_marker);
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.status, "failed", `${cut}: ${JSON.stringify(result)}`);
      assert.equal(result.phase, "recovery_required");
      assert.equal(result.rollback_allowed, false);
      assert.equal(commandFileHash(ctx.paths.db), before);
      assert.equal(read(ctx.paths.activation_marker).status, "writes_enabled");
      assert.equal(existsSync(ctx.paths.maintenance_marker), gateExisted);
      // A torn completion write must never read back as a completed job.
      assert.equal(loaded.journal.phase === "completed" && loaded.journal.intent === null, false);
    }, { deadParent: true, ...currentSource });
  });
}

test("completed intent without completion receipt stays recovery_required", async () => {
  await withInterrupted(async ctx => {
    const { adapters: ignored, ...args } = ctx.args;
    const journalPath = join(ctx.jobRoot, "journal.json");
    const hook = join(ctx.jobRoot, "completed-intent-probe.mjs");
    writeFileSync(hook, `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const journal=${JSON.stringify(journalPath)};
const rename=fs.renameSync;
fs.renameSync=(...args)=>{
  const result=rename(...args);
  if(args[1]===journal) {
    const state=JSON.parse(fs.readFileSync(journal,"utf8"));
    if(state.intent?.phase==="completed") process.kill(process.pid,"SIGKILL");
  }
  return result;
};
syncBuiltinESMExports();
`);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import {runInstallUpgrade} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-coordinator.js"))};
await runInstallUpgrade({...${JSON.stringify(args)},adapters:{
  stopService:async()=>({ok:true,active:false}),
  inspectService:async()=>({active:false,registered:false,enabled:false}),
  startService:async()=>({ok:true,active:true,registered:true,enabled:true,healthy:true}),
  installSkill:async()=>({status:"skipped"}),
}});
`], { cwd: ctx.runtimeRoot, env: { ...process.env, ZYMAIL_HOME: ctx.paths.home,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hook}` },
      encoding: "utf8", timeout: 120_000 });
    assert.equal(child.signal, "SIGKILL", child.stdout + child.stderr);
    const loaded = readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot });
    assert.ok(loaded.writeIntent.present);
    assert.equal(loaded.writeIntent.valid, true);
    assert.equal(loaded.journal.intent?.phase, "completed");
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(result.rollback_allowed, false);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
  }, { deadParent: true, ...currentSource });
});

test("disk-full on the durable write-intent write keeps prior intent recoverable and retryable", async () => {
  await withInterrupted(async ctx => {
    const { adapters: ignored, ...args } = ctx.args;
    const hook = join(ctx.jobRoot, "write-intent-enospc.mjs");
    writeFileSync(hook, `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const write = fs.writeFileSync;
fs.writeFileSync = function (target, ...rest) {
  if (String(target).includes("write-intent.json")) {
    throw Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" });
  }
  return write.call(this, target, ...rest);
};
syncBuiltinESMExports();
`);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import {runInstallUpgrade} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-coordinator.js"))};
const result=await runInstallUpgrade({...${JSON.stringify(args)},adapters:{
  stopService:async()=>({ok:true,active:false}),
  inspectService:async()=>({active:false,registered:false,enabled:false}),
  startService:async()=>({ok:true,active:true,registered:true,enabled:true,healthy:true}),
  installSkill:async()=>({status:"skipped"}),
}});
console.log(JSON.stringify(result));
`], { cwd: ctx.runtimeRoot, env: { ...process.env, ZYMAIL_HOME: ctx.paths.home,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hook}` },
        encoding: "utf8", timeout: 120_000 });
    assert.equal(child.signal, null, child.stdout + child.stderr);
    const interrupted = JSON.parse(child.stdout.trim().split("\n").at(-1));
    assert.equal(interrupted.status, "failed");
    assert.equal(interrupted.phase, "recovery_required");
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
    const before = commandFileHash(ctx.paths.db);
    // The failed intent write left no intent file: write intent may already
    // have been opened, so a retry must stay preserved instead of inventing
    // completion or restoring the old pair.
    assert.equal(existsSync(join(ctx.jobRoot, "write-intent.json")), false);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(result.rollback_allowed, false);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
  }, { deadParent: true, ...currentSource });
});

test("a torn activation receipt after a completed switch refuses resume without touching data", async () => {
  await withInterrupted(async ctx => {
    const path = join(ctx.jobRoot, "activation.json");
    assert.ok(existsSync(path), "completed switch must have sealed an activation receipt");
    writeFileSync(path, '{"schema_version":');
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.match(result.code, /^UPGRADE_/);
    assert.equal(result.rollback_allowed, false);
    assert.equal(readFileSync(path, "utf8"), '{"schema_version":');
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
  }, { deadParent: true, completeSwitch: true, ...currentSource });
});
