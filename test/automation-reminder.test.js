import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AUTOMATION_REMINDER_LIMIT,
  applyAutomationReminder,
  clearAutomationReminder,
  readAutomationReminder,
  recordAutomationReminder,
} from "../src/services/automation-reminder.js";

function tempFile(name = "automation-reminder.json") {
  const dir = mkdtempSync(join(tmpdir(), "zymail-automation-reminder-"));
  return join(dir, name);
}

function automationReport(status = "needs_action", extraActions = []) {
  return {
    overall: "needs_action",
    enhancements: [
      { id: "classification", status: "ready", message: "ok", action: null },
      { id: "automation", status, message: "外部 Agent 自动化需要完整计划 ID", action: "请让本机 Agent 创建计划", action_code: "HANDOFF_AUTOMATION_TO_AGENT" },
    ],
    next_actions: [
      ...extraActions,
      { code: "HANDOFF_AUTOMATION_TO_AGENT", command: "请让本机 Agent 创建计划", interactive: true },
    ],
  };
}

test("first surfacing shows the prompt with count 1 and honors the injected file path", () => {
  const file = tempFile();
  const { report, reminder } = applyAutomationReminder(automationReport(), { file });

  assert.equal(reminder.suppressed, false);
  assert.equal(reminder.surfaced, 1);
  assert.equal(reminder.limit, AUTOMATION_REMINDER_LIMIT);
  assert.equal(report.next_actions.length, 1, "shown report keeps the handoff action");
  assert.equal(readAutomationReminder({ file }).count, 1);
});

test("the 10th surfacing still shows the prompt at the limit boundary", () => {
  const file = tempFile();
  let reminder;
  for (let run = 0; run < AUTOMATION_REMINDER_LIMIT; run += 1) {
    ({ reminder } = applyAutomationReminder(automationReport(), { file }));
  }

  assert.equal(reminder.surfaced, 10);
  assert.equal(reminder.suppressed, false);
  const state = readAutomationReminder({ file });
  assert.equal(state.count, 10);
  assert.ok(Number.isFinite(Date.parse(state.last_surfaced_at)), "surfaced timestamp is a valid date");
  assert.equal(state.last_silenced_at, null);
});

test("the 11th surfacing suppresses the prompt, removes HANDOFF from next_actions, and keeps unrelated actions", () => {
  const file = tempFile();
  const report = automationReport("needs_action", [
    { code: "REPAIR_BASELINE", command: "https://github.com/hrygo/Zy-Mail/releases/latest" },
  ]);
  for (let run = 0; run < AUTOMATION_REMINDER_LIMIT; run += 1) {
    applyAutomationReminder(report, { file });
  }

  const frozen = structuredClone(report);
  const { report: suppressedReport, reminder } = applyAutomationReminder(report, { file });

  assert.equal(reminder.suppressed, true);
  assert.equal(reminder.surfaced, 11);
  assert.equal(suppressedReport.automation_reminder.suppressed, true);
  assert.equal(suppressedReport.automation_reminder.surfaced, 11);
  assert.deepEqual(
    suppressedReport.next_actions.map((item) => item.code),
    ["REPAIR_BASELINE"],
  );
  assert.equal(suppressedReport.overall, "needs_action", "status stays truthful");
  assert.equal(suppressedReport.enhancements.find((item) => item.id === "automation").status, "needs_action");
  assert.deepEqual(report, frozen, "input report must not be mutated in place");
  const state = readAutomationReminder({ file });
  assert.equal(state.count, 11);
  assert.ok(state.last_silenced_at);
});

test("external_ready and disabled automation clear the counter and return the report unchanged", () => {
  for (const status of ["external_ready", "disabled"]) {
    const file = tempFile(`automation-reminder-${status}.json`);
    recordAutomationReminder({ file });
    assert.equal(readAutomationReminder({ file }).count, 1);

    const report = automationReport(status);
    const { report: returned, reminder } = applyAutomationReminder(report, { file });

    assert.equal(reminder, null);
    assert.equal(returned, report, "unchanged reference for non-needs_action status");
    assert.equal(existsSync(file), false, `${status} must remove the counter file`);
  }
});

