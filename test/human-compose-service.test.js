import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createHumanComposeService } from "../src/services/human-compose-service.js";
import { newPublicId } from "../src/workspace/ids.js";

const BASE_TIME = Date.parse("2026-09-13T00:00:00.000Z");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zy-human-compose-service-"));
  const db = createDatabase(":memory:");
  initSchema(db);
  let tick = 0;
  const service = createHumanComposeService({
    db,
    storageRoot: join(root, "compose"),
    sender: { name: "Zy User", email: "zy@example.test" },
    clock: () => BASE_TIME + tick++,
  });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { db, service, root };
}

function request(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    to: ["Alice <ALICE@example.test>"],
    cc: [],
    bcc: [],
    subject: "项目进展",
    html_body: "<p onclick=\"bad()\">请查看<strong>最新进展</strong>。</p><script>bad()</script>",
    ...overrides,
  };
}

function seedSourceEmail(db, {
  direction = "inbound",
  apiMid = "2:source-api-mid",
  messageId = "<source@example.test>",
  subject = "原始主题",
  fromAddr = "alice@example.test",
  fromName = "Alice",
  to = ["Zy User <zy@example.test>", "Bob <bob@example.test>"],
  cc = ["Carol <carol@example.test>", "Zy User <zy@example.test>"],
} = {}) {
  const result = db.prepare(`
    INSERT INTO emails (
      message_id, subject, from_addr, from_name, to_addr, cc_addr, date,
      api_mid, to_list, cc_list, direction
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    messageId,
    subject,
    fromAddr,
    fromName,
    to.join(", "),
    cc.join(", "),
    "2026-09-13T09:00:00.000Z",
    apiMid,
    JSON.stringify(to),
    JSON.stringify(cc),
    direction,
  );
  return Number(result.lastInsertRowid);
}

test("creates and updates a human session without entering the Agent draft lane", async (t) => {
  const { db, service } = await fixture(t);
  const created = await service.createSession(request());

  assert.match(created.compose_id, /^hc_[a-z2-7]{26}$/);
  assert.equal(created.version, 1);
  assert.equal(created.status, "editing");
  assert.deepEqual(created.to, ["alice@example.test"]);
  assert.equal(created.from.email, "zy@example.test");
  assert.match(created.html_body, /<strong>最新进展<\/strong>/);
  assert.doesNotMatch(created.html_body, /script|onclick/i);
  assert.deepEqual(created.attachments, []);
  assert.equal(Object.hasOwn(created, "storage_path"), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 0);

  const updated = await service.updateSession(created.compose_id, {
    ...request({ request_id: newPublicId("req"), expected_version: created.version, subject: "项目进展（更新）" }),
  });
  assert.equal(updated.version, 2);
  assert.equal(updated.subject, "项目进展（更新）");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM human_compose_events WHERE compose_id = ?").get(created.compose_id).count, 2);

  await assert.rejects(
    () => service.updateSession(created.compose_id, {
      ...request({ request_id: newPublicId("req"), expected_version: created.version, subject: "过期写入" }),
    }),
    (error) => error.code === "COMPOSE_VERSION_CONFLICT" && error.status === 409,
  );
});

test("rejects cross-field duplicate recipients before save", async (t) => {
  const { service } = await fixture(t);

  await assert.rejects(
    () => service.createSession(request({ cc: ["alice@example.test"] })),
    (error) => error.code === "COMPOSE_RECIPIENT_DUPLICATE",
  );
});

test("creates a human reply session with a locked intent and server-seeded recipients", async (t) => {
  const { db, service } = await fixture(t);
  const sourceEmailId = seedSourceEmail(db);
  const session = await service.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    reply_scope: "all",
    source_email_id: sourceEmailId,
  });

  assert.equal(session.intent.mode, "reply");
  assert.equal(session.intent.reply_scope, "all");
  assert.deepEqual(session.to, ["alice@example.test"]);
  assert.deepEqual(session.cc, ["bob@example.test", "carol@example.test"]);
  assert.equal(session.subject, "Re: 原始主题");
  assert.equal(session.intent.source.from.email, "alice@example.test");
  assert.equal(Object.hasOwn(session.intent.source, "api_mid"), false);
  assert.equal(Object.hasOwn(session, "reply_to_api_mid"), false);
});

test("creates a human forward session without copying original recipients", async (t) => {
  const { db, service } = await fixture(t);
  const sourceEmailId = seedSourceEmail(db);
  const session = await service.createSession({
    request_id: newPublicId("req"),
    mode: "forward",
    source_email_id: sourceEmailId,
  });

  assert.equal(session.intent.mode, "forward");
  assert.deepEqual(session.to, []);
  assert.deepEqual(session.cc, []);
  assert.equal(session.subject, "Fwd: 原始主题");
  assert.equal(session.intent.source.to.length, 2);
});

test("does not allow a human session update to mutate its intent binding", async (t) => {
  const { db, service } = await fixture(t);
  const sourceEmailId = seedSourceEmail(db);
  const session = await service.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    source_email_id: sourceEmailId,
  });

  await assert.rejects(
    () => service.updateSession(session.compose_id, {
      request_id: newPublicId("req"),
      expected_version: session.version,
      mode: "forward",
      to: [],
      cc: [],
      bcc: [],
      subject: session.subject,
      html_body: "<p>body</p>",
    }),
    (error) => error.code === "COMPOSE_INPUT_INVALID",
  );
});

test("stages attachments behind opaque IDs and discard removes the local material", async (t) => {
  const { service } = await fixture(t);
  const created = await service.createSession(request());
  const bytes = Buffer.from("local attachment");
  const withAttachment = await service.addAttachment(created.compose_id, {
    request_id: newPublicId("req"),
    expected_version: created.version,
    filename: "计划.txt",
    media_type: "text/plain",
    bytes,
  });

  assert.equal(withAttachment.version, 2);
  assert.equal(withAttachment.attachments.length, 1);
  assert.match(withAttachment.attachments[0].attachment_id, /^ha_[a-z2-7]{26}$/);
  assert.equal(withAttachment.attachments[0].filename, "计划.txt");
  assert.equal(Object.hasOwn(withAttachment.attachments[0], "storage_key"), false);
  const sources = service.attachmentSources(created.compose_id);
  assert.equal(sources.length, 1);
  assert.deepEqual(readFileSync(sources[0].path), bytes);
  assert.equal(existsSync(sources[0].path), true);

  const discarded = await service.discardSession(created.compose_id, {
    request_id: newPublicId("req"),
    expected_version: withAttachment.version,
  });
  assert.equal(discarded.status, "discarded");
  assert.equal(existsSync(sources[0].path), false);
});

async function stagedAttachment(service, root) {
  const created = await service.createSession(request());
  const withAttachment = await service.addAttachment(created.compose_id, {
    request_id: newPublicId("req"),
    expected_version: created.version,
    filename: "report.txt",
    media_type: "text/plain",
    bytes: Buffer.from("staged material"),
  });
  const attachmentId = withAttachment.attachments[0].attachment_id;
  return {
    created,
    withAttachment,
    stagedPath: join(root, "compose", created.compose_id, attachmentId),
  };
}

function claim(service, session) {
  return service.claimSend(session.compose_id, {
    expected_version: session.version,
    request_id: newPublicId("req"),
    payload_hash: `sha256:${"a".repeat(64)}`,
  });
}

async function waitForStagedRelease(db, composeId) {
  const releases = db.prepare("SELECT COUNT(*) AS count FROM human_compose_events WHERE compose_id = ? AND event_type = 'attachments_released'");
  const deadline = performance.now() + 3_000;
  while (releases.get(composeId).count === 0 && performance.now() < deadline) await delay(20);
  assert.equal(releases.get(composeId).count, 1, "staged attachment cleanup must record one release");
}

test("releases staged attachment material once delivery is verified", async (t) => {
  const { db, service, root } = await fixture(t);
  const { created, withAttachment, stagedPath } = await stagedAttachment(service, root);
  assert.equal(existsSync(stagedPath), true);

  const send = claim(service, withAttachment);
  const finished = service.finishSend(created.compose_id, send.send_id, { status: "sent_verified", serverAccepted: true });
  assert.equal(finished.session.status, "sent_verified");
  await waitForStagedRelease(db, created.compose_id);

  assert.equal(existsSync(stagedPath), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM human_compose_attachments WHERE compose_id = ?").get(created.compose_id).count, 1);
});

test("keeps staged material while delivery is unverified and releases it after a verified re-check", async (t) => {
  const { db, service, root } = await fixture(t);
  const { created, withAttachment, stagedPath } = await stagedAttachment(service, root);

  const send = claim(service, withAttachment);
  const unverified = service.finishSend(created.compose_id, send.send_id, { status: "sent_unverified", serverAccepted: true });
  assert.equal(unverified.session.status, "sent_unverified");
  assert.equal(await service.releaseStagedMaterial(created.compose_id), false);
  assert.equal(existsSync(stagedPath), true);

  service.reconcileSend(created.compose_id, send.send_id, { status: "sent_verified", serverAccepted: true });
  await waitForStagedRelease(db, created.compose_id);
  assert.equal(existsSync(stagedPath), false);
});

test("startup sweep retries staged material of finished sessions", async (t) => {
  const { db, service, root } = await fixture(t);
  const { created, withAttachment, stagedPath } = await stagedAttachment(service, root);
  const send = claim(service, withAttachment);
  service.finishSend(created.compose_id, send.send_id, { status: "sent_verified", serverAccepted: true });
  await waitForStagedRelease(db, created.compose_id);

  // Simulate a release that never ran (process died right after the verified send was recorded).
  await mkdir(join(root, "compose", created.compose_id), { recursive: true });
  await writeFile(stagedPath, "left over");
  assert.equal(existsSync(stagedPath), true);

  assert.equal(await service.reconcileStagedMaterial(), 1);
  assert.equal(existsSync(stagedPath), false);
  assert.equal(await service.reconcileStagedMaterial(), 0);
});

test("prunes stale drafts according to 3-tier TTL (24h ephemeral, 3d trivial, 30d substantive)", async (t) => {
  const { db, service } = await fixture(t);
  const now = BASE_TIME;

  // 1. Empty new draft (no subject, no recipients, no body)
  const emptyNew = await service.createSession({
    request_id: newPublicId("req"),
    to: [],
    cc: [],
    bcc: [],
    subject: "",
    html_body: "",
  });

  // 2. Draft with subject and body
  const contentDraft = await service.createSession({
    request_id: newPublicId("req"),
    to: ["alice@example.test"],
    subject: "重要通知",
    html_body: "<p>请各部门注意项目节点。</p>",
  });

  // 3. Abandoned reply draft (auto-seeded subject and to, but empty body)
  const sourceId = seedSourceEmail(db, { subject: "原始方案评审", fromAddr: "leader@example.test" });
  const abandonedReply = await service.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    source_email_id: sourceId,
  });

  // 4. Trivial fragment draft (no subject, short text "好的")
  const trivialDraft = await service.createSession({
    request_id: newPublicId("req"),
    to: ["alice@example.test"],
    subject: "",
    html_body: "<p>好的</p>",
  });

  // 5. Active reply draft with user-written body
  const activeReply = await service.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    source_email_id: sourceId,
    html_body: "<p>方案已审阅，同意按此推进。</p>",
  });

  // Verify initial expires_at and draft_value in DTO
  const emptyDto = service.getSession(emptyNew.compose_id);
  const trivialDto = service.getSession(trivialDraft.compose_id);
  const contentDto = service.getSession(contentDraft.compose_id);
  const abandonedReplyDto = service.getSession(abandonedReply.compose_id);

  assert.equal(emptyDto.status, "editing");
  assert.equal(emptyDto.draft_value, "ephemeral");
  assert.equal(abandonedReplyDto.draft_value, "ephemeral");
  assert.equal(trivialDto.draft_value, "trivial");
  assert.equal(contentDto.draft_value, "substantive");

  // Ephemeral draft expires in 24 hours (1 day)
  const expectedEmptyExpires = new Date(new Date(emptyDto.updated_at).getTime() + 24 * 3600 * 1000).toISOString();
  assert.equal(emptyDto.expires_at, expectedEmptyExpires);

  // Trivial draft expires in 3 days
  const expectedTrivialExpires = new Date(new Date(trivialDto.updated_at).getTime() + 3 * 86400000).toISOString();
  assert.equal(trivialDto.expires_at, expectedTrivialExpires);

  // Substantive draft expires in 30 days
  const expectedContentExpires = new Date(new Date(contentDto.updated_at).getTime() + 30 * 86400000).toISOString();
  assert.equal(contentDto.expires_at, expectedContentExpires);

  // Time machine: advance 1.5 days (36 hours, past 24h ephemeral TTL, before 3 days trivial TTL)
  const time36h = now + 36 * 3600 * 1000;
  const prune36h = await service.pruneStaleSessions({ now: time36h });
  assert.equal(prune36h.prunedCount, 2, "both empty new and abandoned reply drafts should be pruned after 24h");
  assert.ok(prune36h.prunedIds.includes(emptyNew.compose_id));
  assert.ok(prune36h.prunedIds.includes(abandonedReply.compose_id));

  // Check their statuses transitioned to discarded
  assert.equal(service.getSession(emptyNew.compose_id).status, "discarded");
  assert.equal(service.getSession(abandonedReply.compose_id).status, "discarded");

  // Trivial and substantive drafts should remain active in editing status
  assert.equal(service.getSession(trivialDraft.compose_id).status, "editing");
  assert.equal(service.getSession(contentDraft.compose_id).status, "editing");
  assert.equal(service.getSession(activeReply.compose_id).status, "editing");

  // Time machine: advance 4 days (past 3 days trivial TTL, before 30 days substantive TTL)
  const day4 = now + 4 * 86400000;
  const pruneDay4 = await service.pruneStaleSessions({ now: day4 });
  assert.equal(pruneDay4.prunedCount, 1, "trivial fragment draft should be pruned after 3 days");
  assert.ok(pruneDay4.prunedIds.includes(trivialDraft.compose_id));
  assert.equal(service.getSession(trivialDraft.compose_id).status, "discarded");

  // Substantive drafts still remain active
  assert.equal(service.getSession(contentDraft.compose_id).status, "editing");
  assert.equal(service.getSession(activeReply.compose_id).status, "editing");

  // Time machine: advance 32 days (past 30 days substantive TTL)
  const day32 = now + 32 * 86400000;
  const prune32 = await service.pruneStaleSessions({ now: day32 });
  assert.equal(prune32.prunedCount, 2, "remaining substantive drafts exceeding 30 days TTL should be pruned");
  assert.ok(prune32.prunedIds.includes(contentDraft.compose_id));
  assert.ok(prune32.prunedIds.includes(activeReply.compose_id));

  assert.equal(service.getSession(contentDraft.compose_id).status, "discarded");
  assert.equal(service.getSession(activeReply.compose_id).status, "discarded");

  // Audit events check: 2 ephemeral, 1 trivial, 2 substantive = 5 discarded events
  const events = db.prepare("SELECT payload_json FROM human_compose_events WHERE event_type = 'discarded'").all();
  assert.equal(events.length, 5);
  const reasons = events.map(e => JSON.parse(e.payload_json).reason);
  assert.equal(reasons.filter(r => r === "ephemeral_ttl_expired").length, 2);
  assert.equal(reasons.filter(r => r === "trivial_ttl_expired").length, 1);
  assert.equal(reasons.filter(r => r === "substantive_ttl_expired").length, 2);
});

test("pruneStaleSessions releases staged attachment material and ignores sent sessions", async (t) => {
  const { db, service, root } = await fixture(t);
  const { created, withAttachment, stagedPath } = await stagedAttachment(service, root);
  assert.equal(existsSync(stagedPath), true);

  // 1. Manually update created draft to be 35 days old
  const oldDate = new Date(BASE_TIME - 35 * 86400000).toISOString();
  db.prepare("UPDATE human_compose_sessions SET updated_at = ? WHERE compose_id = ?").run(oldDate, created.compose_id);

  // 2. Also create a verified sent session from 60 days ago
  const sentId = newPublicId("hc");
  db.prepare(`
    INSERT INTO human_compose_sessions (
      compose_id, version, status, to_json, cc_json, bcc_json, subject, html_body,
      text_body, created_at, updated_at, sent_at, compose_mode
    ) VALUES (?, 1, 'sent_verified', '[]', '[]', '[]', '已发送测试', '正文', '正文', ?, ?, ?, 'new')
  `).run(sentId, oldDate, oldDate, oldDate);

  // Prune with current time
  const prune = await service.pruneStaleSessions({ now: BASE_TIME });
  assert.equal(prune.prunedCount, 1);
  assert.deepEqual(prune.prunedIds, [created.compose_id]);

  // Staged material must be deleted
  assert.equal(existsSync(stagedPath), false);

  // Sent verified session must remain untouched
  const sentRow = db.prepare("SELECT status FROM human_compose_sessions WHERE compose_id = ?").get(sentId);
  assert.equal(sentRow.status, "sent_verified");
});

test("classifyDraftValue strips numeric entities and zero-width spaces when evaluating ephemeral drafts", async (t) => {
  const { service } = await fixture(t);

  const ghostDraft = await service.createSession({
    request_id: newPublicId("req"),
    to: [],
    subject: "",
    html_body: "<p>&#160;&#xA0;&nbsp;&#8203;\u200B\uFEFF</p>",
  });

  const dto = service.getSession(ghostDraft.compose_id);
  assert.equal(dto.draft_value, "ephemeral", "draft containing only HTML entities and zero-width spaces must be classified as ephemeral");
});

test("automatically copies source attachments when replying or forwarding", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-compose-att-"));
  const db = createDatabase(":memory:");
  initSchema(db);
  const attRoot = join(root, "attachments");
  const service = createHumanComposeService({
    db,
    storageRoot: join(root, "compose"),
    attachmentRoot: attRoot,
    sender: { name: "Zy User", email: "zy@example.test" },
  });
  t.after(() => db.close());

  const sourceEmailId = seedSourceEmail(db);
  const emailDir = join(attRoot, `email-${sourceEmailId}`);
  await mkdir(emailDir, { recursive: true });
  await writeFile(join(emailDir, "attachment1.txt"), "Hello World Attachment 1");
  await writeFile(join(emailDir, "attachment2.png"), "FAKE_PNG_BYTES_2");

  db.prepare(`
    INSERT INTO attachments (email_id, filename, mime_type, size, parsed_path)
    VALUES (?, ?, ?, ?, ?)
  `).run(sourceEmailId, "attachment1.txt", "text/plain", 24, `email-${sourceEmailId}/attachment1.txt`);

  db.prepare(`
    INSERT INTO attachments (email_id, filename, mime_type, size, parsed_path)
    VALUES (?, ?, ?, ?, ?)
  `).run(sourceEmailId, "attachment2.png", "image/png", 16, `email-${sourceEmailId}/attachment2.png`);

  // 1. Test reply carries attachments by default
  const replySession = await service.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    source_email_id: sourceEmailId,
  });
  assert.equal(replySession.attachments.length, 2);
  assert.equal(replySession.attachments[0].filename, "attachment1.txt");
  assert.equal(replySession.attachments[0].size, 24);
  assert.equal(replySession.attachments[1].filename, "attachment2.png");
  assert.equal(replySession.attachments[1].size, 16);

  // 2. Test forward carries attachments by default
  const forwardSession = await service.createSession({
    request_id: newPublicId("req"),
    mode: "forward",
    source_email_id: sourceEmailId,
  });
  assert.equal(forwardSession.attachments.length, 2);
  assert.equal(forwardSession.attachments[0].filename, "attachment1.txt");
  assert.equal(forwardSession.attachments[1].filename, "attachment2.png");

  // 3. Test include_attachments: false leaves attachments empty
  const noAttSession = await service.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    source_email_id: sourceEmailId,
    include_attachments: false,
  });
  assert.equal(noAttSession.attachments.length, 0);
});
