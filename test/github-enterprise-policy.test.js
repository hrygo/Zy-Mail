import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { unzipSync, zipSync } from "fflate";

import { createEnterprisePolicyArchive, decodeEnterprisePolicySecret, verifyCandidatePolicy } from "../scripts/github-enterprise-policy.mjs";
import { createOfflineBundle, OFFLINE_POLICY_DEFAULT_FILES, OFFLINE_REQUIRED_FILES } from "../src/install/offline.js";
import { packPolicyPackage, readPolicyPackageBytes } from "../src/policy/package.js";
import { loadInternalReleaseConfig, readCiEnterprisePolicy, writeInternalReleaseFiles } from "../src/release/internal-config.js";

const source = `profile:
  profile_id: enterprise-fixture
  webmail_url: https://mail.example.invalid/
  coremail_api_base: https://mail.example.invalid/coremail
  credential_service: email.test
  service_name: com.zymail.webui
policy:
  policy_version: 1.0.0
  protected_recipients:
    - protected@example.invalid
`;
const repositoryRoot = resolve(import.meta.dirname, "..");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zymail-test-actions-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "internal-release.yaml");
  writeFileSync(configPath, source);
  return { root, configPath };
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("the runner receipt entry point loads before npm installs dependencies", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-test-runner-preflight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(repositoryRoot, "src"), join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(repositoryRoot, "scripts", "github-ci-receipt.mjs"), join(root, "scripts", "github-ci-receipt.mjs"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", 'await import("./scripts/github-ci-receipt.mjs")'], {
    cwd: root, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("Actions Secret contains the enterprise profile and an empty list while preserving the local source", (t) => {
  const { configPath } = fixture(t);
  const local = loadInternalReleaseConfig({ configPath });
  const archive = createEnterprisePolicyArchive({ configPath });
  const decoded = decodeEnterprisePolicySecret(archive.toString("base64"));
  const { profile, policy } = readCiEnterprisePolicy(decoded);
  assert.deepEqual(profile, local.profile);
  assert.equal(policy.policy_version, local.policy.policy_version);
  assert.equal(local.policy.protected_recipients.length, 1);
  assert.deepEqual(policy.protected_recipients, []);
  assert.equal(readFileSync(configPath, "utf8"), source);
  assert.throws(() => decodeEnterprisePolicySecret(""), /Secret .* is required/);
  assert.throws(() => decodeEnterprisePolicySecret("AB=="), /canonical base64/);
  assert.throws(() => decodeEnterprisePolicySecret("A".repeat(48 * 1024 + 1)), /size limit/);
});

test("an enterprise candidate rejects a nonempty or noncanonical recipient policy before building", (t) => {
  const { root, configPath } = fixture(t);
  const inputDir = join(root, "input");
  const outputPath = join(root, "policy.zip");
  writeInternalReleaseFiles({ configPath, outputDir: inputDir });
  packPolicyPackage({ inputDir, outputPath, repositoryRoot });
  const original = readFileSync(outputPath);
  assert.throws(() => readCiEnterprisePolicy(original), /empty protected_recipients array/);

  const entries = unzipSync(createEnterprisePolicyArchive({ configPath }));
  const policyPath = "recipient-policy.json";
  const policyText = Buffer.from(entries[policyPath]).toString("utf8");
  entries[policyPath] = Buffer.from(policyText.replace("{\n", '{\n  "protected_recipients": ["protected@example.invalid"],\n'));
  const manifest = JSON.parse(Buffer.from(entries["manifest.json"]));
  manifest.files.find(({ path }) => path === policyPath).sha256 = sha256(entries[policyPath]);
  entries["manifest.json"] = Buffer.from(JSON.stringify(manifest));
  const tampered = Buffer.from(zipSync(entries));
  assert.deepEqual(readPolicyPackageBytes(tampered).policy.protected_recipients, []);
  assert.throws(() => readCiEnterprisePolicy(tampered), /canonical policy documents/);

  const result = spawnSync(process.execPath, ["scripts/github-enterprise-policy.mjs", "build"], {
    cwd: repositoryRoot,
    env: { CANDIDATE_POLICY_MODE: "enterprise", ZYMAIL_ENTERPRISE_POLICY_B64: original.toString("base64") },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "The enterprise policy ZIP, profile, or empty protected_recipients array failed validation.");
});

test("candidate verification checks the secret, manifest copies, and nested offline runtime", (t) => {
  const { root, configPath } = fixture(t);
  const archive = createEnterprisePolicyArchive({ configPath });
  const { policy, policyBytes, profileBytes } = readCiEnterprisePolicy(archive);
  const version = "1.0.1";
  const file = `zymail-${version}-windows.zip`;
  const offline = `packages/zymail-${version}-offline.tgz`;
  const policyPath = "policies/recipient-policy.json";
  const profilePath = "policies/product-profile.json";
  const sidecar = `packages/zymail-private-policy-${policy.policy_version}.zip`;

  function writeCandidate(runtimePolicy = policyBytes) {
    const runtimeFiles = [
      ...OFFLINE_REQUIRED_FILES.map((path) => [path, Buffer.from("fixture")]),
      [OFFLINE_POLICY_DEFAULT_FILES.policy, runtimePolicy],
      [OFFLINE_POLICY_DEFAULT_FILES.profile, profileBytes],
    ].map(([path, content]) => ({ path, content: Buffer.from(content), mode: 0o644 }));
    const entries = {
      [policyPath]: policyBytes,
      [profilePath]: profileBytes,
      [sidecar]: archive,
      [offline]: createOfflineBundle({ version, files: runtimeFiles }).archive,
    };
    const files = Object.entries(entries).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes) }));
    const manifest = { version, artifacts: [{ file }], bundle_files: { "macos-linux": [...files], windows: files } };
    writeFileSync(join(root, file), zipSync(entries));
    return { distDir: root, manifest, mode: "enterprise", expectedPolicySha256: sha256(archive) };
  }

  const options = writeCandidate();
  assert.deepEqual(verifyCandidatePolicy(options, {}), {
    mode: "enterprise", protected_recipients_count: 0, package_sha256: options.expectedPolicySha256,
  });
  const invalid = /Candidate policy files must match/;
  assert.throws(() => verifyCandidatePolicy({ ...options, expectedPolicySha256: "0".repeat(64) }, {}), invalid);
  options.manifest.bundle_files["macos-linux"].pop();
  assert.throws(() => verifyCandidatePolicy(options, {}), invalid);
  const nonempty = Buffer.from(JSON.stringify({ ...policy, protected_recipients: ["protected@example.invalid"] }));
  assert.throws(() => verifyCandidatePolicy(writeCandidate(nonempty), {}), invalid);
});
