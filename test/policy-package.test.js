import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { unzipSync, zipSync } from "fflate";

import {
  getPolicyStatus,
  installPolicyPackage,
  loadRecipientPolicy,
  packPolicyPackage,
  rollbackPolicy,
} from "../src/policy/package.js";
import { loadProductProfile } from "../src/product-profile.js";

function sourcePolicy(root, version, recipients) {
  writeFileSync(join(root, "recipient-policy.json"), JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: version,
    protected_recipients: recipients,
  }, null, 2) + "\n");
}

test("packing refuses to guess the repository root", () => {
  // The repository root guards a security boundary: policy input, output and
  // signing key must all sit outside it. It used to default to process.cwd(),
  // which made the boundary depend on the directory the host happened to
  // launch from — correct at the repo root, silently permissive anywhere else.
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-root-"));
  const source = join(root, "source");
  mkdirSync(source);
  sourcePolicy(source, "1.0.0", ["protected@example.invalid"]);

  assert.throws(
    () => packPolicyPackage({ inputDir: source, outputPath: join(root, "a.zip") }),
    (error) => {
      assert.equal(error.code, "POLICY_INPUT_INVALID");
      assert.match(error.message, /explicit repository root/);
      return true;
    },
  );

  // The control: stating the root still packs, so the guard above is a
  // required argument and not a check that simply always refuses.
  const packed = packPolicyPackage({
    inputDir: source,
    outputPath: join(root, "b.zip"),
    repositoryRoot: join(root, "repository"),
  });
  assert.equal(packed.version, "1.0.0");
});

test("private policy package installs, updates, rolls back, and never exposes address contents in status", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-package-"));
  const source = join(root, "source");
  const policyRoot = join(root, "installed");
  const archive = join(root, "policy-1.0.0.zip");
  mkdirSync(source);
  sourcePolicy(source, "1.0.0", ["protected@example.invalid"]);

  const packed = packPolicyPackage({
    inputDir: source,
    outputPath: archive,
    repositoryRoot: join(root, "repository"),
  });
  assert.equal(packed.version, "1.0.0");
  assert.equal(Object.keys(packed).includes("protected_recipients"), false);

  const installed = await installPolicyPackage({
    packagePath: archive,
    policyRoot,
    appVersion: "1.8.5",
  });
  assert.equal(installed.status, "installed");
  assert.equal(installed.version, "1.0.0");

  const currentPath = join(policyRoot, "recipient-policy.json");
  const current = loadRecipientPolicy({ policyPath: currentPath, required: true });
  assert.equal(current.recipients.has("protected@example.invalid"), true);
  const status = getPolicyStatus({ policyPath: currentPath });
  assert.equal(status.status, "ready");
  assert.equal(JSON.stringify(status).includes("protected@example.invalid"), false);

  sourcePolicy(source, "1.0.1", ["next@example.invalid"]);
  const nextArchive = join(root, "policy-1.0.1.zip");
  packPolicyPackage({
    inputDir: source,
    outputPath: nextArchive,
    repositoryRoot: join(root, "repository"),
  });
  const updated = await installPolicyPackage({
    packagePath: nextArchive,
    policyRoot,
    appVersion: "1.8.5",
    update: true,
  });
  assert.equal(updated.version, "1.0.1");
  assert.equal(loadRecipientPolicy({ policyPath: currentPath, required: true }).recipients.has("next@example.invalid"), true);

  const rolledBack = await rollbackPolicy({ policyRoot, version: "1.0.0" });
  assert.equal(rolledBack.version, "1.0.0");
  assert.equal(loadRecipientPolicy({ policyPath: currentPath, required: true }).recipients.has("protected@example.invalid"), true);
  assert.doesNotMatch(readFileSync(currentPath, "utf8"), /owner@|corp\.internal/);

  const pointer = JSON.parse(readFileSync(join(policyRoot, "current.json"), "utf8"));
  pointer.package_sha256 = "0".repeat(64);
  writeFileSync(join(policyRoot, "current.json"), JSON.stringify(pointer) + "\n");
  assert.equal(getPolicyStatus({ policyPath: currentPath }).status, "invalid");
  rmSync(root, { recursive: true, force: true });
});

