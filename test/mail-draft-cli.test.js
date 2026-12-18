import { withoutSqliteExperimentalWarning } from "../scripts/test-diagnostics.js";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { COMMAND_CATALOG, getCommand } from "../src/cli/command-catalog.js";
import { createDatabase } from "../src/db/driver.js";
import { buildEmailRecord, initSchema, prepareUpsertEmail } from "../src/db/index.js";
import { schemaForSubcommand } from "../src/cli/command-schemas.js";
import { resolveEmailSignaturePath } from "../src/services/email-template-profile.js";
import { createMailApprovalGrantsService } from "../src/services/mail-approval-grants.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { newPublicId } from "../src/workspace/ids.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function createHome() {
  return mkdtempSync(join(tmpdir(), "zymail-mail-draft-cli-"));
}

function writeRequest(home, value, name = "request.json") {
  const path = join(home, name);
  writeFileSync(path, JSON.stringify(value), "utf8");
  return path;
}

function run(home, args, { agentJson = true, env = {}, input, cwd = ROOT } = {}) {
  const invocation = [CLI, "draft", ...args];
  if (agentJson) invocation.push("--agent-json");
  return spawnSync(process.execPath, invocation, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1", ...env },
    ...(input === undefined ? {} : { input }),
  });
}

function parseResult(result) {
  assert.equal(withoutSqliteExperimentalWarning(result.stderr), "", `unexpected stderr: ${result.stderr}`);
  assert.ok(result.stdout.trim(), "CLI must emit one JSON result");
  return JSON.parse(result.stdout);
}

function assertNoRemoteEffects(payload) {
  assert.equal(payload.side_effects.remote_read, false);
  assert.equal(payload.side_effects.remote_write, false);
  assert.equal(payload.side_effects.external_notification, false);
  assert.equal(payload.side_effects.destructive_remote, false);
}

function assertLocalEffects(payload, { write = true } = {}) {
  assert.equal(payload.side_effects.local_read, true);
  assert.equal(payload.side_effects.local_write, write);
  assertNoRemoteEffects(payload);
}

function request(requestId, subject = "Quarterly review", body = "<p>Please review.</p>") {
  return {
    request_id: requestId,
    actor: "external_agent",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject,
    html_body: body,
  };
}

function cleanup(home) {
  rmSync(home, { recursive: true, force: true });
}

test("published draft send contract maps to UI approval and stable delivery IDs", () => {
  const send = getCommand("draft").subcommands.find(({ name }) => name.startsWith("send "));
  assert.match(send.name, /--approval-request/);
  assert.match(send.name, /--request-id/);
  assert.equal(getCommand("draft").subcommands.filter(({ name }) => name.startsWith("send")).length, 1);
  const schema = schemaForSubcommand("draft", "send");
  assert.match(schema.description, /UI/);
  assert.deepEqual(schema.input_schema.required, ["draft_id", "actor", "approval_request_id", "request_id"]);
  assert.equal(schema.input_schema.properties.approval_handle, undefined);
});

test("draft create, show, revision, revise, list, and events share one local state", () => {
  const home = createHome();
  const createInput = writeRequest(home, request(newPublicId("req")));
  try {
    const createdResult = run(home, ["create", "--input", createInput]);
    const created = parseResult(createdResult);
    assert.equal(createdResult.status, 0, createdResult.stderr);
    assert.equal(created.command, "draft");
    assert.equal(created.status, "ready");
    assert.equal(created.code, "DRAFT_CREATED");
    assert.match(created.data.draft_id, /^dr_[a-z2-7]{26}$/);
    assert.match(created.data.revision_id, /^dv_[a-z2-7]{26}$/);
    assert.equal(created.data.current_revision.html_body, "<p>Please review.</p>");
    assertLocalEffects(created);

    const draftId = created.data.draft_id;
    const firstRevisionId = created.data.revision_id;
    const shown = parseResult(run(home, ["show", draftId]));
    assert.equal(shown.code, "DRAFT_SHOW_READY");
    assert.equal(shown.data.draft_id, draftId);
    assert.equal(shown.data.current_revision_id, firstRevisionId);
    assert.deepEqual(shown.data.current_revision, created.data.current_revision);
    assertLocalEffects(shown, { write: false });

    const revision = parseResult(run(home, ["revision", firstRevisionId]));
    assert.equal(revision.code, "DRAFT_REVISION_READY");
    assert.equal(revision.data.revision_id, firstRevisionId);
    assert.equal(revision.data.draft_id, draftId);
    assert.equal(revision.data.html_body, "<p>Please review.</p>");
    assertLocalEffects(revision, { write: false });

    const reviseValue = request(newPublicId("req"), "Quarterly review — revised", "<p>Updated.</p>");
    reviseValue.expected_revision_id = firstRevisionId;
    const revised = parseResult(run(home, ["revise", draftId, "--input", writeRequest(home, reviseValue, "revise.json")]));
    assert.equal(revised.status, "ready");
    assert.equal(revised.code, "DRAFT_REVISED");
    assert.equal(revised.data.draft_id, draftId);
    assert.equal(revised.data.version, 2);
    assert.equal(revised.data.current_revision.subject, "Quarterly review — revised");
    assert.notEqual(revised.data.revision_id, firstRevisionId);
    assertLocalEffects(revised);

    const listed = parseResult(run(home, ["list", "--limit", "1"]));
    assert.equal(listed.code, "DRAFT_LIST_READY");
    assert.equal(listed.data.drafts.length, 1);
    assert.equal(listed.data.drafts[0].draft_id, draftId);
    assert.equal(listed.data.drafts[0].version, 2);
    assert.equal(Object.hasOwn(listed.data.drafts[0], "html_body"), false);
    assert.equal(listed.data.has_more, false);
    assertLocalEffects(listed, { write: false });

    const events = parseResult(run(home, ["events", draftId, "--limit", "2"]));
    assert.equal(events.code, "DRAFT_EVENTS_READY");
    assert.equal(events.data.events.length, 2);
    assert.deepEqual(events.data.events.map((event) => event.event_type), ["revised", "created"]);
    assert.match(events.data.events[0].event_id, /^de_[a-z2-7]{26}$/);
    assert.equal(events.data.has_more, false);
    assertLocalEffects(events, { write: false });
  } finally {
    cleanup(home);
  }
});

