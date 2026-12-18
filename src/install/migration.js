import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { runDatabaseMigrations } from "../db/migrations/service.js";
import { supportedUpgradeSummary } from "../db/migrations/supported-upgrade-sources.js";

import { redactText } from "./result.js";

const ACTIONABLE_CODES = new Set(["MIGRATION_CHECKSUM_MISMATCH", "UNKNOWN_MIGRATION", "MIGRATION_LOCKED"]);

function errorCode(error) {
  const message = String(error?.message || error || "");
  return error?.code?.match?.(/^[A-Z][A-Z0-9_]+$/)?.[0]
    || message.match(/^([A-Z][A-Z0-9_]+):/)?.[1]
    || (message.startsWith("[maintenance-lock]") ? "MIGRATION_LOCKED" : "MIGRATION_PRECHECK_FAILED");
}

function needsUserAction(code) {
  return ACTIONABLE_CODES.has(code);
}

function safeMessage(value) {
  return redactText(String(value || "candidate migration preflight failed"))
    .replace(/(^|[\s("'=])(?:\/(?:Users|home|private\/var|var\/folders|tmp|opt|usr\/local)\/|[A-Za-z]:[\\/])[^\s"'`,;)]*/g, "$1[path]")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}

function candidateMigrationScript(versionDir) {
  return resolve(versionDir, "node_modules", "zymail", "scripts", "pipeline", "migrate.js");
}

function actionableResult(payload, fallbackCode = "MIGRATION_PRECHECK_FAILED") {
  const code = String(payload?.code || payload?.error?.code || fallbackCode);
  const status = payload?.status === "needs_user_action" || ACTIONABLE_CODES.has(code)
    ? "needs_user_action"
    : "failed";
  const nextActions = Array.isArray(payload?.next_actions)
    ? payload.next_actions
    : payload?.next_action
      ? [payload.next_action]
      : [];
  return {
    status,
    code,
    message: safeMessage(payload?.message || payload?.error?.message),
    next_actions: nextActions,
    retryable: true,
  };
}

function parseCandidateOutput(result) {
  const stdout = String(result?.stdout || "").trim();
  if (!stdout) return null;
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function pathMismatch({ dbPath, backupRoot, zymailHome }) {
  const home = resolve(zymailHome);
  const expectedDb = resolve(join(home, "data", "mail.db"));
  const expectedBackupRoot = resolve(join(home, "data", "migration-backups"));
  if (!dbPath || resolve(dbPath) !== expectedDb) {
    return "MIGRATION_PATH_MISMATCH: candidate migration database path is not the configured Zy-Mail database";
  }
  if (!backupRoot || resolve(backupRoot) !== expectedBackupRoot) {
    return "MIGRATION_PATH_MISMATCH: candidate migration backup path is not the configured Zy-Mail backup directory";
  }
  return null;
}

/**
 * Run migration logic from the staged candidate runtime, never from the
 * installer bundle that is currently active. Dry-runs are read-only; apply
 * mode uses the candidate CLI's normal migration path and WAL-safe backup.
 */
export function runMigrationPreflight({
  dbPath,
  backupRoot,
  appVersion = "unknown",
  versionDir,
  nodePath = process.execPath,
  zymailHome,
  dryRun = false,
  spawnImpl = spawnSync,
} = {}) {
  if (!versionDir && appVersion !== "unknown") {
    try {
      const supported_upgrade_sources = supportedUpgradeSummary();
      return {
        status: "ready",
        report: runDatabaseMigrations({ dbPath, backupRoot, appVersion, dryRun }),
        supported_upgrade_sources,
      };
    } catch (error) {
      const code = errorCode(error);
      if (!needsUserAction(code)) throw error;
      return {
        status: "needs_user_action",
        code,
        message: code === "MIGRATION_LOCKED"
          ? "Another local maintenance operation is using the database; retry the installer after it finishes"
          : "The local database migration identity could not be verified; no new runtime was activated",
        next_actions: [{
          code: "INSPECT_MIGRATION_STATE",
          command: "zy-mail migrate --dry-run",
          interactive: false,
          secret: false,
        }],
        retryable: true,
      };
    }
  }

  if (!versionDir || !zymailHome) {
    return {
      status: "needs_user_action",
      code: "MIGRATION_RUNTIME_REQUIRED",
      message: "The staged runtime is required to verify local database migrations; no runtime was activated",
      next_actions: [{
        code: "RETRY_RUNTIME_INSTALL",
        command: "./install.sh --agent --json --no-open",
        interactive: false,
        secret: false,
      }],
      retryable: true,
    };
  }

  const mismatch = pathMismatch({ dbPath, backupRoot, zymailHome });
  if (mismatch) {
    return {
      status: "failed",
      code: "MIGRATION_PATH_MISMATCH",
      message: mismatch.split(": ").slice(1).join(": "),
      next_actions: [{
        code: "RETRY_RUNTIME_INSTALL",
        command: "./install.sh --agent --json --no-open",
        interactive: false,
        secret: false,
      }],
      retryable: true,
    };
  }

  const scriptPath = candidateMigrationScript(versionDir);
  if (!existsSync(scriptPath)) {
    return {
      status: "failed",
      code: "MIGRATION_RUNTIME_UNAVAILABLE",
      message: "The staged runtime does not contain the migration entrypoint; no runtime was activated",
      next_actions: [{
        code: "RETRY_RUNTIME_INSTALL",
        command: "./install.sh --agent --json --no-open",
        interactive: false,
        secret: false,
      }],
      retryable: true,
    };
  }

  let child;
  try {
    child = spawnImpl(nodePath, [scriptPath, dryRun ? "--dry-run" : "--repair"], {
      cwd: versionDir,
      encoding: "utf8",
      env: {
        ...process.env,
        ZYMAIL_AGENT_JSON: "1",
        ZYMAIL_HOME: zymailHome,
        NO_COLOR: "1",
      },
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return actionableResult({ message: error?.message || String(error) }, "MIGRATION_RUNTIME_FAILED");
  }

  const payload = parseCandidateOutput(child);
  if (!payload) {
    return actionableResult({ message: child?.error?.message || child?.stderr || "candidate migration returned malformed output" }, "MIGRATION_RUNTIME_FAILED");
  }
  if (payload.status !== "ready") return actionableResult(payload);
  if (child.status !== 0) return actionableResult({
    code: payload.code || "MIGRATION_RUNTIME_FAILED",
    message: payload.message || child.stderr,
  }, "MIGRATION_RUNTIME_FAILED");
  if (!payload.data || typeof payload.data.report !== "object" || payload.data.report === null) {
    return actionableResult({ message: "candidate migration returned no migration report" }, "MIGRATION_RUNTIME_FAILED");
  }
  if (typeof payload.data.state !== "object" || payload.data.state === null) {
    return actionableResult({ message: "candidate migration returned no migration state" }, "MIGRATION_RUNTIME_FAILED");
  }

  return {
    status: "ready",
    code: payload.code,
    message: safeMessage(payload.message || "Local migration preflight is ready"),
    report: payload.data.report,
    state: payload.data.state,
    supported_upgrade_sources: payload.data.supported_upgrade_sources || supportedUpgradeSummary(),
    next_actions: [],
    retryable: false,
  };
}
