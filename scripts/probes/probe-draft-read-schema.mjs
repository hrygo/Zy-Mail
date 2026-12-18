/**
 * Does every bound the published draft read schemas state match what the argv
 * reader already refuses?
 *
 * The precedent is 03db61f: a published contract is worth having only if each
 * constraint in it is one the reader already enforced. A schema that publishes a
 * looser bound than the code, or a tighter one, is a second source of truth.
 * This drives the real CLI at each boundary and compares.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = `${ROOT}/bin/zy-mail.js`;
// The probe drives the real CLI, and the CLI reads its data root from
// ZYMAIL_HOME. Run against whatever the operator's ambient value happens to be
// and the result depends on their machine: a real home that still holds an
// epoch-1 database makes the product refuse the command by design, and the
// refusal is then reported as a broken schema bound. Prepare an initialized,
// empty database in an isolated home so valid read arguments reach the service.
const home = mkdtempSync(join(tmpdir(), "zymail-draft-schema-"));
process.env.ZYMAIL_HOME = home;
// Database modules resolve paths at import time, so load them only after the
// isolated home has been set.
const { createDatabase } = await import("../../src/db/driver.js");
const { initSchema } = await import("../../src/db/index.js");
mkdirSync(join(home, "data"), { recursive: true });
const fixtureDb = createDatabase(join(home, "data", "mail.db"));
try {
  initSchema(fixtureDb);
} finally {
  fixtureDb.close();
}
const run = (args) => {
  const r = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: ROOT, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" },
  });
  try { return JSON.parse(r.stdout); } catch { return { code: "UNPARSEABLE", status: r.status }; }
};
// The published field is `input_schema`, not `input` — an earlier version of
// this probe read the wrong key and reported five missing bounds against a
// schema that had all five.
const schema = (sub) => run(["schema", "draft", sub]).data?.input_schema;

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

// --- limit: the schema says 1..200 default 50; the reader says the same. ---
const listSchema = schema("list");
check("list publishes limit 1..200", listSchema?.properties?.limit?.minimum === 1 && listSchema?.properties?.limit?.maximum === 200);
check("list publishes default 50", listSchema?.properties?.limit?.default === 50);
for (const [value, shouldPass] of [["0", false], ["1", true], ["200", true], ["201", false], ["abc", false]]) {
  const out = run(["draft", "list", "--limit", value]);
  const accepted = out.status === "ready";
  check(`list --limit ${value} ${shouldPass ? "accepted" : "refused"}`, accepted === shouldPass, `got ${out.code}/${out.status}`);
}

// --- status: the schema's enum must be the reader's set, not a subset or superset. ---
const readerStatuses = ["draft", "awaiting_confirmation", "sending", "sent", "sent_unverified", "failed", "cancelled"];
const published = listSchema?.properties?.status?.enum || [];
check("published status enum equals the reader's", published.length === readerStatuses.length && readerStatuses.every((s) => published.includes(s)),
  `published=${published.length} reader=${readerStatuses.length}`);
for (const value of ["draft", "not-a-status"]) {
  const out = run(["draft", "list", "--status", value]);
  const accepted = out.status === "ready";
  check(`list --status ${value} ${value === "draft" ? "accepted" : "refused"}`, accepted === (value === "draft"), `${out.code}/${out.status}`);
}

// --- id prefixes: a dr_ cursor must not satisfy the de_ cursor slot, and vice versa. ---
const eventsSchema = schema("events");
check("events requires draft_id", (eventsSchema?.required || []).includes("draft_id"));
// Compared as a substring, not as a regex: the published value is itself a
// pattern and begins with the `^` anchor, so `/^de_/` never matches it.
check("events publishes a de_ cursor", (eventsSchema?.properties?.after?.pattern || "").includes("^de_"),
  eventsSchema?.properties?.after?.pattern);
const DR = "dr_rjlcrz2qdoxte66v4wxovo6gtu";
const DE = "de_rjlcrz2qdoxte66v4wxovo6gtu";
check("events rejects a dr_ cursor", run(["draft", "events", DR, "--after", DR]).code === "DRAFT_CURSOR_INVALID",
  run(["draft", "events", DR, "--after", DR]).code);
check("events rejects an unknown draft id", run(["draft", "events", DE]).code === "DRAFT_ID_INVALID",
  run(["draft", "events", DE]).code);
check("show rejects a dv_ id", run(["draft", "show", "dv_rjlcrz2qdoxte66v4wxovo6gtu"]).code === "DRAFT_ID_INVALID",
  run(["draft", "show", "dv_rjlcrz2qdoxte66v4wxovo6gtu"]).code);
check("revision rejects a dr_ id", run(["draft", "revision", DR]).code === "DRAFT_REVISION_ID_INVALID",
  run(["draft", "revision", DR]).code);

let failed = 0;
for (const r of results) {
  if (!r.ok) failed += 1;
  console.log((r.ok ? "ok   " : "FAIL ") + r.name + (r.detail && !r.ok ? `  [${r.detail}]` : ""));
}
console.log(`\n${results.length - failed}/${results.length} passed`);
rmSync(home, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
