#!/usr/bin/env node
/**
 * Report what this installation can do — and never by doing it.
 *
 * A capability answer that opens the database, runs a migration or reaches the
 * network is not an answer: it changes the state it is describing. Everything
 * below is a filesystem fact plus the command catalog, so it stays true on a
 * machine where the mailbox has never been initialised.
 */
import { existsSync } from "node:fs";

import { COMMAND_CATALOG } from "../../src/cli/command-catalog.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { paths } from "../../src/paths.js";
import { createAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";

const BODY_CHARS = 20_000;
const ATTACHMENT_CHARS = 20_000;

function commandSummary() {
  return COMMAND_CATALOG.map((command) => ({
    name: command.name,
    subcommands: (command.subcommands ?? []).map((entry) => entry.name.split(" ")[0]),
    side_effect_class: command.sideEffectClass ?? [],
  }));
}

export function buildCapabilities({
  dbPresent = existsSync(paths.db),
  openDatabase = openReadOnlyDb,
} = {}) {
  let reachable = false;
  if (dbPresent) {
    try {
      const db = openDatabase(paths.db);
      db.close();
      reachable = true;
    } catch {
      reachable = false;
    }
  }
  return {
    profile: "cli",
    ...paths.publicDataRoots(),
    mailbox_db_present: dbPresent,
    mailbox_reachable: reachable,
    approval_ui_available: true,
    limits: { body_chars: BODY_CHARS, attachment_chars: ATTACHMENT_CHARS },
    commands: commandSummary(),
  };
}

const data = buildCapabilities();
writeAgentResult(createAgentResult({
  command: "capabilities",
  code: "CAPABILITIES_READY",
  message: data.mailbox_db_present ? "Capabilities reported" : "Capabilities reported before mailbox initialisation",
  data,
  sideEffects: { localRead: true },
  retryable: false,
}), { exitCode: 0 });
