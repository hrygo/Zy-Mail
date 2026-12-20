/**
 * Linux legacy standalone WebUI service takeover (Issue #13 / P1-04, ADR-03).
 *
 * There is no native Linux App; the CLI owns the read-only probe, explicit
 * confirmation and removal of the old `systemd --user` WebUI service. The
 * takeover never touches mail data or the CLI session: it only stops, disables
 * and archives the old unit so it cannot revive at next login, then writes a
 * completion marker. Cancellation is strictly read-only.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const LEGACY_SYSTEMD_SERVICE_NAME = "com.zymail.webui";
export const LEGACY_SYSTEMD_UNIT_FILE = `${LEGACY_SYSTEMD_SERVICE_NAME}.service`;
export const LEGACY_TAKEOVER_MARKER_FILE = "legacy-takeover.json";
export const LEGACY_TAKEOVER_ARCHIVE_DIR = "takeover-archive";
export const LEGACY_DESKTOP_DATA_DIR = ".coremail-local";
export const LEGACY_ANCHOR_FILE = "coremail-installation-v1.json";
export const LEGACY_SESSION_FILE = "api-session.json";

export const V1_SCHEMA_HEAD = "031-cli-ui-approval";
export const V2_SCHEMA_EPOCH_MARKER = "epoch-2-knowledge-v2";
export const V2_SCHEMA_HEAD = "v2-005-priority-rule-history";
export const MAX_SCHEMA_EPOCH = 2;
export const V1_REQUIRED_TABLES = Object.freeze(["emails", "attachments", "pipeline_cursors", "schema_migrations"]);
export const V2_REQUIRED_TABLES = Object.freeze([...V1_REQUIRED_TABLES, "knowledge_entries"]);
export const V2_KNOWN_MIGRATIONS = Object.freeze([
  "v2-001-daily-capture-quota",
  "v2-002-action-admission-identity",
  "v2-003-daily-reports",
  "v2-004-classifications-effective-index",
  "v2-005-priority-rule-history",
]);

function defaultCommandExists(command) {
  if (process.platform === "win32") return spawnSync("where.exe", [command]).status === 0;
  return String(process.env.PATH || "").split(delimiter).filter(Boolean).some((directory) => {
    try {
      accessSync(join(directory, command), fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function defaultRunCommand(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 15_000 });
  const ok = result.status === 0;
  const value = { ok, stdout: result.stdout || "", stderr: result.stderr || "", status: result.status };
  if (!ok && !allowFailure) return value;
  return value;
}

function systemctl(runCommand, args, options = { allowFailure: true }) {
  return runCommand("systemctl", ["--user", ...args], options);
}

function rowValue(row, key) {
  if (!row) return undefined;
  if (Object.prototype.hasOwnProperty.call(row, key)) return row[key];
  const values = Object.values(row);
  return values.length ? values[0] : undefined;
}

/**
 * Strictly read-only SQLite validation shared with the native-shell rules:
 * quick_check, user_version, required legacy tables and schema_migrations head.
 * Throws { code } on any corruption, incomplete V1 chain or future epoch.
 */
