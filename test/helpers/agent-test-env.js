/**
 * Pre-Import test sandbox bootstrap for Agent Handoff & ACP test suites.
 *
 * Every new `test/*.test.js` in the agent-handoff suite MUST import this module
 * as its very first static import (`import "./helpers/agent-test-env.js";`) so
 * process-level environment variables are redirected BEFORE `src/paths.js` or
 * `src/db/index.js` freeze their module-level path constants.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ORIGINAL_HOST_HOME = process.env.HOME || process.env.USERPROFILE || "";
export const ORIGINAL_ZYMAIL_HOME = process.env.ZYMAIL_HOME || "";

const initialTmpDir = tmpdir();
mkdirSync(initialTmpDir, { recursive: true });
export const AGENT_TEST_PROCESS_ROOT = mkdtempSync(join(initialTmpDir, "zymail-agent-test-"));

const processDirs = {
  HOME: join(AGENT_TEST_PROCESS_ROOT, "home"),
  USERPROFILE: join(AGENT_TEST_PROCESS_ROOT, "home"),
  ZYMAIL_HOME: join(AGENT_TEST_PROCESS_ROOT, "zymail"),
  XDG_CONFIG_HOME: join(AGENT_TEST_PROCESS_ROOT, "xdg-config"),
  XDG_DATA_HOME: join(AGENT_TEST_PROCESS_ROOT, "xdg-data"),
  APPDATA: join(AGENT_TEST_PROCESS_ROOT, "appdata"),
  LOCALAPPDATA: join(AGENT_TEST_PROCESS_ROOT, "localappdata"),
  TMPDIR: join(AGENT_TEST_PROCESS_ROOT, "tmp"),
  TMP: join(AGENT_TEST_PROCESS_ROOT, "tmp"),
  TEMP: join(AGENT_TEST_PROCESS_ROOT, "tmp"),
};

for (const dir of new Set(Object.values(processDirs))) {
  mkdirSync(dir, { recursive: true });
}

for (const [key, value] of Object.entries(processDirs)) {
  process.env[key] = value;
}

const AMBIENT_RUNTIME_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "EMAIL_PASSWORD",
  "ZYMAIL_CALLER",
  "ZYMAIL_CALLER_CWD",
  "ZYMAIL_AGENT_TRANSPORT",
  "ZYMAIL_AGENT_RUN_ID",
  "ZYMAIL_AGENT_WORKSPACE_CWD",
  "ZYMAIL_AGENT_JSON",
  "ZYMAIL_COMMAND",
  "ZYMAIL_LOCAL_API_TOKEN",
  "ZYMAIL_SESSION_IMPORT_TOKEN",
  "ZYMAIL_DESKTOP_TOKEN",
  "ZYMAIL_LOCAL_SESSION",
  "ZYMAIL_BROKER_TOKEN",
];

const AMBIENT_RUNTIME_ENV_KEY_SET = new Set(AMBIENT_RUNTIME_ENV_KEYS);

/**
 * Remove ambient runtime secrets, caller overrides, and Coremail credentials
 * from `targetEnv` so tests cannot inherit host shell state.
 */
export function stripAmbientRuntimeEnv(targetEnv) {
  if (!targetEnv || typeof targetEnv !== "object") return targetEnv;
  for (const key of Object.keys(targetEnv)) {
    if (AMBIENT_RUNTIME_ENV_KEY_SET.has(key.toUpperCase()) || /^COREMAIL_/i.test(key)) {
      delete targetEnv[key];
    }
  }
  return targetEnv;
}

stripAmbientRuntimeEnv(process.env);

const activeContexts = new Set();

function safeRemoveDir(dirPath) {
  if (!dirPath) return;
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on process exit.
  }
}

process.on("exit", () => {
  for (const ctx of activeContexts) {
    try { ctx.db?.close?.(); } catch {}
  }
  activeContexts.clear();
  safeRemoveDir(AGENT_TEST_PROCESS_ROOT);
});

// Load DB helpers only AFTER the 7 path variables are redirected and API keys stripped.
const { createDatabase } = await import("../../src/db/driver.js");
const { initSchema } = await import("../../src/db/index.js");

/**
 * Allocate an isolated per-test sandbox with its own SQLite database,
 * `zymailHome`, `attachmentRoot`, sanitized `env`, and explicit `cleanup()`.
 *
 * Call `await cleanup()` in `afterEach` to close SQLite handles immediately
 * and remove the per-test directory.
 */
export function createIsolatedAgentTestContext({ dbMode = "file" } = {}) {
  const caseRoot = mkdtempSync(join(AGENT_TEST_PROCESS_ROOT, "case-"));
  const home = join(caseRoot, "home");
  const zymailHome = join(caseRoot, "zymail");
  const dataDir = join(zymailHome, "data");
  const attachmentRoot = join(dataDir, "attachments");
  const xdgConfigHome = join(caseRoot, "xdg-config");
  const xdgDataHome = join(caseRoot, "xdg-data");
  const appData = join(caseRoot, "appdata");
  const localAppData = join(caseRoot, "localappdata");
  const tmpDir = join(caseRoot, "tmp");

  for (const dir of [home, zymailHome, dataDir, attachmentRoot, xdgConfigHome, xdgDataHome, appData, localAppData, tmpDir]) {
    mkdirSync(dir, { recursive: true });
  }

  const dbPath = dbMode === "memory" ? ":memory:" : join(dataDir, "mail.db");
  const db = createDatabase(dbPath);
  db.pragma("journal_mode = WAL");
  initSchema(db, { appVersion: "2.7.0-test" });

  const env = { ...process.env };
  if (process.platform === "win32") {
    const pathKeys = Object.keys(env).filter((key) => key.toUpperCase() === "PATH");
    const existingPathKey = pathKeys.find((key) => key !== "PATH");
    if (env.PATH === undefined && existingPathKey !== undefined) {
      env.PATH = env[existingPathKey];
    }
    for (const key of pathKeys) {
      if (key !== "PATH") {
        delete env[key];
      }
    }
  }
  stripAmbientRuntimeEnv(env);
  env.HOME = home;
  env.USERPROFILE = home;
  env.ZYMAIL_HOME = zymailHome;
  env.XDG_CONFIG_HOME = xdgConfigHome;
  env.XDG_DATA_HOME = xdgDataHome;
  env.APPDATA = appData;
  env.LOCALAPPDATA = localAppData;
  env.TMPDIR = tmpDir;
  env.TMP = tmpDir;
  env.TEMP = tmpDir;

  let cleaned = false;
  const ctx = {
    caseRoot,
    home,
    db,
    dbPath,
    zymailHome,
    attachmentRoot,
    tmpDir,
    env,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      activeContexts.delete(ctx);
      try {
        db.close();
      } catch {
        // Ignore already-closed handle.
      }
      safeRemoveDir(caseRoot);
    },
  };

  activeContexts.add(ctx);
  return ctx;
}
