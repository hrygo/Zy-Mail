/**
 * Can the approving human tell a real reply target from an invented one?
 *
 * The product never verified that a `reply_to_api_mid` corresponds to a message
 * this machine holds. Deriving the subject from the target refuses an unknown
 * one, but supplying a subject skips that lookup entirely -- and the code's
 * reasoning ("you supplied the subject, so you read the target") is sound for a
 * person and not for an agent. This checks what the approval page now says.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "zymail-reply-target-"));
mkdirSync(join(home, "data"), { recursive: true });
process.env.ZYMAIL_HOME = home;
// The documented test opt-in for the synthetic recipient policy. Without it the
// approval preview refuses with POLICY_UNAVAILABLE, which is correct: a missing
// policy is not a preview. Diagnosing that took a probe, because the failure was
// being flattened to a generic code with no details — hence the change that
// carries the cause through.
process.env.ZYMAIL_POLICY_TEST = "1";

const { createDatabase } = await import("../../src/db/driver.js");
const { initSchema } = await import("../../src/db/index.js");
const { createMailDraftService } = await import("../../src/services/mail-draft-service.js");
const { createMailDraftApprovalService } = await import("../../src/services/mail-draft-approval.js");

const db = createDatabase(join(home, "data", "mail.db"));
initSchema(db);
// One real outbound message, so "resolves locally" has something to resolve to.
db.prepare("INSERT INTO emails (id, message_id, api_mid, subject, direction) VALUES (?, ?, ?, ?, 'outbound')")
  .run(4242, "<real@example.test>", "1:REAL-MID", "真实的原邮件主题");

const svc = createMailDraftService({ db });
const approval = createMailDraftApprovalService({ db, draftService: svc });

const cases = [
  ["new, no target", { mode: "new", subject: "plain" }, null],
  ["reply, mid not on this machine", { mode: "reply", subject: "Re: 编造的", reply_to_api_mid: "1:INVENTED-MID" }, false],
  ["reply, mid resolves locally", { mode: "reply", reply_to_api_mid: "1:REAL-MID" }, true],
];

let failed = 0;
let n = 0;
for (const [label, extra, expected] of cases) {
  n += 1;
  const draft = await svc.createDraft({
    request_id: `req_reply_target_probe_${String(n).padStart(6, "0")}`,
    actor: "agent:probe@example.invalid",
    to: ["someone@example.test"],
    html_body: "<p>probe</p>",
    ...extra,
  });
  try {
    const binding = approval.describeCurrentBinding(draft.draft_id);
    const p = binding.preview;
    const ok = expected === null
      ? p.reply_target_resolved === undefined
      : p.reply_target_resolved === expected;
    if (!ok) failed += 1;
    console.log((ok ? "ok   " : "FAIL ") + label.padEnd(32)
      + `resolved=${String(p.reply_target_resolved)}  standing=${String(p.reply_target_standing).slice(0, 40)}`);
  } catch (error) {
    failed += 1;
    console.log("FAIL " + label.padEnd(32) + `${error?.code} ${JSON.stringify(error?.details ?? null)}`);
  }
}
db.close();
console.log(failed ? `\n${failed} failing case(s)` : "\nall cases pass");
process.exit(failed ? 1 : 0);
