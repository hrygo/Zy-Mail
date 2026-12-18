import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { targetSchemaIdentity } from "../src/upgrade/v2.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function run(home, args) {
  return spawnSync(process.execPath, [CLI, "migrate", ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" },
  });
}

test("public migrate command creates a fresh install as epoch 2 and then stays read-only current", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-migrate-cli-"));
  const first = run(home, ["--repair"]);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(first.status, 0);
  assert.equal(firstPayload.status, "ready");
  // A fresh install has nothing to lose, so there is no backup to take: the
  // database did not exist a moment ago. Building it is still a local write,
  // and the report has to say so rather than answer "current, nothing done".
  assert.equal(firstPayload.code, "MIGRATION_APPLIED");
  assert.equal(firstPayload.side_effects.local_write, true);
  assert.equal(firstPayload.data.report.epoch, 2);
  assert.equal(firstPayload.data.report.applied_ids[0], "epoch-2-knowledge-v2");
  assert.equal(firstPayload.data.report.applied_ids.at(-1), targetSchemaIdentity().migration_head,
    "a fresh install applies the whole epoch-2 chain");
  assert.equal(firstPayload.data.report.backup_path, null);
  assert.ok(existsSync(join(home, "data", "mail.db")));

  const second = run(home, ["--repair"]);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(second.status, 0);
  assert.equal(secondPayload.code, "MIGRATION_CURRENT");
  assert.equal(secondPayload.side_effects.local_write, false);
  assert.equal(secondPayload.data.state.status, "current");
  assert.equal(secondPayload.data.report.applied_ids.length, 0);

  rmSync(home, { recursive: true, force: true });
});