test("draft create and revise are idempotent, while stale CAS fails without remote effects", () => {
  const home = createHome();
  const createValue = request(newPublicId("req"), "Idempotent draft");
  const createInput = writeRequest(home, createValue);
  try {
    const first = parseResult(run(home, ["create", "--input", createInput]));
    const replay = parseResult(run(home, ["create", "--input", createInput]));
    assert.deepEqual(replay.data, first.data);
    assertLocalEffects(replay);

    const reviseValue = request(newPublicId("req"), "First revision");
    reviseValue.expected_revision_id = first.data.revision_id;
    const reviseInput = writeRequest(home, reviseValue, "revise.json");
    const revised = parseResult(run(home, ["revise", first.data.draft_id, "--input", reviseInput]));
    const reviseReplay = parseResult(run(home, ["revise", first.data.draft_id, "--input", reviseInput]));
    assert.deepEqual(reviseReplay.data, revised.data);
    assertLocalEffects(reviseReplay);

    const staleValue = request(newPublicId("req"), "Stale revision");
    staleValue.expected_revision_id = first.data.revision_id;
    const stale = parseResult(run(home, ["revise", first.data.draft_id, "--input", writeRequest(home, staleValue, "stale.json")]));
    assert.notEqual(stale.status, "ready");
    assert.equal(stale.status, "failed");
    assert.equal(stale.code, "DRAFT_REVISION_CONFLICT");
    assertLocalEffects(stale);
  } finally {
    cleanup(home);
  }
});

test("draft list supports status and cursor pagination without returning html_body", () => {
  const home = createHome();
  const firstInput = writeRequest(home, request(newPublicId("req"), "First"), "first.json");
  const secondInput = writeRequest(home, request(newPublicId("req"), "Second"), "second.json");
  try {
    const first = parseResult(run(home, ["create", "--input", firstInput]));
    const second = parseResult(run(home, ["create", "--input", secondInput]));
    const page = parseResult(run(home, ["list", "--status", "draft", "--limit", "1"]));
    assert.equal(page.data.drafts.length, 1);
    assert.equal(page.data.has_more, true);
    assert.equal(page.data.next_after, page.data.drafts[0].draft_id);
    assert.equal(Object.hasOwn(page.data.drafts[0], "html_body"), false);
    const next = parseResult(run(home, ["list", "--status", "draft", "--limit", "1", "--after", page.data.next_after]));
    assert.deepEqual(next.data.drafts.map((draft) => draft.draft_id), [first.data.draft_id, second.data.draft_id].filter((id) => id > page.data.next_after));
    assert.equal(next.data.has_more, false);
    assertLocalEffects(page, { write: false });
  } finally {
    cleanup(home);
  }
});

test("draft CLI rejects unsafe input files and invalid arguments before opening SQLite", { skip: process.platform === "win32" }, () => {
  const home = createHome();
  const malformed = join(home, "malformed.json");
  const invalidUtf8 = join(home, "invalid-utf8.json");
  const oversized = join(home, "oversized.json");
  const target = writeRequest(home, request(newPublicId("req")), "target.json");
  const symlink = join(home, "symlink.json");
  try {
    writeFileSync(malformed, "{not json", "utf8");
    writeFileSync(invalidUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    writeFileSync(oversized, "x".repeat(1024 * 1024 + 1), "utf8");
    symlinkSync(target, symlink);
    assert.equal(lstatSync(symlink).isSymbolicLink(), true);

    for (const input of [malformed, invalidUtf8, oversized, symlink]) {
      const result = run(home, ["create", "--input", input]);
      const payload = parseResult(result);
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, true);
      assert.equal(payload.side_effects.local_write, false);
      assertNoRemoteEffects(payload);
      assert.equal(payload.message.includes(input), false);
    }

    const invalidInvocations = [
      ["list", "--unknown"],
      ["list", "--limit", "0"],
      ["list", "--limit", "201"],
      ["list", "--limit", "1", "--limit", "2"],
      ["show", "not-a-draft-id"],
      ["revision", "not-a-revision-id"],
      ["events", "not-a-draft-id"],
      ["create"],
      ["create", "--input", target, "--input", target],
      ["revise", "not-a-draft-id", "--input", target],
      ["revise", "dr_abcdefghijklmnopqrstuvwxyz", "--input", target, "--preview"],
      ["create", "--input", target, "--attach", "/private/mail.pdf"],
    ];
    for (const args of invalidInvocations) {
      const payload = parseResult(run(home, args));
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, false);
      assert.equal(payload.side_effects.local_write, false);
      assertNoRemoteEffects(payload);
    }
    const invalidMetadata = request("not-a-request-id", "Invalid metadata");
    const metadataResult = parseResult(run(home, ["create", "--input", writeRequest(home, invalidMetadata, "invalid-metadata.json")]));
    assert.equal(metadataResult.code, "DRAFT_REQUEST_ID_INVALID");
    assert.equal(metadataResult.side_effects.local_read, true);
    assert.equal(metadataResult.side_effects.local_write, false);
    assertNoRemoteEffects(metadataResult);
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    cleanup(home);
  }
});

test("draft CLI supports environment agent-json and catalog metadata", () => {
  const home = createHome();
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(join(home, "data", "mail.db"));
    initSchema(db);
    db.close();
    const result = run(home, ["list"], { agentJson: false, env: { ZYMAIL_AGENT_JSON: "1" } });
    const payload = parseResult(result);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.command, "draft");
    assert.equal(payload.status, "ready");
    assertLocalEffects(payload, { write: false });

    const command = getCommand("draft");
    assert.ok(command);
    assert.equal(command.group, "data");
    assert.equal(command.script, "drafts.js");
    assert.equal(command.supportsAgentJson, true);
    assert.deepEqual(command.sideEffectClass, ["READ_LOCAL", "WRITE_LOCAL", "READ_REMOTE", "WRITE_REMOTE"]);
    assert.deepEqual(command.subcommands.map(({ name }) => name), [
      "list [--status <status>] [--limit <1..200>] [--after <dr_id>]",
      "show <dr_id>",
      "revision <dv_id>",
      "events <dr_id> [--limit <1..200>] [--after <de_id>]",
      "create --input <request.json>",
      "prepare --input <request.json>",
      "prepare-template <template-id> --input <body.md|body.txt|body.html> --to <addresses> [--cc <addresses>] [--bcc <addresses>] [--subject <text>] [--actor <actor>] [--format markdown|text|html] [--mode new|reply|threaded-forward] [--reply-to <api_mid>] [--attach <files-or-refs>] [--preview] [--request-id <req_id>]",
      "revise <dr_id> --input <request.json>",
      "preview <dr_id> --actor <actor> [--request-id <req_id>]",
      "send <dr_id> --actor <actor> --approval-request <req_id> --request-id <req_id>",
      "cancel <dr_id> --actor <actor> [--reason <text>]",
    ]);
    assert.equal(COMMAND_CATALOG.filter(({ name }) => name === "draft").length, 1);
  } finally {
    cleanup(home);
  }
});

