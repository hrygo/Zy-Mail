import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const isolatedHome = mkdtempSync(join(tmpdir(), "zymail-legacy-rev-home-"));
process.env.ZYMAIL_HOME = isolatedHome;
after(() => {
  rmSync(isolatedHome, { recursive: true, force: true });
});

const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");
const { JOB_KIND_MAP, buildJobs } = await import("../src/migration-v2/mappers/operations.js");
const { detectV2Writes } = await import("../src/migration-v2/rollback.js");

describe("migration-v2 legacy knowledge_revision retirement and rollback detection (#2)", () => {
  it("retires legacy knowledge_revision jobs to cancelled instead of pending queue work", () => {
    assert.equal(JOB_KIND_MAP.knowledge_revision.retirePending, true);
    const built = buildJobs([
      {
        job_id: "job_legacy_rev_1",
        kind: "knowledge_revision",
        status: "pending",
        attempt: 0,
        max_attempts: 3,
        dedupe_key: "krev:1",
        payload_hash: "sha256:abc",
        aggregate_id: "ke_1",
        aggregate_version: 1,
        payload_json: "{}",
        run_after: "2026-09-15T00:00:00.000Z",
        created_at: "2026-09-15T00:00:00.000Z",
        updated_at: "2026-09-15T00:00:00.000Z",
      },
      {
        job_id: "job_legacy_rev_ok",
        kind: "knowledge_revision",
        status: "succeeded",
        attempt: 1,
        max_attempts: 3,
        dedupe_key: "krev:2",
        payload_hash: "sha256:def",
        aggregate_id: "ke_2",
        aggregate_version: 1,
        payload_json: "{}",
        run_after: null,
        created_at: "2026-09-15T00:00:00.000Z",
        updated_at: "2026-09-15T00:00:00.000Z",
      },
    ]);
    assert.deepEqual(built.blockers, []);
    assert.equal(built.records.length, 2);
    assert.equal(built.records[0].action, "legacy_revision");
    assert.equal(built.records[0].status, "cancelled");
    assert.equal(built.records[0].effect_state, "none");
    assert.equal(built.records[0].next_run_at, null);
    assert.equal(built.records[1].status, "succeeded");
    assert.equal(built.records[1].effect_state, "applied");
  });

  it("ignores pre-activation legacy_revision/pending rows in detectV2Writes while blocking genuine post-activation pending work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zymail-legacy-rev-rollback-"));
    const dbPath = join(dir, "mail.db");
    const activatedAt = "2026-11-24T10:00:00.000Z";
    try {
      const db = createDatabase(dbPath);
      initSchema(db);
      db.prepare(`
        INSERT INTO workspace_operations (
          operation_id, scope_id, principal_id, kind, action, request_key, request_hash,
          status, effect_state, request_json, attempt, max_attempts, created_at, updated_at
        ) VALUES (
          'op_legacy_1', 'local', 'local_user', 'knowledge_write', 'legacy_revision', 'krev:1', 'sha256:abc',
          'pending', 'none', '{}', 0, 3, '2026-09-15T00:00:00.000Z', '2026-09-15T00:00:00.000Z'
        )
      `).run();
      db.close();

      const beforeWrite = await detectV2Writes({ database_path: dbPath, activated_at: activatedAt });
      assert.equal(beforeWrite.writes, false);
      assert.equal(beforeWrite.interrupted_operations, 0);

      const db2 = createDatabase(dbPath);
      db2.prepare(`
        INSERT INTO workspace_operations (
          operation_id, scope_id, principal_id, kind, action, request_key, request_hash,
          status, effect_state, request_json, attempt, max_attempts, created_at, updated_at
        ) VALUES (
          'op_new_1', 'local', 'local_user', 'knowledge_write', 'create', 'req_1', 'sha256:def',
          'pending', 'none', '{}', 0, 3, '2026-11-24T10:05:00.000Z', '2026-11-24T10:05:00.000Z'
        )
      `).run();
      db2.close();

      const afterWrite = await detectV2Writes({ database_path: dbPath, activated_at: activatedAt });
      assert.equal(afterWrite.writes, true);
      assert.equal(afterWrite.interrupted_operations, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
