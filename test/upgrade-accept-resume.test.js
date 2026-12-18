import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { installAgentSkill } from "../src/install/skill.js";
import { inspectInstallUpgrade } from "../src/install/upgrade.js";
import { loadSourceCatalog } from "../src/upgrade/catalog.js";
import { commandFileHash } from "./helpers/upgrade-command-fixture.js";
import { withInterrupted, preflightArgs } from "./helpers/upgrade-resume-fixture.js";

const read = path => JSON.parse(readFileSync(path, "utf8"));
// Acceptance and resume are route-independent; run them against the current
// reviewed source this public snapshot can materialize.
const currentSource = { sourceVersion: loadSourceCatalog().releases.at(-1).version, variant: "fresh" };
async function withAcceptanceInterruption(cut, callback) {
  await withInterrupted(async ctx => {
    const home = join(ctx.paths.home, "agent-host-home");
    const sourceDir = join(ctx.jobRoot, "skill-source");
    mkdirSync(sourceDir);
    writeFileSync(join(sourceDir, "SKILL.md"), "---\nname: zy-mail\nx-entry-profile: cli\n---\nTarget Skill\n");
    const hosts = ["agents", "codex", "claude"];
    for (const host of hosts) {
      const path = join(home, `.${host}`, "skills", "zy-mail");
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "SKILL.md"), `Original ${host}\n`);
    }
    const skillOptions = { home, sourceDir, validate: false, onlyHosts: hosts };
    const { adapters: ignored, ...args } = ctx.args;
    const hook = join(ctx.jobRoot, "accept-interruption.mjs");
    writeFileSync(hook, `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const cut=${JSON.stringify(cut)};
const journal=${JSON.stringify(join(ctx.jobRoot, "journal.json"))};
const marker=${JSON.stringify(ctx.paths.activation_marker)};
const accepted=${JSON.stringify(join(ctx.jobRoot, "accepted.json"))};
const rename=fs.renameSync;
fs.renameSync=(...args)=>{
  const result=rename(...args);
  if(args[1]===journal) {
    const state=JSON.parse(fs.readFileSync(journal,"utf8"));
    if((cut==="runtime_complete" && state.phase==="runtime_switched" && !state.intent) ||
       (cut==="accepted_complete" && state.phase==="accepted" && !state.intent)) process.kill(process.pid,"SIGKILL");
  }
  if(cut==="accept_marker" && args[1]===marker &&
     JSON.parse(fs.readFileSync(marker,"utf8")).status==="accepted") process.kill(process.pid,"SIGKILL");
  if(cut==="accept_receipt" && args[1]===accepted) process.kill(process.pid,"SIGKILL");
  return result;
};
syncBuiltinESMExports();
`);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import {runInstallUpgrade} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-coordinator.js"))};
import {installAgentSkill} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/skill.js"))};
const result=await runInstallUpgrade({...${JSON.stringify(args)},adapters:{
  stopService:async()=>({ok:true,active:false}),
  inspectService:async()=>({active:false,registered:false,enabled:false}),
  startService:async()=>({ok:true,active:true,registered:true,enabled:true,healthy:true}),
  installSkill:({upgrade})=>installAgentSkill({...${JSON.stringify(skillOptions)},upgrade}),
}});
console.log(JSON.stringify(result));
`], { cwd: ctx.runtimeRoot, env: { ...process.env, ZYMAIL_HOME: ctx.paths.home,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hook}` }, encoding: "utf8", timeout: 120_000 });
    if (["runtime_complete", "accepted_complete"].includes(cut)) {
      assert.equal(child.signal, "SIGKILL", child.stdout + child.stderr);
    } else {
      assert.equal(child.status, 0, child.stdout + child.stderr);
      const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
      assert.equal(result.status, "failed");
      assert.equal(result.phase, "recovery_required");
    }
    assert.equal(existsSync(join(ctx.jobRoot, "write-intent.json")), false);
    const resumedArgs = { ...ctx.args, adapters: { ...ctx.adapters,
      startService: async ({ readonly }) => {
        ctx.events.push(readonly ? "readonly" : "normal");
        const status = read(ctx.paths.activation_marker).status;
        if (readonly) assert.ok(["activated_readonly", "accepted"].includes(status));
        else assert.equal(status, "writes_enabled");
        return { ok: true, active: true, registered: true, enabled: true, healthy: true };
      },
      installSkill: ({ upgrade }) => installAgentSkill({ ...skillOptions, upgrade }),
    } };
    await callback({ ...ctx, resumedArgs, skillOptions });
  }, { deadParent: true, ...currentSource });
}