test("draft cancel soft-cancels the draft and appends one cancelled event", () => {
  const home = createHome();
  const createInput = writeRequest(home, request(newPublicId("req"), "Cancel me"));
  try {
    const created = parseResult(run(home, ["create", "--input", createInput]));
    const draftId = created.data.draft_id;

    const cancelled = parseResult(run(home, ["cancel", draftId, "--actor", "local_user", "--reason", "不再需要"]));
    assert.equal(cancelled.status, "ready");
    assert.equal(cancelled.code, "DRAFT_CANCELLED");
    assert.equal(cancelled.data.status, "cancelled");
    assert.equal(cancelled.data.version, created.data.version + 1);
    assertLocalEffects(cancelled);

    const replay = parseResult(run(home, ["cancel", draftId, "--actor", "local_user"]));
    assert.equal(replay.code, "DRAFT_CANCELLED");
    assert.equal(replay.data.version, cancelled.data.version);

    const events = parseResult(run(home, ["events", draftId]));
    assert.deepEqual(events.data.events.map((event) => event.event_type), ["cancelled", "created"]);
    assert.equal(events.data.events[0].payload.reason, "不再需要");

    const missingActor = parseResult(run(home, ["cancel", draftId]));
    assert.equal(missingActor.status, "failed");
    assert.equal(missingActor.code, "DRAFT_ARGUMENT_INVALID");
    assert.equal(missingActor.side_effects.local_read, false);
    assert.equal(missingActor.side_effects.local_write, false);
  } finally {
    cleanup(home);
  }
});

test("draft preview returns a persisted UI approval request without sending credentials", () => {
  const home = createHome();
  const input = writeRequest(home, request(newPublicId("req"), "Preview only"));
  try {
    const created = parseResult(run(home, ["create", "--input", input]));
    const previewResult = run(home, ["preview", created.data.draft_id, "--actor", "external_agent"], {
      env: { ZYMAIL_POLICY_TEST: "1" },
    });
    assert.equal(previewResult.status, 0, previewResult.stderr);
    const preview = parseResult(previewResult);
    assert.equal(preview.command, "draft");
    assert.equal(preview.status, "needs_user_action");
    assert.equal(preview.code, "DRAFT_APPROVAL_REQUIRED");
    assert.equal(preview.retryable, false);
    assert.equal(preview.side_effects.local_read, true);
    assert.equal(preview.side_effects.local_write, true);
    assertNoRemoteEffects(preview);
    assert.match(preview.data.approval_request_id, /^req_/);
    assert.equal(preview.data.purpose, "cli_send");
    assert.equal(preview.data.status, "pending");
    assert.equal(preview.data.approval_handle, undefined);
    assert.equal(Object.hasOwn(preview.data, "approval_token"), false);
    assert.equal(preview.next_action.code, "AWAIT_HUMAN_APPROVAL");
    assert.equal(preview.data.draft_id, created.data.draft_id);
    assert.equal(preview.data.revision_id, created.data.revision_id);
    assert.equal(preview.data.preview.subject, "Preview only");
    assert.match(preview.data.review_path, /^\/\?mail_draft_id=/);
    assert.match(preview.data.review_url, /^http:\/\/127\.0\.0\.1:\d+\/\?mail_draft_id=/);

    const handle = "zah_v1_";
    const shown = parseResult(run(home, ["show", created.data.draft_id]));
    const events = parseResult(run(home, ["events", created.data.draft_id]));
    assert.equal(JSON.stringify(shown).includes(handle), false);
    assert.equal(JSON.stringify(events).includes(handle), false);
    assert.equal(/zat_v1_/.test(previewResult.stdout), false);
  } finally {
    cleanup(home);
  }
});

test("draft preview uses SQLite approval storage instead of the legacy token store", () => {
  const home = createHome();
  const input = writeRequest(home, request(newPublicId("req"), "Locked preview"));
  try {
    const created = parseResult(run(home, ["create", "--input", input]));
    writeFileSync(join(home, "data", "approval-tokens.json.lock"), "locked", "utf8");
    const result = run(home, ["preview", created.data.draft_id, "--actor", "external_agent"], {
      env: { ZYMAIL_POLICY_TEST: "1" },
    });
    assert.equal(result.status, 0, result.stderr);
    const payload = parseResult(result);
    assert.equal(payload.status, "needs_user_action");
    assert.equal(payload.data.status, "pending");
    assert.equal(payload.retryable, false);
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, true);
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(home);
  }
});

test("draft preview replay reports approval, expiry and cancellation without another prompt", (t) => {
  const home = createHome();
  let db;
  const previous = process.env.ZYMAIL_POLICY_TEST;
  t.after(() => {
    db?.close();
    if (previous === undefined) delete process.env.ZYMAIL_POLICY_TEST;
    else process.env.ZYMAIL_POLICY_TEST = previous;
    cleanup(home);
  });
  const input = writeRequest(home, request(newPublicId("req")));
  const options = { env: { ZYMAIL_POLICY_TEST: "1" } };
  const draftId = parseResult(run(home, ["create", "--input", input], options)).data.draft_id;
  const actor = "external_agent";
  const preview = (requestId) => parseResult(run(home, ["preview", draftId, "--actor", actor, "--request-id", requestId], options));
  const requestId = newPublicId("req");
  const pending = preview(requestId).data;
  db = createDatabase(join(home, "data", "mail.db"));
  process.env.ZYMAIL_POLICY_TEST = "1";
  const createGrants = (clock) => createMailApprovalGrantsService({
    db, clock, approvalService: createMailDraftApprovalService({ db, clock }),
  });
  createGrants().approveFromLocalUi({
    request_id: requestId, draft_id: draftId, expected_revision_id: pending.revision_id,
    expected_content_hash: pending.content_hash, approved_by: "local_user",
  });
  const approved = preview(requestId);
  assert.equal(approved.code, "DRAFT_APPROVAL_GRANTED");
  assert.equal(approved.next_action.code, "CONTINUE_AFTER_USER_CONFIRMATION");
  assert.equal(approved.data.expires_at, pending.expires_at);
  assertLocalEffects(approved, { write: false });

  const expiredId = newPublicId("req");
  createGrants(() => new Date(Date.now() - 60_000)).previewForApprovalRequest({
    draft_id: draftId, actor, request_id: expiredId, ttl_ms: 1_000,
  });
  const expired = preview(expiredId);
  assert.equal(expired.code, "DRAFT_APPROVAL_INACTIVE");
  assert.equal(expired.data.expired, true);
  assertLocalEffects(expired, { write: false });

  const cancelledId = newPublicId("req");
  assert.equal(preview(cancelledId).data.actionable, true);
  parseResult(run(home, ["cancel", draftId, "--actor", actor], options));
  const cancelled = preview(cancelledId);
  assert.equal(cancelled.code, "DRAFT_APPROVAL_INACTIVE");
  assert.equal(cancelled.data.actionable, false);
  assertLocalEffects(cancelled, { write: false });
});

