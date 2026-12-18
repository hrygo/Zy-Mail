#!/usr/bin/env node
import { existsSync } from "node:fs";

import { PACKAGE_VERSION, createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { paths } from "../../src/paths.js";
import { runDatabaseMigrations } from "../../src/db/migrations/service.js";
import { readMigrationState } from "../../src/db/migrations/runner.js";
import { supportedUpgradeSummary } from "../../src/db/migrations/supported-upgrade-sources.js";

const args = process.argv.slice(2);
const agentJson = process.env.ZYMAIL_AGENT_JSON === "1";
const repair = args.includes("--repair");
const dryRun = args.includes("--dry-run") || !repair;
const unknownArgs = args.filter((arg) => !["--repair", "--dry-run"].includes(arg));

function writeResult(result, exitCode) {
  if (agentJson) {
    writeAgentResult(result, { exitCode });
    return;
  }
  process.exitCode = exitCode;
}

async function main() {
  if (unknownArgs.length > 0 || (repair && args.includes("--dry-run"))) {
    const error = new Error("usage: zy-mail migrate [--dry-run | --repair]");
    if (agentJson) {
      writeResult(errorAgentResult({ command: "migrate", error, sideEffects: { localRead: true } }), 1);
    } else {
      console.error(error.message);
      process.exitCode = 1;
    }
    return;
  }

  try {
    const report = runDatabaseMigrations({
      dbPath: paths.db,
      backupRoot: paths.migrationBackups,
      appVersion: PACKAGE_VERSION,
      dryRun,
    });
    const state = existsSync(paths.db) ? readMigrationState({ dbPath: paths.db }) : report;
    const supported_upgrade_sources = supportedUpgradeSummary();
    const changed = report.applied_ids?.length > 0 || report.repaired_ids?.length > 0;
    if (agentJson) {
      writeResult(createAgentResult({
        command: "migrate",
        code: dryRun ? "MIGRATION_PREFLIGHT_READY" : changed ? "MIGRATION_APPLIED" : "MIGRATION_CURRENT",
        message: dryRun ? "Local migration preflight is ready" : changed ? "Local migrations applied" : "Local migrations are current",
         data: { report, state, supported_upgrade_sources },
        sideEffects: { localRead: true, localWrite: !dryRun && changed },
        retryable: false,
      }), 0);
      return;
    }
    console.log(JSON.stringify({ report, state, supported_upgrade_sources }, null, 2));
    process.exitCode = 0;
  } catch (error) {
    if (agentJson) {
      const code = error?.code === "MIGRATION_CHECKSUM_MISMATCH" || error?.code === "UNKNOWN_MIGRATION"
        ? error.code
        : undefined;
      const nextAction = code ? {
        code: "INSPECT_MIGRATION_STATE",
        command: "zy-mail migrate --dry-run",
        interactive: false,
        secret: false,
      } : null;
      writeResult(errorAgentResult({
        command: "migrate",
        error,
        status: code ? "needs_user_action" : "failed",
        sideEffects: { localRead: true, localWrite: false },
        nextAction,
      }), code ? 10 : 1);
      return;
    }
    console.error(error?.message || String(error));
    process.exitCode = 1;
  }
}

main();
