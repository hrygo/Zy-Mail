import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { newPublicId } from "../src/workspace/ids.js";

const CLI = resolve(import.meta.dirname, "../bin/zy-mail.js");
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "zy-cli-ui-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const input = join(home, "input.json");
  writeFileSync(input, JSON.stringify({
    request_id: newPublicId("req"), actor: "agent:cli",
    to: ["recipient@example.test"], subject: "UI approval", html_body: "<p>Review in UI.</p>",
  }));
  const run = args => {
    const result = spawnSync(process.execPath, [CLI, "draft", ...args], {
      encoding: "utf8", env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_POLICY_TEST: "1" },
    });
    return { ...result, envelope: JSON.parse(result.stdout) };
  };
  const created = run(["create", "--input", input, "--agent-json"]);
  assert.equal(created.status, 0, created.stderr);
  return { home, run, draft: created.envelope.data };
}

test("public CLI preview persists a pending UI approval without issuing credentials", t => {
  const fx = fixture(t);
  const requestId = newPublicId("req");
  const args = ["preview", fx.draft.draft_id, "--actor", "agent:cli", "--request-id", requestId, "--agent-json"];
  const preview = fx.run(args);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.envelope.data.approval_request_id, requestId);
  assert.equal(preview.envelope.data.confirmation_channel, "webui");
  assert.equal(preview.envelope.next_action.code, "AWAIT_HUMAN_APPROVAL");
  assert.equal(preview.envelope.side_effects.remote_write, false);
  assert.doesNotMatch(preview.stdout, /zat_v1_|zah_v1_/);
  const replay = fx.run(args);
  assert.equal(replay.envelope.data.expires_at, preview.envelope.data.expires_at);
  const send = fx.run(["send", fx.draft.draft_id, "--actor", "agent:cli", "--approval-request", requestId, "--request-id", newPublicId("req"), "--agent-json"]);
  assert.equal(send.envelope.code, "DRAFT_DELIVERY_APPROVAL_REQUIRED");
  assert.equal(send.envelope.side_effects.remote_write, false);
  const db = createDatabase(join(fx.home, "data/mail.db"), { readonly: true });
  try {
    assert.equal(db.prepare("SELECT status FROM mail_approval_requests WHERE request_id = ?").get(requestId).status, "pending");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_delivery_attempts").get().n, 0);
  } finally { db.close(); }
});

test("file tokens and boolean confirmation never authorize CLI delivery", t => {
  const fx = fixture(t);
  for (const option of ["--approval-token", "--approval-handle"]) {
    for (const jsonMode of [[], ["--agent-json"]]) {
      const result = fx.run(["send", fx.draft.draft_id, "--actor", "agent:cli", option, `${option === "--approval-token" ? "zat" : "zah"}_v1_${"x".repeat(40)}`, ...jsonMode]);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.envelope.code, "UI_APPROVAL_REQUIRED");
      assert.equal(result.envelope.side_effects.remote_write, false);
    }
  }
});
