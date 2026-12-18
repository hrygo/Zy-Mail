#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { machine, release, version } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assertReleaseDirectory } from "../src/release/artifacts.js";

const MANIFEST = "release-manifest.json";
const ARTIFACT_RECEIPT = "zymail-candidate-artifact.json";
const SMOKE_RECEIPT = "zymail-candidate-smoke.json";
const CANDIDATE_RECEIPT = "zymail-candidate-receipt.json";
const PHASES = ["environment", "dependencies", "build", "download", "artifacts", "upload", "browser", "smoke"];
const SHA256 = /^[0-9a-f]{64}$/;
const MACHINE_ARCH = { aarch64: "arm64", arm64: "arm64", amd64: "x64", x86_64: "x64", x64: "x64" };

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readCandidateArtifacts({ distDir, snapshot, platform, expectedManifestSha256 }) {
  const { files, manifest } = assertReleaseDirectory({ distDir, name: "zymail" });
  assert.equal(manifest.build.source_revision, snapshot, "candidate manifest source revision differs from checkout");
  const manifestSha256 = digest(readFileSync(join(distDir, MANIFEST)));
  if (expectedManifestSha256) {
    assert.equal(manifestSha256, expectedManifestSha256, "candidate manifest digest differs from build");
  }
  const bundleSuffix = platform === "win32" ? "-windows.zip" : "-macos-linux.tar.gz";
  const { file, sha256 } = manifest.artifacts.find(({ file }) => file.endsWith(bundleSuffix));
  return { files, manifest, artifact: { version: manifest.version, file, sha256, manifest_sha256: manifestSha256 } };
}

function checkoutRevision(ref) {
  return execFileSync("git", ["rev-parse", "--verify", ref], { encoding: "utf8", timeout: 10_000 }).trim();
}

function runnerContext(env) {
  return {
    snapshot: checkoutRevision("HEAD"),
    source_tree: checkoutRevision("HEAD^{tree}"),
    runner: {
      label: env.CANDIDATE_RUNNER,
      os: process.platform,
      os_version: version(),
      kernel_release: release(),
      arch: process.arch,
      machine: machine(),
      node: process.version,
    },
  };
}

function checkEnvironment(env) {
  const { snapshot, runner } = runnerContext(env);
  assert.equal(snapshot, env.GITHUB_SHA, "checkout revision differs from the workflow snapshot");
  assert.equal(runner.os, env.CANDIDATE_PLATFORM, "runner OS differs from the matrix target");
  assert.equal(runner.arch, env.CANDIDATE_ARCH, "Node architecture differs from the matrix target");
  assert.equal(MACHINE_ARCH[runner.machine.toLowerCase()], runner.arch, "Node is not running on its native architecture");
  assert.equal(env.RUNNER_ARCH?.toLowerCase(), runner.arch, "GitHub runner architecture differs from Node architecture");
  console.log(`Verified ${snapshot} on ${runner.label} with ${runner.node} (${runner.arch})`);
}

async function verifyArtifacts(env, mode) {
  const distDir = "dist";
  const expectedManifestSha256 = env.CANDIDATE_MANIFEST_SHA256;
  if (mode === "download") {
    assert.match(expectedManifestSha256 ?? "", SHA256, "build did not provide a valid manifest digest");
  }
  const policyMode = env.CANDIDATE_POLICY_MODE;
  const expectedPolicySha256 = env.CANDIDATE_POLICY_SHA256 || undefined;
  if (mode === "build" && policyMode === "enterprise") {
    assert.match(expectedPolicySha256 ?? "", SHA256, "build did not provide the enterprise policy package digest");
  }
  const { files, manifest, artifact } = readCandidateArtifacts({
    distDir,
    snapshot: env.GITHUB_SHA,
    platform: process.platform,
    expectedManifestSha256,
  });
  // The pre-install runner check and failure receipts also use this script.
  const { verifyCandidatePolicy } = await import("./github-enterprise-policy.mjs");
  artifact.policy = verifyCandidatePolicy({ distDir, manifest, mode: policyMode, expectedPolicySha256 }, env);
  writeFileSync(join(env.RUNNER_TEMP, ARTIFACT_RECEIPT), JSON.stringify(artifact));
  appendFileSync(env.GITHUB_OUTPUT, [
    `manifest-sha256=${artifact.manifest_sha256}`,
    `bundle=${artifact.file}`,
    "files<<EOF",
    ...files.map((file) => `${distDir}/${file}`),
    "EOF",
    "",
  ].join("\n"));
  console.log(`Verified ${files.length} candidate release files (${artifact.manifest_sha256})`);
}

