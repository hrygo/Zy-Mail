import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hashSourceValue } from "../../src/upgrade/catalog.js";
import { createUpgradeJournal } from "../../src/upgrade/journal.js";
import { withCandidateJob } from "./upgrade-command-fixture.js";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const seal = value => ({ ...value, record_hash: hashSourceValue(value) });
export async function withInterrupted(callback, { killAfterSwap = false, completeSwitch = false, deadParent = false,
  beforeCutover = false, fresh = false, sourceVersion = "1.17.0", variant = "legacy",
  originalService = { active: false, registered: false, enabled: false } } = {}) {
  await withCandidateJob(async ctx => {
    const paths = { zymailHome: ctx.paths.home, db: ctx.paths.db, appRoot: ctx.appRoot,
      currentLink: join(ctx.appRoot, "current"), previousLink: join(ctx.appRoot, "previous"),
      versionsDir: join(ctx.appRoot, "versions") };
    const log = () => createUpgradeJournal({ input: ctx.input, policy: ctx.policy });
    if (deadParent) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import {readFileSync,writeFileSync} from "node:fs";
import {runInstalledCandidatePhase} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-coordinator.js"))};
import {captureOriginalInstallAssets} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-service-recovery.js"))};
import {createUpgradeJournal} from ${JSON.stringify(join(ctx.runtimeRoot, "src/upgrade/journal.js"))};
import {hashSourceValue} from ${JSON.stringify(join(ctx.runtimeRoot, "src/upgrade/catalog.js"))};
const input = JSON.parse(readFileSync(${JSON.stringify(ctx.inputPath)}, "utf8"));
const policy = ${JSON.stringify(ctx.policy)};
const paths = ${JSON.stringify(paths)};
const gatePath = input.paths.maintenance_marker;
const gate = JSON.parse(readFileSync(gatePath, "utf8"));
writeFileSync(gatePath, JSON.stringify({...gate,parent_pid:process.pid}));
const body = {schema_version:1,job_id:${JSON.stringify(basename(ctx.jobRoot))},
  input_hash:hashSourceValue(input),runtime_identity:${JSON.stringify(read(ctx.runtimeIdentityPath))},
  original_assets:await captureOriginalInstallAssets({paths,input,policy}),
  original_service:${JSON.stringify(originalService)}};
writeFileSync(${JSON.stringify(join(ctx.jobRoot, "installation.json"))},
  JSON.stringify({...body,record_hash:hashSourceValue(body)}));
const log = () => createUpgradeJournal({input,policy});
log().begin("quiesced");log().complete("quiesced");log().begin("backed_up");
const phase = name => runInstalledCandidatePhase({phase:name,
  versionDir:${JSON.stringify(ctx.versionDir)}, inputPath:${JSON.stringify(ctx.inputPath)},home:input.paths.home});
await phase("prepare");
if (!${beforeCutover}) { log().begin("db_switched"); await phase("db-switch"); }
process.kill(process.pid,"SIGKILL");
`], { cwd: ctx.runtimeRoot, env: { ...process.env, ZYMAIL_HOME: ctx.paths.home },
        encoding: "utf8", timeout: 120_000 });
      assert.equal(child.signal, "SIGKILL", child.stdout + child.stderr);
    } else {
      writeFileSync(join(ctx.jobRoot, "installation.json"), JSON.stringify(seal({
        schema_version: 1, job_id: basename(ctx.jobRoot), input_hash: hashSourceValue(ctx.input),
        runtime_identity: read(ctx.runtimeIdentityPath),
        original_assets: await ctx.captureOriginalInstallAssets({ paths, input: ctx.input, policy: ctx.policy }),
        original_service: originalService,
      })));
      log().begin("quiesced"); log().complete("quiesced"); log().begin("backed_up");
      const prepared = ctx.run("prepare").payload;
      assert.equal(prepared.status, "ready", JSON.stringify(prepared));
      if (!beforeCutover) log().begin("db_switched");
      if (killAfterSwap) {
        const needsSwap = read(join(ctx.jobRoot, "prepared.json")).needs_swap;
        const switchedPath = needsSwap ? ctx.paths.db : ctx.paths.activation_marker;
        const hook = join(ctx.jobRoot, "kill-after-swap.mjs");
        writeFileSync(hook, `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const original = fs.renameSync;
fs.renameSync = (...args) => {
  const result = original(...args);
  if (args[1] === ${JSON.stringify(switchedPath)}) process.kill(process.pid, "SIGKILL");
  return result;
};
syncBuiltinESMExports();
`);
        const killed = spawnSync(process.execPath, [
          join(ctx.runtimeRoot, "scripts/pipeline/upgrade.js"), "--phase", "db-switch", "--input", ctx.inputPath,
        ], { cwd: ctx.runtimeRoot, encoding: "utf8", timeout: 120_000,
          env: { ...process.env, ZYMAIL_HOME: ctx.paths.home,
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${hook}` } });
        assert.equal(killed.signal, "SIGKILL", killed.stdout + killed.stderr);
        assert.equal(existsSync(join(ctx.jobRoot, "activation.json")), false);
        assert.equal(read(ctx.paths.activation_marker).status, needsSwap ? "activating" : "activated_readonly");
      } else if (!beforeCutover) {
        assert.equal(ctx.run("db-switch").payload.status, "ready");
      }
    }
    if (completeSwitch) {
      const activation = read(join(ctx.jobRoot, "activation.json"));
      log().complete("db_switched", { database_identity: activation.database_identity,
        activated_sha256: activation.activated_sha256 });
    }
    const events = [];
    const adapters = {
      inspectService: async () => ({ active: false, registered: false, enabled: false }),
      stopService: async () => { events.push("stop"); return { ok: true, active: false }; },
      startService: async ({ readonly }) => {
        events.push(readonly ? "readonly" : "normal");
        assert.equal(read(ctx.paths.activation_marker).status, readonly ? "activated_readonly" : "writes_enabled");
        return { ok: true, active: true, registered: true, enabled: true, healthy: true };
      },
      installSkill: async () => { events.push("skill"); return { status: "skipped" }; },
    };
    const args = { paths, inspection: { status: "ready", source: ctx.input.from,
      build: ctx.build, policy: ctx.policy }, jobId: basename(ctx.jobRoot), versionDir: ctx.versionDir, adapters };
    await callback({ ...ctx, installPaths: paths, args, adapters, events, log });
  }, { fresh, sourceVersion, variant });
}

export function preflightArgs(ctx) {
  return { paths: ctx.installPaths, version: ctx.build.target_version,
    packagePath: join(dirname(ctx.appRoot), "synthetic-candidate.tgz"), policy: ctx.policy, catalog: ctx.catalog,
    releaseManifest: { schema_version: 2, cli_version: ctx.build.target_version, build: ctx.buildSummary } };
}