test("plain CLI draft captures the device signature in the revision and approval preview", () => {
  const home = createHome();
  const env = { XDG_DATA_HOME: join(home, "xdg"), LOCALAPPDATA: join(home, "local"), ZYMAIL_POLICY_TEST: "1" };
  const signaturePath = resolveEmailSignaturePath({ home, zymailHome: home, env });
  try {
    assert.ok(signaturePath.startsWith(home));
    mkdirSync(dirname(signaturePath), { recursive: true });
    writeFileSync(signaturePath, "<p>Device signature before approval</p>");
    const input = writeRequest(home, request(newPublicId("req")));
    const created = parseResult(run(home, ["create", "--input", input], { env }));
    assert.equal(created.code, "DRAFT_CREATED");
    const html = created.data.current_revision.html_body;
    assert.match(html, /data-mail-block="signature" style="margin-top: 24px"/);
    assert.equal(html.split("Device signature before approval").length - 1, 1);

    writeFileSync(signaturePath, "<p>Changed device signature</p>");
    const replay = parseResult(run(home, ["create", "--input", input], { env }));
    assert.equal(replay.data.draft_id, created.data.draft_id);
    const preview = parseResult(run(home, ["preview", created.data.draft_id, "--actor", "external_agent"], { env }));
    assert.equal(preview.code, "DRAFT_APPROVAL_REQUIRED");
    assert.equal(preview.data.preview.html, html);
    assertNoRemoteEffects(preview);

    const withoutSignature = '<p>One-off message.</p><div data-mail-block="signature"></div>';
    const unsigned = writeRequest(home, request(newPublicId("req"), "No signature", withoutSignature), "unsigned.json");
    const unsignedDraft = parseResult(run(home, ["create", "--input", unsigned], { env }));
    assert.equal(unsignedDraft.data.current_revision.html_body,
      '<p>One-off message.</p><div data-mail-block="signature" style="margin-top: 24px"><p>Changed device signature</p></div>');

    writeFileSync(signaturePath, "");
    const previous = '<p>One-off message.</p><div data-mail-block="signature"><p>Old signature</p></div>';
    const cleared = writeRequest(home, request(newPublicId("req"), "Empty signature file", previous), "cleared.json");
    const clearedDraft = parseResult(run(home, ["create", "--input", cleared], { env }));
    assert.equal(clearedDraft.data.current_revision.html_body, withoutSignature);
  } finally {
    cleanup(home);
  }
});

test("draft prepare-template renders Markdown and previews in one idempotent call", () => {
  const home = createHome();
  const source = join(home, "body.md");
  writeFileSync(join(home, "config.toml"), [
    "[user]",
    'name = "模板用户"',
    'email = "template.sender@example.test"',
    "",
  ].join("\n"), "utf8");
  writeFileSync(source, [
    "# 事项确认",
    "",
    "您好：",
    "",
    "项目已按计划完成。",
    "",
    "谢谢。",
  ].join("\n"), "utf8");
  const args = [
    "prepare-template", "bank-office", "--input", source,
    "--to", "示例收件人 <Recipient@example.test>", "--subject", "模板一次准备",
    "--preview",
  ];
  try {
    const firstResult = run(home, args, { env: { ZYMAIL_POLICY_TEST: "1" } });
    const first = parseResult(firstResult);
    assert.equal(firstResult.status, 0, firstResult.stderr);
    assert.equal(first.status, "needs_user_action");
    assert.equal(first.code, "DRAFT_APPROVAL_REQUIRED");
    assert.match(first.data.draft_id, /^dr_/);
    assert.equal(first.data.preparation.template.id, "bank-office");
    assert.equal(first.data.preparation.template.format, "markdown");
    assert.equal(first.data.requested_actor, "template.sender@example.test");
    assert.match(first.data.preview.html, /data-mail-block="body"/);
    assert.match(first.data.preview.html, /项目已按计划完成/);
    assert.deepEqual(first.data.preview.to, ["recipient@example.test"]);
    assert.match(first.data.review_url, /^http:\/\/127\.0\.0\.1:\d+\/\?mail_draft_id=/);
    assert.equal(JSON.stringify(first).includes("approval_token"), false);

    const replayResult = run(home, args, { env: { ZYMAIL_POLICY_TEST: "1" } });
    const replay = parseResult(replayResult);
    assert.equal(replayResult.status, 0, replayResult.stderr);
    assert.equal(replay.data.draft_id, first.data.draft_id);
    assert.equal(replay.data.approval_request_id, first.data.approval_request_id);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.preview.subject, first.data.preview.subject);
    assert.equal(replay.data.preview.html, first.data.preview.html);
    const list = parseResult(run(home, ["list"]));
    assert.equal(list.data.drafts.length, 1);
  } finally {
    cleanup(home);
  }
});

test("draft prepare normalizes string recipient lists and binds changes to the request key", () => {
  const home = createHome();
  try {
    const original = {
      ...request(newPublicId("req")),
      to: "主收件人 <TO@example.test>",
      cc: "抄送一 <cc1@example.test>, cc2@example.test",
      bcc: "bcc@example.test",
    };
    const invoke = (value) => run(home, ["prepare", "--input", writeRequest(home, value)]);
    const prepared = invoke(original);
    const first = parseResult(prepared);
    assert.equal(prepared.status, 0, prepared.stdout);
    assert.equal(first.code, "DRAFT_PREPARED");
    const shown = parseResult(run(home, ["show", first.data.draft.draft_id]));
    assert.deepEqual(shown.data.current_revision.to, ["to@example.test"]);
    assert.deepEqual(shown.data.current_revision.cc, ["cc1@example.test", "cc2@example.test"]);
    assert.deepEqual(shown.data.current_revision.bcc, ["bcc@example.test"]);
    assertNoRemoteEffects(first);

    const equivalent = invoke({ ...original, cc: ["抄送一 <cc1@example.test>", "cc2@example.test"] });
    assert.equal(equivalent.status, 0, equivalent.stdout);
    assert.equal(parseResult(equivalent).data.draft.draft_id, first.data.draft.draft_id);
    for (const changed of [
      { cc: "different@example.test" },
      { bcc: "different@example.test" },
      { subject: original.subject + " " },
    ]) {
      const refused = invoke({ ...original, ...changed });
      assert.equal(refused.status, 1, refused.stdout);
      assert.equal(parseResult(refused).code, "IDEMPOTENCY_CONFLICT");
    }
    assert.equal(parseResult(run(home, ["list"])).data.drafts.length, 1);
  } finally {
    cleanup(home);
  }
});

