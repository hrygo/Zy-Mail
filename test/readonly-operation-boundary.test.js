import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initLegacySchema, initSchema } from "../src/db/index.js";
import { openReadOnlyDb, ReadOnlyDbError, withReadSnapshot } from "../src/db/read-only.js";
import { readMigrationState } from "../src/db/migrations/runner.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createHash } from "node:crypto";

const ROOT = resolve(import.meta.dirname, "..");

function seedHome({ emails = 3, delivery = false, deliveryStage = "verified" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-readonly-"));
  const dbPath = join(home, "data", "mail.db");
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDatabase(dbPath);
  initSchema(db);
  const insert = db.prepare(
    "INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction) VALUES (?,?,?,?,?,?)",
  );
  for (let index = 1; index <= emails; index += 1) {
    insert.run(
      `m${index}@example.invalid`,
      `Subject ${index}`,
      `sender${index}@example.invalid`,
      `2026-09-2${index}T09:00:00+08:00`,
      `body ${index}`,
      "inbound",
    );
  }
  let seeded = null;
  if (delivery) {
    // A real durable attempt, so `query delivery` has something to read on
    // the read-only path without any send.
    const draftId = newPublicId("dr");
    const revisionId = newPublicId("dv");
    const approvalId = newPublicId("req");
    const requestId = newPublicId("req");
    const deliveryId = newPublicId("req");
    const hash = `sha256:${createHash("sha256").update(draftId).digest("hex")}`;
    const at = new Date().toISOString();
    db.prepare("INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at) VALUES (?, 1, 'sent', ?, ?)").run(draftId, at, at);
    db.prepare("INSERT INTO mail_draft_revisions (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json, subject, html_body, mode, created_by, created_at) VALUES (?, ?, 1, ?, ?, '[]', '[]', 'subject', '<p>body</p>', 'new', 'agent:compose', ?)").run(revisionId, draftId, hash, JSON.stringify(["a@example.test"]), at);
    db.prepare("UPDATE mail_drafts SET current_revision_id = ?, approved_revision_id = ?, approved_content_hash = ? WHERE draft_id = ?").run(revisionId, revisionId, hash, draftId);
    db.prepare("INSERT INTO mail_approval_requests (request_id, draft_id, revision_id, content_hash, policy_fingerprint, requested_actor, purpose, status, created_at, expires_at, approved_at, approved_by) VALUES (?, ?, ?, ?, 'test', 'agent:compose', 'mcp_send', 'approved', ?, ?, ?, 'local_user')").run(approvalId, draftId, revisionId, hash, at, at, at);
    db.prepare("INSERT INTO mail_delivery_attempts (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash, actor, stage, created_at, updated_at, server_api_mid, server_rfc_message_id) VALUES (?, ?, ?, ?, ?, ?, 'agent:compose', ?, ?, ?, 'api-mid', '<rfc@example.test>')").run(deliveryId, requestId, draftId, revisionId, approvalId, hash, deliveryStage, at, at);
    seeded = { deliveryId, requestId, draftId };
  }
  db.close();
  return { home, dbPath, delivery: seeded };
}

/**
 * A real installation from the previous epoch: the database the authorized
 * offline migration has not converted yet. That is the not-ready state epoch 2
 * actually puts a reader in -- a fresh install is born current, and a V2
 * database cannot be "pending" because there is only the one baseline.
 */
function seedLegacyHome({ emails = 3 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "zymail-readonly-legacy-"));
  const dbPath = join(home, "data", "mail.db");
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDatabase(dbPath);
  initLegacySchema(db, { appVersion: "1.17.14" });
  const insert = db.prepare(
    "INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction) VALUES (?,?,?,?,?,?)",
  );
  for (let index = 1; index <= emails; index += 1) {
    insert.run(
      `legacy-${index}@example.invalid`,
      `Legacy subject ${index}`,
      `legacy${index}@example.invalid`,
      `2026-09-2${index}T09:00:00+08:00`,
      `legacy body ${index}`,
      "inbound",
    );
  }
  db.close();
  return { home, dbPath };
}

function runQuery(home, args) {
  return spawnSync(
    process.execPath,
    [join(ROOT, "scripts/pipeline/query-emails.js"), ...args],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, ZYMAIL_HOME: home, NO_COLOR: "1" } },
  );
}

/**
 * Run one read through the CLI and return its envelope.
 *
 * The boundary under test belongs to the read path, not to any particular
 * surface: a read that initializes a mailbox, migrates a schema or repairs an
 * attempt is wrong whichever door it came through. Driving it through the CLI
 * keeps the assertion about the product rather than about a retired transport.
 */
