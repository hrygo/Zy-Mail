#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { generateSupportedUpgradeSources } from "../src/db/migrations/supported-upgrade-sources.js";

const policy = generateSupportedUpgradeSources();
const destination = new URL("../src/db/migrations/supported-upgrade-sources.json", import.meta.url);
const expected = `${JSON.stringify(policy, null, 2)}\n`;
const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--check") || args.length > 1) {
  throw new Error("UPGRADE_POLICY_INVALID: only --check is supported");
}
if (args.includes("--check")) {
  if (readFileSync(destination, "utf8") !== expected) {
    throw new Error("UPGRADE_POLICY_STALE: regenerate policy for the current runtime bytes");
  }
} else writeFileSync(destination, expected);
process.stdout.write(`upgrade policy: ${policy.source_range}, target ${policy.target_version}\n`);