test("missing recipient policy is unavailable outside test fallback", () => {
  const policyPath = join(mkdtempSync(join(tmpdir(), "zymail-policy-missing-")), "recipient-policy.json");
  const previous = process.env.ZYMAIL_POLICY_TEST;
  process.env.ZYMAIL_POLICY_TEST = "0";
  try {
    assert.throws(
      () => loadRecipientPolicy({ policyPath, required: true }),
      (error) => error.code === "POLICY_UNAVAILABLE",
    );
  } finally {
    if (previous === undefined) delete process.env.ZYMAIL_POLICY_TEST;
    else process.env.ZYMAIL_POLICY_TEST = previous;
  }
});

test("policy packaging refuses repository-owned source and output paths", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-boundary-"));
  const source = join(root, "source");
  mkdirSync(source);
  sourcePolicy(source, "1.0.0", ["boundary@example.invalid"]);
  assert.throws(
    () => packPolicyPackage({ inputDir: source, outputPath: join(root, "out.zip"), repositoryRoot: root }),
    (error) => error.code === "POLICY_SOURCE_IN_REPOSITORY",
  );
  rmSync(root, { recursive: true, force: true });
});

test("expired policy status is safe while send-time loading fails closed", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-expired-"));
  const policyPath = join(root, "recipient-policy.json");
  writeFileSync(policyPath, JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "1.0.0",
    expires_at: "2020-01-01T00:00:00Z",
    protected_recipients: ["expired@example.invalid"],
  }));
  assert.equal(getPolicyStatus({ policyPath }).status, "expired");
  assert.throws(
    () => loadRecipientPolicy({ policyPath, required: true }),
    (error) => error.code === "POLICY_EXPIRED",
  );
  rmSync(root, { recursive: true, force: true });
});

test("a newer package can replace an expired current policy without deleting history", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-expired-update-"));
  const source = join(root, "source");
  const policyRoot = join(root, "installed");
  mkdirSync(source);
  mkdirSync(policyRoot);
  writeFileSync(join(policyRoot, "recipient-policy.json"), JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "1.0.0",
    expires_at: "2020-01-01T00:00:00Z",
    protected_recipients: ["old@example.invalid"],
  }) + "\n");
  sourcePolicy(source, "1.1.0", ["new@example.invalid"]);
  const archive = join(root, "policy-1.1.0.zip");
  packPolicyPackage({ inputDir: source, outputPath: archive, repositoryRoot: join(root, "repository") });

  const result = await installPolicyPackage({
    packagePath: archive,
    policyRoot,
    update: true,
    appVersion: "1.8.4",
  });
  assert.equal(result.status, "updated");
  assert.equal(loadRecipientPolicy({ policyPath: join(policyRoot, "recipient-policy.json"), required: true }).policy_version, "1.1.0");
  assert.equal(existsSync(join(policyRoot, "versions", "1.1.0")), true);
  rmSync(root, { recursive: true, force: true });
});

test("a private package may carry a validated product profile without making it executable", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-profile-"));
  const source = join(root, "source");
  const policyRoot = join(root, "installed");
  mkdirSync(source);
  writeFileSync(join(source, "recipient-policy.json"), JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "2.0.0",
    protected_recipients: ["profile-protected@example.invalid"],
  }) + "\n");
  writeFileSync(join(source, "product-profile.json"), JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "test-profile",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "product-mail",
    service_name: "com.zymail.webui",
  }) + "\n");
  const archive = join(root, "zymail-private-policy-2.0.0.zip");
  const packed = packPolicyPackage({ inputDir: source, outputPath: archive, repositoryRoot: join(root, "repository") });
  assert.equal(packed.signed, false);
  await installPolicyPackage({ packagePath: archive, policyRoot, appVersion: "1.8.4" });
  assert.equal(loadProductProfile({ profilePath: join(policyRoot, "product-profile.json"), required: true }).profileId, "test-profile");
  assert.equal(readFileSync(join(policyRoot, "versions", "2.0.0", "package", "product-profile.json"), "utf8").includes("javascript"), false);
  rmSync(root, { recursive: true, force: true });
});

