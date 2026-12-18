import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadSourceCatalog } from "../src/upgrade/catalog.js";
import { withCandidateJob as withCommandInput, commandFileHash as fileHash } from "./helpers/upgrade-command-fixture.js";

// The public snapshot ships the current reviewable release only. Exercise the
// candidate command against that in-window V2 source.
const currentSource = { sourceVersion: loadSourceCatalog().releases.at(-1).version, variant: "fresh" };
const withCurrentInput = (callback, options = {}) => withCommandInput(callback, { ...currentSource, ...options });

test("candidate internal prepare and verify preserve the source and emit only a bounded receipt", async () => {
  await withCurrentInput(async ({ run, paths, jobRoot }) => {
    const before = fileHash(paths.db);
    const prepared = run("prepare");
    const diagnostic = existsSync(join(jobRoot, "verification.json")) ?
      JSON.stringify(JSON.parse(readFileSync(join(jobRoot, "verification.json"))).blocking_errors
        .map(({ code, check }) => ({ code, check }))) : "";
    assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr + diagnostic);
    assert.equal(prepared.payload.status, "ready");
    assert.equal(prepared.payload.data.phase, "verified");
    assert.equal(prepared.payload.data.job_id, "up_command");
    assert.equal(fileHash(paths.db), before);
    assert.ok(existsSync(join(jobRoot, "candidate.db")));
    assert.ok(existsSync(join(jobRoot, "acceptance.json")));
    assert.equal(existsSync(paths.activation_marker), false, "preparation never activates the candidate");
    assert.equal(prepared.payload.data.counts.external_writes, 0);
    const safeKeys = ["job_id", "phase", "counts", "report_path", "acceptance_hash"];
    assert.ok(Object.keys(prepared.payload.data).every(key => safeKeys.includes(key)));
    assert.doesNotMatch(prepared.stdout, /fixture@example|合成迁移邮件|合成迁移知识|长正文迁移样本/);
    const verified = run("verify");
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(verified.payload.status, "ready");
    assert.equal(verified.payload.data.acceptance_hash, prepared.payload.data.acceptance_hash);
  });
});

test("candidate command rejects wrong build identity, unknown flags and unbound home before snapshot writes", async () => {
  await withCurrentInput(async ({ run, input, inputPath, jobRoot }) => {
    const bad = structuredClone(input);
    bad.to.build_id = `sha256:${"0".repeat(32)}`;
    writeFileSync(inputPath, JSON.stringify(bad));
    let result = run("prepare");
    assert.notEqual(result.status, 0);
    assert.equal(result.payload.code, "UPGRADE_BUILD_CONFLICT", result.stderr);
    writeFileSync(inputPath, JSON.stringify(input));
    result = run("prepare", { extra: ["--force"] });
    assert.notEqual(result.status, 0);
    assert.equal(result.payload.code, "UPGRADE_INPUT_INVALID");
    result = run("prepare", { environment: { ZYMAIL_HOME: "" } });
    assert.notEqual(result.status, 0);
    assert.equal(result.payload.code, "UPGRADE_JOB_CONFLICT");
    assert.equal(existsSync(join(jobRoot, "snapshot.json")), false);
    assert.equal(existsSync(join(jobRoot, "candidate.db")), false);
  });
});

test("failed internal re-verification removes acceptance and returns no document or low-level messages", async () => {
  await withCurrentInput(async ({ run, jobRoot }) => {
    const initial = run("prepare");
    assert.equal(initial.status, 0, initial.stdout + initial.stderr);
    const acceptance = JSON.parse(readFileSync(join(jobRoot, "acceptance.json")));
    assert.ok(acceptance.acceptance_hash);
    writeFileSync(join(jobRoot, "candidate.db"), "synthetic corrupted candidate: PRIVATE_BODY");
    const result = run("verify");
    assert.notEqual(result.status, 0);
    assert.equal(result.payload.status, "failed");
    assert.equal(result.payload.data.acceptance_hash, undefined);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_BODY|SQLITE|fixture@example/);
    assert.equal(JSON.parse(readFileSync(join(jobRoot, "acceptance.json"))).acceptance_hash, undefined);
  });
});

test("a fresh job without an old runtime can prepare the candidate without creating the active database", async () => {
  await withCommandInput(async ({ run, paths, jobRoot }) => {
    assert.equal(existsSync(paths.db), false);
    const result = run("prepare");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.payload.status, "ready");
    assert.equal(result.payload.data.counts.checked, 0);
    assert.equal(existsSync(paths.db), false);
    assert.ok(existsSync(join(jobRoot, "candidate.db")));
  }, { fresh: true });
});
