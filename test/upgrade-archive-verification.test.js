import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { loadSourceCatalog } from "../src/upgrade/catalog.js";
import { prepareUpgrade, verifyPreparedUpgrade } from "../src/upgrade/service.js";
import { withCandidateJob } from "./helpers/upgrade-command-fixture.js";

const resourceName = "historical-attachment.txt";
const resourceContent = "isolated historical attachment";

test("archive verification reads the sealed backup files when the source lacks newer resource tables", async () => {
  await withCandidateJob(async ({ paths, jobRoot, input, policy, build, catalog }) => {
    assert.equal(input.from.route, "archive-and-install");
    const options = { paths, source: input.from, policy, build, jobRoot, catalog };
    const prepared = await prepareUpgrade(options);
    const readReport = () => JSON.parse(readFileSync(join(jobRoot, "verification.json"), "utf8"));
    const report = readReport();
    assert.equal(prepared.phase, "verified");
    assert.ok(report.checks.some(({ id, ok }) => id === "archive_destination_empty" && ok));

    const { backup } = JSON.parse(readFileSync(join(jobRoot, "snapshot.json"), "utf8"));
    const resource = backup.manifest.files.find(({ kind, relative_path }) =>
      kind === "attachments" && relative_path === resourceName);
    assert.ok(resource);
    const retainedFile = join(backup.backup_dir, resource.backup_path);
    assert.equal(readFileSync(retainedFile, "utf8"), resourceContent);

    writeFileSync(retainedFile, "corrupted archived attachment");
    const reverified = await verifyPreparedUpgrade(options);
    assert.equal(reverified.ok, false);
    assert.ok(reverified.blocking_errors.some(({ code }) => code === "UPGRADE_RESOURCE_UNAVAILABLE"));
    const acceptance = JSON.parse(readFileSync(join(jobRoot, "acceptance.json"), "utf8"));
    assert.equal(acceptance.acceptance_hash, undefined);
  }, {
    sourceVersion: loadSourceCatalog().releases.at(-1).version,
    variant: "fresh",
    archiveOldData: true,
    prepareSource({ home }) {
      const database = join(home, "data", "mail.db");
      rmSync(database);
      const db = createDatabase(database);
      try {
        db.exec(`CREATE TABLE emails (id INTEGER PRIMARY KEY, subject TEXT);
          INSERT INTO emails VALUES (1, 'old synthetic mail');`);
      } finally { db.close(); }
      const attachments = join(home, "data", "attachments");
      mkdirSync(attachments, { recursive: true });
      writeFileSync(join(attachments, resourceName), resourceContent);
    },
  });
});