for (const cut of ["runtime_complete", "accept_marker", "accept_receipt", "accepted_complete"]) {
  test(`${cut} SIGKILL resumes without reinstalling completed runtime or Skill copies`, async () => {
    await withAcceptanceInterruption(cut, async ctx => {
      const before = commandFileHash(ctx.paths.db);
      const inode = statSync(ctx.paths.db).ino;
      const pointers = [ctx.installPaths.currentLink, ctx.installPaths.previousLink].map(path => readlinkSync(path));
      const receipts = ["agents", "codex", "claude"].map(host => readFileSync(join(ctx.jobRoot, `skill-${host}.json`), "utf8"));
      const acceptedPath = join(ctx.jobRoot, "accepted.json");
      const accepted = existsSync(acceptedPath) ? readFileSync(acceptedPath, "utf8") : null;
      const inspection = await inspectInstallUpgrade(preflightArgs(ctx));
      assert.equal(inspection.recovery_job.job_id, basename(ctx.jobRoot));
      const result = await ctx.runInstallUpgrade(ctx.resumedArgs);
      assert.equal(result.status, "ready", JSON.stringify(result));
      assert.equal(result.recovered, true);
      assert.equal(commandFileHash(ctx.paths.db), before);
      assert.equal(statSync(ctx.paths.db).ino, inode);
      assert.deepEqual([ctx.installPaths.currentLink, ctx.installPaths.previousLink].map(path => readlinkSync(path)), pointers);
      assert.deepEqual(["agents", "codex", "claude"].map(host => readFileSync(join(ctx.jobRoot, `skill-${host}.json`), "utf8")), receipts);
      if (accepted) assert.equal(readFileSync(acceptedPath, "utf8"), accepted);
      assert.equal(read(join(ctx.jobRoot, "journal.json")).phase, "completed");
    });
  });
}

test("a corrupt acceptance receipt is retained and cannot be replaced during resume", async () => {
  await withAcceptanceInterruption("accept_receipt", async ctx => {
    const path = join(ctx.jobRoot, "accepted.json");
    const damaged = readFileSync(path, "utf8").replace("acceptance_hash", "foreign_field");
    writeFileSync(path, damaged);
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.resumedArgs);
    assert.equal(result.status, "failed");
    assert.match(result.code, /^UPGRADE_/);
    assert.equal(readFileSync(path, "utf8"), damaged);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(existsSync(join(ctx.jobRoot, "write-intent.json")), false);
    assert.equal(existsSync(ctx.paths.maintenance_marker), true);
  });
});

for (const damaged of ["runtime_receipt", "skill_copy", "accepted_marker"]) {
  test(`changed ${damaged} prevents acceptance resume without overwriting the edited asset`, async () => {
    await withAcceptanceInterruption(damaged === "accepted_marker" ? "accepted_complete" : "runtime_complete", async ctx => {
      const path = damaged === "runtime_receipt" ? join(ctx.jobRoot, "runtime.json")
        : damaged === "skill_copy" ? join(ctx.skillOptions.home, ".agents", "skills", "zy-mail", "SKILL.md")
          : ctx.paths.activation_marker;
      if (damaged === "skill_copy") writeFileSync(path, "Synthetic concurrent Skill edit\n");
      else {
        const record = read(path);
        if (damaged === "runtime_receipt") record.intent_hash = `sha256:${"f".repeat(64)}`;
        else record.acceptance_hash = `sha256:${"f".repeat(64)}`;
        writeFileSync(path, JSON.stringify(record));
      }
      const edited = readFileSync(path, "utf8");
      const before = commandFileHash(ctx.paths.db);
      const result = await ctx.runInstallUpgrade(ctx.resumedArgs);
      assert.equal(result.status, "failed");
      assert.match(result.code, /^UPGRADE_/);
      assert.equal(readFileSync(path, "utf8"), edited);
      assert.equal(commandFileHash(ctx.paths.db), before);
      assert.equal(existsSync(join(ctx.jobRoot, "write-intent.json")), false);
      assert.equal(ctx.events.includes("normal"), false);
    });
  });
}
