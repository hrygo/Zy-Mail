/**
 * Do the scenarios actually reach their claimed end state?
 *
 * The argv audit checks that every call a goal issues is one the product
 * accepts. That is necessary and not sufficient: a goal can be built entirely
 * from legal argv and still assert something the product does not do, and it
 * would sail through the audit measuring nothing.
 *
 * So this runs each goal for real — the actual CLI, against a freshly seeded
 * temporary home. Every goal gets its own home, because several of them write:
 * a binding scenario that leaves a contact bound would change the answer the
 * next run gives, and a suite that passes only because of execution order is
 * not a suite.
 *
 * Nothing here touches the real mailbox. The temporary home is asserted before
 * any query, for the reason recorded in `probe-bench-seed.mjs`: a probe that
 * measures a fixture must not be able to read anything else.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { GOALS, makeAgent, provisionBenchHome, seed } =
  await import(`${ROOT}/scripts/measure-agent-efficiency.js`);

const only = process.argv.slice(2).filter((value) => !value.startsWith("-"));
const goals = only.length > 0 ? GOALS.filter((goal) => only.includes(goal.id)) : GOALS;

const rows = [];
let failures = 0;

for (const goal of goals) {
  const home = mkdtempSync(join(tmpdir(), "zymail-goal-"));
  // The home fixture lives in the harness now, not here. It used to be copied
  // into this probe, and the copy drifted: the harness went on to measure
  // goals without a recipient policy or an import root, so six goals scored
  // zero here and in the section 7 numbers at the same time. One function,
  // both callers.
  provisionBenchHome(home, ROOT);
  seed(home, 35, ROOT);

  // Refuse to run against anything but the temporary home.
  //
  // The check has to happen in a child process with `ZYMAIL_HOME` set
  // explicitly. Importing `src/db/index.js` here would resolve the data
  // directory once, at import time, from whatever the ambient home was — so a
  // guard written that way inspects the real mailbox while the goals
  // themselves correctly run against the temporary one. That is precisely the
  // mistake recorded in `probe-bench-seed.mjs`, in the one place it would
  // matter most.
  const check = spawnSync(process.execPath, [
    "--input-type=module", "-e",
    `import { getDb } from ${JSON.stringify(join(ROOT, "src/db/index.js"))};
     const row = getDb().prepare("PRAGMA database_list").all().find((r) => r.name === "main");
     process.stdout.write(String(row?.file ?? ""));`,
  ], { cwd: ROOT, env: { ...process.env, ZYMAIL_HOME: home }, encoding: "utf8" });
  const resolved = (check.stdout || "").trim();
  if (!resolved.startsWith(realpathSync(home))) {
    rmSync(home, { recursive: true, force: true });
    process.stderr.write(`refusing to run ${goal.id}: resolved database is ${resolved || "unknown"}\n`);
    process.exit(1);
  }

  const agent = makeAgent(home, ROOT);
  let result;
  try {
    result = await goal.script(agent);
  } catch (error) {
    result = { ok: false, detail: `threw ${error.message}` };
  }
  agent.cleanup();
  rmSync(home, { recursive: true, force: true });

  if (!result?.ok) failures += 1;
  rows.push({ id: goal.id, ok: Boolean(result?.ok), detail: result?.detail ?? "", calls: agent.roundTrips });
}

for (const row of rows) {
  process.stdout.write(
    `${row.ok ? "ok  " : "FAIL"} ${row.id} — ${row.detail} (${row.calls} call${row.calls === 1 ? "" : "s"})\n`,
  );
}
process.stdout.write(`\n${rows.length - failures}/${rows.length} goals reached their end state\n`);
process.exitCode = failures === 0 ? 0 : 1;
