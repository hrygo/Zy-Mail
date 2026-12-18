import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildEmailRecord, initSchema, prepareUpsertEmail } from "../src/db/index.js";
import { createDatabase } from "../src/db/driver.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");
const SCRIPT = resolve(ROOT, "scripts/pipeline/send-mail.js");
const MID = "2:original-api-mid";
const SUBJECT = "关于开展季度专题学习的通知";
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "zymail-send-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "data"));
  writeFileSync(join(home, "config.toml"), `[attachments]\nimport_roots = [${JSON.stringify(home)}]\n`);
  const db = createDatabase(join(home, "data/mail.db"));
  initSchema(db);
  prepareUpsertEmail(db)(buildEmailRecord({
    mid: MID, messageId: "<target@example.test>", subject: SUBJECT,
    from: "Other <other@example.test>", fromAddr: "other@example.test", fromName: "Other",
    to: ["me@example.test"], cc: [], date: "2026-09-07T15:31:56+08:00",
    htmlBody: "<p>Original</p>", textBody: "Original", threadId: "<target@example.test>",
    threadSource: "provisional", flags: { read: true }, attachments: [],
  }, { message_id: "<target@example.test>", source: "webui", direction: "inbound", batchId: "target" }));
  db.close();
  return {
    home,
    run(args, publicCli = false) {
      const result = spawnSync(process.execPath, [publicCli ? CLI : SCRIPT, ...(publicCli ? ["send"] : []), ...args], {
        cwd: ROOT, encoding: "utf8",
        env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_POLICY_TEST: "1", NO_COLOR: "1" },
      });
      assert.equal(withoutSqliteExperimentalWarning(result.stderr), "", result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.side_effects.remote_write, false);
      assert.equal(payload.side_effects.remote_read, false);
      return { ...result, payload };
    },
  };
}
const base = { to: ["recipient@example.test"], subject: "Review only", html: "<p>Body</p>" };
function pending(result) {
  assert.equal(result.status, 10, result.stdout);
  assert.equal(result.payload.code, "APPROVAL_PENDING");
  assert.equal(result.payload.data.status, "pending");
  assert.equal(result.payload.next_action.code, "AWAIT_HUMAN_APPROVAL");
  assert.equal(result.payload.data.approval_token, undefined);
  assert.equal(result.payload.data.approval_handle, undefined);
  return result.payload.data.preview;
}
function invalid(result, code = "INPUT_INVALID") {
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.payload.code, code);
}

