#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";

import { OFFLINE_POLICY_DEFAULT_FILES, verifyOfflineArchive } from "../src/install/offline.js";
import { packPolicyPackage, readPolicyPackageBytes } from "../src/policy/package.js";
import { defaultProductProfileDocument } from "../src/product-profile.js";
import { INTERNAL_RELEASE_CONFIG, loadInternalReleaseConfig, readCiEnterprisePolicy,
  writeInternalReleaseDocuments } from "../src/release/internal-config.js";

const ROOT = resolve(import.meta.dirname, "..");
const SECRET = "ZYMAIL_ENTERPRISE_POLICY_B64";
const SECRET_SIZE_LIMIT = 48 * 1024;
const POLICY_FILE = "policies/recipient-policy.json";
const PROFILE_FILE = "policies/product-profile.json";
const POLICY_SIDECAR = /^packages\/zymail-private-policy-[0-9A-Za-z.+-]+\.zip$/;

class EnterprisePolicyError extends Error {}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function createEnterprisePolicyArchive({ configPath = join(ROOT, INTERNAL_RELEASE_CONFIG) } = {}) {
  const tempRoot = realpathSync(tmpdir());
  const temp = relative(realpathSync(ROOT), tempRoot);
  if (!isAbsolute(temp) && temp !== ".." && !temp.startsWith(`..${sep}`)) {
    throw new EnterprisePolicyError("The temporary directory must be outside the source repository.");
  }
  const { profile, policy } = loadInternalReleaseConfig({ configPath });
  const workspace = mkdtempSync(join(tempRoot, "zymail-actions-policy-"));
  try {
    const inputDir = join(workspace, "policy");
    writeInternalReleaseDocuments({ outputDir: inputDir, profile, policy: { ...policy, protected_recipients: [] } });
    const outputPath = join(workspace, "policy.zip");
    packPolicyPackage({ inputDir, outputPath, repositoryRoot: ROOT });
    const archive = readFileSync(outputPath);
    readCiEnterprisePolicy(archive);
    return archive;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

export function decodeEnterprisePolicySecret(encoded) {
  if (!encoded) throw new EnterprisePolicyError(`The private repository Actions Secret ${SECRET} is required.`);
  if (encoded.length > SECRET_SIZE_LIMIT) throw new EnterprisePolicyError("The enterprise policy Secret exceeds the size limit.");
  const archive = Buffer.from(encoded, "base64");
  if (archive.toString("base64") !== encoded) throw new EnterprisePolicyError("The enterprise policy Secret is not canonical base64.");
  return archive;
}

function maskEnterpriseProfile(profile, env = process.env) {
  if (env.GITHUB_ACTIONS !== "true") return;
  const values = new Set([
    profile.profile_id, profile.webmail_url, profile.coremail_api_base,
    profile.credential_service, profile.service_name,
    new URL(profile.webmail_url).hostname, new URL(profile.coremail_api_base).hostname,
  ]);
  for (const value of values) {
    const escaped = value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(`::add-mask::${escaped}`);
  }
}

export function verifyCandidatePolicy({ distDir, manifest, mode, expectedPolicySha256 }, env = process.env) {
  try {
    assert.ok(mode === "enterprise" || mode === "sanitized");
    const windows = manifest.artifacts.find(({ file }) => file.endsWith("-windows.zip"));
    const names = manifest.bundle_files.windows.filter(({ path }) => POLICY_SIDECAR.test(path));
    assert.equal(names.length, 1);
    const sidecar = names[0].path;
    const offline = `packages/zymail-${manifest.version}-offline.tgz`;
    const files = new Set([POLICY_FILE, PROFILE_FILE, sidecar, offline]);
    const entries = unzipSync(readFileSync(join(distDir, windows.file)), { filter: ({ name }) => files.has(name) });
    const archive = entries[sidecar];
    const options = { appVersion: manifest.version };
    const { profile, policy, profileBytes, policyBytes } = mode === "enterprise"
      ? readCiEnterprisePolicy(archive, options) : readPolicyPackageBytes(archive, options);
    assert.equal(policy.protected_recipients.length, 0);
    if (mode === "sanitized") {
      assert.equal(profile.profile_id, defaultProductProfileDocument().profile_id);
      assert.equal(policy.policy_version, "0.0.0");
    }
    assert.ok(Buffer.from(policyBytes).equals(entries[POLICY_FILE]));
    assert.ok(Buffer.from(profileBytes).equals(entries[PROFILE_FILE]));
    assert.equal(sidecar, `packages/zymail-private-policy-${policy.policy_version}.zip`);
    const packageSha256 = sha256(archive);
    if (expectedPolicySha256 !== undefined) assert.equal(packageSha256, expectedPolicySha256);

    const runtime = verifyOfflineArchive(Buffer.from(entries[offline]), { expectedVersion: manifest.version });
    assert.ok(runtime.ok);
    const runtimePolicy = runtime.entries.find(({ path }) => path === OFFLINE_POLICY_DEFAULT_FILES.policy);
    const runtimeProfile = runtime.entries.find(({ path }) => path === OFFLINE_POLICY_DEFAULT_FILES.profile);
    assert.ok(runtimePolicy?.content.equals(policyBytes));
    assert.ok(runtimeProfile?.content.equals(profileBytes));

    // Both platform manifests declare the same policy files and offline runtime.
    // The release smoke verifies each archive against its manifest.
    for (const path of files) {
      const bytes = entries[path];
      const hash = sha256(bytes);
      for (const bundle of ["macos-linux", "windows"]) {
        const declared = manifest.bundle_files[bundle].filter((entry) => entry.path === path);
        assert.equal(declared.length, 1);
        assert.equal(declared[0].sha256, hash);
        assert.equal(declared[0].bytes, bytes.length);
      }
    }
    if (mode === "enterprise") maskEnterpriseProfile(profile, env);
    return { mode, protected_recipients_count: 0, package_sha256: packageSha256 };
  } catch {
    // Parsing diagnostics may contain private document values.
    throw new Error("Candidate policy files must match the release manifests, the expected policy package, and the empty contacts requirement.");
  }
}

function gh(args, input) {
  return spawnSync("gh", args, { input, encoding: "utf8", stdio: "pipe", timeout: 30_000 });
}

function setSecret(repo) {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u.test(repo)) {
    throw new EnterprisePolicyError("Specify the private GitHub repository as OWNER/REPO.");
  }
  const result = gh(["api", "--hostname", "github.com", `repos/${repo}`]);
  const target = result.status === 0 ? JSON.parse(result.stdout) : null;
  if (target?.private !== true || target.default_branch !== "main" || target.permissions?.admin !== true
      || target.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw new EnterprisePolicyError("GitHub must confirm the target is private, has default branch main, and grants repository admin access.");
  }
  const archive = createEnterprisePolicyArchive();
  const encoded = archive.toString("base64");
  decodeEnterprisePolicySecret(encoded);
  const upload = gh(["secret", "set", SECRET, "--app", "actions", "--repo", `github.com/${repo}`], encoded);
  if (upload.status !== 0) throw new EnterprisePolicyError("GitHub could not store the Actions Secret.");
  console.log(JSON.stringify({ status: "stored", secret: SECRET, sha256: sha256(archive), protected_recipients_count: 0 }));
}

async function buildCandidate() {
  const mode = process.env.CANDIDATE_POLICY_MODE;
  const encoded = process.env[SECRET];
  delete process.env[SECRET];
  const { buildRelease } = await import("./build-release.js");
  if (mode === "sanitized") {
    await buildRelease({ verify: false, skipInternalConfig: true });
    return;
  }
  if (mode !== "enterprise") throw new EnterprisePolicyError("Candidate policy mode must be enterprise or sanitized.");
  const archive = decodeEnterprisePolicySecret(encoded);
  let profile;
  try {
    ({ profile } = readCiEnterprisePolicy(archive));
  } catch {
    throw new EnterprisePolicyError("The enterprise policy ZIP, profile, or empty protected_recipients array failed validation.");
  }
  maskEnterpriseProfile(profile);
  await buildRelease({ verify: false, internalPolicyPackage: archive });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `policy-package-sha256=${sha256(archive)}\n`);
  }
  console.log("Built enterprise candidate with an empty protected_recipients array.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, repo, ...extra] = process.argv.slice(2);
  try {
    if (command === "set-secret" && repo && extra.length === 0) setSecret(repo);
    else if (command === "build" && !repo) await buildCandidate();
    else throw new EnterprisePolicyError("Usage: github-enterprise-policy.mjs set-secret OWNER/REPO | build");
  } catch (error) {
    console.error(error instanceof EnterprisePolicyError ? error.message : "The enterprise policy operation failed.");
    process.exitCode = 1;
  }
}
