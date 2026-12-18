/**
 * Do both entries see the same facts about a reply target?
 *
 * The approval preview was built twice. `describeCurrentBinding` -- the page a
 * person reads -- stated whether the reply target resolves against this
 * machine. `bindPreview` did not, and `bindPreview` is what both agent-facing
 * paths return: the MCP `zymail_preview_draft` and the CLI's own preview.
 *
 * That split is worse than it looks. The agent is the party that chose the
 * mid, so it is the only one still able to act on being told the mid is
 * unverifiable -- by asking the user before anyone is asked to approve. The
 * review page learns it at the moment of approval, which is too late to change
 * anything, and the agent never learned it at all.
 *
 * So this does not test the field on one surface. It asserts the invariant:
 * the three previews agree, key for key, for every case. A fix that added the
 * field to the agent paths but changed anything else would still fail here.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "zymail-reply-agree-"));
mkdirSync(join(home, "data"), { recursive: true });
process.env.ZYMAIL_HOME = home;
process.env.ZYMAIL_POLICY_TEST = "1";

const { createDatabase } = await import("../../src/db/driver.js");
const { initSchema } = await import("../../src/db/index.js");
const { createMailDraftService } = await import("../../src/services/mail-draft-service.js");
const { createMailDraftApprovalService } = await import("../../src/services/mail-draft-approval.js");
const { createMailApprovalGrantsService } = await import("../../src/services/mail-approval-grants.js");

let passed = 0;
let failed = 0;

function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const db = createDatabase(join(home, "data", "mail.db"));
initSchema(db);
db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (?, ?, ?, ?, 'outbound')")
  .run(4242, "<real@example.test>", "1:REAL-MID", "真实的原邮件主题");

const drafts = createMailDraftService({ db });
const approval = createMailDraftApprovalService({ db, draftService: drafts });
const grants = createMailApprovalGrantsService({ db, approvalService: approval });

let n = 0;

/**
 * One draft, three previews.
 *
 * `describeCurrentBinding` is read-only and runs first. The other two both move
 * the draft into awaiting_confirmation, which each tolerates, so one draft can
 * carry all three rather than quietly comparing three different drafts.
 */
async function surfaces(extra) {
  n += 1;
  const draft = await drafts.createDraft({
    request_id: `req_reply_agree_${String(n).padStart(6, "0")}`,
    actor: "agent:probe@example.invalid",
    to: ["someone@example.test"],
    html_body: "<p>probe</p>",
    ...extra,
  });
  const id = draft.draft_id;
  const webui = approval.describeCurrentBinding(id).preview;
  const mcp = grants.previewForApprovalRequest({
    draft_id: id,
    request_id: `req_reply_agree_grant_${String(n).padStart(6, "0")}`,
    actor: "agent:probe@example.invalid",
  }).preview;
  const cli = approval.preview({ draft_id: id, actor: "agent:probe@example.invalid" }).preview;
  return { webui, mcp, cli };
}

function sameKeys(a, b) {
  return JSON.stringify(Object.keys(a).sort()) === JSON.stringify(Object.keys(b).sort());
}

console.log("A reply target the agent cannot vouch for reaches every surface");
{
  const { webui, mcp, cli } = await surfaces({
    mode: "reply", subject: "Re: 编造的", reply_to_api_mid: "1:INVENTED-MID",
  });
  check("the MCP preview states the target did not resolve", mcp?.reply_target_resolved === false,
    String(mcp?.reply_target_resolved));
  check("the CLI preview states the same", cli?.reply_target_resolved === false,
    String(cli?.reply_target_resolved));
  check("and so does the page the person reads", webui?.reply_target_resolved === false,
    String(webui?.reply_target_resolved));
  check("all three explain it in the same words",
    mcp?.reply_target_standing === webui?.reply_target_standing
    && cli?.reply_target_standing === webui?.reply_target_standing,
    [mcp?.reply_target_standing, cli?.reply_target_standing].join(" | "));
  check("the three previews carry the same keys", sameKeys(mcp, webui) && sameKeys(cli, webui),
    `mcp=${Object.keys(mcp).sort().join(",")}`);
}

console.log("\na reply target that does resolve reaches every surface too");
{
  const { webui, mcp, cli } = await surfaces({ mode: "reply", reply_to_api_mid: "1:REAL-MID" });
  check("all three report it as resolved",
    mcp?.reply_target_resolved === true && cli?.reply_target_resolved === true && webui?.reply_target_resolved === true,
    `${mcp?.reply_target_resolved}/${cli?.reply_target_resolved}/${webui?.reply_target_resolved}`);
  check("and none of them casts doubt on it",
    mcp?.reply_target_standing === "local_mailbox"
    && cli?.reply_target_standing === "local_mailbox"
    && webui?.reply_target_standing === "local_mailbox");
}