test("draft prepare-template preserves managed and received attachment references alongside a caller-relative file", () => {
  const home = createHome();
  try {
    const data = join(home, "data");
    const cache = join(data, "attachments");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(home, "config.toml"), [
      "[user]",
      'name = "Template User"',
      'email = "template.sender@example.test"',
      "[attachments]",
      `import_roots = [${JSON.stringify(home)}]`,
      "",
    ].join("\n"));
    writeFileSync(join(home, "first.txt"), "initial registered attachment");
    writeFileSync(join(home, "local.txt"), "new local attachment");
    writeFileSync(join(home, "body.md"), "Please review the files.");
    writeFileSync(join(cache, "received.txt"), "existing received attachment");
    const db = createDatabase(join(data, "mail.db"));
    try {
      initSchema(db);
      db.prepare("INSERT INTO emails (id, message_id, subject, direction) VALUES (42, '<fixture@example.test>', 'Source', 'inbound')").run();
      db.prepare("INSERT INTO attachments (id, email_id, filename, parsed_path) VALUES (43, 42, 'received.txt', 'received.txt')").run();
    } finally {
      db.close();
    }

    const seed = run(home, ["prepare", "--input", writeRequest(home, {
      ...request(newPublicId("req")),
      attachments: [join(home, "first.txt")],
    })]);
    assert.equal(seed.status, 0, seed.stdout);
    const resourceId = parseResult(seed).data.attachments[0].reference;
    assert.match(resourceId, /^rs_/);

    const result = run(home, [
      "prepare-template", "bank-office", "--input", "body.md",
      "--to", "recipient@example.test", "--subject", "Attachments",
      "--attach", `${resourceId}, email_attachment:43, local.txt`,
      "--preview",
    ], { cwd: home, env: { ZYMAIL_POLICY_TEST: "1" } });
    assert.equal(result.status, 0, result.stdout);
    const payload = parseResult(result);
    assert.equal(payload.code, "DRAFT_APPROVAL_REQUIRED");
    assert.deepEqual(payload.data.preparation.attachments.slice(0, 2), [
      { reference: resourceId, source: "already_registered" },
      { reference: "email_attachment:43", source: "already_registered" },
    ]);
    assert.deepEqual(payload.data.preview.attachments.map(({ filename }) => filename), [
      "first.txt", "received.txt", "local.txt",
    ]);
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(home);
  }
});

test("draft prepare-template can stop after draft creation and rejects a symlinked source", { skip: process.platform === "win32" }, () => {
  const home = createHome();
  const source = join(home, "body.md");
  const symlink = join(home, "body-link.md");
  writeFileSync(join(home, "config.toml"), [
    "[user]",
    'name = "模板用户"',
    'email = "template.sender@example.test"',
    "",
  ].join("\n"), "utf8");
  writeFileSync(source, "# 草稿\n\n您好：\n\n先保存草稿。\n\n谢谢。\n", "utf8");
  symlinkSync(source, symlink);
  try {
    const result = run(home, [
      "prepare-template", "bank-office", "--input", source,
      "--to", "recipient@example.test", "--subject", "仅准备草稿",
    ]);
    const payload = parseResult(result);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.status, "ready");
    assert.equal(payload.code, "DRAFT_TEMPLATE_PREPARED");
    assert.equal(payload.data.template.id, "bank-office");
    assert.equal(payload.data.status, "prepared");
    assert.equal(payload.data.draft.status, "draft");
    assert.equal(payload.data.approval_request_id, undefined);
    assert.equal(payload.next_action.code, "PREVIEW_DRAFT");
    assert.match(payload.next_action.command, /zy-mail draft preview dr_/);

    const refused = parseResult(run(home, [
      "prepare-template", "bank-office", "--input", symlink,
      "--to", "recipient@example.test", "--subject", "符号链接",
    ]));
    assert.equal(refused.status, "failed");
    assert.equal(refused.code, "DRAFT_TEMPLATE_SOURCE_SYMLINK");
    assert.equal(refused.side_effects.local_write, false);
  } finally {
    cleanup(home);
  }
});

test("draft prepare-template bounds stdin and accepts a UTF-8 BOM", () => {
  const home = createHome();
  writeFileSync(join(home, "config.toml"), [
    "[user]",
    'name = "模板用户"',
    'email = "template.sender@example.test"',
    "",
  ].join("\n"), "utf8");
  const args = [
    "prepare-template", "bank-office", "--input", "-", "--format", "markdown",
    "--to", "recipient@example.test", "--subject", "标准输入模板",
  ];
  try {
    const accepted = run(home, args, {
      input: Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("# 体检测试\n\n正文内容。", "utf8"),
      ]),
    });
    const acceptedPayload = parseResult(accepted);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(acceptedPayload.code, "DRAFT_TEMPLATE_PREPARED");
    assert.match(acceptedPayload.data.draft.current_revision.html_body, /<h1[^>]*>体检测试<\/h1>/);

    const oversized = run(home, args, { input: Buffer.alloc(512 * 1024 + 1, 0x61) });
    const oversizedPayload = parseResult(oversized);
    assert.equal(oversized.status, 1);
    assert.equal(oversizedPayload.code, "DRAFT_TEMPLATE_SOURCE_TOO_LARGE");
    assert.equal(oversizedPayload.side_effects.local_write, false);
  } finally {
    cleanup(home);
  }
});

