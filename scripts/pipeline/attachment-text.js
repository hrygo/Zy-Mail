#!/usr/bin/env node
/**
 * Read an attachment's text, with or without a daily-run binding.
 *
 * One command, two guarantees: with `--run-id` the receipt is signed against
 * that run and validates its context; without it the caller gets the same
 * bounded, paged text with `signed: false`. The bytes come from the shared
 * reader, which refuses to hand a PDF or a Word file over as if it were text.
 */
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { isAgentHandoffCaller } from "../../src/domain/agent-handoff/cli-command-policy.js";
import { assertEmailNotSpam } from "../../src/services/agent-spam-guard.js";
import { parseStrictArgs } from "../../src/operations/args.js";
import { validateCommandInput } from "../../src/cli/json-input.js";
import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { readAttachmentText, readAttachmentTextWithLocalParse } from "../../src/services/agent-attachment-read.js";
import { readDailyEvidence, readDailyEvidenceWithLocalParse } from "../../src/services/daily-evidence-read.js";
import { appendEvidenceReceipt } from "../../src/services/daily-evidence-session.js";
import { loadCurrentRunContext, createRuntimeSigner } from "../../src/knowledge/runtime.js";
import { createLocalCliPrincipal } from "../../src/knowledge/policy.js";
import { config } from "../../src/config.js";
import { attachmentParserFormat, parseAttachment } from "../../src/parsers/index.js";

const FLAGS = {
  options: {
    "--id": { type: "string" },
    "--run-id": { type: "string" },
    "--evidence-session": { type: "string" },
    "--offset": { type: "string" },
    "--pages": { type: "string" },
    "--max-chars": { type: "string" },
    "--local-parse": { type: "boolean" },
    "--agent-json": { type: "boolean" },
  },
  positionals: [],
};

function toNumber(value) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : value;
}

export function parseAttachmentTextArgs(argv) {
  const spec = parseStrictArgs(argv, FLAGS);
  const values = spec.values;
  const input = {
    attachment_id: toNumber(values["--id"]),
    offset: toNumber(values["--offset"]),
    max_chars: toNumber(values["--max-chars"]),
    pages: values["--pages"],
  };
  if (values["--run-id"] !== undefined) input.run_id = values["--run-id"];
  if (values["--evidence-session"] !== undefined) input.evidence_session = values["--evidence-session"];
  if (values["--local-parse"] === true) input.local_parse = true;
  for (const key of Object.keys(input)) if (input[key] === undefined) delete input[key];
  const validated = validateCommandInput("attachment", "text", input);
  if (validated.pages) {
    const parts = /^(\d+)(?:-(\d+))?$/.exec(validated.pages);
    const first = Number(parts?.[1]), last = Number(parts?.[2] ?? parts?.[1]);
    if (!validated.local_parse || validated.run_id || !parts || !Number.isSafeInteger(first)
      || !Number.isSafeInteger(last) || first < 1 || last < first || last > 1000000) {
      throw Object.assign(new Error("--pages requires --local-parse and a valid PDF page range"), {code:"ATTACHMENT_PAGE_RANGE_INVALID"});
    }
  }
  return validated;
}

export async function runAttachmentText(argv) {
  let input;
  try {
    input = parseAttachmentTextArgs(argv);
  } catch (error) {
    writeAgentResult(errorAgentResult({
      command: "attachment",
      error,
      sideEffects: { localRead: true },
    }), { exitCode: 1 });
    return;
  }

  let db;
  let result;
  try {
    if (isAgentHandoffCaller() && input.evidence_session) {
      throw Object.assign(
        new Error("--evidence-session is forbidden under desktop-agent-handoff"),
        { code: "EVIDENCE_SESSION_FORBIDDEN" },
      );
    }
    db = openReadOnlyDb();
    if (isAgentHandoffCaller()) {
      const att = db.prepare("SELECT email_id FROM attachments WHERE id = ?").get(input.attachment_id);
      if (att && att.email_id !== null && att.email_id !== undefined) {
        assertEmailNotSpam(db, att.email_id);
      }
    }
    if (input.run_id && input.local_parse) {
      const row = db.prepare("SELECT filename FROM attachments WHERE id = ?").get(input.attachment_id);
      if (!attachmentParserFormat(row?.filename)) {
        throw Object.assign(
          new Error("--local-parse cannot be combined with --run-id for this format"),
          { code: "ATTACHMENT_TEXT_LOCAL_PARSE_CONFLICT" },
        );
      }
    }
    const principal = createLocalCliPrincipal();
    const signer = createRuntimeSigner();
    const runContext = input.run_id
      ? loadCurrentRunContext(db, input.run_id, config.credentials.account)
      : null;
    if (input.run_id) {
      result = input.local_parse
        ? await readDailyEvidenceWithLocalParse({ db, input, principal, runContext, signer })
        : readDailyEvidence({ db, input, principal, runContext, signer });
      result.signed = Boolean(result.read_receipt);
    } else {
      result = input.local_parse
        ? await readAttachmentTextWithLocalParse(db, input, { parse: parseAttachment })
        : readAttachmentText(db, input);
      result.signed = false;
    }
    // With an evidence session the exact signed token stays in the session
    // file and only the short handle travels back to the Agent.
    if (input.evidence_session && result.read_receipt) {
      const { receipt_ref } = appendEvidenceReceipt({ evidence_session: input.evidence_session,
        signed_receipt: result.read_receipt, briefing: runContext.briefing, principal, signer });
      const { read_receipt: omitted, ...rest } = result;
      result = { ...rest, receipt_ref };
    }
  } catch (error) {
    writeAgentResult(errorAgentResult({
      command: "attachment",
      error,
      sideEffects: { localRead: true },
    }), { exitCode: 1 });
    return;
  } finally {
    db?.close();
  }

  const parsed = result.availability === "ready" && result.text_state === "parsed";
  writeAgentResult(createAgentResult({
    command: "attachment",
    status: parsed ? "ready" : "failed",
    code: parsed ? "ATTACHMENT_TEXT_READY" : "ATTACHMENT_TEXT_UNAVAILABLE",
    message: parsed
      ? `Attachment text from ${result.filename}`
      : `Attachment text is not available (${result.text_state ?? "unknown"})`,
    data: result,
    sideEffects: { localRead: true, localWrite: Boolean(result.receipt_ref) },
    retryable: false,
  }), { exitCode: 0 });
}