function readReceipt(directory, name) {
  return JSON.parse(readFileSync(join(directory, name), "utf8"));
}

function smokeEvidence(directory, artifact, platform) {
  const smoke = readReceipt(directory, SMOKE_RECEIPT);
  assert.equal(smoke.ok, true, "native smoke receipt did not report success");
  assert.equal(smoke.version, artifact.version, "native smoke receipt does not match the candidate version");
  const evidence = {};
  for (const name of ["sqlite_runtime", "chromium_launch", "skill"]) {
    assert.equal(smoke[name], "ready", `native smoke receipt lacks ${name} evidence`);
    evidence[name] = smoke[name];
  }
  evidence.webui = "healthy";
  if (platform === "win32") {
    assert.equal(smoke.payload_source, "local_bundle", "bundled runtime was not exercised");
    assert.equal(smoke.payload_fallback, true, "npm dependency fallback was not verified");
    assert.equal(smoke.task_scheduler, "healthy-removed", "Task Scheduler lifecycle was not verified");
    assert.equal(smoke.credential_manager, "roundtrip-removed", "Credential Manager was not verified");
    evidence.payload_fallback = smoke.payload_fallback;
    evidence.task_scheduler = smoke.task_scheduler;
    evidence.credential_manager = smoke.credential_manager;
  }
  return evidence;
}

function recordReceipt(env) {
  const context = runnerContext(env);
  const phases = Object.fromEntries(PHASES.flatMap((phase) => {
    const outcome = env[`CANDIDATE_PHASE_${phase.toUpperCase()}`];
    return outcome ? [[phase, outcome]] : [];
  }));
  const artifact = phases.artifacts === "success" ? readReceipt(env.RUNNER_TEMP, ARTIFACT_RECEIPT) : null;
  const smoke = phases.smoke === "success" ? smokeEvidence(env.RUNNER_TEMP, artifact, context.runner.os) : null;
  if (env.CANDIDATE_STATUS === "success") assert.ok(artifact && smoke, "candidate is missing native smoke evidence");
  const receipt = {
    schema_version: 1,
    run_id: env.GITHUB_RUN_ID,
    run_attempt: env.GITHUB_RUN_ATTEMPT,
    ...context,
    artifact,
    phases,
    smoke,
    status: env.CANDIDATE_STATUS,
  };
  writeFileSync(join(env.RUNNER_TEMP, CANDIDATE_RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`);
  appendFileSync(env.GITHUB_STEP_SUMMARY, [
    `### Release candidate · ${context.runner.label} (${context.runner.arch})`,
    "",
    `Snapshot \`${context.snapshot}\` · tree \`${context.source_tree}\``,
    "",
    `**Result** ${receipt.status}`,
    "",
    ...Object.entries(phases).map(([phase, outcome]) => `- ${phase}: ${outcome}`),
    ...(artifact ? ["", `Bundle \`${artifact.file}\` · SHA-256 \`${artifact.sha256}\``, "",
      `Shared manifest SHA-256 \`${artifact.manifest_sha256}\``, "",
      `Policy \`${artifact.policy.mode}\` · ${artifact.policy.protected_recipients_count} protected recipients`] : []),
    "",
  ].join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , command, mode] = process.argv;
  if (command === "environment") checkEnvironment(process.env);
  else if (command === "artifacts" && ["build", "download"].includes(mode)) await verifyArtifacts(process.env, mode);
  else if (command === "record") recordReceipt(process.env);
  else throw new Error("Usage: github-ci-receipt.mjs environment | artifacts [build|download] | record");
}
