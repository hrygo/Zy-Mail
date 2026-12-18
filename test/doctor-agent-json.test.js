import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { runDoctorChecks } from "../src/doctor/index.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

test("doctor agent result separates capabilities and compatibility without secrets", () => {
  const result = spawnSync(process.execPath, [CLI, "doctor", "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: mkdtempSync(join(tmpdir(), "zymail-doctor-agent-")), NO_COLOR: "1" },
  });
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.schema_version, 1);
  assert.equal(typeof payload.capabilities.agent_json, "boolean");
  assert.equal(payload.compatibility.cli_version, payload.cli_version);
  assert.equal(typeof payload.data.data_root, "string");
  assert.equal(typeof payload.data.attachments_root, "string");
  assert.equal(typeof payload.data.components.config.migration_state.status, "string");
  assert.equal(payload.data.checks.some((item) => item.id === "credentials.backend"), true);
  assert.equal(payload.data.checks.some((item) => item.id === "knowledge.store"), true);
  assert.equal(payload.data.checks.some((item) => item.id === "knowledge.index"), true);
  assert.equal(payload.data.checks.some((item) => item.id === "workspace.operations"), true);
  assert.doesNotMatch(result.stdout, /password|cookie|sid: [A-Za-z0-9]{10,}/i);
});

test("doctor reports bounded knowledge store, index and operation details", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  try {
    const report = runDoctorChecks({ workspaceDb: db, browserReadyImpl: () => true });
    // The Release 1 checks reported candidate queues, shadow runs, projections
    // and workspace index high-water marks. Epoch 2 replaces all four with the
    // epoch question itself, the index/entry agreement, and the one ledger.
    const store = report.checks.find((item) => item.id === "knowledge.store");
    assert.equal(store.status, "healthy");
    assert.equal(store.action, null);
    assert.equal(store.details.epoch, 2);
    assert.equal(store.details.schema_state, "v2");
    assert.deepEqual(store.details.missing_triggers, []);

    const index = report.checks.find((item) => item.id === "knowledge.index");
    assert.equal(index.status, "healthy");
    assert.equal(index.action, null);
    assert.equal(index.details.tokenizer_version, 1);
    assert.equal(index.details.mismatched_entries, 0);
    assert.equal(index.details.unindexed_entries, 0);
    assert.equal(index.details.total_entries, 0);

    const operations = report.checks.find((item) => item.id === "workspace.operations");
    assert.equal(operations.status, "healthy");
    assert.deepEqual(operations.details.status_counts, {});
    assert.doesNotMatch(
      JSON.stringify({ store, index, operations }),
      /absolute_path|relative_path|query|nonce|cookie|body/i,
    );
  } finally {
    db.close();
  }
});

test("doctor exposes the optional Hindsight projection without a network probe", () => {
  const db=createDatabase(":memory:");initSchema(db);
  try {
    const report=runDoctorChecks({workspaceDb:db,browserReadyImpl:()=>true,passwordImpl:()=>null,hindsightConfig:{mode:"off"}});
    const check=report.checks.find(item=>item.id==="knowledge.projection");
    assert.equal(check.required,false);
    assert.equal(check.status,"disabled");
    assert.equal(check.details.state,"disabled");
    assert.equal(check.details.last_success_at,null);
  } finally { db.close(); }
});

test("doctor help returns usage without running the diagnostic", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-doctor-help-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [CLI, "doctor", "--help", "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, HOME: home, ZYMAIL_HOME: home, XDG_DATA_HOME: home, NO_COLOR: "1" },
  });
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.code, "HELP_READY");
  assert.equal(result.status, 0);
  assert.equal(payload.command, "help");
  assert.equal(payload.data.help.command, "doctor");
  assert.equal(payload.side_effects.remote_read, false);
});

test("online doctor publishes completion actions in the agent receipt", (t) => {
  const home = mkdtempSync(join(tmpdir(), "zymail-doctor-online-report-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const reminder = join(home, "data", "automation-reminder.json");
  mkdirSync(join(home, "data"));
  writeFileSync(join(home, "config.toml"), "[automation]\nenabled = true\n");
  const preload = join(home, "fake-health.mjs");
  writeFileSync(preload, `
    globalThis.fetch = async (url) => {
      if (String(url) !== "http://127.0.0.1:12345/api/health") {
        throw new Error("Unexpected diagnostic request");
      }
      return Response.json({ status: "ok" });
    };
  `);
  const result = spawnSync(process.execPath, ["--import", preload, CLI, "doctor", "--online", "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, HOME: home, ZYMAIL_HOME: home, XDG_DATA_HOME: home, NO_COLOR: "1" },
  });
  const payload = JSON.parse(result.stdout);
  assert.equal(result.status, 1);
  assert.equal(payload.code, "DOCTOR_NEEDS_ACTION");
  assert.equal(payload.data.overall, "needs_action");
  assert.equal(payload.next_action, null);
  assert.equal(payload.side_effects.local_write, false);
  assert.equal(existsSync(reminder), false);
  assert.ok(payload.data.checks.some(({ id }) => id === "credentials.backend"));
  assert.ok(payload.data.baseline.checks.some(({ id, status }) => id === "webui.service" && status === "needs_action"));
  assert.ok(payload.data.next_actions.some(({ code }) => code === "HANDOFF_AUTOMATION_TO_AGENT"));
  assert.ok(payload.data.next_actions.some(({ code }) => code === "REPAIR_DATABASE_MIGRATIONS"));
  const previous = '{"count":11}\n';
  writeFileSync(reminder, previous);
  const raw = spawnSync(process.execPath, ["--import", preload, CLI, "doctor", "--online", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, HOME: home, ZYMAIL_HOME: home, XDG_DATA_HOME: home, NO_COLOR: "1" },
  });
  const rawReport = JSON.parse(raw.stdout);
  assert.equal(payload.data.phase, rawReport.phase);
  assert.equal(payload.data.baseline.status, rawReport.baseline.status);
  assert.deepEqual(payload.data.next_actions, rawReport.next_actions);
  assert.equal(readFileSync(reminder, "utf8"), previous);

  writeFileSync(join(home, "config.toml"), "[automation]\nenabled = false\n");
  const disabled = spawnSync(process.execPath, ["--import", preload, CLI, "doctor", "--online", "--agent-json"], {
    cwd: ROOT, encoding: "utf8",
    env: { ...process.env, HOME: home, ZYMAIL_HOME: home, XDG_DATA_HOME: home, NO_COLOR: "1" },
  });
  assert.ok(!JSON.parse(disabled.stdout).data.next_actions.some(({ code }) => code === "HANDOFF_AUTOMATION_TO_AGENT"));
  assert.equal(readFileSync(reminder, "utf8"), previous);
});
