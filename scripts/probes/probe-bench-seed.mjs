/**
 * Does the benchmark fixture contain what the scenarios claim to measure?
 *
 * The scenarios for thread reading, reply, forward, recall and attachments are
 * defined against rows the original flat mailbox did not have: no thread_id, no
 * outbound direction, no api_mid, no attachment. Those rows were added to the
 * seed, and a fixture that silently inserts nothing is the worst possible
 * outcome — every one of those goals would then fail for a reason that has
 * nothing to do with the product, and the failure would read as a regression.
 *
 * So the fixture is asserted directly. This runs `seed()` against a temp home
 * and checks the shape the goals depend on. It builds a database; it does not
 * run the test suite, a model, or anything that touches the network.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const home = mkdtempSync(join(tmpdir(), "zymail-bench-seed-"));
// macOS resolves `/var` to `/private/var`, so `mkdtemp` hands back a path that
// differs textually from the one SQLite reports back. Comparing the raw strings
// makes the guard below reject a correct location, so both sides are resolved
// to their real paths first.
const realHome = realpathSync(home);

// `ZYMAIL_HOME` must be set before anything under `src/` is imported.
//
// The path helpers resolve the data directory at module load, so assigning
// `process.env.ZYMAIL_HOME` afterwards leaves the real `~/.zymail` as the
// resolved location and every query in this probe silently reads the user's
// actual mailbox. That is not a hypothetical: an earlier version of this file
// set the variable after the imports and duly reported real attachment
// filenames from the live database while reporting the fixture as empty.
//
// A probe that measures a fixture must not be able to read anything else, so
// the guard is explicit rather than a comment: if the resolved database is not
// under the temp home, this aborts before querying.
process.env.ZYMAIL_HOME = home;

const { seed } = await import(`${ROOT}/scripts/measure-agent-efficiency.js`);
const { getDb, closeDb } = await import(`${ROOT}/src/db/index.js`);

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

let seedError = null;
try {
  seed(home, 35, ROOT);
} catch (error) {
  seedError = error.message;
}
check("the seed runs without throwing", seedError === null, seedError || "ok");

if (seedError === null) {
  const db = getDb();
  // Read the resolved location back out of the database itself rather than
  // trusting the assignment above.
  const resolved = db.prepare("PRAGMA database_list").all().find((row) => row.name === "main")?.file;
  check("the probe reads the temp home, never the real mailbox",
    typeof resolved === "string" && resolved.startsWith(realHome),
    resolved || "unknown");

  if (typeof resolved !== "string" || !resolved.startsWith(realHome)) {
    closeDb();
    rmSync(home, { recursive: true, force: true });
    process.stderr.write(`refusing to query a database outside the temp home: ${resolved}\n`);
    process.exit(1);
  }

  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);

  // The conversation, which C05 (thread reading), C18 (reply) and C19 (forward)
  // are defined against.
  const thread = all(
    "SELECT message_id, api_mid, subject FROM emails WHERE thread_id = ? ORDER BY date",
    "thread-bench-0001",
  );
  check("a three-message thread exists", thread.length === 3, `${thread.length} rows in thread-bench-0001`);
  check("every thread row carries an api_mid", thread.every((r) => r.api_mid),
    thread.map((r) => r.api_mid).join(","));
  check("the thread is linked by in_reply_to", Boolean(one(
    "SELECT 1 AS ok FROM emails WHERE in_reply_to = ?", "bench-root@example.invalid",
  )), "a reply points at the root");

  // The outbound message, without which reply/forward/recall have no subject.
  const sent = one("SELECT id, api_mid FROM emails WHERE direction = ?", "outbound");
  check("an outbound sent message exists", Boolean(sent), sent ? `id=${sent.id} api_mid=${sent.api_mid}` : "none");
  check("the sent message carries an api_mid", Boolean(sent?.api_mid), sent?.api_mid || "none");

  // The attachment, which C13 (attachment reading) reads.
  const attachment = one(
    "SELECT a.id, a.filename, a.remote_id, a.size FROM attachments a JOIN emails e ON e.id = a.email_id WHERE e.has_attachment = 1",
  );
  check("an attachment is attached to an email", Boolean(attachment),
    attachment ? `${attachment.filename} ${attachment.size}B` : "none");

  // The pre-existing fixture must survive the additions, or the six goals
  // already in the harness change meaning.
  check("the original contact is still there", Boolean(one(
    "SELECT 1 AS ok FROM oab_contacts WHERE name = ?", "示例联系人",
  )), "示例联系人");
  check("the original action item is still there", Boolean(one(
    "SELECT 1 AS ok FROM action_items WHERE email_id = 1",
  )), "action on email 1");
  check("the flat synthetic mailbox is still seeded", one(
    "SELECT COUNT(*) AS n FROM emails WHERE message_id LIKE 'mcp-bench-%'",
  ).n === 35, "35 synthetic rows");

  // The knowledge entry, written through the real service. Asserted rather
  // than assumed: if the service call had been swallowed, every knowledge
  // scenario would report "no entries" and read as a product failure.
  const entry = one("SELECT entry_id, current_revision_id, version FROM knowledge_entries LIMIT 1");
  check("a knowledge entry exists", Boolean(entry),
    entry ? `${entry.entry_id} v${entry.version}` : "none");
  check("the knowledge entry has a current revision", Boolean(entry?.current_revision_id),
    entry?.current_revision_id || "none");
  check("the knowledge revision chain is recorded", one(
    "SELECT COUNT(*) AS n FROM knowledge_revisions WHERE entry_id = ?", entry?.entry_id ?? "",
  ).n === 1, "one revision");

  closeDb();
}

rmSync(home, { recursive: true, force: true });

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  process.stdout.write(`${item.ok ? "ok  " : "FAIL"} ${item.name}${item.detail ? ` — ${item.detail}` : ""}\n`);
}
process.stdout.write(`\n${results.length - failed.length}/${results.length}\n`);
process.exitCode = failed.length === 0 ? 0 : 1;
