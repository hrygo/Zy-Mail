import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

// Mandatory isolation: every temp directory lives under this sandbox and the real
// HOME/ZYMAIL_HOME are never touched (set before importing any src module).
const sandbox = mkdtempSync(join(tmpdir(), "zymail-legacy-systemd-"));
process.env.HOME = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, "default-zymail-home");
process.env.XDG_DATA_HOME = join(sandbox, "default-xdg-data");
delete process.env.COREMAIL_LOCAL_DIR;

const {
  probeLegacySystemdTakeover,
  takeoverLegacySystemd,
  inspectLegacyMailDatabaseReadonly,
  formatLegacySystemdTakeoverResult,
  LEGACY_SYSTEMD_UNIT_FILE,
} = await import("../src/install/legacy-systemd-takeover.js");

test.after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

const V2_MIGRATIONS = [
  "epoch-2-knowledge-v2",
  "v2-001-daily-capture-quota",
  "v2-002-action-admission-identity",
  "v2-003-daily-reports",
  "v2-004-classifications-effective-index",
  "v2-005-priority-rule-history",
];

function seedDatabase(dbPath, { epoch = 2, head } = {}) {
  mkdirSync(join(dbPath, ".."), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT, checksum TEXT, app_version TEXT);
    CREATE TABLE emails (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT);
    CREATE TABLE attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, email_id INTEGER);
    CREATE TABLE pipeline_cursors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
  `);
  if (epoch === 2) {
    db.exec("CREATE TABLE knowledge_entries (id TEXT PRIMARY KEY); PRAGMA user_version = 2;");
    for (const id of V2_MIGRATIONS) {
      db.prepare("INSERT INTO schema_migrations VALUES (?, '2026-01-01', 'sha256:00', '2.0.0')").run(id);
    }
  } else {
    db.prepare("INSERT INTO schema_migrations VALUES (?, '2026-01-01', 'sha256:00', '1.29.0')").run(head ?? "031-cli-ui-approval");
  }
  db.exec("INSERT INTO emails (subject) VALUES ('a'), ('b'), ('c')");
  db.exec("INSERT INTO attachments (email_id) VALUES (1), (2)");
  db.exec("INSERT INTO pipeline_cursors (name) VALUES ('patrol')");
  db.close();
}

function makeFixture({ epoch = 2, legacyDataHome = null, unit = true } = {}) {
  const root = mkdtempSync(join(sandbox, "case-"));
  const home = join(root, "home");
  const zymailHome = join(root, "zymail-home");
  const xdgDataHome = join(root, "xdg-data");
  const unitDir = join(home, ".config", "systemd", "user");
  mkdirSync(unitDir, { recursive: true });
  mkdirSync(join(zymailHome, "data"), { recursive: true });
  const unitPath = join(unitDir, LEGACY_SYSTEMD_UNIT_FILE);
  if (unit) writeFileSync(unitPath, "[Unit]\nDescription=Zy-Mail WebUI\n[Service]\nExecStart=/usr/bin/zy-mail webui --no-open\n");
  if (legacyDataHome) seedDatabase(join(legacyDataHome, "data", "mail.db"), { epoch: 1 });
  seedDatabase(join(zymailHome, "data", "mail.db"), { epoch });
  return { root, home, zymailHome, xdgDataHome, unitPath };
}

function makeRunCommand(state) {
  return (program, args) => {
    state.calls.push([program, ...args]);
    if (program !== "systemctl" || args[0] !== "--user") {
      return { ok: false, stdout: "", stderr: `unexpected command ${program} ${args.join(" ")}` };
    }
    const verb = args[1];
    if (verb === "show-environment") return { ok: true, stdout: "HOME=/tmp\n", stderr: "" };
    if (verb === "is-enabled") return state.enabled ? { ok: true, stdout: "enabled\n", stderr: "" } : { ok: false, stdout: "disabled\n", stderr: "" };
    if (verb === "is-active") return state.active ? { ok: true, stdout: "active\n", stderr: "" } : { ok: false, stdout: "inactive\n", stderr: "" };
    if (verb === "stop") {
      if (state.stopFailures > 0) {
        state.stopFailures -= 1;
        return { ok: false, stdout: "", stderr: "Failed to stop legacy unit" };
      }
      state.active = false;
      return { ok: true, stdout: "", stderr: "" };
    }
    if (verb === "disable") {
      if (state.disableFailures > 0) {
        state.disableFailures -= 1;
        return { ok: false, stdout: "", stderr: "Failed to disable legacy unit" };
      }
      state.enabled = false;
      return { ok: true, stdout: "", stderr: "" };
    }
    if (verb === "daemon-reload") return { ok: true, stdout: "", stderr: "" };
    return { ok: false, stdout: "", stderr: `unexpected verb ${verb}` };
  };
}

function makeState() {
  return { active: true, enabled: true, stopFailures: 0, disableFailures: 0, calls: [] };
}

function optionsFor(fixture, state) {
  return {
    platform: "linux",
    home: fixture.home,
    zymailHome: fixture.zymailHome,
    xdgDataHome: fixture.xdgDataHome,
    serviceName: "com.zymail.webui",
    runCommand: makeRunCommand(state),
    commandExists: () => true,
  };
}

test("probe is read-only, reports data counts and waits for explicit confirmation", () => {
  const fixture = makeFixture();
  const state = makeState();
  const probe = probeLegacySystemdTakeover(optionsFor(fixture, state));
  assert.equal(probe.status, "awaiting_confirmation");
  assert.equal(probe.ok, true);
  assert.equal(probe.active, true);
  assert.equal(probe.enabled, true);
  assert.equal(probe.schema.epoch, 2);
  assert.deepEqual(probe.rowCounts, { emails: 3, attachments: 2, pipeline_cursors: 1 });
  assert.equal(probe.requiresConfirmation, true);
  assert.equal(probe.requiresRelogin, false);
  const verbs = state.calls.map((call) => call[2]);
  assert.deepEqual(verbs, ["show-environment", "is-enabled", "is-active"]);
  assert.equal(existsSync(join(fixture.zymailHome, "data", "takeover-archive")), false);
  assert.equal(existsSync(join(fixture.zymailHome, "data", "legacy-takeover.json")), false);
  const human = formatLegacySystemdTakeoverResult(probe);
  assert.match(human, /只读探测/);
  assert.match(human, /--confirm/);
  assert.match(human, /邮件 3 条、附件 2 条、游标 1 条/);
});

test("cancelling confirmation leaves the unit, calls and data untouched", () => {
  const fixture = makeFixture();
  const state = makeState();
  const original = readFileSync(fixture.unitPath, "utf8");
  const result = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: false });
  assert.equal(result.status, "needs_confirmation");
  assert.equal(result.ok, true);
  assert.equal(existsSync(fixture.unitPath), true);
  assert.equal(readFileSync(fixture.unitPath, "utf8"), original);
  assert.equal(state.active, true);
  assert.equal(state.calls.some((call) => ["stop", "disable", "daemon-reload"].includes(call[2])), false);
  assert.equal(existsSync(join(fixture.zymailHome, "data", "takeover-archive")), false);
  assert.equal(existsSync(join(fixture.zymailHome, "data", "legacy-takeover.json")), false);
});

test("confirmed takeover stops, disables and archives the unit while row counts stay identical", () => {
  const fixture = makeFixture();
  const state = makeState();
  const dbPath = join(fixture.zymailHome, "data", "mail.db");
  const before = inspectLegacyMailDatabaseReadonly(dbPath).counts;
  const unitContent = readFileSync(fixture.unitPath, "utf8");
  const result = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: true });
  assert.equal(result.status, "completed");
  assert.equal(result.ok, true);
  assert.equal(result.code, "WEBUI_TAKEOVER_COMPLETED");
  assert.equal(result.active, false);
  assert.equal(result.enabled, false);
  assert.equal(state.active, false);
  assert.equal(state.enabled, false);
  assert.equal(existsSync(fixture.unitPath), false);
  const archivePath = join(fixture.zymailHome, "data", "takeover-archive", "systemd", LEGACY_SYSTEMD_UNIT_FILE);
  assert.equal(result.archivedUnitPath, archivePath);
  assert.equal(readFileSync(archivePath, "utf8"), unitContent);
  const marker = JSON.parse(readFileSync(join(fixture.zymailHome, "data", "legacy-takeover.json"), "utf8"));
  assert.equal(marker.dataPreserved, true);
  assert.equal(marker.schema, 1);
  assert.deepEqual(marker.rowCounts, before);
  const after = inspectLegacyMailDatabaseReadonly(dbPath).counts;
  assert.deepEqual(after, before);
  assert.equal(after.emails, 3);
  const verbs = state.calls.map((call) => call[2]);
  assert.ok(verbs.indexOf("stop") >= 0);
  assert.ok(verbs.indexOf("stop") < verbs.indexOf("disable"));
  assert.ok(verbs.indexOf("disable") < verbs.indexOf("daemon-reload"));
  assert.equal(verbs.includes("start"), false);
  const again = probeLegacySystemdTakeover(optionsFor(fixture, state));
  assert.equal(again.status, "none");
});

test("stop failure is retryable and leaves service, data and unit file in place", () => {
  const fixture = makeFixture();
  const state = makeState();
  state.stopFailures = 1;
  const first = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: true });
  assert.equal(first.status, "stop_failed");
  assert.equal(first.ok, false);
  assert.equal(first.retryable, true);
  assert.equal(state.active, true);
  assert.equal(existsSync(fixture.unitPath), true);
  assert.equal(existsSync(join(fixture.zymailHome, "data", "takeover-archive")), false);
  assert.equal(existsSync(join(fixture.zymailHome, "data", "legacy-takeover.json")), false);
  assert.equal(state.calls.some((call) => call[2] === "disable"), false);
  const retry = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: true });
  assert.equal(retry.status, "completed");
  assert.equal(existsSync(fixture.unitPath), false);
});

test("disable failure after a successful stop is retryable and never restarts the unit", () => {
  const fixture = makeFixture();
  const state = makeState();
  state.disableFailures = 1;
  const first = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: true });
  assert.equal(first.status, "disable_failed");
  assert.equal(first.ok, false);
  assert.equal(first.retryable, true);
  assert.equal(state.active, false, "the stopped unit must not be restarted");
  assert.equal(state.enabled, true);
  assert.equal(existsSync(fixture.unitPath), true);
  assert.equal(existsSync(join(fixture.zymailHome, "data", "legacy-takeover.json")), false);
  assert.equal(state.calls.some((call) => call[2] === "start"), false);
  const retry = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: true });
  assert.equal(retry.status, "completed");
  assert.equal(state.active, false);
  assert.equal(state.enabled, false);
});

test("future epoch blocks before stopping the service", () => {
  const fixture = makeFixture({ epoch: 2 });
  const db = new DatabaseSync(join(fixture.zymailHome, "data", "mail.db"));
  db.exec("PRAGMA user_version = 3");
  db.close();
  const state = makeState();
  const probe = probeLegacySystemdTakeover(optionsFor(fixture, state));
  assert.equal(probe.status, "blocked");
  assert.equal(probe.ok, false);
  assert.ok(probe.blockers.some((entry) => entry.code === "LEGACY_SCHEMA_FUTURE"));
  assert.equal(state.calls.some((call) => ["stop", "disable", "daemon-reload"].includes(call[2])), false);
  const result = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: true });
  assert.equal(result.status, "blocked");
  assert.equal(state.active, true);
  assert.equal(existsSync(fixture.unitPath), true);
});

test("dual databases fail closed before stopping the legacy service", () => {
  const fixture = makeFixture();
  const legacyHome = join(fixture.home, ".coremail-local");
  seedDatabase(join(legacyHome, "data", "mail.db"), { epoch: 1 });
  const state = makeState();
  const probe = probeLegacySystemdTakeover(optionsFor(fixture, state));
  assert.equal(probe.status, "blocked");
  assert.ok(probe.blockers.some((entry) => entry.code === "LEGACY_DUAL_DATABASE"));
  assert.equal(state.calls.some((call) => call[2] === "stop"), false);
  const result = takeoverLegacySystemd({ ...optionsFor(fixture, state), confirm: true });
  assert.equal(result.status, "blocked");
  assert.equal(state.active, true);
  assert.equal(existsSync(fixture.unitPath), true);
});

test("V1 legacy epoch with the audited migration head is accepted", () => {
  const fixture = makeFixture({ epoch: 1 });
  const state = makeState();
  const probe = probeLegacySystemdTakeover(optionsFor(fixture, state));
  assert.equal(probe.status, "awaiting_confirmation");
  assert.equal(probe.schema.epoch, 1);
  assert.equal(probe.schema.migrationHead, "031-cli-ui-approval");
});

test("CLI webui takeover --json is wired and returns a machine-readable probe", () => {
  const env = { ...process.env, HOME: sandbox, ZYMAIL_HOME: join(sandbox, "cli-zymail-home"), XDG_DATA_HOME: join(sandbox, "cli-xdg-data") };
  delete env.COREMAIL_LOCAL_DIR;
  const result = spawnSync(process.execPath, [resolve(import.meta.dirname, "..", "bin", "zy-mail.js"), "webui", "takeover", "--json"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.ok(["not_applicable", "none"].includes(parsed.status), parsed.status);
});
