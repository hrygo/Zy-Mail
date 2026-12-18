import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  loadInternalReleaseConfig,
  writeInternalReleaseFiles,
} from "../src/release/internal-config.js";

const NOW = new Date("2026-09-01T08:00:00.000Z");

function configText(extra = "") {
  return `${[
    "profile:",
    "  profile_id: internal-test",
    "  webmail_url: https://mail.example.invalid/",
    "  coremail_api_base: https://mail.example.invalid/coremail",
    "  credential_service: email.test",
    "  service_name: com.zymail.webui",
    "policy:",
    "  policy_version: 1.0.0",
    "  protected_recipients:",
    "    - protected@example.invalid",
    extra,
  ].filter(Boolean).join("\n")}\n`;
}

test("internal release YAML is allowlisted and materializes validated runtime files", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-internal-config-"));
  const configPath = join(root, "internal-release.yaml");
  const outputDir = join(root, "policies");
  writeFileSync(configPath, configText());
  try {
    const loaded = loadInternalReleaseConfig({ configPath, appVersion: "1.9.7", now: NOW });
    assert.equal(loaded.profile.profile_id, "internal-test");
    assert.equal(loaded.policy.protected_recipients.length, 1);
    const result = writeInternalReleaseFiles({ configPath, outputDir, appVersion: "1.9.7", now: NOW });
    assert.deepEqual(result.files.sort(), ["product-profile.json", "recipient-policy.json"]);
    assert.equal(JSON.parse(readFileSync(join(outputDir, "recipient-policy.json"), "utf8")).policy_version, "1.0.0");
    assert.equal(JSON.parse(readFileSync(join(outputDir, "product-profile.json"), "utf8")).profile_id, "internal-test");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("internal release YAML defaults an omitted policy or recipient list to empty", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-internal-config-default-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "internal-release.yaml");
  const profileOnly = configText().split("\npolicy:")[0];

  writeFileSync(configPath, `${profileOnly}\n`);
  const { policy } = loadInternalReleaseConfig({ configPath, now: NOW });
  assert.equal(policy.policy_version, "0.0.0");
  assert.deepEqual(policy.protected_recipients, []);

  writeFileSync(configPath, `${profileOnly}\npolicy:\n  policy_version: 1.2.3\n`);
  const { policy: versionedPolicy } = loadInternalReleaseConfig({ configPath, now: NOW });
  assert.equal(versionedPolicy.policy_version, "1.2.3");
  assert.deepEqual(versionedPolicy.protected_recipients, []);
});

test("online development materializes the configured profile and a fresh empty policy", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-internal-config-development-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "internal-release.yaml");
  const outputDir = join(root, "policies");
  writeFileSync(configPath, configText([
    "  issued_at: 2024-01-01T00:00:00.000Z",
    "  expires_at: 2025-01-01T00:00:00.000Z",
  ].join("\n")));

  writeInternalReleaseFiles({ configPath, outputDir, appVersion: "1.9.7", now: NOW, onlineDevelopment: true });
  assert.equal(JSON.parse(readFileSync(join(outputDir, "product-profile.json"), "utf8")).profile_id, "internal-test");
  assert.deepEqual(JSON.parse(readFileSync(join(outputDir, "recipient-policy.json"), "utf8")), {
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "0.0.0",
    match_mode: "exact_email",
    issued_at: NOW.toISOString(),
    protected_recipients: [],
  });
});

test("internal release YAML rejects unknown fields and never accepts credential material", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-internal-config-reject-"));
  const configPath = join(root, "internal-release.yaml");
  writeFileSync(configPath, configText("  password: must-not-be-read"));
  try {
    assert.throws(
      () => loadInternalReleaseConfig({ configPath, appVersion: "1.9.7", now: NOW }),
      (error) => error.code === "INTERNAL_RELEASE_CONFIG_INVALID",
    );
    assert.equal(existsSync(join(root, "policies")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("internal release YAML requires a complete profile", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-internal-config-profile-"));
  const configPath = join(root, "internal-release.yaml");
  writeFileSync(configPath, configText().replace("  coremail_api_base: https://mail.example.invalid/coremail\n", ""));
  try {
    assert.throws(
      () => loadInternalReleaseConfig({ configPath, appVersion: "1.9.7", now: NOW }),
      (error) => error.code === "INTERNAL_RELEASE_CONFIG_INVALID",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
