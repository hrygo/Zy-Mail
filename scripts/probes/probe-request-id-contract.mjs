/**
 * Does the product accept the `request_id` its own schema publishes?
 *
 * `command-schemas.js` publishes `request_id` with
 * `IDEMPOTENCY_KEY_PATTERN` — `^req_[A-Za-z0-9_-]{8,128}$` — and describes it
 * as "UUID 等任意符合该形态的值都可用". The knowledge and topic request layers
 * then validate it with `isPublicId`, which demands 26 base32 characters.
 *
 * So an Agent that obeys the published contract and supplies a UUID is
 * rejected, on a write path, after it has already composed the request. Every
 * such call costs a round trip to relearn a fact the product told it.
 *
 * This is the same defect class as the approval-id break fixed in 6ebe6a7,
 * where the drafts and recall routes were corrected to `isIdempotencyKey` and
 * these three were missed. The probe pins the published form against the
 * accepted form so the two cannot drift apart again silently.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { prevalidateKnowledgeRequest } = await import(`${ROOT}/src/services/knowledge-requests.js`);
const { prevalidateTopicRequest } = await import(`${ROOT}/src/services/topic-requests.js`);
const { IDEMPOTENCY_KEY_PATTERN_SOURCE, isIdempotencyKey, isPublicId } = await import(`${ROOT}/src/workspace/ids.js`);
const { bundleKnowledgeSchema } = await import(`${ROOT}/src/knowledge/contracts.js`);

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

// A UUID, which the published description explicitly invites.
const uuidRequestId = "req_3f2504e0-4f89-41d3-9a0c-0305e82c3301";

// The published pattern, read from the schema the Agent actually sees. Epoch 2
// publishes one write tool whose commands are a `oneOf`; the create branch is
// the one that carries the request id an Agent composes.
const writeCommands = bundleKnowledgeSchema("write")?.properties?.commands?.items?.oneOf ?? [];
const published = writeCommands
  .find((branch) => branch?.properties?.action?.const === "create")
  ?.properties?.request_id?.pattern;
check("the schema publishes the idempotency-key form", published === IDEMPOTENCY_KEY_PATTERN_SOURCE,
  `published=${published}`);
check("the published pattern accepts a UUID", isIdempotencyKey(uuidRequestId, "req"), uuidRequestId);
check("the narrow public-id form rejects that same UUID", !isPublicId(uuidRequestId, "req"),
  "isPublicId is the wrong validator for a field published as an idempotency key");

const acceptsKnowledge = (id) => {
  try {
    prevalidateKnowledgeRequest("create", { request_id: id, actor: "agent:probe", title: "t", body_markdown: "b" });
    return null;
  } catch (error) {
    return error.code ?? error.message;
  }
};
const acceptsTopic = (id) => {
  try {
    prevalidateTopicRequest("create", { request_id: id, actor: "agent:probe", kind: "project", title: "t" });
    return null;
  } catch (error) {
    return error.code ?? error.message;
  }
};

check("knowledge create accepts the id its schema publishes", acceptsKnowledge(uuidRequestId) === null,
  `code=${acceptsKnowledge(uuidRequestId) ?? "accepted"}`);
check("topic create accepts the id its schema publishes", acceptsTopic(uuidRequestId) === null,
  `code=${acceptsTopic(uuidRequestId) ?? "accepted"}`);

// The narrow form must still be refused. Aligning the two layers must not turn
// into accepting everything: a value outside the published pattern is still
// invalid, and saying so is what keeps the contract a contract.
check("an id outside the published pattern is still refused",
  acceptsKnowledge("req_short") !== null && acceptsKnowledge("nope_3f2504e0-4f89-41d3-9a0c-0305e82c3301") !== null,
  "too short, and wrong prefix");

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  process.stdout.write(`${item.ok ? "ok  " : "FAIL"} ${item.name}${item.detail ? ` — ${item.detail}` : ""}\n`);
}
process.stdout.write(`\n${results.length - failed.length}/${results.length}\n`);
process.exitCode = failed.length === 0 ? 0 : 1;
