import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  buildDailyAnalysisPack,
  buildAnalysisScaffold,
  validateDailyAnalysisPack,
} from "../src/services/daily-analysis-pack.js";
import { validateAnalysisAgainstBriefing } from "../src/contracts/index.js";

const fixtureRoot = resolve(import.meta.dirname, "fixtures/contracts");
const briefing = JSON.parse(readFileSync(resolve(fixtureRoot, "briefing-v2.json"), "utf8"));
const analysis = JSON.parse(readFileSync(resolve(fixtureRoot, "analysis-v1.json"), "utf8"));

test("daily analysis pack keeps evidence fields and removes unrelated contact inventory", () => {
  const withContacts = { ...briefing, contacts: { "irrelevant@example.test": "Unrelated" } };
  const pack = buildDailyAnalysisPack(withContacts);

  assert.equal(pack.schema_version, 1);
  assert.equal(pack.kind, "daily-analysis-input");
  assert.equal(pack.run_id, briefing.run_id);
  assert.equal(pack.emails.length, briefing.emails.length);
  assert.deepEqual(pack.emails.map((email) => email.message_id), briefing.emails.map((email) => email.message_id));
  assert.equal(Object.hasOwn(pack, "contacts"), false);
  assert.equal(pack.emails[0].text, briefing.emails[0].text);
  assert.equal(pack.emails[0].mail_index, briefing.emails[0].mail_index);
  assert.equal(Object.hasOwn(pack.emails[0], "api_mid"), true);
  assert.equal(pack.emails[0].api_mid, briefing.emails[0].api_mid ?? null);
  assert.deepEqual(validateDailyAnalysisPack(pack, briefing), { valid: true });
});

test("daily analysis pack carries the Coremail api_mid the agent needs for provenanced writes", () => {
  const withMids = {
    ...briefing,
    emails: briefing.emails.map((email, index) => ({
      ...email,
      api_mid: index === 0 ? "1:1tbiAQAEBGqeuBoIJwAAm4" : "",
    })),
  };
  const pack = buildDailyAnalysisPack(withMids);

  assert.equal(pack.emails[0].api_mid, "1:1tbiAQAEBGqeuBoIJwAAm4");
  assert.equal(pack.emails[1].api_mid, null);
  assert.deepEqual(validateDailyAnalysisPack(pack, withMids), { valid: true });
});

test("analysis scaffold pre-populates immutable identities without pretending to be complete", () => {
  const scaffold = buildAnalysisScaffold(briefing);

  assert.equal(scaffold.schema_version, 1);
  assert.equal(scaffold.kind, "agent-analysis-scaffold");
  assert.deepEqual(scaffold.counts, { total: 2, p0: 1, p1: 1, p2: 0 });
  assert.deepEqual(scaffold.messages.map((message) => message.message_id), analysis.messages.map((message) => message.message_id));
  assert.ok(scaffold.messages.every((message) => message.facts.length === 0 && message.interpretation === ""));
  assert.ok(scaffold.messages.every((message) => message.action_state === "unknown"));
  assert.deepEqual(scaffold.connections, []);
  assert.deepEqual(scaffold.actions, []);
});

test("analysis coverage requires exactly one message entry for every briefing identity", () => {
  assert.throws(
    () => validateAnalysisAgainstBriefing({ ...analysis, messages: analysis.messages.slice(0, 1) }, briefing),
    (error) => error.code === "ANALYSIS_MESSAGE_COVERAGE_FAILED" && error.data.missing_message_ids.length === 1,
  );
  assert.throws(
    () => validateAnalysisAgainstBriefing({ ...analysis, messages: [...analysis.messages, analysis.messages[0]] }, briefing),
    (error) => error.code === "ANALYSIS_MESSAGE_COVERAGE_FAILED" && error.data.duplicate_message_ids.length === 1,
  );
});

