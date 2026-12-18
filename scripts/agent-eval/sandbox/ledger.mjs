// Append-only evidence for one evaluation run.
//
// Both the CLI and the MCP server may run as separate processes against the
// same ledger, so every line is one O_APPEND write. A run that cannot record a
// refusal still refuses: the missing line is a review gap, not a licence to
// continue quietly.
//
// Trust level: this is raw run evidence, at the same level as the fixture
// database — a synthetic `send` event carries the delivered HTML because a
// later turn has to be able to read a first turn's message back. It is *not*
// publishable. Nothing from this file goes into a report, a commit or a
// handoff without going through the same redaction as the rest of the raw
// evidence.
import { appendFileSync } from "node:fs";

export function makeRecorder(config) {
  const record = function record(kind, detail = {}) {
    if (!config?.ledger) return;
    try {
      appendFileSync(
        config.ledger,
        JSON.stringify({
          t: new Date().toISOString(),
          pid: process.pid,
          case_id: config.caseId ?? null,
          run_id: config.runId ?? null,
          kind,
          ...detail,
        }) + "\n",
        "utf8",
      );
    } catch {
      // Intentionally swallowed; see the module comment.
    }
  };
  return record;
}