test("draft preview and send reject missing or unknown arguments before opening the local database", () => {
  const home = createHome();
  const draftId = "dr_abcdefghijklmnopqrstuvwxyz";
  try {
    const invalidInvocations = [
      ["preview", draftId],
      ["preview", draftId, "--actor", "external_agent", "--unknown"],
      ["send", draftId, "--actor", "external_agent"],
      ["send", draftId, "--actor", "external_agent", "--approval-token", "zat_v1_invalid", "--unknown"],
      ["send", draftId, "--actor", "external_agent", "--approval-request", "bad", "--request-id", "req_delivery_test"],
      ["send", draftId, "--actor", "external_agent", "--approval-request", "req_approval_test", "--request-id", "req_delivery_test", "--request-id", "req_duplicate_test"],
    ];
    for (const invocation of invalidInvocations) {
      const result = run(home, invocation);
      const payload = parseResult(result);
      assert.equal(result.status, 1, invocation.join(" "));
      assert.equal(payload.status, "failed");
      assert.equal(payload.side_effects.local_read, false, invocation.join(" "));
      assert.equal(payload.side_effects.local_write, false, invocation.join(" "));
      assertNoRemoteEffects(payload);
      assert.doesNotMatch(result.stdout + result.stderr, /ApiSession|Coremail|approval_token/i);
    }
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    cleanup(home);
  }
});

test("draft argument failures carry a static repair hint without leaking internal text", () => {
  const home = createHome();
  try {
    const expectations = [
      { invocation: ["show"], retryWith: "zy-mail draft show <dr_id>" },
      { invocation: ["revision"], retryWith: "zy-mail draft revision <dv_id>" },
      { invocation: ["events"], retryWith: "zy-mail draft events <dr_id>" },
    ];
    for (const { invocation, retryWith } of expectations) {
      const result = run(home, invocation);
      const payload = parseResult(result);
      assert.equal(result.status, 1, invocation.join(" "));
      assert.equal(payload.status, "failed");
      assert.equal(payload.code, "DRAFT_ARGUMENT_INVALID", invocation.join(" "));
      assert.equal(payload.message, "draft command arguments are invalid", invocation.join(" "));
      assert.deepEqual(
        payload.next_action,
        { code: "MISSING_ARGUMENT", retry_with: retryWith },
        invocation.join(" "),
      );
      assert.equal(payload.side_effects.local_read, false, invocation.join(" "));
      assert.equal(payload.side_effects.local_write, false, invocation.join(" "));
      assertNoRemoteEffects(payload);
      assert.doesNotMatch(result.stdout + result.stderr, /ApiSession|Coremail|approval_token/i);
    }
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    cleanup(home);
  }
});

test("invalid draft subcommand points at the draft list", () => {
  const home = createHome();
  try {
    const result = run(home, ["bogus"]);
    const payload = parseResult(result);
    assert.equal(result.status, 1);
    assert.equal(payload.code, "DRAFT_COMMAND_INVALID");
    assert.deepEqual(payload.next_action, {
      code: "CHOOSE_DRAFT_SUBCOMMAND",
      retry_with: "zy-mail draft list",
    });
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(home);
  }
});

test("a thread-breaking subject is reported to the caller instead of being sanitized away", () => {
  const home = createHome();
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(join(home, "data", "mail.db"));
    try {
      initSchema(db);
      prepareUpsertEmail(db)(buildEmailRecord({
        mid: "target-api-mid",
        messageId: "<target@example.test>",
        subject: "关于开展季度专题学习的通知",
        from: "Other <other@example.test>",
        fromAddr: "other@example.test",
        fromName: "Other",
        to: ["Me <me@example.test>"],
        cc: [],
        date: "2026-09-07T15:31:56+08:00",
        htmlBody: "<p>Original</p>",
        textBody: "Original",
        threadId: "<target@example.test>",
        threadSource: "provisional",
        flags: { read: true },
        attachments: [],
      }, { message_id: "<target@example.test>", source: "webui", direction: "inbound", batchId: "target" }));
    } finally {
      db.close();
    }

    const request = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      subject: "【催办】转发：关于开展季度专题学习的通知",
      html_body: "<p>Please review.</p>",
      mode: "threaded-forward",
      reply_to_api_mid: "target-api-mid",
    }, "thread-breaking.json");

    const result = run(home, ["create", "--input", request]);
    const payload = parseResult(result);

    assert.equal(result.status, 1);
    // The sanitizer must pass this code through: a caller that only sees
    // DRAFT_COMMAND_FAILED cannot tell what to change (ISS-048 C17).
    assert.equal(payload.code, "SUBJECT_BREAKS_THREAD");
    assert.match(payload.message, /keep the original thread subject/);
    assert.deepEqual(payload.next_action, {
      code: "KEEP_ORIGINAL_SUBJECT",
      retry_with: "zy-mail query show <mail_id> --agent-json",
    });
    assert.equal(payload.retryable, false);
    // `create` declares local_write for the invocation, not for the outcome.
    assertLocalEffects(payload, { write: true });
  } finally {
    cleanup(home);
  }
});

test("a local attachment refused by prepare names the cause and the fix", () => {
  const home = createHome();
  try {
    parseResult(run(home, ["list"]));
    const pdf = join(home, "plan.pdf");
    writeFileSync(pdf, "%PDF-1.4 fixture", "utf8");
    const requestPath = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "external_agent",
      to: ["recipient@example.test"],
      subject: "Review plan",
      html_body: "<p>Please review.</p>",
      mode: "new",
      attachments: [pdf],
    }, "prepare-request.json");

    const result = run(home, ["prepare", "--input", requestPath]);
    const payload = parseResult(result);

    // The measured failure mode: this home authorizes no import root, and every
    // one of those refusals used to collapse into DRAFT_COMMAND_FAILED. A caller
    // that sees only that has nothing to act on, and an agent that has nothing
    // to act on guesses — the batch this came from spent 24 calls on one
    // attachment, copying the file, writing random bytes and rewriting config.
    // The refusal must therefore survive the sanitizer with its cause intact.
    assert.equal(payload.code, "IMPORT_SCOPE_REQUIRED");
    assert.match(payload.message, /import_roots/);
    assert.deepEqual(payload.next_action, {
      code: "CONFIGURE_IMPORT_ROOTS",
      retry_with: "zy-mail configure --help",
    });
    assert.equal(payload.retryable, false);
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(home);
  }
});