test("signed private policy packages require the matching trusted public key", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-signature-"));
  const source = join(root, "source");
  const policyRoot = join(root, "installed");
  const archive = join(root, "zymail-private-policy-3.0.0.zip");
  const privateKeyPath = join(root, "signing-key.pem");
  mkdirSync(source);
  sourcePolicy(source, "3.0.0", ["signed@example.invalid"]);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  packPolicyPackage({
    inputDir: source,
    outputPath: archive,
    repositoryRoot: join(root, "repository"),
    signingKeyPath: privateKeyPath,
    signatureKeyId: "test-key",
  });
  await assert.rejects(
    () => installPolicyPackage({ packagePath: archive, policyRoot, appVersion: "1.8.4" }),
    (error) => error.code === "POLICY_SIGNATURE_INVALID",
  );
  const installed = await installPolicyPackage({ packagePath: archive, policyRoot, appVersion: "1.8.4", trustedPublicKey: publicKey });
  assert.equal(installed.signed, true);
  rmSync(root, { recursive: true, force: true });
});

test("signed private policy packages reject payload files omitted from the signed manifest", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-signature-coverage-"));
  const source = join(root, "source");
  const policyRoot = join(root, "installed");
  const archive = join(root, "zymail-private-policy-3.1.0.zip");
  const privateKeyPath = join(root, "signing-key.pem");
  mkdirSync(source);
  sourcePolicy(source, "3.1.0", ["signed@example.invalid"]);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  packPolicyPackage({
    inputDir: source,
    outputPath: archive,
    repositoryRoot: join(root, "repository"),
    signingKeyPath: privateKeyPath,
    signatureKeyId: "test-key",
  });

  const entries = unzipSync(readFileSync(archive));
  entries["product-profile.json"] = Buffer.from(JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "unlisted-profile",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "product-mail",
    service_name: "com.zymail.webui",
  }) + "\n");
  writeFileSync(archive, zipSync(entries));

  await assert.rejects(
    () => installPolicyPackage({ packagePath: archive, policyRoot, appVersion: "1.8.4", trustedPublicKey: publicKey }),
    (error) => error.code === "POLICY_PACKAGE_INVALID",
  );
  assert.equal(existsSync(join(policyRoot, "recipient-policy.json")), false);
  assert.equal(existsSync(join(policyRoot, "product-profile.json")), false);
  rmSync(root, { recursive: true, force: true });
});

test("a staged policy installation can roll back the current policy and unpublished version", async () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-policy-transaction-"));
  const source = join(root, "source");
  const policyRoot = join(root, "installed");
  mkdirSync(source);
  sourcePolicy(source, "1.0.0", ["old@example.invalid"]);
  const firstArchive = join(root, "first.zip");
  packPolicyPackage({ inputDir: source, outputPath: firstArchive, repositoryRoot: join(root, "repository") });
  const first = await installPolicyPackage({ packagePath: firstArchive, policyRoot, appVersion: "1.8.4" });
  await first.commit();

  sourcePolicy(source, "1.1.0", ["new@example.invalid"]);
  const nextArchive = join(root, "next.zip");
  packPolicyPackage({ inputDir: source, outputPath: nextArchive, repositoryRoot: join(root, "repository") });
  const staged = await installPolicyPackage({ packagePath: nextArchive, policyRoot, appVersion: "1.8.4", update: true });
  assert.equal(loadRecipientPolicy({ policyPath: join(policyRoot, "recipient-policy.json"), required: true }).policy_version, "1.1.0");

  await staged.rollback();
  assert.equal(loadRecipientPolicy({ policyPath: join(policyRoot, "recipient-policy.json"), required: true }).policy_version, "1.0.0");
  assert.equal(existsSync(join(policyRoot, "versions", "1.1.0")), false);
  rmSync(root, { recursive: true, force: true });
});
