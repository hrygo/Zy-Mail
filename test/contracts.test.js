import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";

const testHome = mkdtempSync(join(tmpdir(), "zymail-contract-test-"));
process.env.ZYMAIL_HOME = testHome;
after(() => rmSync(testHome, { recursive: true, force: true }));

const {
  assertContract,
  validateAnalysisAgainstBriefing,
  validateContract,
} = await import("../src/contracts/index.js");

function validCommandResult() {
  return {
    schema_version: 1,
    product: "zy-mail",
    command: "daily",
    cli_version: "1.6.0",
    contract_version: "1.0",
    status: "ready",
    code: "DAILY_BRIEFING_READY",
    message: "Daily briefing is ready",
    retryable: false,
    side_effects: {
      local_read: true,
      remote_read: false,
      local_write: true,
      remote_write: false,
      external_notification: false,
      destructive_remote: false,
    },
    data: {},
    warnings: [],
    next_action: null,
  };
}

function validBriefing() {
  return {
    schema_version: 2,
    pipeline: "daily",
    source: "local-db",
    run_id: "daily-2026-08-27-1",
    cursor: {
      start_exclusive: 10,
      end_inclusive: 11,
      committed: true,
    },
    generated_at: "2026-08-27T08:00:00+08:00",
    new_count: 1,
    emails: [{
      mail_index: 11,
      message_id: "<mail-11@example.test>",
      level: "P0",
      date: "2026-08-27T07:30:00+08:00",
      subject: "Synthetic request",
      from: "sender@example.test",
      text: "Synthetic body",
    }],
  };
}

function validAnalysis() {
  return {
    schema_version: 1,
    pipeline: "daily",
    run_id: "daily-2026-08-27-1",
    counts: { total: 1, p0: 1, p1: 0, p2: 0 },
    summary: "One synthetic request.",
    messages: [{
      message_id: "<mail-11@example.test>",
      facts: ["A request exists."],
      interpretation: "It needs review.",
      action_state: "required",
    }],
    connections: [],
    actions: [{
      message_id: "<mail-11@example.test>",
      description: "Review the synthetic request",
      deadline: null,
      priority: "high",
    }],
  };
}

test("validates an agent command result and rejects an unknown status", () => {
  assert.doesNotThrow(() => assertContract("command-result-v1", validCommandResult()));
  assert.throws(
    () => assertContract("command-result-v1", { ...validCommandResult(), status: "maybe" }),
    (error) => error.code === "CONTRACT_VALIDATION_FAILED",
  );
});

test("the standalone command result validator matches the source schema", () => {
  const generator = fileURLToPath(new URL("../scripts/generate-command-result-validator.js", import.meta.url));
  const { error, status, stderr } = spawnSync(process.execPath, [generator, "--check"], { encoding: "utf8" });
  assert.ifError(error);
  assert.equal(status, 0, stderr);
});

test("command results retain Draft 2020-12 validation and all diagnostic details", () => {
  const schemaFile = new URL("../contracts/command-result-v1.schema.json", import.meta.url);
  const schema = JSON.parse(readFileSync(schemaFile, "utf8"));
  const reference = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true }).compile(schema);
  const valid = {
    ...validCommandResult(),
    warnings: ["📬", { code: "RECHECK", message: "请核对", extra: true }],
    next_action: { code: "OPEN_RESULT", extra: true },
    extra: true,
  };
  assert.equal(reference(valid), true);
  assert.deepEqual(validateContract("command-result-v1", valid), { valid: true, value: valid });

  const invalid = {
    ...valid,
    command: "Unregistered_Command",
    status: "unknown",
    side_effects: { ...valid.side_effects, local_read: "true", extra: true },
    warnings: [{ message: "" }],
    next_action: { code: "" },
  };
  assert.equal(reference(invalid), false);
  const errors = reference.errors.map(({ instancePath, schemaPath, keyword, message }) => ({
    instancePath, schemaPath, keyword, message,
  }));
  assert.deepEqual(validateContract("command-result-v1", invalid), { valid: false, errors });
  assert.throws(() => assertContract("command-result-v1", invalid), {
    code: "CONTRACT_VALIDATION_FAILED",
    data: { details: errors },
  });
});

test("briefing contract requires a committed local cursor and matching window", () => {
  const briefing = validBriefing();
  assert.doesNotThrow(() => assertContract("briefing-v2", briefing));
  assert.throws(
    () => assertContract("briefing-v2", {
      ...briefing,
      cursor: { ...briefing.cursor, committed: false },
    }),
    (error) => error.code === "CONTRACT_VALIDATION_FAILED",
  );
  assert.throws(
    () => assertContract("briefing-v2", {
      ...briefing,
      emails: [{ ...briefing.emails[0], mail_index: 12 }],
    }),
    (error) => error.code === "CONTRACT_VALIDATION_FAILED",
  );
});

test("analysis and action item identities are bounded by their input briefing", () => {
  const analysis = validAnalysis();
  const briefing = validBriefing();
  assert.doesNotThrow(() => validateAnalysisAgainstBriefing(analysis, briefing));
  assert.throws(
    () => validateAnalysisAgainstBriefing({
      ...analysis,
      messages: [{ ...analysis.messages[0], message_id: "<outside@example.test>" }],
    }, briefing),
    (error) => error.code === "ANALYSIS_IDENTITY_MISMATCH",
  );
  assert.throws(
    () => validateAnalysisAgainstBriefing({
      ...analysis,
      actions: [{ ...analysis.actions[0], message_id: "<outside@example.test>" }],
    }, briefing),
    (error) => error.code === "ANALYSIS_IDENTITY_MISMATCH",
  );
});