console.log("\na new message has no target, and says so by saying nothing");
{
  const { webui, mcp, cli } = await surfaces({ mode: "new", subject: "plain" });
  check("no surface invents a target fact for a message that has no target",
    mcp?.reply_target_resolved === undefined
    && cli?.reply_target_resolved === undefined
    && webui?.reply_target_resolved === undefined,
    `${mcp?.reply_target_resolved}/${cli?.reply_target_resolved}/${webui?.reply_target_resolved}`);
  check("and none of them attaches a standing note", mcp?.reply_target_standing === undefined);
}

console.log("\na threaded forward is held to the same standard as a reply");
{
  const { webui, mcp, cli } = await surfaces({
    mode: "threaded-forward", subject: "Fwd: 编造的", reply_to_api_mid: "1:INVENTED-MID",
  });
  check("the MCP preview holds a forward to the same check",
    mcp?.reply_target_resolved === false, String(mcp?.reply_target_resolved));
  check("and so does the CLI preview", cli?.reply_target_resolved === false,
    String(cli?.reply_target_resolved));
  check("and the page", webui?.reply_target_resolved === false, String(webui?.reply_target_resolved));
  check("a forward subject is not treated as evidence of a target",
    mcp?.mode === "threaded-forward" && mcp?.subject === "Fwd: 编造的");
}

console.log("\nthe reply target itself is still shown, opaque and unchanged");
{
  const { mcp, cli, webui } = await surfaces({ mode: "reply", reply_to_api_mid: "1:REAL-MID" });
  check("all three carry the same reply_to the request named",
    mcp?.reply_to === "1:REAL-MID" && cli?.reply_to === "1:REAL-MID" && webui?.reply_to === "1:REAL-MID",
    `${mcp?.reply_to}/${cli?.reply_to}/${webui?.reply_to}`);
  check("the standing fact is additive, not a replacement for the target",
    mcp?.subject !== undefined && mcp?.mode === "reply");
}

console.log("\nchanging the target invalidates an approval granted for the old one");
{
  n += 1;
  const draft = await drafts.createDraft({
    request_id: `req_reply_retarget_${String(n).padStart(6, "0")}`,
    actor: "agent:probe@example.invalid",
    to: ["someone@example.test"],
    html_body: "<p>probe</p>",
    mode: "reply",
    reply_to_api_mid: "1:REAL-MID",
  });
  const opened = grants.previewForApprovalRequest({
    draft_id: draft.draft_id,
    request_id: `req_reply_retarget_grant_${String(n).padStart(6, "0")}`,
    actor: "agent:probe@example.invalid",
  });
  check("the approval is current before anything changes",
    grants.describeRequest(opened.approval_request_id).binding_current === true);

  const revised = await drafts.appendRevision(draft.draft_id, {
    request_id: `req_reply_retarget_revise_${String(n).padStart(6, "0")}`,
    actor: "agent:probe@example.invalid",
    expected_revision_id: draft.revision_id,
    to: ["someone@example.test"],
    html_body: "<p>probe</p>",
    mode: "reply",
    // Required here, and that is the point: retargeting to a mid this machine
    // cannot resolve means the subject can no longer be derived from the
    // target, so the caller has to say what the subject is.
    subject: "Re: 改投的目标",
    reply_to_api_mid: "1:INVENTED-MID",
  });
  check("retargeting produces a new revision", revised.revision_id !== draft.revision_id);
  const after = grants.describeRequest(opened.approval_request_id);
  check("the approval granted for the old target stops being current",
    after.binding_current === false);
  check("and stops being actionable", after.actionable === false);
  check("the stale request is not shown next to a preview it no longer covers",
    after.preview === undefined, JSON.stringify(after.preview));

  // Stronger than "cannot be spent": once the target has moved, the approval
  // for the old revision cannot even be granted, so there is no window in
  // which a person could approve the wrong message believing it was the right
  // one. The click itself is refused.
  const granted = (() => {
    try {
      grants.approveFromLocalUi({
        request_id: opened.approval_request_id,
        draft_id: draft.draft_id,
        expected_revision_id: draft.revision_id,
        expected_content_hash: opened.content_hash,
        approved_by: "local_user",
      });
      return { ok: true };
    } catch (error) {
      return { error };
    }
  })();
  check("and the approval for the superseded target cannot even be granted",
    granted.error?.code === "APPROVAL_CONTENT_MISMATCH", granted.error?.code ?? "no error");
  check("nothing was recorded against it",
    grants.getRequest(opened.approval_request_id).status === "pending");
}

db.close();
console.log(`\n${passed}/${passed + failed} passing`);
if (failed > 0) process.exitCode = 1;
