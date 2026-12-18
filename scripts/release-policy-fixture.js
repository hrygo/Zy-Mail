#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { packPolicyPackage } from "../src/policy/package.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const POLICY_FIXTURE_RECIPIENT = "release-blocked@example.invalid";

function valueAfter(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0 || !args[index + 1]) throw new TypeError(`${flag} is required`);
  return args[index + 1];
}

export function createSyntheticPolicySidecar({
  workspace,
  outputDirectory,
  appVersion,
  policyVersion,
} = {}) {
  if (!workspace || !outputDirectory || !appVersion || !policyVersion) {
    throw new TypeError("workspace, outputDirectory, appVersion, and policyVersion are required");
  }
  const source = resolve(workspace, `policy-source-${policyVersion}`);
  const output = resolve(outputDirectory, `zymail-private-policy-${policyVersion}.zip`);
  mkdirSync(source, { recursive: true, mode: 0o700 });
  mkdirSync(resolve(outputDirectory), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, "recipient-policy.json"), JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: policyVersion,
    protected_recipients: [POLICY_FIXTURE_RECIPIENT],
  }, null, 2) + "\n", { mode: 0o600 });
  writeFileSync(join(source, "product-profile.json"), JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "release-verification",
    webmail_url: "https://mail.example.invalid/",
    coremail_api_base: "https://mail.example.invalid/coremail",
    credential_service: "zymail-release-verification",
    service_name: "com.zymail.webui",
  }, null, 2) + "\n", { mode: 0o600 });
  packPolicyPackage({
    inputDir: source,
    outputPath: output,
    repositoryRoot: ROOT,
    minAppVersion: appVersion,
  });
  return output;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const archive = createSyntheticPolicySidecar({
    workspace: valueAfter(args, "--workspace"),
    outputDirectory: valueAfter(args, "--output-directory"),
    appVersion: valueAfter(args, "--app-version"),
    policyVersion: valueAfter(args, "--policy-version"),
  });
  process.stdout.write(`${JSON.stringify({ ok: true, archive })}\n`);
}