function runRead(home, args) {
  const result = spawnSync(process.execPath, [join(ROOT, "bin/zy-mail.js"), ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: join(home, "host-home"),
      CODEX_HOME: join(home, "host-home", ".codex"),
      ZYMAIL_HOME: home,
      NO_COLOR: "1",
    },
  });
  // A refused read is a legitimate outcome here (a missing or unconverted
  // mailbox is exactly what some of these tests set up), so the envelope is
  // what gets asserted rather than the exit code.
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.side_effects.local_write, false, `${args.join(" ")} declared a local write`);
  return envelope;
}

function regularFiles(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

function businessTableFingerprint(dbPath) {
  const db = createDatabase(dbPath, { readonly: true });
  try {
    return {
      migrations: db.prepare("SELECT id, checksum FROM schema_migrations ORDER BY id").all(),
      tables: db.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all(),
      emails: db.prepare("SELECT COUNT(*) AS count FROM emails").get().count,
      generation: db.prepare("SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'").get(),
    };
  } finally {
    db.close();
  }
}

test("read-only queries do not migrate, seed, or otherwise write the mailbox", () => {
  const { home, dbPath } = seedHome();
  try {
    const before = businessTableFingerprint(dbPath);
    const mtimeBefore = statSync(dbPath).mtimeMs;

    // A full read-only sweep, including the search that touches the generation
    // counter and the paths that would have called initSchema before.
    for (const args of [
      ["stats"],
      ["search", "--limit", "2"],
      ["search", "--limit", "2", "--keyword", "Subject"],
      ["show", "1"],
      ["thread", "1"],
      ["actions"],
      ["senders"],
      ["related", "1"],
    ]) {
      const result = runQuery(home, args);
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
      JSON.parse(result.stdout);
    }

    const after = businessTableFingerprint(dbPath);
    assert.deepEqual(after.migrations, before.migrations, "schema_migrations must be untouched");
    assert.deepEqual(after.tables, before.tables, "no table may be created or altered");
    assert.equal(after.emails, before.emails, "no mail row may be inserted");
    assert.deepEqual(after.generation, before.generation, "the generation counter must not move");
    assert.equal(statSync(dbPath).mtimeMs, mtimeBefore, "the database file must not be rewritten");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("query delivery reads a real attempt without writing anything", () => {
  const { home, dbPath, delivery } = seedHome({ delivery: true });
  try {
    const before = businessTableFingerprint(dbPath);
    const mtimeBefore = statSync(dbPath).mtimeMs;

    for (const args of [
      ["delivery", delivery.deliveryId],
      ["delivery", "--request-id", delivery.requestId],
      ["delivery", "--draft-id", delivery.draftId],
    ]) {
      const result = runQuery(home, args);
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
      const dto = JSON.parse(result.stdout);
      assert.equal(dto.source, "attempt");
      assert.equal(dto.stage, "verified");
    }

    const after = businessTableFingerprint(dbPath);
    assert.deepEqual(after.migrations, before.migrations, "schema_migrations must be untouched");
    assert.deepEqual(after.tables, before.tables, "no table may be created or altered");
    assert.equal(after.emails, before.emails, "no mail row may be inserted");
    assert.equal(statSync(dbPath).mtimeMs, mtimeBefore, "the database file must not be rewritten");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an uninitialized mailbox reports DB_NOT_INITIALIZED instead of creating a database", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-readonly-empty-"));
  try {
    const result = runQuery(home, ["search", "--limit", "5"]);
    assert.equal(result.status, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.error, "DB_NOT_INITIALIZED");
    assert.equal(payload.retryable, false);
    assert.equal(payload.next_action.code, "RUN_MAINTENANCE_COMMAND");
    // The whole point of the boundary: reading must not materialize a mailbox.
    assert.equal(existsSync(join(home, "data", "mail.db")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a database from the previous epoch reports DB_SCHEMA_NOT_READY and never migrates on the read path", () => {
  const { home, dbPath } = seedLegacyHome();
  try {
    const state = readMigrationState({ dbPath });
    assert.equal(state.status, "migration_required");

    const before = businessTableFingerprint(dbPath);
    const result = runQuery(home, ["search", "--limit", "5"]);
    assert.equal(result.status, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.error, "DB_SCHEMA_NOT_READY");
    assert.equal(payload.details.migration_status, "migration_required");
    // The read answers with a summary, not the whole pending list; the V1
    // chain is not what a reader is told to run any more.
    assert.equal(payload.details.pending_count, 0);
    assert.deepEqual(payload.details.pending_sample, []);
    assert.equal(Object.hasOwn(payload.details, "pending_ids"), false);
    // Still the same shape after the read attempt: the read path neither ran
    // the V1 chain nor converted the database.
    assert.equal(readMigrationState({ dbPath }).status, "migration_required");
    assert.deepEqual(businessTableFingerprint(dbPath), before);
    assert.deepEqual(readdirSync(join(home, "data")).sort(), ["mail.db"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("openReadOnlyDb refuses a writable handle and does not accept writes", () => {
  const { home, dbPath } = seedHome();
  try {
    const db = openReadOnlyDb(dbPath);
    assert.throws(
      () => db.prepare("INSERT INTO emails(message_id, subject) VALUES ('x', 'y')").run(),
      /readonly|read.only/i,
    );
    db.close();
    assert.throws(() => openReadOnlyDb(join(home, "data", "missing.db")), (error) => {
      assert.ok(error instanceof ReadOnlyDbError);
      assert.equal(error.code, "DB_NOT_INITIALIZED");
      return true;
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("withReadSnapshot commits on success and rolls back on failure", () => {
  const { dbPath } = seedHome();
  const db = openReadOnlyDb(dbPath);
  try {
    const seen = withReadSnapshot(db, () => db.prepare("SELECT COUNT(*) AS count FROM emails").get().count);
    assert.equal(seen, 3);
    assert.throws(
      () => withReadSnapshot(db, () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    // The failed snapshot rolled back, so the connection is still usable.
    assert.equal(withReadSnapshot(db, () => db.prepare("SELECT COUNT(*) AS count FROM emails").get().count), 3);
  } finally {
    db.close();
  }
});

test("capabilities report a missing mailbox without initializing it", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-full-mcp-empty-"));
  try {
    const result = runRead(home, ["capabilities"]);
    assert.equal(result.status, "ready");
    assert.equal(result.data.mailbox_db_present, false);
    assert.equal(result.data.mailbox_reachable, false);
    assert.deepEqual(regularFiles(home), [], "capabilities must not create state files");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a mail read cannot materialize an empty mailbox", () => {
  const home = mkdtempSync(join(tmpdir(), "zymail-full-mcp-search-"));
  try {
    const result = runRead(home, ["query", "search", "--limit", "2"]);
    assert.equal(result.status, "failed");
    // The domain reason travels in `data.error`; `code` is the transport-level
    // outcome shared by every failed command, and asserting on it hides which
    // check refused.
    assert.equal(result.data.error, "DB_NOT_INITIALIZED");
    assert.deepEqual(regularFiles(home), [], "a read must not create state files");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reads report an unconverted database and preserve it", () => {
  const { home, dbPath } = seedLegacyHome();
  try {
    const before = businessTableFingerprint(dbPath);
    const filesBefore = regularFiles(home);
    const mtimeBefore = statSync(dbPath).mtimeMs;
    assert.equal(readMigrationState({ dbPath }).status, "migration_required");

    const capabilities = runRead(home, ["capabilities"]);
    assert.equal(capabilities.data.mailbox_db_present, true);
    assert.equal(capabilities.data.mailbox_reachable, false);
    const search = runRead(home, ["query", "search", "--limit", "2"]);
    assert.equal(search.status, "failed");
    assert.equal(search.data.error, "DB_SCHEMA_NOT_READY");
    assert.deepEqual(businessTableFingerprint(dbPath), before);
    assert.deepEqual(regularFiles(home), filesBefore, "reads must not create migration backups");
    assert.equal(statSync(dbPath).mtimeMs, mtimeBefore);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reads retain a nonempty mailbox without mutating its state", () => {
  const { home, dbPath } = seedHome({ delivery: true });
  try {
    const before = businessTableFingerprint(dbPath);
    const mtimeBefore = statSync(dbPath).mtimeMs;
    const capabilities = runRead(home, ["capabilities"]);
    assert.equal(capabilities.data.mailbox_db_present, true);
    assert.equal(capabilities.data.mailbox_reachable, true);
    const search = runRead(home, ["query", "search", "--limit", "2"]);
    assert.equal(search.status, "ready");
    assert.equal(search.data.results.length, 2, "the read must still return real data");
    assert.deepEqual(businessTableFingerprint(dbPath), before);
    assert.equal(statSync(dbPath).mtimeMs, mtimeBefore);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a query reports an unknown delivery outcome without repairing it", () => {
  const { home, dbPath, delivery } = seedHome({ delivery: true, deliveryStage: "unknown" });
  try {
    const mtimeBefore = statSync(dbPath).mtimeMs;
    const read = runQuery(home, ["delivery", delivery.deliveryId]);
    assert.equal(read.status, 0, read.stderr);
    const dto = JSON.parse(read.stdout);
    // Reading is not reconciling: an unknown outcome stays unknown until the
    // reconcile path asks the server, and a read must not guess in its place.
    assert.equal(dto.stage, "unknown");
    const reader = openReadOnlyDb(dbPath);
    try {
      assert.equal(
        reader.prepare("SELECT stage FROM mail_delivery_attempts WHERE delivery_id = ?").get(delivery.deliveryId).stage,
        "unknown",
      );
    } finally {
      reader.close();
    }
    assert.equal(statSync(dbPath).mtimeMs, mtimeBefore);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
