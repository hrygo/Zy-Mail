import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { importLocalAttachment } from "../src/services/local-attachment-resource.js";
import { createHumanComposeService } from "../src/services/human-compose-service.js";
import { prevalidateKnowledgeRequest } from "../src/services/knowledge-requests.js";
import {
  IDEMPOTENCY_KEY_PATTERN_SOURCE,
  isIdempotencyKey,
  isPublicId,
  newPublicId,
} from "../src/workspace/ids.js";

// Agent-invented request ids must work on *every* agent-facing path. The CLI
// schemas accept UUIDs, so a runtime path that still enforces the product-minted
// base32 shape makes the published contract a lie and costs the agent a retry.
const UUID_REQUEST_ID = "req_9f8e7d6c-5b4a-3210-ffee-ddccbbaa9988";

function createFixture() {
  const db = createDatabase(":memory:");
  initSchema(db);
  const dir = mkdtempSync(join(tmpdir(), "zymail-request-id-"));
  const file = join(dir, "note.txt");
  writeFileSync(file, "hello");
  return { db, dir, file };
}

async function rejectionCode(run) {
  try {
    await run();
    return null;
  } catch (error) {
    return error?.code ?? error?.name ?? "threw";
  }
}

function rejectionCodeSync(run) {
  try {
    run();
    return null;
  } catch (error) {
    return error?.code ?? error?.name ?? "threw";
  }
}

test("the two request_id contracts stay distinct", () => {
  assert.equal(isIdempotencyKey(newPublicId("req"), "req"), true);
  assert.equal(isPublicId(UUID_REQUEST_ID, "req"), false);
  assert.equal(isPublicId(newPublicId("dr"), "dr"), true);
});

test("attachment import accepts a caller-invented request id", async (t) => {
  const { db, file, dir } = createFixture();
  t.after(() => db.close());
  const imported = await importLocalAttachment({
    db,
    path: file,
    actor: "agent:compose",
    requestId: UUID_REQUEST_ID,
    importRoots: [dir],
  });
  assert.ok(imported.resource_id);
});

test("compose does not refuse a caller-invented request id", async (t) => {
  const { db } = createFixture();
  t.after(() => db.close());
  const compose = createHumanComposeService({ db });
  const code = await rejectionCode(() =>
    compose.compose({
      request_id: UUID_REQUEST_ID,
      actor: "agent:compose",
      prompt: "写一封说明信",
      html_body: "<p>正文</p>",
    }),
  );
  assert.notEqual(code, "COMPOSE_REQUEST_ID_INVALID");
});

test("knowledge write accepts a caller-invented request id but still refuses a bad one", () => {
  // The candidate-accept and projection-decide entry points that used to carry
  // this assertion are retired with epoch 2. The knowledge write path is the
  // one the published schema still describes, so the contract has to hold
  // there: a UUID-shaped key passes the shape check, `req_short` does not.
  const create = (request_id) => ({
    request_id,
    actor: "agent:compose",
    title: "说明",
    claim: "正文",
  });
  assert.doesNotThrow(() => prevalidateKnowledgeRequest("create", create(UUID_REQUEST_ID)));
  assert.equal(
    rejectionCodeSync(() => prevalidateKnowledgeRequest("create", create("req_short"))),
    "REQUEST_ID_INVALID",
  );
});

test("a malformed request id is refused as an input error that states the shape", async (t) => {
  const { db, file, dir } = createFixture();
  t.after(() => db.close());
  await assert.rejects(
    () => importLocalAttachment({ db, path: file, actor: "agent:compose", requestId: "req_short", importRoots: [dir] }),
    (error) => {
      assert.equal(error.code, "ATTACHMENT_IMPORT_INPUT_INVALID");
      assert.match(error.message, /8 to 128/);
      assert.ok(error.message.includes(IDEMPOTENCY_KEY_PATTERN_SOURCE));
      return true;
    },
  );
});