test("corrupt JSON degrades to count 0 without throwing and the next record starts at 1", () => {
  const file = tempFile("corrupt.json");
  writeFileSync(file, "{not json!!", "utf8");

  assert.deepEqual(readAutomationReminder({ file }), { count: 0, last_surfaced_at: null, last_silenced_at: null });

  const state = recordAutomationReminder({ file });
  assert.equal(state.count, 1);
  assert.equal(state.show, true);
});

test("reports without enhancements are returned unchanged and never create the file", () => {
  const file = tempFile();
  const report = { overall: "needs_action", next_actions: [{ code: "REPAIR_BASELINE" }] };

  const { report: returned, reminder } = applyAutomationReminder(report, { file });

  assert.equal(returned, report);
  assert.equal(reminder, null);
  assert.equal(existsSync(file), false);

  assert.deepEqual(applyAutomationReminder(null, { file }), { report: null, reminder: null });
  assert.equal(existsSync(file), false);
});

test("completion reports without an automation enhancement never touch the file", () => {
  const file = tempFile();
  const report = {
    overall: "needs_action",
    enhancements: [{ id: "obsidian", status: "needs_action", message: "缺目录", action: "zy-mail onboard --enhancements" }],
    next_actions: [{ code: "CONFIGURE_ENHANCEMENTS", command: "zy-mail onboard --enhancements" }],
  };

  const { report: returned, reminder } = applyAutomationReminder(report, { file });

  assert.equal(returned, report);
  assert.equal(reminder, null);
  assert.equal(existsSync(file), false);
});

test("install results carry the counter through the nested completion report", () => {
  const file = tempFile();
  const result = {
    status: "needs_user_action",
    phase: "enhancements",
    completion: automationReport(),
    next_actions: [{ code: "HANDOFF_AUTOMATION_TO_AGENT", command: "请让本机 Agent 创建计划", interactive: true }],
    exit_code: 0,
  };

  const { reminder } = applyAutomationReminder(result, { file });
  assert.equal(reminder.suppressed, false);
  assert.equal(reminder.surfaced, 1);

  for (let run = 1; run < AUTOMATION_REMINDER_LIMIT; run += 1) applyAutomationReminder(result, { file });
  const { report: suppressed, reminder: lateReminder } = applyAutomationReminder(result, { file });

  assert.equal(lateReminder.suppressed, true);
  assert.deepEqual(suppressed.next_actions, []);
  assert.equal(suppressed.automation_reminder.suppressed, true);
  assert.equal(suppressed.exit_code, 0, "exit code survives the shallow clone");
  assert.equal(suppressed.completion, result.completion, "shallow clone shares the nested completion");
});

test("record persists valid JSON atomically and clear removes the file", () => {
  const file = tempFile();
  recordAutomationReminder({ file });

  const persisted = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(persisted.count, 1);
  assert.ok(persisted.last_surfaced_at);
  assert.equal(persisted.last_silenced_at, null);

  clearAutomationReminder({ file });
  assert.equal(existsSync(file), false);
  clearAutomationReminder({ file }, "clearing a missing file must not throw");
});

test("record tolerates unwritable paths and still returns the computed state", () => {
  // A regular file cannot be used as a parent directory on any supported OS.
  // Avoid procfs: recursive mkdir can retry ENOENT indefinitely on Linux.
  const blocker = tempFile("not-a-directory");
  writeFileSync(blocker, "keep this file", "utf8");
  const file = join(blocker, "automation-reminder.json");
  const state = recordAutomationReminder({ file });
  assert.equal(state.count, 1);
  assert.equal(state.show, true);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(blocker, "utf8"), "keep this file");
});