test("JSON threaded reply accepts omitted optional recipient lists", t => {
  const preview = pending(fixture(t).run(["--json", JSON.stringify({ ...base, subject: "Re: " + SUBJECT, replyTo: MID })]));
  assert.equal(preview.mode, "reply");
  assert.equal(preview.reply_to, MID);
  assert.deepEqual(preview.cc, []);
});
for (const [name, args] of [
  ["unknown option", ["--reply-too", MID]],
  ["missing option value", ["--reply-to", "--to", "a@example.test"]],
  ["mixed JSON and reply target", ["--json", JSON.stringify(base), "--reply-to", MID]],
  ["null reply target", ["--json", JSON.stringify({ ...base, replyTo: null })]],
  ["unknown JSON key", ["--json", JSON.stringify({ ...base, replyToo: MID })]],
  ["conflicting JSON reply aliases", ["--json", JSON.stringify({ ...base, replyTo: MID, reply_to: MID })]],
  ["invalid recipient", ["--to", "收件人甲 recipient1@example.test", "--subject", "S", "--body", "B"]],
  ["implicit forward intent", ["--to", "a@example.test", "--subject", "转发：通知", "--body", "B"]],
  ["threaded forward without target", ["--json", JSON.stringify({ ...base, mode: "threaded-forward" })]],
  ["new mode with reply target", ["--json", JSON.stringify({ ...base, mode: "new", replyTo: MID })]],
]) {
  test(`rejects ${name} before opening the database`, t => {
    const fx = fixture(t);
    const result = fx.run(args);
    invalid(result);
    assert.equal(result.payload.side_effects.local_read, false);
    assert.equal(result.payload.side_effects.local_write, false);
  });
}
test("ordinary content stays outside a thread", t => {
  const preview = pending(fixture(t).run(["--to", "a@example.test", "--subject", "New topic", "--body", "Body"]));
  assert.equal(preview.mode, "new");
  assert.equal(preview.reply_to, null);
});
test("display-name recipients normalize to bare addresses", t => {
  const preview = pending(fixture(t).run(["--to", "收件人甲 <recipient1@example.test>", "--cc", "收件人乙 <recipient2@example.test>", "--subject", "S", "--body", "B"]));
  assert.deepEqual(preview.to, ["recipient1@example.test"]);
  assert.deepEqual(preview.cc, ["recipient2@example.test"]);
});
test("explicit new mode permits a forward-looking subject", t => {
  assert.equal(pending(fixture(t).run(["--json", JSON.stringify({ ...base, subject: "转发：另起新话题", mode: "new" })])).mode, "new");
});
test("threaded forward shows the exact target and mode", t => {
  const preview = pending(fixture(t).run(["--json", JSON.stringify({ ...base, subject: "转发：" + SUBJECT, mode: "threaded-forward", replyTo: MID })]));
  assert.equal(preview.mode, "threaded-forward");
  assert.equal(preview.reply_to, MID);
});
test("preview includes BCC, imported attachments and the complete body", t => {
  const fx = fixture(t);
  const attachment = join(fx.home, "report.pdf");
  writeFileSync(attachment, "PDF");
  const html = `<p>${"A".repeat(520)}TAIL-MUST-BE-VISIBLE</p>`;
  const preview = pending(fx.run(["--json", JSON.stringify({ ...base, bcc: ["audit@example.test"], html, attachments: [attachment] })]));
  assert.deepEqual(preview.bcc, ["audit@example.test"]);
  assert.deepEqual(preview.attachments.map(a => a.filename), ["report.pdf"]);
  assert.match(preview.html, /TAIL-MUST-BE-VISIBLE/);
});
for (const mode of ["direct", "input"]) {
  test(`${mode} attachments import into the draft reviewed by the UI`, t => {
    const fx = fixture(t);
    const attachment = join(fx.home, "plan.docx");
    writeFileSync(attachment, "DOCX");
    const input = join(fx.home, "request.json");
    writeFileSync(input, JSON.stringify(base));
    const args = mode === "input" ? ["--input", input] : ["--to", "recipient@example.test", "--subject", "S", "--body", "B"];
    assert.deepEqual(pending(fx.run([...args, "--attach", attachment, "--preview"])).attachments.map(a => a.filename), ["plan.docx"]);
  });
}
test("--preview with --approved cannot bypass UI approval", t => {
  const result = fixture(t).run(["--preview", "--approved", "--json", JSON.stringify(base)]);
  assert.equal(result.status, 10);
  assert.equal(result.payload.code, "UI_APPROVAL_REQUIRED");
  assert.equal(result.payload.side_effects.local_write, false);
});
test("public validation failures emit a structured envelope without remote effects", t => {
  const result = fixture(t).run(["--preview", "--agent-json"], true);
  invalid(result);
  assert.equal(result.payload.retryable, false);
  assert.equal(result.payload.next_action.code, "CHECK_DRAFT_INPUT");
});
test("JSON attachments and --attach merge deterministically", t => {
  const fx = fixture(t);
  const a = join(fx.home, "a.txt"); const b = join(fx.home, "b.txt");
  writeFileSync(a, "a"); writeFileSync(b, "b");
  const preview = pending(fx.run(["--json", JSON.stringify({ ...base, attachments: [a] }), "--attach", b]));
  assert.deepEqual(preview.attachments.map(a => a.filename), ["a.txt", "b.txt"]);
});
test("malformed attachment lists fail before a UI request is created", t => {
  const fx = fixture(t);
  for (const attachments of [{ path: "/tmp/x.pdf" }, 42, true, ["ok.pdf", 7]]) {
    invalid(fx.run(["--json", JSON.stringify({ ...base, attachments })]));
  }
});
test("legacy local-path input refuses draft resource references", t => {
  const fx = fixture(t);
  for (const ref of ["rs_2spuzl5g4cihna2nvozttyty3u", "email_attachment:123"]) {
    invalid(fx.run(["--json", JSON.stringify({ ...base, attachments: [ref] })]));
  }
});
test("explicit subject permits an unverified target and clearly marks it unresolved", t => {
  const preview = pending(fixture(t).run(["--json", JSON.stringify({ ...base, mode: "reply", replyTo: "2:not-synced" })]));
  assert.equal(preview.reply_target_resolved, false);
  assert.match(preview.reply_target_standing, /unverified/);
});
test("CLI reply and forward inherit the original subject when omitted", t => {
  const fx = fixture(t);
  for (const [mode, prefix] of [["reply", "Re: "], ["threaded-forward", "转发："]]) {
    const preview = pending(fx.run(["--mode", mode, "--reply-to", MID, "--to", "recipient@example.test", "--body", "Body"]));
    assert.equal(preview.subject, prefix + SUBJECT);
  }
});
test("unknown target cannot inherit a subject", t => {
  invalid(fixture(t).run(["--reply-to", "2:not-synced", "--to", "recipient@example.test", "--body", "Body"]), "REPLY_SUBJECT_REQUIRED");
});
test("input flow inherits the same reply subject", t => {
  const fx = fixture(t); const input = join(fx.home, "request.json");
  writeFileSync(input, JSON.stringify({ to: base.to, html: base.html, mode: "reply", replyTo: MID }));
  assert.equal(pending(fx.run(["--input", input, "--preview"])).subject, "Re: " + SUBJECT);
});
test("help documents reply mode and UI approval", t => {
  const fx = fixture(t);
  const result = spawnSync(process.execPath, [CLI, "help", "send"], { encoding: "utf8", env: { ...process.env, ZYMAIL_HOME: fx.home } });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--reply-to <mid>/);
  assert.match(result.stdout, /--mode <new\|reply\|threaded-forward>/);
  assert.match(result.stdout, /UI/);
});