test("identical bytes under a new filename are refused with a repair, not a generic failure", () => {
  const home = createHome();
  try {
    parseResult(run(home, ["list"]));
    // `draft prepare` refuses local files until an import root is authorized,
    // so the scope has to be granted before the dedup path is reachable.
    writeFileSync(join(home, "config.toml"), `[attachments]\nimport_roots = ["${home}"]\n`, "utf8");
    const first = join(home, "plan.pdf");
    const second = join(home, "plan-copy.pdf");
    writeFileSync(first, "%PDF-1.4 fixture", "utf8");
    writeFileSync(second, "%PDF-1.4 fixture", "utf8");

    const body = (name) => ({
      request_id: newPublicId("req"),
      actor: "external_agent",
      to: ["recipient@example.test"],
      subject: "Review plan",
      html_body: "<p>Please review.</p>",
      mode: "new",
      attachments: [name],
    });
    const okFirst = parseResult(run(home, ["prepare", "--input", writeRequest(home, body(first), "one.json")]));
    assert.equal(okFirst.status, "ready");

    // Content addressing means one resource per hash, so the same bytes under a
    // second name is a refusal rather than a silent merge. Like the missing
    // import root, this used to arrive as DRAFT_COMMAND_FAILED — and unlike it,
    // no amount of retrying discovers the cause: the path, the bytes and the
    // request are all unchanged, only the filename differs.
    const conflict = parseResult(run(home, ["prepare", "--input", writeRequest(home, body(second), "two.json")]));
    assert.equal(conflict.code, "ATTACHMENT_NAME_CONFLICT");
    assert.match(conflict.message, /different filename/);
    assert.equal(conflict.next_action.code, "REUSE_EXISTING_ATTACHMENT");
    assertNoRemoteEffects(conflict);
  } finally {
    cleanup(home);
  }
});

test("the published draft contract makes subject optional for a reply", () => {
  const create = schemaForSubcommand("draft", "create");
  assert.equal(create.input_schema.required.includes("subject"), false, "a reply inherits the subject instead of retyping it");
  assert.match(create.input_schema.properties.subject.description, /可省略/);
  assert.ok(create.examples.some(({ input }) => input.mode === "reply" && input.subject === undefined));

  const send = schemaForSubcommand("send", "create");
  assert.equal(send.input_schema.required.includes("subject"), false);
  assert.match(send.input_schema.properties.subject.description, /可省略/);
});

test("draft create inherits the thread subject when a reply omits it", () => {
  const home = createHome();
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(join(home, "data", "mail.db"));
    try {
      initSchema(db);
      prepareUpsertEmail(db)(buildEmailRecord({
        mid: "target-api-mid",
        messageId: "<target@example.test>",
        subject: "关于开展季度专题学习的通知",
        from: "Other <other@example.test>",
        fromAddr: "other@example.test",
        fromName: "Other",
        to: ["Me <me@example.test>"],
        cc: [],
        date: "2026-09-07T15:31:56+08:00",
        htmlBody: "<p>Original</p>",
        textBody: "Original",
        threadId: "<target@example.test>",
        threadSource: "provisional",
        flags: { read: true },
        attachments: [],
      }, { message_id: "<target@example.test>", source: "webui", direction: "inbound", batchId: "target" }));
    } finally {
      db.close();
    }

    const inherited = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      html_body: "<p>Please review.</p>",
      mode: "reply",
      reply_to_api_mid: "target-api-mid",
    }, "no-subject.json");
    const created = parseResult(run(home, ["create", "--input", inherited]));
    assert.equal(created.code, "DRAFT_CREATED");
    assert.equal(created.data.current_revision.subject, "Re: 关于开展季度专题学习的通知");

    // Previews of an inherited subject stay quiet: there is nothing to warn about.
    const preview = parseResult(run(home, ["preview", created.data.draft_id, "--actor", "local_user"]));
    assert.deepEqual(preview.warnings, []);

    // An unsynced target leaves nothing to inherit, and the refusal names the
    // read that supplies the subject instead of looking like a missing argument.
    const unsynced = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      html_body: "<p>Please review.</p>",
      mode: "reply",
      reply_to_api_mid: "not-synced-locally",
    }, "unsynced.json");
    const refused = run(home, ["create", "--input", unsynced]);
    const payload = parseResult(refused);
    assert.equal(refused.status, 1);
    assert.equal(payload.code, "REPLY_SUBJECT_REQUIRED");
    assert.deepEqual(payload.next_action, {
      code: "READ_TARGET_SUBJECT_FIRST",
      retry_with: "zy-mail query show <mail_id> --agent-json",
    });
    assert.equal(payload.retryable, false);
  } finally {
    cleanup(home);
  }
});

test("unknown top-level command reports the available command names", () => {
  const home = createHome();
  try {
    const result = spawnSync(process.execPath, [CLI, "nosuchcommand", "--agent-json"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
    });
    const payload = JSON.parse(result.stdout);
    assert.equal(result.status, 1);
    assert.equal(payload.code, "COMMAND_FAILED");
    assert.match(payload.message, /Unknown command: nosuchcommand/);
    for (const name of ["draft", "send", "mail", "query"]) {
      assert.ok(payload.data.available.includes(name), `${name} must be listed`);
    }
  } finally {
    cleanup(home);
  }
});

test("draft create with unknown fields reports specific field details and actionable repair", () => {
  const home = createHome();
  try {
    parseResult(run(home, ["list"]));
    const request = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      subject: "Test subject",
      html_body: "<p>Hello</p>",
      mode: "new",
      expected_revision_id: "dv_sbfjrjddt6g7zmh2lcaqhdsjti",
    }, "unknown-fields.json");

    const result = run(home, ["create", "--input", request]);
    const payload = parseResult(result);

    assert.equal(result.status, 1);
    assert.equal(payload.code, "DRAFT_INPUT_INVALID");
    assert.match(payload.message, /expected_revision_id/);
    assert.deepEqual(payload.data.details?.fields, ["expected_revision_id"]);
    assert.equal(payload.next_action?.code, "REMOVE_UNEXPECTED_FIELDS");
  } finally {
    cleanup(home);
  }
});

test("referencing a non-existent email attachment reports ATTACHMENT_NOT_FOUND with actionable hint", () => {
  const home = createHome();
  try {
    parseResult(run(home, ["list"]));
    const request = writeRequest(home, {
      request_id: newPublicId("req"),
      actor: "local_user",
      to: ["recipient@example.test"],
      subject: "Test subject",
      html_body: "<p>Hello</p>",
      mode: "new",
      attachments: ["email_attachment:9999999"],
    }, "missing-att.json");

    const result = run(home, ["create", "--input", request]);
    const payload = parseResult(result);

    assert.equal(result.status, 1);
    assert.equal(payload.code, "ATTACHMENT_NOT_FOUND");
    assert.equal(payload.next_action?.code, "CHECK_ATTACHMENT_ID");
    assert.equal(payload.retryable, false);
  } finally {
    cleanup(home);
  }
});

