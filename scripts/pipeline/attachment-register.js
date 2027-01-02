#!/usr/bin/env node
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

import { getDb, initSchema } from "../../src/db/index.js";
import { isAgentHandoffCaller } from "../../src/domain/agent-handoff/cli-command-policy.js";
import { nonSpamEmailSqlPredicate } from "../../src/services/agent-spam-guard.js";
import { assertAgentWorkspacePath } from "../../src/services/agent-workspace-path.js";
import {
  registerEmailAttachmentResource,
  registerEmailAttachmentsForEmail,
} from "../../src/services/email-attachment-resource.js";
import { importLocalAttachment } from "../../src/services/local-attachment-resource.js";
import { ensureAttachmentDownloaded } from "../../src/services/attachment-download.js";
import { parseStrictArgs } from "../../src/operations/args.js";
import { validateCommandInput } from "../../src/cli/json-input.js";
import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { config } from "../../src/config.js";

const argv = process.argv.slice(2);
// bin/zy-mail.js drops the flag and exports ZYMAIL_AGENT_JSON instead, so
// reading only argv would send every failure back as an untyped stderr line
// and cost the agent the error code it needs to recover.
const AGENT_JSON = argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
// A leading `-` is the documented flag shorthand (`attachment --all`), not a
// subcommand name; anything else that is not a known subcommand is an error.
const subcommand = !argv[0] || argv[0].startsWith("-") ? "register" : argv[0];
let localRead = false;
let writeStarted = false;

// `--agent-json` reports through the envelope and only sets process.exitCode,
// so a bare `return` would fall through into the work the caller was told had
// already failed. The sentinel stops the run without a second report.
class ReportedFailure extends Error {}

function fail(message, code = "ATTACHMENT_REGISTER_INVALID", { rethrow = true } = {}) {
  if (AGENT_JSON) {
    // The specific code has to reach the envelope's top level: an agent
    // recovering from a failure reads `code`, and a generic COMMAND_FAILED
    // there costs a round trip to find out what to do differently.
    const error = Object.assign(new Error(message), { code });
    writeAgentResult(errorAgentResult({ command: "attachment", error, status: "failed", data: { code },
      sideEffects: { localRead, localWrite: writeStarted } }), { exitCode: 1 });
  } else {
    console.error(message);
    process.exit(1);
  }
  // The sentinel stops an in-progress run from reporting twice. At the very top
  // of the stack there is no run left to stop, and throwing there escaped every
  // handler and printed a raw trace next to an envelope that was already
  // correct — an agent paying for a second failure that says nothing.
  if (rethrow) throw new ReportedFailure(message);
}

const MAX_IMPORT_INPUT_BYTES = 2 * 1024 * 1024;

function readStdin() {
  return new Promise((resolveText, rejectText) => {
    if (process.stdin.isTTY) {
      rejectText(Object.assign(new Error("standard input is a terminal"), { code: "ENOTTY" }));
      return;
    }
    const chunks = [];
    let bytes = 0;
    process.stdin.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_IMPORT_INPUT_BYTES) {
        process.stdin.destroy();
        rejectText(Object.assign(new Error("import input exceeds 2 MiB"), { code: "INPUT_TOO_LARGE" }));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on("end", () => resolveText(Buffer.concat(chunks, bytes).toString("utf8")));
    process.stdin.on("error", rejectText);
  });
}

