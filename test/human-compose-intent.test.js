import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  buildForwardSubject,
  buildHumanComposeIntent,
  buildReplySubject,
  parseStoredRecipientList,
} from "../src/services/human-compose-intent.js";

function seedEmail(db, {
  direction = "inbound",
  apiMid = "2:target-api-mid",
  messageId = "<target@example.test>",
  subject = "Re: 原始主题",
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

function openDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  return db;
}

test("parses stored recipient arrays and safe fallback strings", () => {
  assert.deepEqual(parseStoredRecipientList('["Alice <alice@example.test>","bob@example.test"]'), [
    "Alice <alice@example.test>",
    "bob@example.test",
  ]);
  assert.deepEqual(parseStoredRecipientList("Alice <alice@example.test>, bob@example.test"), [
    "Alice <alice@example.test>",
    "bob@example.test",
  ]);
});

test("builds a sender-only reply and strips repeated subject prefixes", () => {
  const db = openDb();
  try {
    const sourceEmailId = seedEmail(db);
    const intent = buildHumanComposeIntent(db, {
      mode: "reply",
      replyScope: "sender",
      sourceEmailId,
      senderEmail: "zy@example.test",
    });

    assert.equal(intent.mode, "reply");
    assert.equal(intent.replyScope, "sender");
    assert.equal(intent.replyToApiMid, "2:target-api-mid");
    assert.equal(intent.replyTargetRfcMessageId, "<target@example.test>");
    assert.deepEqual(intent.initialContent.to, ["alice@example.test"]);
    assert.deepEqual(intent.initialContent.cc, []);
    assert.equal(intent.initialContent.subject, "Re: 原始主题");
  } finally {
    db.close();
  }
});

test("builds reply-all recipients without echoing the current sender or duplicating To", () => {
  const db = openDb();
  try {
    const sourceEmailId = seedEmail(db);
    const intent = buildHumanComposeIntent(db, {
      mode: "reply",
      replyScope: "all",
      sourceEmailId,
      senderEmail: "zy@example.test",
    });

    assert.deepEqual(intent.initialContent.to, ["alice@example.test"]);
    assert.deepEqual(intent.initialContent.cc, ["bob@example.test", "carol@example.test"]);
    assert.equal(intent.source.to.length, 2);
    assert.equal(intent.source.cc.length, 2);
  } finally {
    db.close();
  }
});

test("continues an outbound thread with the original To and Cc recipients", () => {
  const db = openDb();
  try {
    const sourceEmailId = seedEmail(db, {
      direction: "outbound",
      fromAddr: "zy@example.test",
      fromName: "Zy User",
      to: ["Alice <alice@example.test>", "Zy User <zy@example.test>"],
      cc: ["Bob <bob@example.test>"],
    });
    const intent = buildHumanComposeIntent(db, {
      mode: "reply",
      replyScope: "all",
      sourceEmailId,
      senderEmail: "zy@example.test",
    });

    assert.deepEqual(intent.initialContent.to, ["alice@example.test"]);
    assert.deepEqual(intent.initialContent.cc, ["bob@example.test"]);
  } finally {
    db.close();
  }
});

test("builds a forward intent with empty recipients and a safe source snapshot", () => {
  const db = openDb();
  try {
    const sourceEmailId = seedEmail(db, { subject: "转发：原始主题" });
    const intent = buildHumanComposeIntent(db, {
      mode: "forward",
      sourceEmailId,
      senderEmail: "zy@example.test",
    });

    assert.equal(intent.replyScope, "sender");
    assert.equal(intent.initialContent.subject, "Fwd: 原始主题");
    assert.deepEqual(intent.initialContent.to, []);
    assert.deepEqual(intent.initialContent.cc, []);
    assert.equal(intent.source.subject, "转发：原始主题");
    assert.equal(Object.hasOwn(intent, "htmlBody"), false);
  } finally {
    db.close();
  }
});

test("uses exactly one reply or forward prefix", () => {
  assert.equal(buildReplySubject("Re: 回复：Fw: 主题"), "Re: 主题");
  assert.equal(buildForwardSubject("Fwd: 转发：主题"), "Fwd: 主题");
});

test("rejects a targeted compose when the source or Coremail identity is unavailable", () => {
  const db = openDb();
  try {
    assert.throws(
      () => buildHumanComposeIntent(db, {
        mode: "reply",
        sourceEmailId: 99,
        senderEmail: "zy@example.test",
      }),
      (error) => error.code === "COMPOSE_REPLY_TARGET_UNAVAILABLE",
    );
    const sourceEmailId = seedEmail(db, { apiMid: "" });
    assert.throws(
      () => buildHumanComposeIntent(db, {
        mode: "forward",
        sourceEmailId,
        senderEmail: "zy@example.test",
      }),
      (error) => error.code === "COMPOSE_REPLY_TARGET_UNAVAILABLE",
    );
  } finally {
    db.close();
  }
});
