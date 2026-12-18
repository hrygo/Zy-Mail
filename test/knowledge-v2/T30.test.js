/**
 * T30 -- the release gate, and the gate's own gate.
 *
 * Two things are worth testing about a release gate and nothing else. First,
 * that it runs against the real product and answers the claim: seven knowledge
 * tables, fifty-one ordinary tables, none of the thirty-four retired names.
 * Second, that it *fails* when the claim is false -- a gate that only ever says
 * yes is a comment, and the failure it is written to catch (a table that comes
 * back, or an unknown table that rides in beside the fifty-one) is exactly the
 * kind that would otherwise be found by a user.
 *
 * The wiring is asserted too, because an unwired gate is another version of the
 * same problem: `verify` has to name it, CI has to run it on the supported Node
 * lines, and the installed artifact has to be checked rather than the checkout.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// T30's own command does not set ZYMAIL_HOME; point this process at a temporary
// root before any project module is imported. When the knowledge-v2 runner
// already chose one, that choice stands.
const ownsHome = !process.env.ZYMAIL_HOME;
if (ownsHome) process.env.ZYMAIL_HOME = mkdtempSync(join(tmpdir(), "zymail-t30-"));
after(() => {
  if (ownsHome && process.env.ZYMAIL_HOME) rmSync(process.env.ZYMAIL_HOME, { recursive: true, force: true });
});

const { createDatabase } = await import("../../src/db/driver.js");
const { initSchema } = await import("../../src/db/index.js");
const { KNOWLEDGE_V2_TABLES, SCHEMA_V2_TABLE_COUNT } = await import("../../src/db/schema-v2.js");
const { RETIRED_TABLE_NAMES } = await import("../../src/migration-v2/verify.js");
const { assertMoment, inspectTables, runKnowledgeValidation } = await import("../../scripts/knowledge-v2/validate.js");
const { inspectInstalledEpoch } = await import("../../scripts/verify-release.js");

const read = (relative) => readFileSync(resolve(REPO_ROOT, relative), "utf8");
const temporalHome = () => mkdtempSync(join(tmpdir(), "zymail-t30-installed-"));

describe("T30 the storage claim is checked where it can fail", () => {
  it("counts seven knowledge tables and fifty-one ordinary ones after every entry point", async () => {
    const report = await runKnowledgeValidation();
    assert.equal(report.ok, true, JSON.stringify(report.failures));
    assert.equal(report.epoch, 2);
    assert.equal(report.counts.knowledge_tables, KNOWLEDGE_V2_TABLES.length);
    assert.equal(report.counts.knowledge_tables, 7);
    assert.equal(report.counts.baseline_tables, SCHEMA_V2_TABLE_COUNT);
    assert.equal(report.counts.baseline_tables, 51);
    assert.equal(report.counts.retired_names_checked, RETIRED_TABLE_NAMES.length);
    assert.equal(report.counts.retired_names_checked, 34);
    assert.ok(report.counts.mail_fts_tables.length > 0, "the mail index is the one family allowed to add tables");

    // Every moment in the sweep, not just the first and last: search, export,
    // context, attachment read and doctor each get their own count, because a
    // lazy initialiser belongs to one of them.
    for (const [moment, seen] of Object.entries(report.moments)) {
      assert.deepEqual(seen.retired_present, [], `${moment} resurrected a retired table`);
      assert.deepEqual(seen.unknown, [], `${moment} created a table the baseline does not describe`);
      assert.equal(seen.baseline_count, SCHEMA_V2_TABLE_COUNT, `${moment} changed the ordinary table count`);
    }
    assert.deepEqual(Object.keys(report.moments), [
      "fresh", "after_search", "after_export", "after_context", "after_attachment", "after_doctor", "after_mail_fts",
    ]);
  });

  it("fails when a retired table comes back or an unknown table arrives", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    try {
      const clean = inspectTables(db);
      assert.deepEqual(clean.retired_present, []);
      assert.deepEqual(clean.unknown, []);
      assert.equal(clean.baseline_count, SCHEMA_V2_TABLE_COUNT);

      // The two failures counting to 51 cannot see on its own.
      db.exec("CREATE TABLE knowledge_candidates (candidate_id TEXT PRIMARY KEY)");
      db.exec("CREATE TABLE surprise_sidecar (value TEXT)");

      const tampered = inspectTables(db);
      assert.deepEqual(tampered.retired_present, ["knowledge_candidates"]);
      assert.deepEqual(tampered.unknown, ["surprise_sidecar"]);
      assert.equal(tampered.baseline_count, SCHEMA_V2_TABLE_COUNT + 2);

      const checks = [];
      const failures = [];
      assertMoment(db, "tampered", checks, failures);
      assert.ok(failures.includes("tampered:retired_tables_absent"), JSON.stringify(failures));
      assert.ok(failures.includes("tampered:no_unknown_tables"), JSON.stringify(failures));
      assert.ok(failures.includes("tampered:baseline_table_count"), JSON.stringify(failures));
      assert.equal(checks.filter((check) => check.ok).length > 0, true, "the healthy checks still report");
    } finally {
      db.close();
    }
  });

  it("reads the epoch out of the database an installed artifact created", () => {
    const home = temporalHome();
    try {
      const dbPath = join(home, "data", "mail.db");
      mkdirSync(join(home, "data"), { recursive: true });
      const db = createDatabase(dbPath);
      initSchema(db);
      db.close();

      const observed = inspectInstalledEpoch(dbPath);
      assert.equal(observed.state, "v2");
      assert.equal(observed.epoch, 2);
      assert.deepEqual(observed.missing, []);
      assert.deepEqual(observed.problems, []);
      assert.equal(observed.knowledge_tables, 7);
      assert.equal(observed.ordinary_tables, SCHEMA_V2_TABLE_COUNT);

      // A build that shipped the previous epoch fails the gate instead of
      // being reported as a successful install.
      assert.throws(
        () => inspectInstalledEpoch(join(home, "data", "absent.db")),
        /the installed product did not create its database/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("T30 the gate is wired into what actually runs", () => {
  it("names the storage gate and the acceptance suite in the unified verification", () => {
    const verify = read("scripts/verify.js");
    assert.match(verify, /"Knowledge V2 storage gate"/);
    assert.match(verify, /"scripts\/knowledge-v2\/validate\.js"/);
    assert.match(verify, /"Knowledge V2 acceptance suite"/);
    assert.match(verify, /"test:knowledge-v2"/);
    // The step that predates this change has to survive alongside it.
    assert.match(verify, /upgrade boundary/i);
  });

  it("runs the storage and CLI compatibility checks on the minimum Node.js in hosted CI", () => {
    const ci = read(".github/workflows/ci.yml");
    assert.match(ci, /node-version: "24\.x"[\s\S]*?run: npm run test:webui/);
    assert.match(ci, /node-version: "22\.16\.0"[\s\S]*?- name: Verify SQLite and CLI on minimum Node\.js/);
    assert.match(ci, /- name: Verify SQLite and CLI on minimum Node\.js[\s\S]*?run: \|\s+node scripts\/knowledge-v2\/validate\.js\s+node --test test\/cli-strict-input\.test\.js test\/cli-envelope-single-shape\.test\.js/);
    assert.match(read("scripts/ci.js"), /node\("Knowledge storage", "scripts\/knowledge-v2\/validate\.js"\)/);
  });

  it("publishes the two scripts the gate is invoked by", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.scripts["test:knowledge-v2"], "node scripts/knowledge-v2/test.js");
    assert.equal(pkg.scripts["validate:knowledge-v2"], "node scripts/knowledge-v2/validate.js");
  });

  it("checks the installed artifact rather than the checkout", () => {
    const release = read("scripts/verify-release.js");
    assert.match(release, /inspectInstalledEpoch/);
    assert.match(release, /the installed database is not the epoch-2 baseline/);
  });

  it("ships a release checklist that covers every gate and names the 10k bar", () => {
    const checklist = read("docs/reports/2026-10-03-knowledge-v2/release-checklist.md");
    for (let index = 1; index <= 11; index += 1) {
      const id = `G${String(index).padStart(2, "0")}`;
      assert.ok(checklist.includes(id), `the checklist names ${id}`);
    }
    assert.match(checklist, /10k/, "the release target is the 10k standard set");
    assert.match(checklist, /100k/, "the checklist states what the 100k run is not");
  });
});
