/**
 * Is `prepare` actually safe to replay?
 *
 * The capability matrix has held C14 at `部分` for one stated reason: "导入与建草稿已合一为
 * 幂等键控的 `prepare`；仍缺重复导入与部分失败恢复的证据". The code says the mechanism
 * exists -- `derivedRequestId` makes each attachment's import id a pure function of the
 * parent request id and the path, and the import store replays on that id -- but reading
 * the mechanism is not the same as having watched it behave under the two failures it is
 * supposed to survive.
 *
 * The failures matter because `prepare` writes before it finishes. It imports attachments
 * one at a time and only then creates the draft, so an interruption can leave imported
 * resources with no draft behind them. That is the state the Skill actually tells the
 * agent to handle by repeating the same call: "同一个 request_id 重跑是幂等重放——中途被
 * 打断就重复同一个调用，不要重新导入、也不要另建草稿". If the replay re-imports, that
 * instruction produces duplicate resources every time an agent recovers from a timeout.
 *
 * Three claims are checked against the real service:
 *   1. A clean replay returns the same resource ids and the same draft, with no second
 *      row written.
 *   2. A failure part-way through leaves the already-imported resources in place, and the
 *      retry reuses them instead of importing them again -- this is the interrupted case.
 *   3. The same bytes under a different name are refused rather than silently merged,
 *      because the catalog is content addressed and overwriting the display name would
 *      rename the first import everywhere.
 *
 * Deliberately not testing: real Coremail, real sending, or any model. This is a local
 * service call.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const { createDatabase } = await import(`${ROOT}/src/db/driver.js`);
const { initSchema } = await import(`${ROOT}/src/db/index.js`);
const { prepareDraft } = await import(`${ROOT}/src/services/draft-preparation.js`);
const { importLocalAttachment } = await import(`${ROOT}/src/services/local-attachment-resource.js`);
const { createMailDraftService } = await import(`${ROOT}/src/services/mail-draft-service.js`);

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail === undefined ? "" : ` -- ${detail}`}`);
  }
}

function newDb() {
  const dir = mkdtempSync(join(tmpdir(), "zymail-attach-idem-"));
  const db = createDatabase(join(dir, "mail.db"));
  initSchema(db);
  return { db, dir };
}

function resourceRows(db) {
  return db.prepare("SELECT resource_id, display_name FROM workspace_resources ORDER BY resource_id").all();
}

function draftRows(db) {
  return db.prepare("SELECT draft_id, status FROM mail_drafts ORDER BY draft_id").all();
}

// The real draft service, not a stand-in. Draft-level dedup lives in its
// idempotency store keyed on request_id; a probe that asserted "one draft" using
// a hand-written stub would be asserting its own stub. What is under test is
// that `prepare` hands the service a stable request_id, and the service's
// replay is what turns the second call into the same draft.
function makeCreateDraft(db) {
  return createMailDraftService({ db }).createDraft;
}

// The shape `prepareDraft` expects: per entry, either `{ status: "ambiguous",
// contacts }` or a resolved contact. Returning the aggregate shape instead makes
// prepare refuse as `needs_recipient` before importing anything, which would make
// every attachment assertion below pass by comparing two empty arrays.
// The shape `resolveContactQuery` emits on the way out, which is the only
// resolver `prepareDraft` is ever given in production. It renames the inner
// `resolveContact` result: `status` becomes `resolution_status` and `contact`
// becomes `default_contact`.
//
// This double used to answer in the inner shape. `prepareDraft` read neither
// field, so every recipient looked unresolvable, preparation refused as
// `needs_recipient` before importing anything, and the replay assertions
// below passed by comparing two empty arrays -- three green lines that
// verified nothing, followed by a crash on the first draft access. The unit
// tests could not catch it because their doubles were written in the outer
// shape; this file was simply never updated when the product was fixed.
const resolveRecipient = ({ name }) => ({
  resolution_status: "bound",
  default_contact: { name, email: name },
});

console.log("C14: repeated import and partial-failure recovery");

// ── 1. a clean replay ───────────────────────────────────────────────────────
{
  const { db } = newDb();
  const files = mkdtempSync(join(tmpdir(), "zymail-attach-files-"));
  const a = join(files, "a.txt");
  const b = join(files, "b.txt");
  writeFileSync(a, "first attachment body");
  writeFileSync(b, "second attachment body");

  // The import root gate is real and defaults to closed, so the probe names the
  // directory it wrote to rather than relying on whatever the machine has
  // configured. This is the same declaration an operator makes.
  const importAttachment = (options) => importLocalAttachment({ ...options, db, importRoots: [files] });
  const createDraft = makeCreateDraft(db);
  const request = {
    request_id: "req_replay_case_one",
    actor: "agent@example.test",
    mode: "new",
    subject: "replay",
    to: ["someone@example.test"],
    html_body: "<p>replay case</p>",
    attachments: [a, b],
  };

  const first = await prepareDraft({ request, createDraft, importAttachment, resolveRecipient });
  const firstIds = first.attachments.map((item) => item.reference);
  const resourcesAfterFirst = resourceRows(db);

  // Every claim below compares the replay against this first attempt. Against
  // an empty baseline they all hold for free: two empty arrays are equal,
  // `every` over nothing is true, and two empty row counts match. So the
  // baseline is asserted first, and the replay claims are only made once there
  // is something to compare — a preparation that silently prepared nothing
  // must report one clear failure, not five green lines.
  const prepared = first.status === "prepared"
    && first.draft !== null
    && first.attachments.length === request.attachments.length;
  check("a clean preparation prepares a draft and imports every attachment", prepared,
    `status=${first.status} draft=${first.draft ? first.draft.draft_id : "null"} attachments=${first.attachments.length}`);

  if (!prepared) {
    db.close();
  } else {
    const second = await prepareDraft({ request, createDraft, importAttachment, resolveRecipient });
    const secondIds = second.attachments.map((item) => item.reference);

    check("replay returns the same attachment resource ids", JSON.stringify(firstIds) === JSON.stringify(secondIds),
      `${JSON.stringify(firstIds)} vs ${JSON.stringify(secondIds)}`);
    check("replay reports each import as replayed", second.attachments.every((item) => item.replayed === true),
      JSON.stringify(second.attachments.map((item) => item.replayed)));
    check("replay does not write a second resource row",
      resourceRows(db).length === resourcesAfterFirst.length,
      `${resourcesAfterFirst.length} then ${resourceRows(db).length}`);
    check("replay creates exactly one draft", draftRows(db).length === 1, `${draftRows(db).length} drafts`);
    check("replay reuses the same draft id", first.draft.draft_id === second.draft.draft_id,
      `${first.draft?.draft_id} vs ${second.draft?.draft_id}`);
  }
  db.close();
}

// ── 2. interrupted part-way, then retried ───────────────────────────────────
{
  const { db } = newDb();
  const files = mkdtempSync(join(tmpdir(), "zymail-attach-files-"));
  const good = join(files, "good.txt");
  const missing = join(files, "does-not-exist.txt");
  writeFileSync(good, "this one imports fine");

  const importAttachment = (options) => importLocalAttachment({ ...options, db, importRoots: [files] });
  const request = {
    request_id: "req_partial_failure_case",
    actor: "agent@example.test",
    mode: "new",
    subject: "partial",
    to: ["someone@example.test"],
    html_body: "<p>partial failure case</p>",
    attachments: [good, missing],
  };

  let failedWith = null;
  try {
    await prepareDraft({ request, createDraft: makeCreateDraft(db), importAttachment, resolveRecipient });
  } catch (error) {
    failedWith = error;
  }

  check("a missing second attachment fails the preparation", failedWith !== null);
  const importedBeforeFailure = resourceRows(db);
  check("the first attachment is already durable when the second fails",
    importedBeforeFailure.length === 1, `${importedBeforeFailure.length} resources`);
  check("no draft exists after the failure", draftRows(db).length === 0, `${draftRows(db).length} drafts`);

  // The retry the Skill tells the agent to make: same request_id, same paths.
  // `missing` is still missing, so this uses only the file that did import.
  const retryRequest = { ...request, attachments: [good] };
  const createDraft = makeCreateDraft(db);
  const retried = await prepareDraft({ request: retryRequest, createDraft, importAttachment, resolveRecipient });

  check("the retry reuses the resource from before the failure",
    retried.attachments[0]?.reference === importedBeforeFailure[0]?.resource_id,
    `${retried.attachments[0]?.reference} vs ${importedBeforeFailure[0]?.resource_id}`);
  check("the retry does not import it a second time", resourceRows(db).length === 1,
    `${resourceRows(db).length} resources`);
  check("the retry reports the import as replayed", retried.attachments[0]?.replayed === true);
  check("the retry creates the draft", draftRows(db).length === 1, `${draftRows(db).length} drafts`);
  db.close();
}

// ── 3. same bytes, different name ───────────────────────────────────────────
{
  const { db } = newDb();
  const files = mkdtempSync(join(tmpdir(), "zymail-attach-files-"));
  const first = join(files, "report.txt");
  const renamed = join(files, "report-copy.txt");
  writeFileSync(first, "identical bytes in both files");
  writeFileSync(renamed, "identical bytes in both files");

  const firstImport = await importLocalAttachment({
    db, importRoots: [files], path: first, requestId: "req_name_conflict_one", actor: "agent@example.test",
  });

  let conflict = null;
  try {
    await importLocalAttachment({
      db, importRoots: [files], path: renamed, requestId: "req_name_conflict_two", actor: "agent@example.test",
    });
  } catch (error) {
    conflict = error;
  }

  check("identical bytes under a new name are refused", conflict?.code === "ATTACHMENT_NAME_CONFLICT",
    `code ${conflict?.code}`);
  check("the refusal names the existing resource so the caller can find it",
    conflict?.details?.resource_id === firstImport.resource_id,
    `${conflict?.details?.resource_id} vs ${firstImport.resource_id}`);
  check("the refusal did not overwrite the first import's name",
    resourceRows(db)[0]?.display_name === "report.txt", resourceRows(db)[0]?.display_name);
  db.close();
}

console.log(`\n${passed}/${passed + failed} passing`);
if (failed > 0) process.exitCode = 1;