async function readImportInput(spec) {
  const raw = spec.values["--input"];
  if (raw === undefined) fail("import requires --input <json|->", "ATTACHMENT_IMPORT_INPUT_INVALID");
  let text;
  if (raw !== "-") {
    let effectiveRaw = raw;
    if (isAgentHandoffCaller()) {
      try {
        const guard = assertAgentWorkspacePath(raw, {
          kind: "input",
          onError: (_reason, message) => Object.assign(new Error(message), { code: "ATTACHMENT_IMPORT_INPUT_INVALID" }),
        });
        if (guard?.canonicalPath) effectiveRaw = guard.canonicalPath;
      } catch (error) {
        fail(error?.message || "import input path is forbidden", "ATTACHMENT_IMPORT_INPUT_INVALID");
      }
    }
    let stat;
    try {
      localRead = true;
      stat = lstatSync(effectiveRaw);
    } catch (error) {
      fail(`import input could not be read: ${error?.code || "READ_FAILED"}`, "ATTACHMENT_IMPORT_INPUT_INVALID");
    }
    if (stat.isSymbolicLink()) {
      fail("import input cannot be a symbolic link", "ATTACHMENT_IMPORT_INPUT_INVALID");
    }
    if (!stat.isFile()) {
      fail("import input must be a regular file", "ATTACHMENT_IMPORT_INPUT_INVALID");
    }
    if (stat.size > MAX_IMPORT_INPUT_BYTES) {
      fail("import input exceeds the 2 MiB limit", "ATTACHMENT_IMPORT_INPUT_INVALID");
    }
    try {
      text = readFileSync(effectiveRaw, "utf8");
    } catch (error) {
      fail(`import input could not be read: ${error?.code || "READ_FAILED"}`, "ATTACHMENT_IMPORT_INPUT_INVALID");
    }
  } else {
    try {
      text = await readStdin();
    } catch (error) {
      fail(`import input could not be read: ${error?.code || "READ_FAILED"}`, "ATTACHMENT_IMPORT_INPUT_INVALID");
    }
  }
  if (Buffer.byteLength(text, "utf8") > MAX_IMPORT_INPUT_BYTES) {
    fail("import input exceeds the 2 MiB limit", "ATTACHMENT_IMPORT_INPUT_INVALID");
  }
  try {
    return JSON.parse(text);
  } catch {
    fail("import input is not valid JSON", "ATTACHMENT_IMPORT_INPUT_INVALID");
  }
  return null;
}

async function runImport() {
  let spec;
  try {
    spec = parseStrictArgs(argv.slice(1), {
      options: { "--input": { type: "string" }, "--agent-json": { type: "boolean" } },
      positionals: [],
    });
  } catch (error) {
    fail(error.message, error.code || "ATTACHMENT_IMPORT_INPUT_INVALID");
  }
  const input = await readImportInput(spec);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    fail("import input must be a JSON object", "ATTACHMENT_IMPORT_INPUT_INVALID");
  }
  try {
    validateCommandInput("attachment", "import", input);
  } catch (error) {
    const details = error.details?.slice(0, 3).map((issue) => `${issue.instancePath || "/"} ${issue.message}`).join("; ");
    fail(`invalid import input${details ? `: ${details}` : ""}`, "ATTACHMENT_IMPORT_INPUT_INVALID");
  }
  if (!isAbsolute(input.path)) fail("import path must be absolute", "ATTACHMENT_IMPORT_INPUT_INVALID");
  localRead = true;
  writeStarted = true;
  const db = getDb();
  initSchema(db);
  const imported = await importLocalAttachment({
    db,
    path: input.path,
    filename: input.filename,
    sensitivity: input.sensitivity ?? "normal",
    actor: input.actor,
    requestId: input.request_id,
    // This path used to pass no roots at all, which made it the one import
    // route a configured `attachments.import_roots` could not reach — the
    // policy was configured and then bypassed by whichever command the agent
    // happened to pick. It now reads the same deployment policy as
    // `draft prepare`, including the explicit opt-out.
    importRoots: config.attachments.importRoots,
    requireImportRoots: config.attachments.requireImportRoots,
  });
  const result = createAgentResult({
    command: "attachment",
    code: "ATTACHMENT_IMPORT_READY",
    message: `Imported ${imported.filename} as ${imported.resource_id}`,
    data: imported,
    sideEffects: { localRead: true, localWrite: true },
    retryable: false,
  });
  writeAgentResult(result, { exitCode: 0 });
}

async function runRepair() {
  let spec;
  try {
    spec = parseStrictArgs(argv.slice(1), {
      options: { "--id": { type: "integer", min: 1 }, "--agent-json": { type: "boolean" } },
      positionals: [],
    });
  } catch (error) {
    fail(error.message, "ATTACHMENT_REPAIR_INPUT_INVALID");
  }
  if (!spec.provided.has("--id")) {
    fail("repair requires --id <attachmentId>", "ATTACHMENT_REPAIR_INPUT_INVALID");
  }

  localRead = true;
  writeStarted = true;
  const db = getDb();
  initSchema(db);
  const before = db.prepare("SELECT resource_id FROM attachments WHERE id = ?").get(spec.values["--id"]);
  const repaired = await ensureAttachmentDownloaded(db, spec.values["--id"], { force: true });
  if (repaired.status !== "downloaded" && repaired.status !== "repaired") {
    fail(
      `attachment cache repair failed: ${repaired.reason || repaired.status}`,
      "ATTACHMENT_REPAIR_FAILED",
    );
  }

  let refreshedResource = null;
  if (before?.resource_id) {
    try {
      refreshedResource = await registerEmailAttachmentResource({
        db,
        attachmentId: spec.values["--id"],
        refreshExisting: true,
      });
    } catch (error) {
      fail(
        `attachment file was repaired but its registered resource could not be refreshed: ${error?.message || String(error)}`,
        "ATTACHMENT_REPAIR_RESOURCE_FAILED",
      );
    }
  }

  const result = createAgentResult({
    command: "attachment",
    code: "ATTACHMENT_REPAIR_READY",
    message: repaired.replaced ? "Attachment cache repaired" : "Attachment downloaded",
    data: {
      attachment_id: spec.values["--id"],
      status: repaired.status,
      replaced: repaired.replaced === true,
      bytes: repaired.bytes,
      sha256: repaired.sha256 ?? null,
      previous_resource_id: before?.resource_id ?? null,
      resource_id: refreshedResource?.resource_id ?? null,
      object_hash: refreshedResource?.object_hash ?? null,
      resource_refreshed: Boolean(
        refreshedResource && refreshedResource.resource_id !== before.resource_id,
      ),
    },
    sideEffects: { localRead: true, remoteRead: true, localWrite: true },
    retryable: false,
  });
  writeAgentResult(result, { exitCode: 0 });
}

