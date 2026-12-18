import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const CLI = resolve(import.meta.dirname, "../bin/zy-mail.js");
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "zy-send-ui-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    run(args, command = "send") {
      return spawnSync(process.execPath, [CLI, command, ...args], {
        encoding: "utf8", env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_POLICY_TEST: "1" },
      });
    },
  };
}

test("legacy boolean, force and file-token paths cannot bypass UI approval in either output mode", t => {
  const fx = fixture(t);
  for (const flag of [["--approved"], ["--force"], ["--approval-token", `zat_v1_${"x".repeat(40)}`]]) {
    for (const mode of [[], ["--agent-json"]]) {
      const result = fx.run(["--to", "recipient@example.test", "--subject", "Review", "--body", "<p>Body</p>", ...flag, ...mode]);
      const data = JSON.parse(result.stdout);
      assert.equal(data.code, "UI_APPROVAL_REQUIRED");
      assert.equal(data.side_effects.remote_write, false);
      assert.equal(result.status, 10, result.stderr);
    }
  }
});

test("legacy content input creates a UI-visible draft and pending approval without a token", t => {
  const fx = fixture(t);
  const input = join(fx.home, "input.json");
  writeFileSync(input, JSON.stringify({ to: ["recipient@example.test"], subject: "Review", html: "<p>Body</p>", mode: "new" }));
  const result = fx.run(["--input", input, "--preview", "--agent-json"]);
  const payload = JSON.parse(result.stdout);
  assert.equal(result.status, 10, result.stderr);
  assert.equal(payload.next_action.code, "AWAIT_HUMAN_APPROVAL");
  assert.match(payload.data.draft_id, /^dr_/);
  assert.match(payload.data.approval_request_id, /^req_/);
  assert.equal(payload.data.purpose, "cli_send");
  assert.equal(payload.data.preview.subject, "Review");
  assert.equal(payload.side_effects.remote_write, false);
  assert.equal(payload.side_effects.local_write, true);
  assert.doesNotMatch(result.stdout, /zat_v1_|zah_v1_/);
});

test("legacy preview refuses to approve a revision changed after preparation", (t) => {
  const fx = fixture(t);
  const id = "req_legacy_prepare_interrupted";
  const input = join(fx.home, "draft.json");
  const body = { to: ["recipient@example.test"], subject: "Review", html_body: "<p>Body</p>", mode: "new" };
  writeFileSync(input, JSON.stringify({ ...body, request_id: id, actor: "Draft Reviewer" }));
  const prepared = JSON.parse(fx.run(["prepare", "--input", input, "--agent-json"], "draft").stdout);
  assert.equal(prepared.code, "DRAFT_PREPARED");

  writeFileSync(input, JSON.stringify({
    ...body, to: ["another@example.test"], subject: "Changed",
    request_id: "req_legacy_revise_interrupted", actor: "Draft Reviewer",
    expected_revision_id: prepared.data.draft.revision_id,
  }));
  const revised = JSON.parse(fx.run([
    "revise", prepared.data.draft.draft_id, "--input", input, "--agent-json",
  ], "draft").stdout);
  assert.equal(revised.code, "DRAFT_REVISED");

  const replay = JSON.parse(fx.run([
    "--to", "recipient@example.test", "--subject", "Review", "--body", "<p>Body</p>",
    "--actor", "Draft Reviewer", "--request-id", id, "--preview", "--agent-json",
  ]).stdout);
  assert.equal(replay.code, "APPROVAL_CONTENT_MISMATCH");
  assert.equal(replay.next_action.code, "READ_CURRENT_REVISION_FIRST");
  assert.equal(replay.side_effects.remote_write, false);
});