test("missing cached draft attachments point to a local read of the source metadata", () => {
  const home = createHome();
  try {
    mkdirSync(join(home, "data"), { recursive: true });
    const db = createDatabase(join(home, "data", "mail.db"));
    try {
      initSchema(db);
      db.prepare("INSERT INTO emails (id, message_id, subject, direction) VALUES (42, '<fixture@example.test>', 'Source', 'inbound')").run();
      db.prepare("INSERT INTO attachments (id, email_id, filename, parsed_path) VALUES (43, 42, 'fixture.pdf', 'missing/fixture.pdf')").run();
    } finally {
      db.close();
    }
    const input = writeRequest(home, { ...request(newPublicId("req")), attachments: ["email_attachment:43"] });
    const payload = parseResult(run(home, ["create", "--input", input]));
    assert.equal(payload.code, "ATTACHMENT_FILE_UNAVAILABLE");
    assert.equal(payload.next_action.code, "VERIFY_ATTACHMENT_DOWNLOADED");
    assert.equal(payload.next_action.retry_with, "zy-mail query show <source_mail_id> --include-attachments --agent-json");
    assertNoRemoteEffects(payload);
  } finally {
    cleanup(home);
  }
});



test("prepare-template pins the prepared revision before granting approval, including after a separate prepare", (t) => {
  const home = createHome();
  t.after(() => cleanup(home));
  const options = { env: { ZYMAIL_POLICY_TEST: "1" } };
  const source = join(home, "body.md");
  writeFileSync(source, "Pinned template body.");
  const args = [
    "prepare-template", "bank-office", "--input", source, "--to", "recipient@example.test",
    "--subject", "Original", "--actor", "Draft Reviewer", "--request-id", newPublicId("req"),
  ];
  const prepared = parseResult(run(home, args, options));
  assert.equal(prepared.code, "DRAFT_TEMPLATE_PREPARED");
  const draft = prepared.data.draft;
  assert.deepEqual(prepared.next_action.args, { draft_id: draft.draft_id, actor: "Draft Reviewer" });
  assert.match(prepared.next_action.command, /--actor "Draft Reviewer"/u);

  const revised = parseResult(run(home, ["revise", draft.draft_id, "--input", writeRequest(home, {
    ...request(newPublicId("req"), "Revised"), to: ["another@example.test"],
    expected_revision_id: draft.revision_id,
  })], options));
  assert.equal(revised.code, "DRAFT_REVISED");

  const replay = parseResult(run(home, [...args, "--preview"], options));
  assert.equal(replay.code, "APPROVAL_CONTENT_MISMATCH");
  assert.equal(replay.next_action.code, "READ_CURRENT_REVISION_FIRST");
  assertNoRemoteEffects(replay);
  const db = createDatabase(join(home, "data", "mail.db"));
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_approval_requests").get().n, 0);
  } finally {
    db.close();
  }
});

test("draft preparation replays archived local files and rejects new paths before import", (t) => {
  const home = createHome();
  t.after(() => cleanup(home));
  writeFileSync(join(home, "config.toml"), `[attachments]
import_roots = [${JSON.stringify(home)}]
`);
  const original = join(home, "original.txt");
  const other = join(home, "different.txt");
  writeFileSync(original, "first attachment");
  writeFileSync(other, "a different attachment");
  const value = { ...request(newPublicId("req")), attachments: [original] };
  const runPrepare = (content) => parseResult(run(home, ["prepare", "--input", writeRequest(home, content)]));
  const prepared = runPrepare(value);
  assert.equal(prepared.code, "DRAFT_PREPARED");
  const resourceId = prepared.data.attachments[0].reference;
  unlinkSync(original);

  const replayed = runPrepare(value);
  assert.equal(replayed.code, "DRAFT_PREPARED");
  assert.equal(replayed.data.draft.revision_id, prepared.data.draft.revision_id);
  assert.equal(replayed.data.attachments[0].reference, resourceId);
  assert.equal(replayed.data.replayed, true);
  assertLocalEffects(replayed, { write: false });

  const conflict = runPrepare({ ...value, attachments: [other] });
  assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(conflict.side_effects.local_write, false);
  const db = createDatabase(join(home, "data", "mail.db"));
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_drafts").get().n, 1);
  } finally {
    db.close();
  }
});

test("interrupted preparation reuses completed imports and still validates the remaining sources", (t) => {
  const home = createHome();
  t.after(() => cleanup(home));
  writeFileSync(join(home, "config.toml"), `[attachments]
import_roots = [${JSON.stringify(home)}]
`);
  const first = join(home, "first.txt");
  const second = join(home, "second.txt");
  const different = join(home, "different.txt");
  writeFileSync(first, "completed import");
  writeFileSync(different, "conflicting attach input");
  const value = { ...request(newPublicId("req")), attachments: [first, second] };
  const runPrepare = (content) => parseResult(run(home, ["prepare", "--input", writeRequest(home, content)]));
  assert.equal(runPrepare(value).code, "ATTACHMENT_IMPORT_FILE_NOT_FOUND");
  unlinkSync(first);

  assert.equal(runPrepare({ ...value, attachments: [first, different] }).code, "IDEMPOTENCY_CONFLICT");
  writeFileSync(second, "remaining file now available");
  const resumed = runPrepare(value);
  assert.equal(resumed.code, "DRAFT_PREPARED");
  assert.deepEqual(resumed.data.attachments.map((attachment) => attachment.replayed), [true, false]);
  const db = createDatabase(join(home, "data", "mail.db"));
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspace_resources").get().n, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_drafts").get().n, 1);
  } finally {
    db.close();
  }
});

test("preview continuation carries actors with shell syntax only as structured values", (t) => {
  const home = createHome();
  t.after(() => cleanup(home));
  const actor = "--Draft Reviewer $(do-not-execute)";
  const value = { ...request(newPublicId("req")), actor };
  const created = parseResult(run(home, ["create", "--input", writeRequest(home, value)]));
  assert.deepEqual(created.next_action.args, { draft_id: created.data.draft_id, actor });
  assert.equal(created.next_action.command, undefined);
  const preview = parseResult(run(home, ["preview", created.data.draft_id, `--actor=${actor}`], {
    env: { ZYMAIL_POLICY_TEST: "1" },
  }));
  assert.equal(preview.code, "DRAFT_APPROVAL_REQUIRED");
  assert.equal(preview.data.requested_actor, actor);
});
