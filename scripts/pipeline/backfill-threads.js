#!/usr/bin/env node
/**
 * Compatibility alias for the retired subject-only thread backfill.
 *
 * Subjects are diagnostic text, not thread identity.  Keep the historical
 * command name usable, but route it to the shared RFC resolver so an old
 * automation cannot silently merge unrelated mail by `Re:`/subject alone.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const target = resolve(root, "scripts/pipeline/sync-threads.js");
const args = ["--local", ...process.argv.slice(2)];
const result = spawnSync(process.execPath, [target, ...args], { stdio: "inherit" });
process.exitCode = result.error ? 1 : (result.status ?? 1);