async function run() {
  if (subcommand === "text") return (await import("./attachment-text.js")).runAttachmentText(argv.slice(1));
  if (subcommand === "import") return runImport();
  if (subcommand === "repair") return runRepair();
  if (subcommand !== "register") fail(`Unknown subcommand: ${subcommand}`);

  const args = argv[0] === "register" ? argv.slice(1) : argv;
  let parsed;
  try {
    // parseStrictArgs rejects repeated value options; booleans need an explicit
    // duplicate check because its shared parser permits repeated boolean flags.
    if (args.filter((arg) => arg === "--all" || arg.startsWith("--all=")).length > 1) {
      fail("--all was provided more than once");
    }
    parsed = parseStrictArgs(args, {
      options: {
        "--id": { type: "integer", min: 1 },
        "--email": { type: "integer", min: 1 },
        "--all": { type: "boolean" },
        "--agent-json": { type: "boolean" },
      },
      positionals: [{ name: "attachmentId", type: "integer", min: 1 }],
    });
  } catch (error) {
    if (error instanceof ReportedFailure) throw error;
    fail(error.message, error.code || "ATTACHMENT_REGISTER_INVALID");
  }
  const idArg = parsed.positionals.attachmentId ?? parsed.values["--id"];
  const emailArg = parsed.values["--email"];
  const all = parsed.values["--all"];
  const selectorCount = Number(parsed.positionals.attachmentId !== undefined)
    + Number(parsed.provided.has("--id")) + Number(parsed.provided.has("--email"))
    + Number(all === true);
  if (selectorCount !== 1 || (parsed.provided.has("--all") && !all)) {
    fail("Provide exactly one selector: <attachmentId>, --id <attachmentId>, --email <emailId>, or --all");
  }

  localRead = true;
  writeStarted = true;
  const db = getDb();
  initSchema(db);

  let registered = [];
  let errors = [];
  if (idArg) {
    const result = await registerEmailAttachmentResource({ db, attachmentId: idArg });
    registered.push(result);
  } else if (emailArg) {
    const outcome = await registerEmailAttachmentsForEmail({ db, emailId: emailArg });
    registered = outcome.registered;
    errors = outcome.errors;
  } else {
    const rows = isAgentHandoffCaller()
      ? db.prepare(`
          SELECT a.id
          FROM attachments a
          JOIN emails e ON e.id = a.email_id
          WHERE a.resource_id IS NULL
            AND ${nonSpamEmailSqlPredicate("e")}
        `).all()
      : db.prepare("SELECT id FROM attachments WHERE resource_id IS NULL").all();
    for (const row of rows) {
      try {
        registered.push(await registerEmailAttachmentResource({ db, attachmentId: row.id }));
      } catch (error) {
        errors.push({ attachment_id: row.id, code: error?.code, message: error?.message });
      }
    }
  }

  const result = createAgentResult({
    command: "attachment",
    code: "ATTACHMENT_REGISTER_READY",
    message: `Registered ${registered.length} attachment(s)`,
    data: {
      registered: registered.map((row) => ({ attachment_id: row.id, resource_id: row.resource_id, already_registered: row.already_registered })),
      errors,
    },
    sideEffects: { localRead: true, localWrite: true },
    retryable: false,
  });
  writeAgentResult(result, { exitCode: 0 });
}

run().catch((error) => {
  if (error instanceof ReportedFailure) return;
  fail(error?.message || String(error), error?.code || "ATTACHMENT_REGISTER_FAILED", { rethrow: false });
});
