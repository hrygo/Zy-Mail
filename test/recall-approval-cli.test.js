import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isolatedEnvironment } from "../scripts/lib/task-runner.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");
const scratch = mkdtempSync(join(tmpdir(), "zymail-recall-tests-"));
const env = isolatedEnvironment(scratch, process.env);
Object.assign(process.env, env);
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");
const { createMailRecallApprovalService } = await import("../src/services/mail-recall-approval.js");
const { recallWithApproval } = await import("../src/services/mail-recall.js");

const id = 7588;
const requestId = "req_recall_example";
const actor = "agent:test";
const sentAt = "2026-11-26T01:00:00Z";

function fixture(t, name) {
  const runEnv = isolatedEnvironment(join(scratch, name), env);
  const home = runEnv.ZYMAIL_HOME;
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDatabase(join(home, "data", "mail.db"));
  t.after(() => db.close());
  initSchema(db);
  const add = db.prepare(
    "INSERT INTO emails (id, message_id, api_mid, subject, direction, to_list, cc_addr, date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  add.run(id, "<sent@example.test>", "1:sent-mid", "Sent subject", "outbound",
    JSON.stringify(["Example <peer@example.test>", "other@example.test"]), "copy@example.test", sentAt);
  add.run(id + 1, "<inbox@example.test>", "inbound-mid", "Received", "inbound", null, null, sentAt);
  const run = (args) => {
    const result = spawnSync(process.execPath, [CLI, "recall", ...args, "--agent-json"], {
      cwd: ROOT, encoding: "utf8", env: runEnv,
    });
    assert.ok(result.stdout.startsWith("{"), result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /zat_v1_|approval_token|ApiSession/);
    return { exit: result.status, receipt: JSON.parse(result.stdout) };
  };
  return { run, db, home, approvals: createMailRecallApprovalService({ db }) };
}

function preview(run, selector, key = requestId) {
  const { exit, receipt } = run(["--preview", ...selector, "--actor", actor, "--request-id", key]);
  assert.equal(exit, 10);
  assert.equal(receipt.code, "RECALL_APPROVAL_REQUIRED");
  assert.equal(receipt.side_effects.remote_write, false);
  return receipt.data;
}

test("recall previews a unique cached sent email and returns a protected review locator", (t) => {
  const { run, home } = fixture(t, "preview");
  const data = preview(run, ["--mid", "1:sent-mid"]);
  assert.equal(data.preview.email_id, id);
  assert.equal(data.preview.server_mid, "sent-mid");
  assert.equal(data.preview.subject, "Sent subject");
  assert.deepEqual(data.preview.to, ["Example <peer@example.test>", "other@example.test"]);
  assert.deepEqual(data.preview.cc, ["copy@example.test"]);
  assert.equal(data.preview.sent_at, sentAt);
  assert.match(data.preview_hash, /^sha256:[a-f0-9]{64}$/);
  const url = new URL(data.review_url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.searchParams.get("mail_recall_approval_request_id"), requestId);

  const input = join(home, "recall.json");
  writeFileSync(input, JSON.stringify({ email_id: id }));
  const replay = preview(run, ["--input", input]);
  assert.equal(replay.replayed, true);
  assert.equal(replay.expires_at, data.expires_at);
  assert.deepEqual(replay.preview, data.preview);
});

test("recall rejects ambiguous or missing targets before issuing an approval", (t) => {
  const { run, db, home } = fixture(t, "targets");
  assert.equal(run(["--preview", "--mid", "missing-mid"]).receipt.code, "RECALL_TARGET_NOT_FOUND");
  assert.equal(run(["--preview", "--id", String(id + 1)]).receipt.code, "RECALL_TARGET_NOT_SENT");
  db.prepare("INSERT INTO emails (message_id, api_mid, subject, direction) VALUES (?, ?, 'Other sent message', 'outbound')")
    .run("<another@example.test>", "sent-mid");
  assert.equal(run(["--preview", "--mid", "1:sent-mid"]).receipt.code, "RECALL_TARGET_AMBIGUOUS");
  const input = join(home, "recall.json");
  writeFileSync(input, JSON.stringify({ mid: "sent-mid", id }));
  assert.equal(run(["--preview", "--input", input]).receipt.code, "INPUT_INVALID");
  assert.equal(run(["--preview", "--input", input, "--id", String(id)]).receipt.code, "INPUT_INVALID");
  assert.equal(db.prepare("SELECT count(*) AS n FROM mail_recall_approval_requests").get().n, 0);
});

test("recall executes only a current UI approval and never resubmits a consumed approval", async (t) => {
  const { run, approvals, db } = fixture(t, "approval");
  const data = preview(run, ["--id", String(id)]);
  const execute = ["--approval-request", requestId, "--preview-hash", data.preview_hash, "--actor", actor];
  const pending = run(execute).receipt;
  assert.equal(pending.code, "APPROVAL_NOT_GRANTED");
  assert.equal(pending.side_effects.remote_write, false);
  assert.equal(run(["--id", String(id)]).receipt.code, "APPROVAL_PREVIEW_REQUIRED");
  assert.equal(run(["--approval-token", "old-format"]).receipt.code, "INPUT_INVALID");
  approvals.approveFromLocalUi({
    request_id: requestId, email_id: id, expected_preview_hash: data.preview_hash, approved_by: "local_user",
  });
  const status = run(["--status", requestId]).receipt;
  assert.equal(status.data.status, "approved");
  assert.equal(status.side_effects.local_write, false);
  assert.equal(run([...execute.slice(0, -1), "other-actor"]).receipt.code, "APPROVAL_ACTOR_MISMATCH");
  db.prepare("UPDATE emails SET subject = ? WHERE id = ?").run("Changed subject", id);
  const changed = run(execute).receipt;
  assert.equal(changed.code, "APPROVAL_CONTENT_MISMATCH");
  assert.equal(changed.side_effects.remote_write, false);
  assert.equal(run(["--status", requestId]).receipt.data.binding_current, false);
  db.prepare("UPDATE emails SET subject = ? WHERE id = ?").run("Sent subject", id);

  const calls = [];
  const result = await recallWithApproval({
    approvals, request_id: requestId, preview_hash: data.preview_hash, actor,
    sessionFactory: () => ({
      async recallMessage(mid, context) {
        calls.push([mid, context]);
        return { recipients: [{ emailAddress: "peer@example.test", status: 2 }] };
      },
    }),
  });
  assert.deepEqual(calls, [["sent-mid", ""]]);
  assert.deepEqual(result.recipients, [{ emailAddress: "peer@example.test", status: 2 }]);
  const consumed = run(execute).receipt;
  assert.equal(consumed.code, "RECALL_UNVERIFIED");
  assert.equal(consumed.data.replayed, true);
  assert.equal(consumed.side_effects.remote_write, false);
  assert.equal(run(["--status", requestId]).receipt.data.status, "consumed");
});
