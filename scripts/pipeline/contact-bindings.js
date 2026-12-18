#!/usr/bin/env node
import { getDb, closeDb } from "../../src/db/index.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { paths } from "../../src/paths.js";
import { parseStrictArgs } from "../../src/operations/args.js";
import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import {
  deleteContactBinding,
  getContactBinding,
  listContactBindings,
  normalizeContactEmail,
  normalizeContactName,
  upsertContactBinding,
} from "../../src/services/contact-bindings.js";
import { searchLocalContactCandidates } from "../../src/services/contact-directory.js";

const rawArgs = process.argv.slice(2);
const agentJson = rawArgs.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const args = rawArgs.filter((arg) => arg !== "--agent-json");
const subcommand = args[0] || "bindings";

function writeResult(data, message = "Contact binding operation completed", sideEffects = {}) {
  const result = createAgentResult({
    command: "contacts",
    code: "CONTACTS_READY",
    message,
    data,
    sideEffects: { localRead: true, ...sideEffects },
  });
  if (agentJson) return writeAgentResult(result, { exitCode: 0 });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

function ensureCandidate(db, name, email) {
  const normalizedName = normalizeContactName(name);
  const normalizedEmail = normalizeContactEmail(email);
  const candidates = searchLocalContactCandidates(db, name)
    .filter((candidate) => normalizeContactName(candidate.name) === normalizedName);
  if (!candidates.some((candidate) => candidate.email === normalizedEmail)) {
    throw Object.assign(new Error("email is not a candidate for the exact contact name"), {
      code: "CONTACT_BINDING_CANDIDATE_MISMATCH",
    });
  }
  return candidates.find((candidate) => candidate.email === normalizedEmail);
}

function run() {
  let db = null;
  let writable = false;
  let localRead = false;
  let localWrite = false;
  try {
    if (!["bind", "bindings", "unbind"].includes(subcommand)) {
      throw Object.assign(new Error("use bind, bindings, or unbind"), { code: "CONTACTS_COMMAND_INVALID" });
    }
    const options = subcommand === "bind"
      ? { "--name": { type: "string" }, "--email": { type: "string" } }
      : subcommand === "unbind" ? { "--name": { type: "string" } } : {};
    let parsed;
    try {
      parsed = parseStrictArgs(args.slice(1), { options, positionals: [] });
    } catch (error) {
      throw Object.assign(new Error(error.message), { code: "CONTACTS_ARGUMENT_INVALID" });
    }
    const name = parsed.values["--name"];
    const email = parsed.values["--email"];
    if (subcommand !== "bindings" && !normalizeContactName(name)) {
      throw Object.assign(new Error("contact name is required"), { code: "CONTACT_NAME_REQUIRED" });
    }
    if (subcommand === "bind" && !email) {
      throw Object.assign(new Error("contact email is required"), { code: "CONTACT_EMAIL_INVALID" });
    }
    db = openReadOnlyDb(paths.db);
    localRead = true;

    if (subcommand === "bind") {
      ensureCandidate(db, name, email);
      db.close();
      db = null;
      db = getDb();
      writable = true;
      const candidate = ensureCandidate(db, name, email);
      localWrite = true;
      const binding = upsertContactBinding(db, { displayName: name, email: candidate.email });
      return writeResult({ binding, replaced: binding.replaced, candidate }, "Contact binding saved", { localWrite: true });
    }

    if (subcommand === "bindings") {
      return writeResult({ bindings: listContactBindings(db) });
    }

    if (subcommand === "unbind") {
      if (!getContactBinding(db, name)) return writeResult({ name: name.trim(), removed: false }, "Contact binding removed");
      db.close();
      db = null;
      db = getDb();
      writable = true;
      localWrite = true;
      const removed = deleteContactBinding(db, name);
      return writeResult({ name: name.trim(), removed }, "Contact binding removed", { localWrite: removed });
    }
  } catch (error) {
    const result = errorAgentResult({
      command: "contacts",
      error,
      sideEffects: { localRead, localWrite },
    });
    writeAgentResult(result, { exitCode: 1 });
    return result;
  } finally {
    if (writable) closeDb();
    else db?.close();
  }
}

run();
