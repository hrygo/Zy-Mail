import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTUAL_SIDE_EFFECT_KEYS,
  actualSideEffects,
  createAgentResult,
  writeAgentResult,
} from "../src/cli/agent-result.js";
import { assertContract } from "../src/contracts/index.js";

test("actual side effects are reported as booleans, not command capability", () => {
  const effects = actualSideEffects({
    localRead: true,
    localWrite: true,
    remoteRead: false,
    remoteWrite: false,
    externalNotification: false,
    destructiveRemote: false,
  });
  assert.deepEqual(Object.keys(effects), ACTUAL_SIDE_EFFECT_KEYS);
  assert.equal(effects.local_read, true);
  assert.equal(effects.remote_read, false);
  assert.equal(effects.remote_write, false);
});

test("agent result is a stable, schema-valid envelope", () => {
  const result = createAgentResult({
    command: "daily",
    status: "ready",
    code: "DAILY_BRIEFING_READY",
    message: "Daily briefing is ready",
    data: { run_id: "daily-test" },
    sideEffects: { localRead: true, localWrite: true },
  });
  assertContract("command-result-v1", result);
  assert.equal(result.product, "zy-mail");
  assert.equal(result.command, "daily");
  assert.equal(result.side_effects.local_read, true);
  assert.equal(result.side_effects.remote_read, false);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.next_action, null);
});

test("blocked and sent-unverified are stable result states", () => {
  assert.equal(createAgentResult({ command: "send", status: "blocked", code: "LOCKED", message: "blocked" }).status, "blocked");
  assert.equal(createAgentResult({ command: "send", status: "sent_unverified", code: "SENT_UNVERIFIED", message: "accepted" }).retryable, false);
});

// Agent mode is read by a parser, so indentation is context cost with no
// benefit: measured on 2026-09-16 it was 24-35% of every result's bytes.
test("agent mode emits one compact JSON line", () => {
  const result = createAgentResult({
    command: "query",
    code: "QUERY_READY",
    message: "query completed",
    data: { emails: [{ id: 7387, subject: "通知", to_addr: "a@example.test" }] },
  });
  let written = "";
  writeAgentResult(result, { stdout: { write: (chunk) => { written += chunk; } } });

  assert.equal(written.endsWith("\n"), true);
  assert.equal(written.trimEnd().includes("\n"), false, "agent output must be a single line");
  assert.equal(written, `${JSON.stringify(result)}\n`);
  assert.deepEqual(JSON.parse(written), result);
  assert.equal(written.includes('": '), false, "no pretty-printed key separator");
});