export function inspectLegacyMailDatabaseReadonly(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    throw Object.assign(new Error(`cannot open mail database read-only: ${error.message}`), {
      code: "LEGACY_SCHEMA_UNREADABLE",
    });
  }
  try {
    const integrity = rowValue(db.prepare("PRAGMA quick_check(1)").get(), "quick_check");
    if (String(integrity).toLowerCase() !== "ok") {
      throw Object.assign(new Error(`SQLite quick_check failed: ${integrity}`), { code: "LEGACY_SCHEMA_CORRUPT" });
    }
    const userVersion = Number(rowValue(db.prepare("PRAGMA user_version").get(), "user_version") ?? 0);
    if (userVersion > MAX_SCHEMA_EPOCH) {
      throw Object.assign(
        new Error(`database schema epoch ${userVersion} is newer than supported epoch ${MAX_SCHEMA_EPOCH}`),
        { code: "LEGACY_SCHEMA_FUTURE" },
      );
    }
    let epoch;
    if (userVersion === 0) epoch = 1;
    else if (userVersion === 2) epoch = 2;
    else {
      throw Object.assign(new Error(`unsupported schema epoch user_version=${userVersion}`), {
        code: "LEGACY_SCHEMA_INVALID",
      });
    }
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    const required = epoch === 1 ? V1_REQUIRED_TABLES : V2_REQUIRED_TABLES;
    for (const table of required) {
      if (!tables.has(table)) {
        throw Object.assign(new Error(`${table} table is missing from the ${epoch === 1 ? "V1 legacy" : "V2"} schema`), {
          code: "LEGACY_SCHEMA_INVALID",
        });
      }
    }
    const ids = db.prepare("SELECT id FROM schema_migrations ORDER BY rowid ASC").all().map((row) => row.id);
    const head = ids.length ? ids[ids.length - 1] : "";
    if (epoch === 1) {
      if (head !== V1_SCHEMA_HEAD) {
        throw Object.assign(new Error(`V1 migration head ${JSON.stringify(head)} is not the audited head ${V1_SCHEMA_HEAD}`), {
          code: "LEGACY_SCHEMA_INVALID",
        });
      }
    } else {
      if (!ids.includes(V2_SCHEMA_EPOCH_MARKER)) {
        throw Object.assign(new Error(`V2 schema is missing the ${V2_SCHEMA_EPOCH_MARKER} epoch marker`), {
          code: "LEGACY_SCHEMA_INVALID",
        });
      }
      const v2Ids = ids.filter((id) => id.startsWith("v2-"));
      let expected = 0;
      for (const id of v2Ids) {
        const index = V2_KNOWN_MIGRATIONS.indexOf(id);
        if (index === -1) {
          throw Object.assign(new Error(`unknown V2 incremental migration ${id}`), { code: "LEGACY_SCHEMA_INVALID" });
        }
        if (index !== expected) {
          throw Object.assign(new Error(`V2 incremental migration ${id} is out of order`), { code: "LEGACY_SCHEMA_INVALID" });
        }
        expected += 1;
      }
      if (head !== V2_SCHEMA_EPOCH_MARKER && !V2_KNOWN_MIGRATIONS.includes(head)) {
        throw Object.assign(new Error(`V2 incremental head ${JSON.stringify(head)} is not a known migration`), {
          code: "LEGACY_SCHEMA_INVALID",
        });
      }
    }
    return {
      epoch,
      userVersion,
      migrationHead: head,
      counts: {
        emails: Number(rowValue(db.prepare("SELECT COUNT(*) AS count FROM emails").get(), "count") ?? 0),
        attachments: Number(rowValue(db.prepare("SELECT COUNT(*) AS count FROM attachments").get(), "count") ?? 0),
        pipeline_cursors: Number(rowValue(db.prepare("SELECT COUNT(*) AS count FROM pipeline_cursors").get(), "count") ?? 0),
      },
    };
  } catch (error) {
    if (error?.code) throw error;
    throw Object.assign(new Error(`read-only SQLite validation failed: ${error.message}`), {
      code: "LEGACY_SCHEMA_INVALID",
    });
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

function isDirectory(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function canonicalOrResolved(path) {
  try {
    return resolve(path);
  } catch {
    return path;
  }
}

function legacyRootHasPayload(root) {
  if (!isDirectory(root)) return false;
  return ["data/mail.db", "config.toml", "data/api-session.json", "desktop-profile.json"].some((relative) =>
    existsSync(join(root, relative)),
  );
}

function readAnchorReadonly(anchorPath, home) {
  if (!isFile(anchorPath)) return null;
  try {
    const stat = lstatSync(anchorPath);
    if (stat.size === 0 || stat.size > 32 * 1024) return { invalid: "anchor size is outside the accepted bound" };
    const uid = process.getuid?.();
    if (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0)) {
      return { invalid: "anchor permissions are not owned/private to the current user" };
    }
    const document = JSON.parse(readFileSync(anchorPath, "utf8"));
    const keys = ["schema", "store_id", "user_home", "app_root", "data_home"];
    if (!document || typeof document !== "object" || Array.isArray(document)
      || Object.keys(document).length !== keys.length || !keys.every((key) => Object.hasOwn(document, key))
      || document.schema !== "coremail-installation-v1"
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(String(document.store_id || ""))
      || !isAbsolute(document.user_home) || !isAbsolute(document.app_root) || !isAbsolute(document.data_home)
      || resolve(document.user_home) !== resolve(home)) {
      return { invalid: "anchor fields do not match coremail-installation-v1" };
    }
    return {
      path: anchorPath,
      storeId: document.store_id,
      appRoot: document.app_root,
      dataHome: document.data_home,
    };
  } catch (error) {
    return { invalid: `anchor is invalid: ${error.message}` };
  }
}

function collectLegacyDataCandidates({ home, zymailHome, anchor }) {
  const candidates = [];
  const push = (candidate, source) => {
    if (!candidate) return;
    const resolved = canonicalOrResolved(candidate);
    if (resolved === canonicalOrResolved(zymailHome)) return;
    if (!legacyRootHasPayload(resolved)) return;
    if (candidates.some((entry) => entry.path === resolved)) return;
    candidates.push({ path: resolved, source });
  };
  push(process.env.COREMAIL_LOCAL_DIR, "COREMAIL_LOCAL_DIR");
  push(join(home, LEGACY_DESKTOP_DATA_DIR), "~/.coremail-local");
  if (anchor?.dataHome) push(anchor.dataHome, "coremail-installation-v1.json data_home");
  return candidates;
}

/**
 * Read-only probe of the old Linux `systemd --user` WebUI unit and the data it would
 * inherit. Never creates, deletes or renames anything.
 */
export function probeLegacySystemdTakeover({
  platform = process.platform,
  home = homedir(),
  zymailHome = process.env.ZYMAIL_HOME || join(home, ".zymail"),
  xdgDataHome = process.env.XDG_DATA_HOME,
  serviceName = LEGACY_SYSTEMD_SERVICE_NAME,
  runCommand = defaultRunCommand,
  commandExists = defaultCommandExists,
} = {}) {
  if (platform !== "linux") {
    return {
      ok: true,
      status: "not_applicable",
      platform,
      manager: "systemd",
      blockers: [],
      warnings: [],
      requiresConfirmation: true,
      requiresRelogin: false,
    };
  }
  const unitName = serviceName.endsWith(".service") ? serviceName : `${serviceName}.service`;
  const unitPath = join(home, ".config", "systemd", "user", unitName);
  const unitPresent = isFile(unitPath);
  const base = {
    platform,
    manager: "systemd",
    serviceName,
    unitName,
    unitPath,
    unitPresent,
    zymailHome: resolve(zymailHome),
    blockers: [],
    warnings: [],
    requiresConfirmation: true,
    requiresRelogin: false,
  };

  let enabled = false;
  let active = false;
  let userManager = true;
  if (!commandExists("systemctl")) {
    userManager = false;
  } else {
    const environment = systemctl(runCommand, ["show-environment"]);
    userManager = environment.ok;
    if (userManager) {
      enabled = systemctl(runCommand, ["is-enabled", serviceName]).ok;
      active = systemctl(runCommand, ["is-active", serviceName]).ok;
    }
  }
  if (!unitPresent && !enabled && !active) {
    return { ok: true, status: "none", ...base };
  }
  if (!userManager) {
    base.blockers.push({
      code: "SYSTEMD_USER_MANAGER_UNAVAILABLE",
      message: "systemd --user 会话不可用，无法安全地停用旧 WebUI 服务",
    });
  }
  const service = {
    name: serviceName,
    manager: "systemd",
    unitPath,
    unitPresent,
    enabled,
    active,
  };

  const anchorPath = join(xdgDataHome || join(home, ".local", "share"), "zy-mail", LEGACY_ANCHOR_FILE);
  const anchor = readAnchorReadonly(anchorPath, home);
  if (anchor?.invalid) {
    base.blockers.push({ code: "LEGACY_ANCHOR_INVALID", message: anchor.invalid });
  }
  const legacyDataCandidates = collectLegacyDataCandidates({
    home,
    zymailHome: base.zymailHome,
    anchor: anchor && !anchor.invalid ? anchor : null,
  });
  const zymailDb = join(base.zymailHome, "data", "mail.db");
  const databases = [];
  if (isFile(zymailDb)) databases.push(zymailDb);
  for (const candidate of legacyDataCandidates) {
    const db = join(candidate.path, "data", "mail.db");
    if (isFile(db) && !databases.includes(db)) databases.push(db);
  }
  if (databases.length > 1) {
    base.blockers.push({
      code: "LEGACY_DUAL_DATABASE",
      message: `检测到多个邮件数据库，拒绝在停服前继续：${databases.join(", ")}`,
    });
  }
  let schema = null;
  if (databases.length === 1) {
    try {
      schema = inspectLegacyMailDatabaseReadonly(databases[0]);
    } catch (error) {
      base.blockers.push({
        code: error.code || "LEGACY_SCHEMA_INVALID",
        message: error.message,
      });
    }
  }

  const sessionPresent = isFile(join(base.zymailHome, "data", LEGACY_SESSION_FILE))
    || legacyDataCandidates.some((candidate) => isFile(join(candidate.path, "data", LEGACY_SESSION_FILE)));

  return {
    ...base,
    status: base.blockers.length ? "blocked" : "awaiting_confirmation",
    ok: base.blockers.length === 0,
    service,
    enabled,
    active,
    anchor: anchor && !anchor.invalid ? anchor : null,
    legacyDataHomes: legacyDataCandidates.map((candidate) => candidate.path),
    database: databases.length === 1 ? databases[0] : null,
    schema,
    rowCounts: schema?.counts ?? null,
    plaintextSessionPresent: sessionPresent,
    requiresRelogin: false,
  };
}

function nowMs() {
  return Date.now();
}

function writeTakeoverMarker(zymailHome, marker) {
  const dataDir = join(zymailHome, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = join(dataDir, LEGACY_TAKEOVER_MARKER_FILE);
  const temporary = join(dataDir, `${LEGACY_TAKEOVER_MARKER_FILE}.tmp`);
  writeFileSync(temporary, JSON.stringify(marker, null, 2), { mode: 0o600 });
  renameSync(temporary, target);
  return target;
}

function archiveUnitFile(zymailHome, unitPath, unitName) {
  const archiveDir = join(zymailHome, "data", LEGACY_TAKEOVER_ARCHIVE_DIR, "systemd");
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const archivePath = join(archiveDir, unitName);
  copyFileSync(unitPath, archivePath);
  unlinkSync(unitPath);
  if (existsSync(unitPath)) throw new Error("unit file still exists after archiving");
  return archivePath;
}

/**
 * Explicitly confirmed takeover of the old systemd --user unit. Please make sure
 * the caller already displayed the probe details (old unit, data preserved, no
 * session import) before passing confirm: true.
 */
export function takeoverLegacySystemd(options = {}) {
  const probe = probeLegacySystemdTakeover(options);
  if (probe.status === "not_applicable") {
    return { ...probe, ok: true };
  }
  if (probe.status === "none") {
    return { ...probe, ok: true };
  }
  if (probe.status === "blocked") {
    return { ...probe, ok: false };
  }
  if (!options.confirm) {
    return { ...probe, ok: true, status: "needs_confirmation" };
  }
  const { runCommand = defaultRunCommand, serviceName } = options;
  const unitName = probe.unitName;
  const unitPath = probe.unitPath;
  const resolvedZymailHome = probe.zymailHome;
  if (!probe.active) {
    // Nothing running: proceed to disable/archive so it cannot revive at login.
  } else {
    const stopped = systemctl(runCommand, ["stop", serviceName], { allowFailure: true });
    if (!stopped.ok) {
      return {
        ...probe,
        ok: false,
        status: "stop_failed",
        code: "LEGACY_SYSTEMD_STOP_FAILED",
        retryable: true,
        error: `systemctl --user stop ${serviceName} 失败：${stopped.stderr || stopped.stdout || "unknown error"}`,
      };
    }
  }
  if (probe.enabled) {
    const disabled = systemctl(runCommand, ["disable", serviceName], { allowFailure: true });
    if (!disabled.ok) {
      return {
        ...probe,
        active: false,
        ok: false,
        status: "disable_failed",
        code: "LEGACY_SYSTEMD_DISABLE_FAILED",
        retryable: true,
        error: `systemctl --user disable ${serviceName} 失败：${disabled.stderr || disabled.stdout || "unknown error"}`,
      };
    }
  }
  let archivedUnitPath = null;
  try {
    if (isFile(unitPath)) archivedUnitPath = archiveUnitFile(resolvedZymailHome, unitPath, unitName);
  } catch (error) {
    return {
      ...probe,
      active: false,
      enabled: false,
      ok: false,
      status: "archive_failed",
      code: "LEGACY_SYSTEMD_ARCHIVE_FAILED",
      retryable: true,
      error: `归档旧 systemd 单元失败：${error.message}`,
    };
  }
  const reload = systemctl(runCommand, ["daemon-reload"], { allowFailure: true });
  const warnings = [...probe.warnings];
  if (!reload.ok) warnings.push("systemctl --user daemon-reload 未成功，旧单元已移出用户单元目录");
  const stillActive = systemctl(runCommand, ["is-active", serviceName]).ok;
  const stillEnabled = systemctl(runCommand, ["is-enabled", serviceName]).ok;
  if (stillActive || stillEnabled || existsSync(unitPath)) {
    return {
      ...probe,
      ok: false,
      status: "verification_failed",
      code: "LEGACY_SYSTEMD_VERIFY_FAILED",
      retryable: true,
      warnings,
      error: "旧 systemd WebUI 服务在停用后仍可被探测到，请检查用户服务管理器",
    };
  }
  const marker = {
    schema: 1,
    platform: "linux",
    manager: "systemd",
    serviceName,
    unitName,
    unitPath,
    archivedUnitPath,
    stoppedService: "systemd_user_unit",
    zymailHome: resolvedZymailHome,
    database: probe.database,
    rowCounts: probe.rowCounts,
    dataPreserved: true,
    plaintextSessionPreserved: probe.plaintextSessionPresent,
    completedAtMs: nowMs(),
  };
  let markerPath;
  try {
    markerPath = writeTakeoverMarker(resolvedZymailHome, marker);
  } catch (error) {
    return {
      ...probe,
      ok: false,
      status: "verification_failed",
      code: "LEGACY_SYSTEMD_MARKER_FAILED",
      retryable: true,
      warnings,
      error: `写接管完成标记失败：${error.message}`,
    };
  }
  return {
    ...probe,
    ...probe.service,
    active: false,
    enabled: false,
    unitPresent: false,
    ok: true,
    status: "completed",
    code: "WEBUI_TAKEOVER_COMPLETED",
    warnings,
    archivedUnitPath,
    markerPath,
    rowCounts: probe.rowCounts,
    database: probe.database,
    dataPreserved: true,
    requiresRelogin: false,
  };
}

export function formatLegacySystemdTakeoverResult(result = {}) {
  const lines = [];
  if (result.status === "not_applicable") {
    lines.push("旧 systemd WebUI 服务接管仅适用于 Linux；当前平台无需执行。");
    return lines.join("\n");
  }
  if (result.status === "none") {
    lines.push("未检测到旧版 systemd --user WebUI 服务，无需接管。");
    return lines.join("\n");
  }
  const counts = result.rowCounts;
  const countLine = counts
    ? `邮件 ${counts.emails} 条、附件 ${counts.attachments} 条、游标 ${counts.pipeline_cursors} 条`
    : "未检测到邮件数据库";
  if (result.status === "needs_confirmation" || result.status === "awaiting_confirmation") {
    lines.push("检测到旧版 Linux 独立 WebUI 服务：");
    lines.push(`  服务单元：${result.unitPath}`);
    lines.push(`  当前状态：${result.active ? "正在运行" : "未运行"}${result.enabled ? "，已设置开机自启" : ""}`);
    lines.push(`  数据目录：${result.zymailHome}`);
    lines.push(`  数据核对：${countLine}`);
    lines.push("  确认后将停止并停用该 systemd --user 服务，归档其单元文件，保留全部邮件数据。");
    lines.push("  本命令不导入、不复制、不删除现有 CLI 会话文件；取消确认不会做任何改动。");
    lines.push("这是只读探测，尚未做任何变更。确认请执行：zy-mail webui takeover --confirm");
    return lines.join("\n");
  }
  if (result.status === "blocked") {
    lines.push("旧 systemd WebUI 服务接管被阻止（只读校验未通过，旧服务与数据未改动）：");
    for (const blocker of result.blockers || []) lines.push(`  - ${blocker.code}: ${blocker.message}`);
    return lines.join("\n");
  }
  if (result.status === "completed") {
    lines.push("旧版 Linux 独立 WebUI 服务已接管：");
    lines.push(`  已停止并移除 systemd --user 单元：${result.unitName}`);
    lines.push(`  单元文件已归档：${result.archivedUnitPath}`);
    lines.push(`  数据保持原样（未复制、未删除）：${countLine}，目录 ${result.zymailHome}`);
    lines.push("  旧服务已停用并移出用户单元目录；下次登录不会自动复活。");
    for (const warning of result.warnings || []) lines.push(`  提示：${warning}`);
    return lines.join("\n");
  }
  lines.push(`旧 systemd WebUI 服务接管未完成：${result.error || result.status}`);
  if (result.retryable) lines.push("旧服务仍可被探测到；排查后可重试：zy-mail webui takeover --confirm");
  return lines.join("\n");
}
