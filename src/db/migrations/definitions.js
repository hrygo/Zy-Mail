import { existsSync } from "node:fs";
import { normalizeStoredAttachmentPaths } from "../../services/attachment-path.js";
import { resolveStoredAttachmentPath, toStoredAttachmentPath } from "../../services/attachment-path.js";
import { paths } from "../../paths.js";
import { upgradeCliUiApproval, verifyCliUiApproval } from "./cli-ui-approval.js";

// This is the stable schema baseline. Subsequent additive/data changes live in
// ordered migrations below rather than being silently mixed into initSchema().
const BASE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS emails (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id    TEXT UNIQUE,
    subject       TEXT NOT NULL,
    from_addr     TEXT,
    from_name     TEXT,
    to_addr       TEXT,
    cc_addr       TEXT,
    date          TEXT,
    text_body     TEXT,
    batch_id      TEXT,
    eml_file      TEXT,
    in_reply_to   TEXT,
    references_hdr TEXT,
    thread_id     TEXT,
    thread_source TEXT CHECK(thread_source IN ('server','header','provisional') OR thread_source IS NULL),
    thread_root_api_mid TEXT,
    thread_updated_at TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_emails_batch ON emails(batch_id);
  CREATE INDEX IF NOT EXISTS idx_emails_from ON emails(from_addr);
  CREATE INDEX IF NOT EXISTS idx_emails_thread ON emails(thread_id);
  CREATE INDEX IF NOT EXISTS idx_emails_date ON emails(date);

  CREATE TABLE IF NOT EXISTS classifications (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id      INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    level         TEXT NOT NULL CHECK(level IN ('P0','P1','P2')),
    intent        TEXT,
    confidence    REAL,
    reasoning     TEXT,
    classified_by TEXT DEFAULT 'rule',
    created_at    TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_class_level ON classifications(level);
  DELETE FROM classifications WHERE id NOT IN (
    SELECT MAX(id) FROM classifications GROUP BY email_id, classified_by
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_class_email_by ON classifications(email_id, classified_by);

  CREATE TABLE IF NOT EXISTS action_items (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id      INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    description   TEXT NOT NULL,
    deadline      TEXT,
    status        TEXT DEFAULT 'pending' CHECK(status IN ('pending','done','skipped')),
    obsidian_task INTEGER DEFAULT 0,
    version       INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_action_status ON action_items(status);
  CREATE INDEX IF NOT EXISTS idx_action_deadline ON action_items(deadline);

  CREATE TABLE IF NOT EXISTS email_triage (
    email_id      INTEGER PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
    state         TEXT NOT NULL CHECK(state IN ('open','handled','snoozed')),
    snoozed_until TEXT,
    version       INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_email_triage_state ON email_triage(state);

  CREATE TABLE IF NOT EXISTS classification_feedback (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id       INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    event_type     TEXT NOT NULL CHECK(event_type IN ('override','reset')),
    previous_level TEXT CHECK(previous_level IN ('P0','P1','P2')),
    new_level      TEXT CHECK(new_level IN ('P0','P1','P2')),
    reason         TEXT,
    rule_version   TEXT,
    actor          TEXT NOT NULL DEFAULT 'local_user',
    created_at     TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_class_feedback_email ON classification_feedback(email_id);

  CREATE TABLE IF NOT EXISTS action_item_events (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    action_item_id       INTEGER NOT NULL REFERENCES action_items(id) ON DELETE CASCADE,
    email_id             INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    event_type           TEXT NOT NULL CHECK(event_type IN ('create','update','complete','skip','reopen')),
    before_json          TEXT,
    after_json           TEXT,
    actor                TEXT NOT NULL DEFAULT 'local_user',
    external_sync_status TEXT DEFAULT 'none',
    created_at           TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_action_events_item ON action_item_events(action_item_id);

  CREATE TABLE IF NOT EXISTS classification_suggestions (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint    TEXT UNIQUE NOT NULL,
    suggestion_type TEXT NOT NULL CHECK(suggestion_type IN ('watched_sender','keyword','routine_downgrade')),
    pattern        TEXT NOT NULL,
    proposed_level TEXT NOT NULL CHECK(proposed_level IN ('P0','P1','P2')),
    evidence_count INTEGER NOT NULL DEFAULT 1,
    status         TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
    created_at     TEXT DEFAULT (datetime('now')),
    decided_at     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_class_suggestions_status ON classification_suggestions(status);

  CREATE TABLE IF NOT EXISTS senders (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email_addr    TEXT UNIQUE NOT NULL,
    name          TEXT,
    dept          TEXT,
    total_sent    INTEGER DEFAULT 0,
    p0_count      INTEGER DEFAULT 0,
    p1_count      INTEGER DEFAULT 0,
    p2_count      INTEGER DEFAULT 0,
    last_seen     TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS runs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at    TEXT NOT NULL,
    finished_at   TEXT,
    batch_id      TEXT,
    input_count   INTEGER DEFAULT 0,
    p0_count      INTEGER DEFAULT 0,
    p1_count      INTEGER DEFAULT 0,
    p2_count      INTEGER DEFAULT 0,
    status        TEXT DEFAULT 'running',
    error         TEXT
  );

  CREATE TABLE IF NOT EXISTS pipeline_cursors (
    pipeline         TEXT PRIMARY KEY CHECK (pipeline IN ('patrol', 'daily')),
    committed_index  INTEGER NOT NULL,
    last_run_id      TEXT,
    last_success_at  TEXT,
    updated_at       TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pipeline_runs (
    run_id        TEXT PRIMARY KEY,
    pipeline      TEXT NOT NULL CHECK (pipeline IN ('patrol', 'daily')),
    start_index   INTEGER NOT NULL,
    end_index     INTEGER NOT NULL,
    input_count   INTEGER NOT NULL DEFAULT 0,
    status        TEXT NOT NULL CHECK (status IN ('staging', 'ready', 'completed', 'failed')),
    briefing_path TEXT,
    created_at    TEXT NOT NULL,
    completed_at  TEXT,
    error         TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pipeline_runs_pipeline ON pipeline_runs(pipeline, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_runs_active ON pipeline_runs(pipeline) WHERE status = 'staging';

  CREATE TABLE IF NOT EXISTS webui_jobs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    type          TEXT NOT NULL CHECK(type IN ('fetch','fetchSent')),
    status        TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','interrupted')),
    started_at    TEXT NOT NULL,
    finished_at   TEXT,
    exit_code     INTEGER,
    log           TEXT DEFAULT '',
    error         TEXT,
    owner_id      TEXT,
    owner_pid     INTEGER,
    heartbeat_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_webui_jobs_status ON webui_jobs(status);
  CREATE INDEX IF NOT EXISTS idx_webui_jobs_started ON webui_jobs(started_at DESC);

  CREATE TABLE IF NOT EXISTS webui_sync_state (
    kind TEXT PRIMARY KEY CHECK(kind IN ('inbound','outbound','session')),
    last_attempt_at TEXT, last_success_at TEXT, next_run_at TEXT,
    consecutive_failures INTEGER DEFAULT 0, last_error TEXT,
    last_inserted_count INTEGER DEFAULT 0, updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS webui_sync_failures (
    kind TEXT NOT NULL CHECK(kind IN ('inbound','outbound')), api_mid TEXT NOT NULL,
    attempts INTEGER DEFAULT 1, last_error TEXT, last_seen_at TEXT NOT NULL,
    PRIMARY KEY(kind, api_mid)
  );
  CREATE TABLE IF NOT EXISTS webui_meta (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now'))
  );
  INSERT OR IGNORE INTO webui_meta (key, value) VALUES ('data_version', '0');

  CREATE TABLE IF NOT EXISTS entities (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    type          TEXT NOT NULL CHECK(type IN ('person','system','project','department')),
    name          TEXT NOT NULL,
    email_addr    TEXT,
    obsidian_path TEXT,
    match_aliases TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    UNIQUE(type, name)
  );
  CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type);
  CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name);

  CREATE TABLE IF NOT EXISTS email_entities (
    email_id      INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    entity_id     INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    role          TEXT,
    PRIMARY KEY(email_id, entity_id)
  );

  CREATE TABLE IF NOT EXISTS attachments (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id      INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    remote_id     TEXT,
    filename      TEXT,
    mime_type     TEXT,
    size          INTEGER,
    parsed_path   TEXT,
    content_summary TEXT,
    category      TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_att_email ON attachments(email_id);
  DROP INDEX IF EXISTS idx_emails_message_id;
  DROP INDEX IF EXISTS idx_class_email;
  DROP INDEX IF EXISTS idx_action_email;
  DROP INDEX IF EXISTS idx_senders_addr;
`;

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function columnExists(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((entry) => entry.name === column);
}

function addColumnIfMissing(db, table, column, definition) {
  if (columnExists(db, table, column)) return false;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    if (!/duplicate column name/i.test(error.message || "") || !columnExists(db, table, column)) throw error;
  }
  return true;
}

function ownerIsAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return true;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

const REQUIRED_TABLES = [
  "emails", "classifications", "action_items", "email_triage", "classification_feedback",
  "action_item_events", "classification_suggestions", "senders", "runs", "pipeline_cursors",
  "pipeline_runs", "webui_jobs", "webui_sync_state", "webui_sync_failures", "webui_meta",
  "entities", "email_entities", "attachments",
];

function verifyTables(db) {
  const missing = REQUIRED_TABLES.filter((table) => !tableExists(db, table));
  return { ok: missing.length === 0, missing };
}

function verifyAdditive(db) {
  const expected = {
    emails: ["api_mid", "source", "archived_at", "html_body", "to_list", "cc_list", "is_read", "local_read_override", "has_attachment", "fetched_via", "thread_source", "thread_root_api_mid", "thread_updated_at", "direction"],
    action_items: ["priority", "feishu_task_id", "version"],
    classifications: ["rule_version", "reason_code", "evidence_json"],
    webui_jobs: ["owner_id", "owner_pid", "heartbeat_at", "trigger"],
    attachments: ["remote_id"],
  };
  const missing = [];
  for (const [table, columns] of Object.entries(expected)) {
    for (const column of columns) if (!columnExists(db, table, column)) missing.push(`${table}.${column}`);
  }
  const requiredIndexes = ["idx_action_email_desc_uniq", "idx_emails_archived", "idx_emails_source", "idx_emails_direction", "idx_webui_jobs_single_running", "idx_emails_api_mid"];
  for (const index of requiredIndexes) {
    if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = ?").get(index)) missing.push(`index:${index}`);
  }
  const ownerlessRunning = Number(db.prepare("SELECT COUNT(*) AS count FROM webui_jobs WHERE status = 'running' AND owner_id IS NULL AND owner_pid IS NULL").get().count || 0);
  if (ownerlessRunning > 0) missing.push(`webui_jobs.ownerless_running:${ownerlessRunning}`);
  for (const row of db.prepare("SELECT id, owner_pid FROM webui_jobs WHERE status = 'running' AND owner_pid IS NOT NULL").all()) {
    if (!ownerIsAlive(row.owner_pid)) missing.push(`webui_jobs.dead_owner:${row.id}`);
  }
  return { ok: missing.length === 0, missing };
}

function verifyPipeline(db) {
  const rows = db.prepare("SELECT pipeline FROM pipeline_cursors WHERE pipeline IN ('patrol', 'daily')").all();
  const pipelines = new Set(rows.map((row) => row.pipeline));
  const invalidDirections = Number(db.prepare("SELECT COUNT(*) AS count FROM emails WHERE direction IS NULL OR direction NOT IN ('inbound', 'outbound')").get().count || 0);
  const staleAttachments = [];
  for (const row of db.prepare("SELECT id, parsed_path FROM attachments WHERE parsed_path IS NOT NULL AND TRIM(parsed_path) <> ''").all()) {
    const localPath = resolveStoredAttachmentPath(row.parsed_path, { root: paths.attachments });
    const portable = localPath && toStoredAttachmentPath(localPath, { root: paths.attachments });
    if (portable && portable !== row.parsed_path && existsSync(localPath)) staleAttachments.push(row.id);
  }
  return { ok: pipelines.has("patrol") && pipelines.has("daily") && invalidDirections === 0 && staleAttachments.length === 0, missing: [
    ...["patrol", "daily"].filter((pipeline) => !pipelines.has(pipeline)),
    ...(invalidDirections > 0 ? [`emails.direction:${invalidDirections}`] : []),
    ...(staleAttachments.length > 0 ? [`attachments.normalizable:${staleAttachments.length}`] : []),
  ] };
}

function verifyPipelineObservability(db) {
  const requiredColumns = [
    "run_id",
    "event_name",
    "occurred_at",
    "duration_ms",
    "input_count",
    "attachment_count",
    "warning_count",
    "created_at",
  ];
  const missing = [];
  if (!tableExists(db, "pipeline_run_events")) missing.push("pipeline_run_events");
  for (const column of requiredColumns) {
    if (tableExists(db, "pipeline_run_events") && !columnExists(db, "pipeline_run_events", column)) {
      missing.push(`pipeline_run_events.${column}`);
    }
  }
  if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = 'idx_pipeline_run_events_run'").get()) {
    missing.push("index:idx_pipeline_run_events_run");
  }
  return { ok: missing.length === 0, missing };
}

function verifyTodayFocus(db) {
  const missing = [];
  if (!tableExists(db, "action_items")) missing.push("action_items");
  if (!tableExists(db, "situations")) missing.push("situations");

  const requiredActionCols = ["situation_id", "planned_for", "snoozed_until"];
  for (const col of requiredActionCols) {
    if (tableExists(db, "action_items") && !columnExists(db, "action_items", col)) {
      missing.push(`action_items.${col}`);
    }
  }

  if (tableExists(db, "situations") && !columnExists(db, "situations", "reviewed_inbound_id")) {
    missing.push("situations.reviewed_inbound_id");
  }

  if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = 'idx_action_items_situation_status'").get()) {
    missing.push("index:idx_action_items_situation_status");
  }

  return { ok: missing.length === 0, missing };
}

function verifyActionItemAuditDurability(db) {
  const missing = [];
  if (!tableExists(db, "action_item_events")) {
    return { ok: false, missing: ["table:action_item_events"] };
  }
  const eventsSql = tableSql(db, "action_item_events");
  if (!eventsSql.includes("'delete'")) missing.push("action_item_events.event_type:delete");
  if (/REFERENCES\s+action_items/i.test(eventsSql)) missing.push("action_item_events.action_item_id_foreign_key");
  if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = 'idx_action_events_item'").get()) {
    missing.push("index:idx_action_events_item");
  }
  return { ok: missing.length === 0, missing };
}

/**
 * The recall approval chain has to prove three things structurally, because the
 * service layer above it is written by the same person who would benefit from
 * skipping them: the row names a real outbound message, the preview hash is
 * well-formed, and only an approved request can be consumed exactly once.
 */
function verifyRecallApproval(db) {
  const missing = [];
  if (!tableExists(db, "mail_recall_approval_requests")) {
    return { ok: false, missing: ["table:mail_recall_approval_requests"] };
  }
  for (const trigger of [
    "mail_recall_approval_requests_target_insert",
    "mail_recall_approval_requests_single_consume",
  ]) {
    if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) {
      missing.push(`trigger:${trigger}`);
    }
  }
  const violations = db.prepare("PRAGMA foreign_key_check").all();
  if (violations.length > 0) missing.push(`foreign_key_check:${violations.length}`);
  const orphan = db.prepare(`
    SELECT COUNT(*) AS count FROM mail_recall_approval_requests r
     WHERE NOT EXISTS (SELECT 1 FROM emails e WHERE e.id = r.email_id AND e.direction = 'outbound')
  `).get();
  if (Number(orphan?.count || 0) > 0) missing.push(`mail_recall_approval_requests.non_outbound:${orphan.count}`);
  return { ok: missing.length === 0, missing };
}

/**
 * Migration IDs are immutable release identities. Do not derive their
 * checksum from Function#toString(): harmless refactors, bundlers, or a Node
 * runtime change can alter that string without changing the already-published
 * migration. A changed migration must receive a new ID instead.
 */
const IMMUTABLE_CHECKSUMS = Object.freeze({
  "001-core-schema": "sha256:4504e9507644c059286f2ce1cb6535fea42fdc2bdf916fa4da4762536605668b",
  "002-additive-schema": "sha256:059ab0e7ec082e2d5c57629e4f79f42b4d282840e8c85e1863bccddd7d1ee48b",
  "003-local-pipeline-state": "sha256:9b70b6dde8ddd7b0fb7022143a94769d5bab478f174ad51a1bba8d81105827f6",
  "004-controlled-workspace-release1": "sha256:5ae101996d29cbe95589a7d9a37244ea30c3764e2a903fba58d38d0164874d35",
  "005-controlled-workspace-integrity": "sha256:695c04d8c7ec5d41f8195899e8b88a725e326917dca53bbb9fc672aadee54ade",
  "006-controlled-workspace-delivery": "sha256:7b6d4e9f2a1830c5d7e8f90123456789abcdef0123456789abcdef0123456789",
  "007-controlled-workspace-search": "sha256:8c7e5f0a3b2941d6e8f90123456789abcdef0123456789abcdef0123456789ab",
  "008-controlled-workspace-projection": "sha256:9d8e7f6a5b4c39281716151413121110abcdefabcdefabcdefabcdefabcdefab",
  "009-controlled-workspace-auto-apply-shadow": "sha256:ae9f8e7d6c5b4a39281716151413121100abcdefabcdefabcdefabcdefabcdef",
  "010-controlled-workspace-switch-and-migration": "sha256:bfaf9e8d7c6b5a49382716151413121100abcdefabcdefabcdefabcdefabcdef",
  "011-controlled-workspace-acceptance-closure": "sha256:c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00",
  "012-controlled-workspace-audit-events": "sha256:12accede12accede12accede12accede12accede12accede12accede12accede",
  "013-contact-bindings": "sha256:91a8abfac4f171fcd5534e065a2c0fc73a1431b173854bdaa893e01d64116263",
  "014-agent-situations": "sha256:478e2f1023ac2196dcc6b0acf375376f9d8407acfec995b74200930115109c47",
  "015-direct-knowledge-foundation": "sha256:9f9bcedc0f5b8d6f14fbf0a7c2ecf2ab1c22554f4f3cb7536f5a53d3c7eaf28a",
  "016-mail-drafts": "sha256:016d9a4c7b8123e5f6a901bcdef234567890abcdef1234567890abcdef123456",
  "017-office-contexts": "sha256:0170ff1ce5f8a9c4e2d6b7a1c3f0e8d9b6a2c4f7e1d3b5a9c8e6f4d2b0a1c7e0",
  "018-pipeline-observability": "sha256:4d27835eaa319752015435be513e0a735c2bcc9bf837e83a44fc1c11867813a3",
  "019-today-focus": "sha256:d41c7b0530eb3dca5e58e7428e38542b82f71674edbe99924bd191195e3b78e3",
  "020-action-item-audit-durability": "sha256:64cd78d71712dc19ff21ad21f0d5c4b6765ac7ea4f0445634f2258a4038a962c",
  "021-human-compose-sessions": "sha256:05dc3a4c0e8641c926f9f4f2ccf6a3c85274d096913a59e0d021ebbe4921ca20",
  "022-human-compose-send-identity": "sha256:35d057c26aefd17d31aa36c2ca454ab2bfe97e17151faa5773400d7ddc572397",
  "023-human-compose-intent": "sha256:23c9e4a87650d1f0a3b2c4d5e6f7081928374655aabbccddeeff001122334455",
  "024-human-compose-intent-immutability": "sha256:24aabbccddeeff00112233445566778899aabbccddeeff001122334455667788",
  "025-workspace-resource-display-name": "sha256:32d6b176685ffe46c8003d2a6ecda7dd9dced07d00812b553e9bae980de35a90",
  "026-human-compose-material-release": "sha256:9ba022519efa5418badd9aebe1cb61d48340c2f0b6532e3f0e2b9c70781158eb",
  "027-spam-filter-support": "sha256:5aebd952a19cbc1a85f242d97a8651d67c783d7a4f80fc4537028c48c3ee83dc",
  "028-agent-query-generation": "sha256:246bb96769a4b919a1fe1206c963764210f13785584406a32f22259da0991837",
  "029-mcp-approval-and-delivery": "sha256:6c1f0a7d4b2e8935c07fa1d6b4e29c835d7104af62e9b3c85a0471fd63b8e2a9",
  "030-recall-approval": "sha256:9f4c1e7b2a68d035c7e4b9f1a6d28c503e7b4f9a1c6d2e83b5f07a4c9d1e6b82",
  "031-cli-ui-approval": "sha256:bf8ffcfa4561db1a4f808170223cab0643d88f0f94ec594d89ee644e176e9132",
});

/**
 * These are checksums written by the previously published dynamic checksum
 * implementation. They remain read-only compatibility aliases so an existing
 * database can cross this implementation change without rewriting its audit
 * history. Unknown values remain a hard error.
 */
const LEGACY_CHECKSUMS = Object.freeze({
  "001-core-schema": Object.freeze([
    "sha256:a57fa24f0791dfa22150edeb0933a0b6bab74c85bdd40694501ccdb45dea0116",
  ]),
  "002-additive-schema": Object.freeze([
    "sha256:807e8cc231d4fa8dfed8557c5d9f923b7809a02753c10088de2ce4a0d9cdf302",
  ]),
  "003-local-pipeline-state": Object.freeze([
    "sha256:ee44797ff9e7c975d7aedaa9920b57281e2b6464936642c20c97b81d9bb4639e",
  ]),
});

function makeDefinition(id, source, up, verify) {
  const checksum = IMMUTABLE_CHECKSUMS[id];
  if (!checksum) throw new Error(`Missing immutable checksum for migration ${id}`);
  return Object.freeze({
    id,
    checksum,
    legacy_checksums: LEGACY_CHECKSUMS[id] || Object.freeze([]),
    source,
    up,
    verify,
  });
}

const ADDITIVE_SOURCE = `
  002 additive columns/indexes and WebUI owner lease; all operations are
  idempotent and use fixed internal table/column names.
`;
const PIPELINE_SOURCE = `
  003 normalize safe attachment paths and seed local patrol/daily cursors with
  INSERT ... ON CONFLICT DO NOTHING; no server identity is consulted.
`;

const PIPELINE_OBSERVABILITY_SOURCE = `
  018 immutable metadata-only phase events for pipeline timing and recovery;
  event identity is unique per run and never stores mail content or credentials.
`;

const AGENT_QUERY_GENERATION_SOURCE = `
  028 a single-row agent_query_generation counter for mail-search pagination,
  bumped by triggers on exactly the tables and columns the search projection
  reads. A cursor is query state, not a snapshot: when the underlying rows move,
  continuing from the old keyset would silently skip or repeat results, so the
  generation lets the reader fail closed with CURSOR_STALE instead.
`;

const TODAY_FOCUS_SOURCE = `
  019 attribution and focus fields for action items and situations;
  reviewed_inbound_id watermark initialization from linked inbound mails;
  no external calls, no historical content scan.
`;

const MCP_APPROVAL_DELIVERY_SOURCE = `
  029 durable approval evidence and delivery attempts for the MCP send path.
  Neither table is a second delivery state machine: mail_approval_requests
  records who approved which immutable revision, and mail_delivery_attempts
  records how far one claimed delivery got. Both carry no body, no address
  list, no credential, and no filesystem path, so a crash leaves a safe record
  to reconcile rather than a reason to send again.
`;

const RECALL_APPROVAL_SOURCE = `
  030 durable approval evidence for recalling an already-sent message.
  Deliberately a separate table rather than a wider mail_approval_requests:
  that table's safety rests on draft_id and revision_id being NOT NULL, because
  the delivery trigger matches an approved request to a draft revision by those
  two columns plus the content hash. A recall has no draft and no revision, so
  making them nullable would put a "does this row have a draft" branch into the
  send path at every read, and that branch is how a send eventually stops
  checking something. Recall is rare and send is hot; they do not share a table.
  What is shared is the vocabulary -- same status domain, same error codes, same
  locator-is-not-a-token stance -- so one approval surface can review both.
  The row binds the recalled message (email_id plus the Coremail mid it resolves
  to) and a hash of the exact preview a human was shown, so a later change to
  either is a detectable mismatch rather than a silent substitution. No body, no
  address list, no credential, no filesystem path.
`;

const ACTION_ITEM_AUDIT_DURABILITY_SOURCE = `
  020 action-item audit durability: rebuild action_item_events without the
  action_items ON DELETE CASCADE foreign key so audit history outlives hard
  deletes, and extend the event_type domain with an explicit delete event;
  additive, idempotent table rebuild, all existing rows and ids preserved.
`;

const WORKSPACE_SOURCE = `
  004 controlled local knowledge workspace Release 1 metadata-first schema;
  immutable source/resource/evidence and manual candidate/knowledge/job state;
  no historical content scan, no full fingerprint, no Vault projection.
`;

const WORKSPACE_INTEGRITY_SOURCE = `
  005 controlled workspace integrity triggers; source versions, evidence,
  knowledge revisions and audit events are append-only.
`;

const WORKSPACE_TABLES = [
  "workspace_meta",
  "workspace_sources",
  "email_sources",
  "attachment_sources",
  "legacy_file_sources",
  "source_versions",
  "workspace_resources",
  "evidence_refs",
  "knowledge_candidate_batches",
  "knowledge_candidates",
  "candidate_evidence",
  "knowledge_entries",
  "knowledge_revisions",
  "knowledge_evidence",
  "workspace_jobs",
  "api_idempotency",
  "workspace_events",
];

const WORKSPACE_META = Object.freeze({
  "workspace_generation": "0",
  "source_generation": "0",
  "knowledge_generation": "0",
  "migration_phase": "release1-slice0",
  "capability.workspace_catalog": "enabled",
  "capability.workspace_resources": "enabled",
  "capability.knowledge_candidates": "enabled",
  "capability.knowledge_auto_apply": "disabled",
  "capability.projection_obsidian": "disabled",
  "capability.historical_fingerprint": "disabled",
  "capability.legacy_files_contract": "disabled",
});

function verifyWorkspace(db) {
  const missing = WORKSPACE_TABLES.filter((table) => !tableExists(db, table));
  for (const column of ["source_id", "resource_id", "object_hash"]) {
    if (!columnExists(db, "attachments", column)) missing.push(`attachments.${column}`);
  }
  for (const [key, expected] of Object.entries(WORKSPACE_META)) {
    const row = db.prepare("SELECT value FROM workspace_meta WHERE key = ?").get(key);
    if (!row) {
      missing.push(`workspace_meta.${key}`);
      continue;
    }
    if (key.startsWith("capability.") && row.value !== expected) missing.push(`workspace_meta.${key}`);
    if (["workspace_generation", "source_generation", "knowledge_generation"].includes(key) && (!/^\d+$/.test(row.value) || Number(row.value) < 0)) missing.push(`workspace_meta.${key}`);
    if (key === "migration_phase" && row.value !== expected) missing.push(`workspace_meta.${key}`);
  }
  return { ok: missing.length === 0, missing };
}

function verifyWorkspaceIntegrity(db) {
  const required = [
    "workspace_source_versions_immutable_update",
    "workspace_source_versions_immutable_delete",
    "workspace_evidence_immutable_update",
    "workspace_evidence_immutable_delete",
    "workspace_knowledge_revisions_immutable_update",
    "workspace_knowledge_revisions_immutable_delete",
    "workspace_events_immutable_update",
    "workspace_events_immutable_delete",
  ];
  const missing = required.filter((name) => !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name));
  return { ok: missing.length === 0, missing };
}

const SITUATION_TABLES = [
  "situations",
  "situation_emails",
  "situation_threads",
  "situation_status_history",
];

const SITUATION_INDEXES = [
  "idx_situations_status_updated",
  "idx_situation_emails_email",
  "idx_situation_threads_thread",
  "idx_situation_status_history_situation",
];

const SITUATION_TRIGGERS = [
  "situation_status_history_immutable_update",
  "situation_status_history_immutable_delete",
  "workspace_events_immutable_update",
  "workspace_events_immutable_delete",
];

function verifySituations(db) {
  const missing = SITUATION_TABLES
    .filter((table) => !tableExists(db, table))
    .map((table) => `table:${table}`);
  for (const index of SITUATION_INDEXES) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index)) {
      missing.push(`index:${index}`);
    }
  }
  for (const trigger of SITUATION_TRIGGERS) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) {
      missing.push(`trigger:${trigger}`);
    }
  }
  const workspaceEventsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_events'").get()?.sql || "";
  for (const eventType of ["situation_created", "situation_updated"]) {
    if (!workspaceEventsSql.includes(`'${eventType}'`)) missing.push(`workspace_events.event_type:${eventType}`);
  }
  return { ok: missing.length === 0, missing };
}

const DIRECT_KNOWLEDGE_TABLES = [
  "knowledge_revision_sources",
];

const DIRECT_KNOWLEDGE_SOURCE_COLUMNS = [
  { name: "revision_id", type: "TEXT", notnull: 1 },
  { name: "source_type", type: "TEXT", notnull: 1 },
  { name: "stable_id", type: "TEXT", notnull: 1 },
  { name: "fingerprint", type: "TEXT", notnull: 1 },
  { name: "excerpt", type: "TEXT", notnull: 0 },
  { name: "source_state", type: "TEXT", notnull: 1 },
  { name: "source_version_id", type: "TEXT", notnull: 0 },
  { name: "evidence_id", type: "TEXT", notnull: 0 },
  { name: "created_at", type: "TEXT", notnull: 1 },
];

const DIRECT_KNOWLEDGE_SOURCE_FOREIGN_KEYS = [
  { from: "revision_id", table: "knowledge_revisions", to: "revision_id", onDelete: "CASCADE", onUpdate: "NO ACTION" },
  { from: "source_version_id", table: "source_versions", to: "source_version_id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
  { from: "evidence_id", table: "evidence_refs", to: "evidence_id", onDelete: "NO ACTION", onUpdate: "NO ACTION" },
];

const DIRECT_KNOWLEDGE_SOURCE_UNIQUE_COLUMNS = ["revision_id", "source_type", "stable_id"];

const DIRECT_KNOWLEDGE_SOURCE_CHECKS = [
  { column: "source_type", values: ["email", "attachment"] },
  { column: "source_state", values: ["reference_resolved", "reference_unavailable", "snapshot_fixed"] },
];

const DIRECT_KNOWLEDGE_INDEXES = [
  "idx_knowledge_revision_sources_revision",
  "idx_knowledge_revision_sources_stable",
];

const DIRECT_KNOWLEDGE_TRIGGERS = [
  "workspace_knowledge_revisions_immutable_update",
  "workspace_knowledge_revisions_immutable_delete",
  "knowledge_revision_sources_immutable_update",
  "knowledge_revision_sources_immutable_delete",
  "workspace_events_immutable_update",
  "workspace_events_immutable_delete",
];

const DIRECT_KNOWLEDGE_EVENT_TYPES = [
  "knowledge_direct_created",
  "knowledge_direct_updated",
];

function tableSql(db, table) {
  return db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql || "";
}

function normalizeTableSql(sql) {
  return String(sql || "").toLowerCase().replace(/\s+/g, "");
}

function hasControlledCheck(tableSqlText, { column, values }) {
  const expected = `check(${column}in(${values.map((value) => `'${value}'`).join(",")}))`;
  return normalizeTableSql(tableSqlText).includes(expected);
}

function sqlStringLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function indexColumns(db, indexName) {
  return db.prepare(`PRAGMA index_info(${sqlStringLiteral(indexName)})`).all()
    .sort((left, right) => Number(left.seqno) - Number(right.seqno))
    .map((column) => column.name);
}

function hasDirectKnowledgeSourceUniqueConstraint(db) {
  return db.prepare("PRAGMA index_list(knowledge_revision_sources)").all()
    .filter((index) => Number(index.unique) === 1)
    .some((index) => {
      const columns = indexColumns(db, index.name);
      return columns.length === DIRECT_KNOWLEDGE_SOURCE_UNIQUE_COLUMNS.length
        && columns.every((column, position) => column === DIRECT_KNOWLEDGE_SOURCE_UNIQUE_COLUMNS[position]);
    });
}

function directKnowledgeSourceForeignKeys(db) {
  return db.prepare("PRAGMA foreign_key_list(knowledge_revision_sources)").all()
    .map((foreignKey) => ({
      from: foreignKey.from,
      table: foreignKey.table,
      to: foreignKey.to,
      onDelete: String(foreignKey.on_delete || "NO ACTION").toUpperCase(),
      onUpdate: String(foreignKey.on_update || "NO ACTION").toUpperCase(),
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function verifyDirectKnowledge(db) {
  const missing = DIRECT_KNOWLEDGE_TABLES
    .filter((table) => !tableExists(db, table))
    .map((table) => `table:${table}`);
  for (const column of ["body_markdown", "paragraphs_json"]) {
    if (!columnExists(db, "knowledge_revisions", column)) missing.push(`knowledge_revisions.${column}`);
  }
  const sourceTableSql = tableSql(db, "knowledge_revision_sources");
  if (sourceTableSql) {
    const sourceColumns = new Map(db.prepare("PRAGMA table_info(knowledge_revision_sources)").all()
      .map((column) => [column.name, column]));
    for (const expected of DIRECT_KNOWLEDGE_SOURCE_COLUMNS) {
      const actual = sourceColumns.get(expected.name);
      if (!actual) {
        missing.push(`knowledge_revision_sources.column:${expected.name}`);
        continue;
      }
      if (String(actual.type || "").toUpperCase() !== expected.type) {
        missing.push(`knowledge_revision_sources.column_type:${expected.name}`);
      }
      if (Number(actual.notnull) !== expected.notnull) {
        missing.push(`knowledge_revision_sources.column_notnull:${expected.name}`);
      }
    }
    if (!hasDirectKnowledgeSourceUniqueConstraint(db)) {
      missing.push(`knowledge_revision_sources.unique:${DIRECT_KNOWLEDGE_SOURCE_UNIQUE_COLUMNS.join(",")}`);
    }
    const actualForeignKeys = directKnowledgeSourceForeignKeys(db);
    const expectedForeignKeys = DIRECT_KNOWLEDGE_SOURCE_FOREIGN_KEYS
      .map((foreignKey) => ({ ...foreignKey }))
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    if (JSON.stringify(actualForeignKeys) !== JSON.stringify(expectedForeignKeys)) {
      missing.push("knowledge_revision_sources.foreign_keys");
    }
    for (const check of DIRECT_KNOWLEDGE_SOURCE_CHECKS) {
      if (!hasControlledCheck(sourceTableSql, check)) {
        missing.push(`knowledge_revision_sources.check:${check.column}`);
      }
    }
  }
  if (!tableSql(db, "knowledge_entries").includes("'analysis'")) missing.push("knowledge_entries.kind:analysis");
  for (const index of DIRECT_KNOWLEDGE_INDEXES) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index)) {
      missing.push(`index:${index}`);
    }
  }
  for (const trigger of DIRECT_KNOWLEDGE_TRIGGERS) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) {
      missing.push(`trigger:${trigger}`);
    }
  }
  const workspaceEventsSql = tableSql(db, "workspace_events");
  for (const eventType of DIRECT_KNOWLEDGE_EVENT_TYPES) {
    if (!workspaceEventsSql.includes(`'${eventType}'`)) missing.push(`workspace_events.event_type:${eventType}`);
  }
  try {
    const foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeyViolations.length > 0) missing.push(`foreign_key_check:${foreignKeyViolations.length}`);
    const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
    if (integrity !== "ok") missing.push(`integrity_check:${integrity || "unknown"}`);
  } catch (error) {
    missing.push(`sqlite_check:${String(error?.message || error).slice(0, 160)}`);
  }
  return { ok: missing.length === 0, missing };
}

const MAIL_DRAFT_TABLES = [
  "mail_drafts",
  "mail_draft_revisions",
  "mail_draft_revision_attachments",
  "mail_draft_events",
];

const MAIL_DRAFT_INDEXES = [
  "idx_mail_drafts_status_updated",
  "idx_mail_drafts_current_revision",
  "idx_mail_draft_revisions_draft_revision",
  "idx_mail_draft_revision_attachments_resource",
  "idx_mail_draft_events_draft_created",
  "idx_mail_draft_events_revision_created",
];

const MAIL_DRAFT_TRIGGERS = [
  "mail_draft_revisions_immutable_update",
  "mail_draft_revisions_immutable_delete",
  "mail_draft_revision_attachments_immutable_update",
  "mail_draft_revision_attachments_immutable_delete",
  "mail_draft_revision_attachments_managed_resource_insert",
  "mail_draft_events_immutable_update",
  "mail_draft_events_immutable_delete",
  "mail_drafts_revision_refs_insert",
  "mail_drafts_revision_refs_update",
];

const MAIL_DRAFT_STATUS_VALUES = [
  "draft",
  "awaiting_confirmation",
  "sending",
  "sent",
  "sent_unverified",
  "failed",
  "cancelled",
];

const MAIL_DRAFT_MODE_VALUES = ["new", "reply", "threaded-forward"];

const MAIL_DRAFT_EVENT_TYPES = [
  "created",
  "revised",
  "approval_requested",
  "approval_confirmed",
  "confirmation_invalidated",
  "sending",
  "sent",
  "sent_unverified",
  "failed",
  "cancelled",
];

function hasNormalizedSqlFragments(sql, fragments) {
  const normalized = normalizeTableSql(sql);
  return fragments.every((fragment) => normalized.includes(normalizeTableSql(fragment)));
}

function verifyMailDrafts(db) {
  const missing = MAIL_DRAFT_TABLES
    .filter((table) => !tableExists(db, table))
    .map((table) => `table:${table}`);
  const expectedColumns = {
    mail_drafts: [
      "draft_id", "version", "current_revision_id", "status", "approved_revision_id",
      "approved_content_hash", "approval_expires_at", "approval_confirmed_at",
      "sent_api_mid", "sent_rfc_message_id", "last_error_code", "last_error_at",
      "created_at", "updated_at",
    ],
    mail_draft_revisions: [
      "revision_id", "draft_id", "revision_no", "content_hash", "to_json", "cc_json",
      "bcc_json", "subject", "html_body", "mode", "reply_to_api_mid",
      "reply_target_rfc_message_id", "created_by", "created_at",
    ],
    mail_draft_revision_attachments: [
      "revision_id", "attachment_order", "resource_id", "filename", "media_type",
      "size", "content_hash",
    ],
    mail_draft_events: [
      "event_id", "draft_id", "revision_id", "event_type", "payload_hash",
      "payload_json", "actor", "created_at",
    ],
  };
  for (const [table, columns] of Object.entries(expectedColumns)) {
    for (const column of columns) {
      if (!columnExists(db, table, column)) missing.push(`${table}.${column}`);
    }
  }

  const draftsSql = tableSql(db, "mail_drafts");
  const revisionsSql = tableSql(db, "mail_draft_revisions");
  const attachmentsSql = tableSql(db, "mail_draft_revision_attachments");
  const eventsSql = tableSql(db, "mail_draft_events");
  if (!hasNormalizedSqlFragments(draftsSql, [
    `status IN (${MAIL_DRAFT_STATUS_VALUES.map((value) => `'${value}'`).join(", ")})`,
  ])) missing.push("mail_drafts.check:status");
  if (!hasNormalizedSqlFragments(revisionsSql, [
    `mode IN (${MAIL_DRAFT_MODE_VALUES.map((value) => `'${value}'`).join(", ")})`,
    "mode = 'new'",
    "reply_to_api_mid IS NULL",
    "reply_to_api_mid IS NOT NULL",
  ])) missing.push("mail_draft_revisions.check:mode_reply_target");
  for (const column of ["to_json", "cc_json", "bcc_json"]) {
    if (!hasNormalizedSqlFragments(revisionsSql, [`json_valid(${column})`, `json_type(${column}) = 'array'`])) {
      missing.push(`mail_draft_revisions.check:${column}`);
    }
  }
  if (!hasNormalizedSqlFragments(attachmentsSql, [
    "REFERENCES workspace_resources(resource_id)",
    "PRIMARY KEY(revision_id, attachment_order)",
  ])) missing.push("mail_draft_revision_attachments.managed_resource_fk");
  if (!hasNormalizedSqlFragments(eventsSql, [
    `event_type IN (${MAIL_DRAFT_EVENT_TYPES.map((value) => `'${value}'`).join(", ")})`,
    "json_valid(payload_json)",
  ])) missing.push("mail_draft_events.check:event_type_payload");

  for (const index of MAIL_DRAFT_INDEXES) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index)) {
      missing.push(`index:${index}`);
    }
  }
  for (const trigger of MAIL_DRAFT_TRIGGERS) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) {
      missing.push(`trigger:${trigger}`);
    }
  }
  try {
    const foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeyViolations.length > 0) missing.push(`foreign_key_check:${foreignKeyViolations.length}`);
    const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
    if (integrity !== "ok") missing.push(`integrity_check:${integrity || "unknown"}`);
  } catch (error) {
    missing.push(`sqlite_check:${String(error?.message || error).slice(0, 160)}`);
  }
  return { ok: missing.length === 0, missing };
}

const CONTEXT_TABLES = [
  "office_contexts",
  "context_situations",
  "context_knowledge",
  "context_events",
  "context_audit_events",
];

const CONTEXT_INDEXES = [
  "idx_office_contexts_status_updated",
  "idx_context_situations_situation",
  "idx_context_knowledge_entry",
  "idx_context_events_context_created",
  "idx_context_audit_events_aggregate",
  "idx_context_audit_events_created",
];

const CONTEXT_TRIGGERS = [
  "context_events_immutable_update",
  "context_events_immutable_delete",
  "context_audit_events_immutable_update",
  "context_audit_events_immutable_delete",
];

const CONTEXT_EVENT_TYPES = [
  "created",
  "updated",
  "situation_linked",
  "situation_unlinked",
  "knowledge_linked",
  "knowledge_unlinked",
];

const CONTEXT_AUDIT_EVENT_TYPES = [
  "context_created",
  "context_updated",
  "context_situation_linked",
  "context_situation_unlinked",
  "context_knowledge_linked",
  "context_knowledge_unlinked",
];

function verifyContexts(db) {
  const missing = CONTEXT_TABLES
    .filter((table) => !tableExists(db, table))
    .map((table) => `table:${table}`);
  const expectedColumns = {
    office_contexts: ["context_id", "version", "kind", "title", "summary", "status", "created_at", "updated_at"],
    context_situations: ["context_id", "situation_id", "created_at"],
    context_knowledge: ["context_id", "entry_id", "created_at"],
    context_events: ["event_id", "context_id", "version", "event_type", "actor", "reason", "created_at"],
    context_audit_events: ["event_id", "event_type", "aggregate_type", "aggregate_id", "payload_hash", "payload_json", "actor", "created_at"],
  };
  for (const [table, columns] of Object.entries(expectedColumns)) {
    for (const column of columns) if (!columnExists(db, table, column)) missing.push(`${table}.${column}`);
  }

  const contextsSql = tableSql(db, "office_contexts");
  const eventsSql = tableSql(db, "context_events");
  if (!hasNormalizedSqlFragments(contextsSql, [
    "version INTEGER NOT NULL CHECK(version >= 1)",
    "kind TEXT NOT NULL CHECK(kind IN ('project', 'topic'))",
    "status TEXT NOT NULL CHECK(status IN ('active', 'archived'))",
  ])) missing.push("office_contexts.checks");
  if (!hasNormalizedSqlFragments(eventsSql, [
    `event_type TEXT NOT NULL CHECK(event_type IN (${CONTEXT_EVENT_TYPES.map((value) => `'${value}'`).join(", ")}))`,
    "version INTEGER NOT NULL",
  ])) missing.push("context_events.checks");
  const contextAuditEventsSql = tableSql(db, "context_audit_events");
  if (!hasNormalizedSqlFragments(contextAuditEventsSql, [
    `event_type TEXT NOT NULL CHECK(event_type IN (${CONTEXT_AUDIT_EVENT_TYPES.map((value) => `'${value}'`).join(", ")}))`,
    "aggregate_type TEXT NOT NULL CHECK(aggregate_type = 'context')",
    "payload_json TEXT NOT NULL CHECK(json_valid(payload_json))",
  ])) missing.push("context_audit_events.checks");
  for (const index of CONTEXT_INDEXES) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index)) missing.push(`index:${index}`);
  }
  for (const trigger of CONTEXT_TRIGGERS) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) missing.push(`trigger:${trigger}`);
  }
  try {
    const foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeyViolations.length > 0) missing.push(`foreign_key_check:${foreignKeyViolations.length}`);
    const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
    if (integrity !== "ok") missing.push(`integrity_check:${integrity || "unknown"}`);
  } catch (error) {
    missing.push(`sqlite_check:${String(error?.message || error).slice(0, 160)}`);
  }
  return { ok: missing.length === 0, missing };
}

function rebuildKnowledgeTables(db) {
  for (const table of ["knowledge_entries_legacy", "knowledge_revisions_legacy", "knowledge_evidence_legacy"]) {
    if (tableExists(db, table)) throw new Error(`Stale migration table exists: ${table}`);
  }

  db.exec(`
    DROP TRIGGER IF EXISTS workspace_knowledge_revisions_immutable_update;
    DROP TRIGGER IF EXISTS workspace_knowledge_revisions_immutable_delete;
    DROP INDEX IF EXISTS idx_knowledge_entries_status;
    DROP INDEX IF EXISTS idx_knowledge_revisions_entry;
    ALTER TABLE knowledge_evidence RENAME TO knowledge_evidence_legacy;
    ALTER TABLE knowledge_revisions RENAME TO knowledge_revisions_legacy;
    ALTER TABLE knowledge_entries RENAME TO knowledge_entries_legacy;

    CREATE TABLE knowledge_entries (
      entry_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
      kind TEXT NOT NULL CHECK(kind IN ('fact','decision','constraint','rule','lesson','relationship','analysis')),
      identity_key TEXT UNIQUE,
      sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','sensitive','restricted')),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','quarantined')),
      current_revision_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO knowledge_entries (
      entry_id, version, kind, identity_key, sensitivity, status, current_revision_id, created_at, updated_at
    ) SELECT
      entry_id, version, kind, identity_key, sensitivity, status, current_revision_id, created_at, updated_at
    FROM knowledge_entries_legacy;

    CREATE TABLE knowledge_revisions (
      revision_id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL REFERENCES knowledge_entries(entry_id),
      revision_no INTEGER NOT NULL CHECK(revision_no >= 1),
      content_hash TEXT NOT NULL,
      title TEXT NOT NULL,
      claim TEXT NOT NULL,
      context TEXT NOT NULL,
      implications_json TEXT NOT NULL DEFAULT '[]',
      facts_json TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      body_markdown TEXT,
      paragraphs_json TEXT,
      UNIQUE(entry_id, revision_no),
      UNIQUE(entry_id, content_hash)
    );
  `);

  const bodyMarkdown = columnExists(db, "knowledge_revisions_legacy", "body_markdown")
    ? "body_markdown"
    : "NULL";
  const paragraphsJson = columnExists(db, "knowledge_revisions_legacy", "paragraphs_json")
    ? "paragraphs_json"
    : "NULL";
  db.exec(`
    INSERT INTO knowledge_revisions (
      revision_id, entry_id, revision_no, content_hash, title, claim, context,
      implications_json, facts_json, created_by, created_at, body_markdown, paragraphs_json
    ) SELECT
      revision_id, entry_id, revision_no, content_hash, title, claim, context,
      implications_json, facts_json, created_by, created_at, ${bodyMarkdown}, ${paragraphsJson}
    FROM knowledge_revisions_legacy;

    CREATE TABLE knowledge_evidence (
      revision_id TEXT NOT NULL REFERENCES knowledge_revisions(revision_id) ON DELETE CASCADE,
      evidence_id TEXT NOT NULL REFERENCES evidence_refs(evidence_id),
      PRIMARY KEY(revision_id, evidence_id)
    );
    INSERT INTO knowledge_evidence (revision_id, evidence_id)
      SELECT revision_id, evidence_id FROM knowledge_evidence_legacy;

    DROP TABLE knowledge_evidence_legacy;
    DROP TABLE knowledge_revisions_legacy;
    DROP TABLE knowledge_entries_legacy;
    CREATE INDEX idx_knowledge_entries_status ON knowledge_entries(status, updated_at);
    CREATE INDEX idx_knowledge_revisions_entry ON knowledge_revisions(entry_id, revision_no DESC);
  `);
}

const WORKSPACE_DELIVERY_SOURCE = `
  006 controlled workspace operational delivery receipts and transactional jobs;
  preserves legacy Markdown and adds no external side effect to SQLite changes.
`;

const WORKSPACE_SEARCH_SOURCE = `
  007 controlled workspace typed search indexes and retrieval traces;
  indexes remain derived and can degrade without blocking mail or knowledge reads.
`;

const WORKSPACE_PROJECTION_SOURCE = `
  008 controlled Obsidian projection records and reconciliation state;
  projection is optional, create-exclusive, and never a Knowledge source of truth.
`;

const WORKSPACE_SHADOW_SOURCE = `
  009 controlled auto-apply Shadow/replay records and server-side typed gates;
  formal knowledge auto-apply remains disabled and no revision is written.
`;

const HUMAN_COMPOSE_SOURCE = `
  021 independent human Compose Sessions, opaque local attachment staging,
  durable direct-send attempts, and immutable compose events;
  human writing never enters the Agent mail-draft approval lane.
`;

const HUMAN_COMPOSE_SEND_ID_SOURCE = `
  022 retain the latest human Compose send identity so a refreshed UI can
  reverify a server-accepted but not-yet-verified delivery without resending.
`;

const HUMAN_COMPOSE_INTENT_SOURCE = `
  023 bind human reply and forward Compose Sessions to an immutable local
  source email and Coremail thread identity without entering the Agent draft lane.
`;

const HUMAN_COMPOSE_INTENT_IMMUTABILITY_SOURCE = `
  024 prevent changes to the human reply/forward source binding after session
  creation; delivery must use the identity originally reviewed by the user.
`;

const HUMAN_COMPOSE_MATERIAL_RELEASE_SOURCE = `
  026 widen the human compose event types with 'attachments_released' so a
  verified delivery can release its staged attachment material while keeping a
  complete, immutable audit trail.
`;

const SPAM_FILTER_SUPPORT_SOURCE = `
  027 spam filter support: extend email_triage state domain with 'spam',
  create spam_tokens and spam_stats for local incremental Naive Bayes learning.
`;

const WORKSPACE_RESOURCE_DISPLAY_NAME_SOURCE = `
  025 add a nullable workspace_resources.display_name for locally imported
  files; the column is additive, never rewrites existing rows, and carries no
  content, no path, and no server identity.
`;

const WORKSPACE_CONTROL_SOURCE = `
  010 controlled capability gates, metadata-first migration checkpoints,
  compatibility observations, capacity limits, and compensating rollback state.
`;

const DEFINITIONS = [
  makeDefinition("001-core-schema", BASE_SCHEMA_SQL, (db) => {
    db.exec(BASE_SCHEMA_SQL);
  }, (db) => verifyTables(db)),
  makeDefinition("002-additive-schema", ADDITIVE_SOURCE, (db) => {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_action_email_desc_uniq'").get()) {
      db.exec(`
        DELETE FROM action_items WHERE id NOT IN (
          SELECT MAX(id) FROM action_items GROUP BY email_id, substr(description, 1, 100)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_action_email_desc_uniq
          ON action_items(email_id, substr(description, 1, 100));
      `);
    }
    addColumnIfMissing(db, "attachments", "remote_id", "TEXT");
    addColumnIfMissing(db, "action_items", "priority", "TEXT DEFAULT 'normal' CHECK(priority IN ('high', 'normal'))");
    addColumnIfMissing(db, "action_items", "feishu_task_id", "TEXT");
    addColumnIfMissing(db, "action_items", "version", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(db, "classifications", "rule_version", "TEXT");
    addColumnIfMissing(db, "classifications", "reason_code", "TEXT");
    addColumnIfMissing(db, "classifications", "evidence_json", "TEXT");
    addColumnIfMissing(db, "emails", "source", "TEXT DEFAULT 'fetch'");
    addColumnIfMissing(db, "emails", "archived_at", "TEXT");
    addColumnIfMissing(db, "emails", "html_body", "TEXT");
    addColumnIfMissing(db, "emails", "to_list", "TEXT");
    addColumnIfMissing(db, "emails", "cc_list", "TEXT");
    addColumnIfMissing(db, "emails", "is_read", "INTEGER DEFAULT 0");
    addColumnIfMissing(db, "emails", "local_read_override", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(db, "emails", "has_attachment", "INTEGER DEFAULT 0");
    addColumnIfMissing(db, "emails", "fetched_via", "TEXT DEFAULT 'eml'");
    addColumnIfMissing(db, "emails", "api_mid", "TEXT");
    addColumnIfMissing(db, "emails", "thread_source", "TEXT CHECK(thread_source IN ('server','header','provisional') OR thread_source IS NULL)");
    addColumnIfMissing(db, "emails", "thread_root_api_mid", "TEXT");
    addColumnIfMissing(db, "emails", "thread_updated_at", "TEXT");
    addColumnIfMissing(db, "emails", "direction", "TEXT DEFAULT 'inbound' CHECK(direction IN ('inbound', 'outbound'))");
    db.exec("UPDATE emails SET direction = 'inbound' WHERE direction IS NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_emails_archived ON emails(archived_at)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_emails_source ON emails(source)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_emails_direction ON emails(direction)");
    addColumnIfMissing(db, "webui_jobs", "owner_id", "TEXT");
    addColumnIfMissing(db, "webui_jobs", "owner_pid", "INTEGER");
    addColumnIfMissing(db, "webui_jobs", "heartbeat_at", "TEXT");
    addColumnIfMissing(db, "webui_jobs", "trigger", "TEXT DEFAULT 'manual'");
    const timestamp = new Date().toISOString();
    db.prepare("UPDATE webui_jobs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, ?) WHERE status = 'running' AND owner_id IS NULL AND owner_pid IS NULL")
      .run(timestamp, "Legacy WebUI job had no lease owner");
    for (const row of db.prepare("SELECT id, owner_pid FROM webui_jobs WHERE status = 'running' AND owner_pid IS NOT NULL").all()) {
      if (ownerIsAlive(row.owner_pid)) continue;
      db.prepare("UPDATE webui_jobs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, ?) WHERE id = ? AND status = 'running'")
        .run(timestamp, "WebUI lease owner is no longer alive", row.id);
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_webui_jobs_single_running ON webui_jobs(status) WHERE status = 'running'");
    db.exec("CREATE INDEX IF NOT EXISTS idx_emails_api_mid ON emails(api_mid)");
  }, (db) => verifyAdditive(db)),
  makeDefinition("003-local-pipeline-state", PIPELINE_SOURCE, (db) => {
    normalizeStoredAttachmentPaths(db);
    const seedIndex = Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM emails").get().max_id || 0);
    const seedCursor = db.prepare(`
      INSERT INTO pipeline_cursors (pipeline, committed_index, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(pipeline) DO NOTHING
    `);
    const now = new Date().toISOString();
    seedCursor.run("patrol", seedIndex, now);
    seedCursor.run("daily", seedIndex, now);
  }, (db) => verifyPipeline(db)),
  makeDefinition("004-controlled-workspace-release1", WORKSPACE_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS workspace_resources (
        resource_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK(version >= 1),
        kind TEXT NOT NULL CHECK(kind IN ('email','attachment','legacy_file','derived')),
        storage_class TEXT NOT NULL CHECK(storage_class IN ('managed_object','external_legacy','database_native','derived_cache')),
        object_hash TEXT,
        object_key TEXT,
        media_type TEXT NOT NULL,
        size INTEGER NOT NULL CHECK(size >= 0),
        sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','sensitive','restricted')),
        availability TEXT NOT NULL DEFAULT 'available' CHECK(availability IN ('available','missing','changed_external','unverifiable')),
        lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle_state IN ('active','quarantined','trashed','purged')),
        retention_policy TEXT,
        pinned_at TEXT,
        pin_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(object_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_resources_lifecycle ON workspace_resources(lifecycle_state, updated_at);
      CREATE INDEX IF NOT EXISTS idx_workspace_resources_kind ON workspace_resources(kind, created_at);

      CREATE TABLE IF NOT EXISTS workspace_sources (
        source_id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('email','attachment','legacy_file','derived')),
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        current_source_version_id TEXT,
        lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle_state IN ('active','quarantined','trashed','purged')),
        sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK(sensitivity IN ('normal','sensitive','restricted')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_sources_kind ON workspace_sources(source_kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_workspace_sources_current ON workspace_sources(current_source_version_id);

      CREATE TABLE IF NOT EXISTS email_sources (
        source_id TEXT PRIMARY KEY REFERENCES workspace_sources(source_id) ON DELETE CASCADE,
        email_id INTEGER NOT NULL UNIQUE REFERENCES emails(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachment_sources (
        source_id TEXT PRIMARY KEY REFERENCES workspace_sources(source_id) ON DELETE CASCADE,
        attachment_id INTEGER NOT NULL UNIQUE REFERENCES attachments(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS legacy_file_sources (
        source_id TEXT PRIMARY KEY REFERENCES workspace_sources(source_id) ON DELETE CASCADE,
        root_key TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        identity_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(root_key, relative_path)
      );
      CREATE TABLE IF NOT EXISTS source_versions (
        source_version_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES workspace_sources(source_id) ON DELETE CASCADE,
        version_no INTEGER NOT NULL CHECK(version_no >= 1),
        canonical_hash TEXT NOT NULL,
        canonicalization_version INTEGER NOT NULL CHECK(canonicalization_version >= 1),
        content_resource_id TEXT NOT NULL REFERENCES workspace_resources(resource_id),
        verification_state TEXT NOT NULL CHECK(verification_state IN ('pending_fingerprint','verified','superseded')),
        availability TEXT NOT NULL CHECK(availability IN ('available','missing','changed_external','unverifiable')),
        captured_at TEXT NOT NULL,
        created_by TEXT,
        parser_name TEXT,
        parser_version TEXT,
        transform_config_hash TEXT,
        derived_output_hash TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(source_id, version_no),
        UNIQUE(source_id, canonical_hash, canonicalization_version)
      );
      CREATE INDEX IF NOT EXISTS idx_source_versions_source ON source_versions(source_id, version_no DESC);
      CREATE INDEX IF NOT EXISTS idx_source_versions_state ON source_versions(verification_state, availability);

      CREATE TABLE IF NOT EXISTS derived_sources (
        source_id TEXT PRIMARY KEY REFERENCES workspace_sources(source_id) ON DELETE CASCADE,
        parent_source_version_id TEXT NOT NULL REFERENCES source_versions(source_version_id),
        parser_name TEXT NOT NULL,
        parser_version TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evidence_refs (
        evidence_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES workspace_sources(source_id),
        source_version_id TEXT NOT NULL REFERENCES source_versions(source_version_id),
        resource_id TEXT NOT NULL REFERENCES workspace_resources(resource_id),
        locator_type TEXT NOT NULL CHECK(locator_type IN ('message_header','text_range','file_byte_range','attachment_page','table_range')),
        locator_json TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        display_excerpt TEXT,
        sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','sensitive','restricted')),
        availability TEXT NOT NULL CHECK(availability IN ('available','missing','changed_external','unverifiable')),
        derivation_json TEXT NOT NULL DEFAULT '{}',
        created_by TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(source_version_id, resource_id, source_hash, locator_type, locator_json)
      );
      CREATE INDEX IF NOT EXISTS idx_evidence_source_version ON evidence_refs(source_version_id, created_at);
      CREATE TABLE IF NOT EXISTS knowledge_candidate_batches (
        candidate_batch_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        run_id TEXT,
        pipeline TEXT NOT NULL CHECK(pipeline IN ('daily','patrol','manual','import')),
        proposal_schema_version INTEGER NOT NULL CHECK(proposal_schema_version >= 1),
        expected_count INTEGER NOT NULL CHECK(expected_count >= 0),
        accepted_count INTEGER NOT NULL DEFAULT 0 CHECK(accepted_count >= 0),
        rejected_count INTEGER NOT NULL DEFAULT 0 CHECK(rejected_count >= 0),
        failed_count INTEGER NOT NULL DEFAULT 0 CHECK(failed_count >= 0),
        status TEXT NOT NULL CHECK(status IN ('generating','succeeded','partial','failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS knowledge_candidates (
        candidate_id TEXT PRIMARY KEY,
        candidate_batch_id TEXT NOT NULL REFERENCES knowledge_candidate_batches(candidate_batch_id) ON DELETE CASCADE,
        fingerprint TEXT NOT NULL,
        version INTEGER NOT NULL CHECK(version >= 1),
        run_id TEXT,
        pipeline TEXT NOT NULL CHECK(pipeline IN ('daily','patrol','manual','import')),
        operation TEXT NOT NULL CHECK(operation IN ('add_fact','update_fact','create_entry','append_revision','merge_entry','split_entry')),
        target_entry_id TEXT,
        expected_revision TEXT,
        proposal_schema_version INTEGER NOT NULL CHECK(proposal_schema_version >= 1),
        proposal_json TEXT NOT NULL,
        evaluation_schema_version INTEGER,
        policy_version TEXT,
        evaluation_json TEXT,
        extractor_id TEXT,
        extractor_version TEXT,
        fact_schema_version INTEGER,
        renderer_id TEXT,
        renderer_version TEXT,
        retrieval_trace_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('generated','evaluating','operational_only','rejected','pending_review','accepted','deferred','auto_applied')),
        decided_by TEXT,
        decided_at TEXT,
        decision_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(candidate_batch_id, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_candidates_review ON knowledge_candidates(status, updated_at);
      CREATE TABLE IF NOT EXISTS candidate_evidence (
        candidate_id TEXT NOT NULL REFERENCES knowledge_candidates(candidate_id) ON DELETE CASCADE,
        evidence_id TEXT NOT NULL REFERENCES evidence_refs(evidence_id),
        PRIMARY KEY(candidate_id, evidence_id)
      );

      CREATE TABLE IF NOT EXISTS knowledge_entries (
        entry_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        kind TEXT NOT NULL CHECK(kind IN ('fact','decision','constraint','rule','lesson','relationship')),
        identity_key TEXT UNIQUE,
        sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','sensitive','restricted')),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','quarantined')),
        current_revision_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_entries_status ON knowledge_entries(status, updated_at);
      CREATE TABLE IF NOT EXISTS knowledge_revisions (
        revision_id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL REFERENCES knowledge_entries(entry_id),
        revision_no INTEGER NOT NULL CHECK(revision_no >= 1),
        content_hash TEXT NOT NULL,
        title TEXT NOT NULL,
        claim TEXT NOT NULL,
        context TEXT NOT NULL,
        implications_json TEXT NOT NULL DEFAULT '[]',
        facts_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(entry_id, revision_no),
        UNIQUE(entry_id, content_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_revisions_entry ON knowledge_revisions(entry_id, revision_no DESC);
      CREATE TABLE IF NOT EXISTS knowledge_evidence (
        revision_id TEXT NOT NULL REFERENCES knowledge_revisions(revision_id) ON DELETE CASCADE,
        evidence_id TEXT NOT NULL REFERENCES evidence_refs(evidence_id),
        PRIMARY KEY(revision_id, evidence_id)
      );

      CREATE TABLE IF NOT EXISTS workspace_jobs (
        job_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('candidate_evaluation','candidate_decision','knowledge_revision','resource_capture','resource_verify')),
        status TEXT NOT NULL CHECK(status IN ('pending','leased','retry_wait','succeeded','sent_unverified','needs_action','dead_letter','cancelled')),
        outcome TEXT CHECK(outcome IN ('success','retryable','degraded','rolled_back','needs_action') OR outcome IS NULL),
        aggregate_type TEXT NOT NULL CHECK(aggregate_type IN ('candidate','candidate_batch','knowledge','resource','source_version')),
        aggregate_id TEXT NOT NULL,
        aggregate_version INTEGER NOT NULL CHECK(aggregate_version >= 1),
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
        max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 100),
        lease_owner TEXT,
        lease_expires_at TEXT,
        run_after TEXT NOT NULL,
        last_error_code TEXT,
        last_error_details TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_jobs_ready ON workspace_jobs(status, run_after, created_at);
      CREATE INDEX IF NOT EXISTS idx_workspace_jobs_aggregate ON workspace_jobs(aggregate_type, aggregate_id, aggregate_version);

      CREATE TABLE IF NOT EXISTS api_idempotency (
        operation_id TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('in_progress','completed','tombstoned')),
        result_type TEXT,
        result_id TEXT,
        response_json TEXT,
        expires_at TEXT NOT NULL,
        tombstone_until TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspace_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK(event_type IN ('source_registered','source_version_verified','resource_pinned','evidence_created','candidate_created','candidate_evaluated','candidate_decided','knowledge_revision_created','job_enqueued','job_completed','capability_switched')),
        aggregate_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_events_aggregate ON workspace_events(aggregate_type, aggregate_id, created_at);
    `);

    addColumnIfMissing(db, "attachments", "source_id", "TEXT REFERENCES workspace_sources(source_id)");
    addColumnIfMissing(db, "attachments", "resource_id", "TEXT REFERENCES workspace_resources(resource_id)");
    addColumnIfMissing(db, "attachments", "object_hash", "TEXT");
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_attachments_source ON attachments(source_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_resource ON attachments(resource_id);
    `);

    const insertMeta = db.prepare("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(WORKSPACE_META)) insertMeta.run(key, value);
  }, (db) => verifyWorkspace(db)),
  makeDefinition("005-controlled-workspace-integrity", WORKSPACE_INTEGRITY_SOURCE, (db) => {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS workspace_source_versions_immutable_update
      BEFORE UPDATE ON source_versions
      BEGIN
        SELECT RAISE(ABORT, 'SOURCE_VERSION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_source_versions_immutable_delete
      BEFORE DELETE ON source_versions
      BEGIN
        SELECT RAISE(ABORT, 'SOURCE_VERSION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_evidence_immutable_update
      BEFORE UPDATE ON evidence_refs
      BEGIN
        SELECT RAISE(ABORT, 'EVIDENCE_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_evidence_immutable_delete
      BEFORE DELETE ON evidence_refs
      BEGIN
        SELECT RAISE(ABORT, 'EVIDENCE_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_knowledge_revisions_immutable_update
      BEFORE UPDATE ON knowledge_revisions
      BEGIN
        SELECT RAISE(ABORT, 'KNOWLEDGE_REVISION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_knowledge_revisions_immutable_delete
      BEFORE DELETE ON knowledge_revisions
      BEGIN
        SELECT RAISE(ABORT, 'KNOWLEDGE_REVISION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_events_immutable_update
      BEFORE UPDATE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_events_immutable_delete
      BEFORE DELETE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => verifyWorkspaceIntegrity(db)),
  makeDefinition("006-controlled-workspace-delivery", WORKSPACE_DELIVERY_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_delivery_runs (
        delivery_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        pipeline TEXT NOT NULL CHECK(pipeline IN ('daily','patrol','manual')),
        snapshot_hash TEXT NOT NULL CHECK(length(snapshot_hash) = 71 AND substr(snapshot_hash, 1, 7) = 'sha256:'),
        analysis_hash TEXT NOT NULL,
        markdown_status TEXT NOT NULL CHECK(markdown_status IN ('pending','confirmed','skipped','failed')),
        status TEXT NOT NULL CHECK(status IN ('registered','partial','completed','failed','sent_unverified','needs_action')),
        pipeline_status TEXT NOT NULL CHECK(pipeline_status IN ('registered','completed','failed','sent_unverified','needs_action')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(run_id, analysis_hash)
      );

      CREATE TABLE IF NOT EXISTS workspace_delivery_receipts (
        delivery_id TEXT NOT NULL REFERENCES workspace_delivery_runs(delivery_id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('job_registered','markdown','action_items','feishu','direct_report')),
        status TEXT NOT NULL CHECK(status IN ('pending','confirmed','skipped','failed','sent_unverified','needs_action')),
        receipt_hash TEXT,
        reason_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(delivery_id, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_delivery_status ON workspace_delivery_runs(status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_workspace_delivery_receipts_status ON workspace_delivery_receipts(status, updated_at);
    `);

    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/operational_delivery/.test(jobSql)) {
      db.exec(`
        DROP INDEX IF EXISTS idx_workspace_jobs_ready;
        DROP INDEX IF EXISTS idx_workspace_jobs_aggregate;
        ALTER TABLE workspace_jobs RENAME TO workspace_jobs_legacy_006;
        CREATE TABLE workspace_jobs (
          job_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('candidate_evaluation','candidate_decision','knowledge_revision','resource_capture','resource_verify','operational_delivery')),
          status TEXT NOT NULL CHECK(status IN ('pending','leased','retry_wait','succeeded','sent_unverified','needs_action','dead_letter','cancelled')),
          outcome TEXT CHECK(outcome IN ('success','retryable','degraded','rolled_back','needs_action') OR outcome IS NULL),
          aggregate_type TEXT NOT NULL CHECK(aggregate_type IN ('candidate','candidate_batch','knowledge','resource','source_version','delivery')),
          aggregate_id TEXT NOT NULL,
          aggregate_version INTEGER NOT NULL CHECK(aggregate_version >= 1),
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          dedupe_key TEXT NOT NULL UNIQUE,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
          max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 100),
          lease_owner TEXT,
          lease_expires_at TEXT,
          run_after TEXT NOT NULL,
          last_error_code TEXT,
          last_error_details TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO workspace_jobs (
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        ) SELECT
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        FROM workspace_jobs_legacy_006;
        DROP TABLE workspace_jobs_legacy_006;
        CREATE INDEX idx_workspace_jobs_ready ON workspace_jobs(status, run_after, created_at);
        CREATE INDEX idx_workspace_jobs_aggregate ON workspace_jobs(aggregate_type, aggregate_id, aggregate_version);
      `);
    }
    db.prepare("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)").run("capability.delivery_coordinator", "shadow");
  }, (db) => {
    const missing = [];
    for (const table of ["workspace_delivery_runs", "workspace_delivery_receipts"]) {
      if (!tableExists(db, table)) missing.push(`table:${table}`);
    }
    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/operational_delivery/.test(jobSql)) missing.push("workspace_jobs.kind:operational_delivery");
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("007-controlled-workspace-search", WORKSPACE_SEARCH_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_index_meta (
        index_name TEXT PRIMARY KEY CHECK(index_name IN ('knowledge','evidence')),
        schema_version INTEGER NOT NULL CHECK(schema_version >= 1),
        content_policy_version INTEGER NOT NULL CHECK(content_policy_version >= 1),
        status TEXT NOT NULL CHECK(status IN ('missing','building','ready','failed','degraded','disabled')),
        source_high_water INTEGER NOT NULL DEFAULT 0 CHECK(source_high_water >= 0),
        indexed_high_water INTEGER NOT NULL DEFAULT 0 CHECK(indexed_high_water >= 0),
        budget_bytes INTEGER NOT NULL DEFAULT 0 CHECK(budget_bytes >= 0),
        used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes >= 0),
        integrity_checked_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspace_index_documents (
        index_name TEXT NOT NULL CHECK(index_name IN ('knowledge','evidence')),
        document_id TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        claim TEXT NOT NULL DEFAULT '',
        context TEXT NOT NULL DEFAULT '',
        metadata TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','sensitive','restricted')),
        valid_until TEXT,
        evidence_count INTEGER NOT NULL DEFAULT 0 CHECK(evidence_count >= 0),
        entities_json TEXT NOT NULL DEFAULT '[]',
        dates_json TEXT NOT NULL DEFAULT '[]',
        content_bytes INTEGER NOT NULL DEFAULT 0 CHECK(content_bytes >= 0),
        truncation_reason TEXT,
        source_generation INTEGER NOT NULL DEFAULT 0 CHECK(source_generation >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(index_name, document_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_index_documents_entity ON workspace_index_documents(index_name, entity_id, status);
      CREATE INDEX IF NOT EXISTS idx_workspace_index_documents_generation ON workspace_index_documents(index_name, source_generation, document_id);

      CREATE TABLE IF NOT EXISTS workspace_retrieval_traces (
        retrieval_trace_id TEXT PRIMARY KEY,
        query_hash TEXT NOT NULL,
        query_class TEXT NOT NULL CHECK(query_class IN ('user_search','agent_context','maintenance')),
        filters_json TEXT NOT NULL DEFAULT '{}',
        index_versions_json TEXT NOT NULL DEFAULT '{}',
        candidate_order_json TEXT NOT NULL DEFAULT '[]',
        truncation_reason TEXT,
        source_high_water INTEGER NOT NULL CHECK(source_high_water >= 0),
        indexed_high_water INTEGER NOT NULL CHECK(indexed_high_water >= 0),
        degraded_reason TEXT,
        fallback_type TEXT,
        authoritative INTEGER NOT NULL CHECK(authoritative IN (0,1)),
        sensitivity_policy TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_retrieval_traces_created ON workspace_retrieval_traces(created_at DESC, retrieval_trace_id DESC);
      CREATE TRIGGER IF NOT EXISTS workspace_retrieval_traces_immutable_update
      BEFORE UPDATE ON workspace_retrieval_traces
      BEGIN
        SELECT RAISE(ABORT, 'RETRIEVAL_TRACE_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_retrieval_traces_immutable_delete
      BEFORE DELETE ON workspace_retrieval_traces
      BEGIN
        SELECT RAISE(ABORT, 'RETRIEVAL_TRACE_IMMUTABLE');
      END;
    `);
    const insert = db.prepare(`INSERT OR IGNORE INTO workspace_index_meta
      (index_name, schema_version, content_policy_version, status, source_high_water, indexed_high_water, updated_at)
      VALUES (?, 1, 1, 'missing', 0, 0, ?)`);
    const timestamp = new Date().toISOString();
    insert.run("knowledge", timestamp);
    insert.run("evidence", timestamp);

    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/index_build/.test(jobSql)) {
      db.exec(`
        DROP INDEX IF EXISTS idx_workspace_jobs_ready;
        DROP INDEX IF EXISTS idx_workspace_jobs_aggregate;
        ALTER TABLE workspace_jobs RENAME TO workspace_jobs_legacy_007;
        CREATE TABLE workspace_jobs (
          job_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('candidate_evaluation','candidate_decision','knowledge_revision','resource_capture','resource_verify','operational_delivery','index_build')),
          status TEXT NOT NULL CHECK(status IN ('pending','leased','retry_wait','succeeded','sent_unverified','needs_action','dead_letter','cancelled')),
          outcome TEXT CHECK(outcome IN ('success','retryable','degraded','rolled_back','needs_action') OR outcome IS NULL),
          aggregate_type TEXT NOT NULL CHECK(aggregate_type IN ('candidate','candidate_batch','knowledge','resource','source_version','delivery','index')),
          aggregate_id TEXT NOT NULL,
          aggregate_version INTEGER NOT NULL CHECK(aggregate_version >= 1),
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          dedupe_key TEXT NOT NULL UNIQUE,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
          max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 100),
          lease_owner TEXT,
          lease_expires_at TEXT,
          run_after TEXT NOT NULL,
          last_error_code TEXT,
          last_error_details TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO workspace_jobs (
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        ) SELECT
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        FROM workspace_jobs_legacy_007;
        DROP TABLE workspace_jobs_legacy_007;
        CREATE INDEX idx_workspace_jobs_ready ON workspace_jobs(status, run_after, created_at);
        CREATE INDEX idx_workspace_jobs_aggregate ON workspace_jobs(aggregate_type, aggregate_id, aggregate_version);
      `);
    }
    db.prepare("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)").run("capability.workspace_search", "shadow");
  }, (db) => {
    const missing = [];
    for (const table of ["workspace_index_meta", "workspace_index_documents", "workspace_retrieval_traces"]) {
      if (!tableExists(db, table)) missing.push(`table:${table}`);
    }
    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/index_build/.test(jobSql)) missing.push("workspace_jobs.kind:index_build");
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("008-controlled-workspace-projection", WORKSPACE_PROJECTION_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_projection_policies (
        instance_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK(state IN ('disabled','shadow','enabled','contracted')),
        sensitivity_policy TEXT NOT NULL CHECK(sensitivity_policy IN ('normal-only','explicit-sensitive')),
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        last_gate_id TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO workspace_projection_policies(instance_id, state, sensitivity_policy, version, updated_at)
        VALUES ('local', 'disabled', 'normal-only', 1, '${new Date().toISOString()}');

      CREATE TABLE IF NOT EXISTS workspace_projections (
        projection_id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL REFERENCES workspace_projection_policies(instance_id),
        entry_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        relative_path TEXT NOT NULL CHECK(relative_path NOT LIKE '/%' AND relative_path NOT LIKE '%..%' AND relative_path NOT LIKE '%\\\\%'),
        status TEXT NOT NULL CHECK(status IN ('pending','synced','external_change','conflict','deleted','moved','needs_action','disabled','sensitivity_blocked')),
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        base_hash TEXT,
        last_projected_hash TEXT,
        semantic_hash TEXT,
        sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','sensitive','restricted')),
        external_state TEXT NOT NULL DEFAULT 'unknown' CHECK(external_state IN ('unknown','unchanged','changed','deleted','moved','conflict')),
        conflict_count INTEGER NOT NULL DEFAULT 0 CHECK(conflict_count >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(instance_id, entry_id, revision_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_projections_status ON workspace_projections(status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_workspace_projections_entry ON workspace_projections(entry_id, revision_id);

      CREATE TABLE IF NOT EXISTS workspace_projection_files (
        projection_id TEXT PRIMARY KEY REFERENCES workspace_projections(projection_id) ON DELETE CASCADE,
        relative_path TEXT NOT NULL,
        base_hash TEXT,
        last_projected_hash TEXT,
        last_semantic_hash TEXT,
        file_state TEXT NOT NULL CHECK(file_state IN ('missing','present','changed','deleted','moved','conflict')),
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspace_projection_events (
        event_id TEXT PRIMARY KEY,
        projection_id TEXT NOT NULL REFERENCES workspace_projections(projection_id),
        event_type TEXT NOT NULL CHECK(event_type IN ('projected','external_change','conflict','deleted','moved','decided')),
        payload_hash TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_projection_events_created ON workspace_projection_events(created_at DESC, event_id DESC);
      CREATE TRIGGER IF NOT EXISTS workspace_projection_events_immutable_update
      BEFORE UPDATE ON workspace_projection_events
      BEGIN
        SELECT RAISE(ABORT, 'PROJECTION_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_projection_events_immutable_delete
      BEFORE DELETE ON workspace_projection_events
      BEGIN
        SELECT RAISE(ABORT, 'PROJECTION_EVENT_IMMUTABLE');
      END;
    `);

    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/projection/.test(jobSql)) {
      db.exec(`
        DROP INDEX IF EXISTS idx_workspace_jobs_ready;
        DROP INDEX IF EXISTS idx_workspace_jobs_aggregate;
        ALTER TABLE workspace_jobs RENAME TO workspace_jobs_legacy_008;
        CREATE TABLE workspace_jobs (
          job_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('candidate_evaluation','candidate_decision','knowledge_revision','resource_capture','resource_verify','operational_delivery','index_build','projection')),
          status TEXT NOT NULL CHECK(status IN ('pending','leased','retry_wait','succeeded','sent_unverified','needs_action','dead_letter','cancelled')),
          outcome TEXT CHECK(outcome IN ('success','retryable','degraded','rolled_back','needs_action') OR outcome IS NULL),
          aggregate_type TEXT NOT NULL CHECK(aggregate_type IN ('candidate','candidate_batch','knowledge','resource','source_version','delivery','index','projection')),
          aggregate_id TEXT NOT NULL,
          aggregate_version INTEGER NOT NULL CHECK(aggregate_version >= 1),
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          dedupe_key TEXT NOT NULL UNIQUE,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
          max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 100),
          lease_owner TEXT,
          lease_expires_at TEXT,
          run_after TEXT NOT NULL,
          last_error_code TEXT,
          last_error_details TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO workspace_jobs (
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        ) SELECT
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        FROM workspace_jobs_legacy_008;
        DROP TABLE workspace_jobs_legacy_008;
        CREATE INDEX idx_workspace_jobs_ready ON workspace_jobs(status, run_after, created_at);
        CREATE INDEX idx_workspace_jobs_aggregate ON workspace_jobs(aggregate_type, aggregate_id, aggregate_version);
      `);
    }
    db.prepare("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)").run("capability.projection_obsidian", "disabled");
  }, (db) => {
    const missing = [];
    for (const table of ["workspace_projection_policies", "workspace_projections", "workspace_projection_files", "workspace_projection_events"]) {
      if (!tableExists(db, table)) missing.push(`table:${table}`);
    }
    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/projection/.test(jobSql)) missing.push("workspace_jobs.kind:projection");
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("009-controlled-workspace-auto-apply-shadow", WORKSPACE_SHADOW_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_shadow_runs (
        shadow_run_id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        retrieval_trace_id TEXT,
        input_hash TEXT NOT NULL,
        result_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        shadow_eligible INTEGER NOT NULL CHECK(shadow_eligible IN (0,1)),
        would_apply INTEGER NOT NULL CHECK(would_apply IN (0,1)),
        reason_codes_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_shadow_runs_candidate ON workspace_shadow_runs(candidate_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS workspace_shadow_replays (
        replay_id TEXT PRIMARY KEY,
        shadow_run_id TEXT NOT NULL REFERENCES workspace_shadow_runs(shadow_run_id),
        input_hash TEXT NOT NULL,
        replay_hash TEXT NOT NULL,
        same_decision INTEGER NOT NULL CHECK(same_decision IN (0,1)),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_shadow_replays_run ON workspace_shadow_replays(shadow_run_id, created_at DESC);

      CREATE TRIGGER IF NOT EXISTS workspace_shadow_runs_immutable_update
      BEFORE UPDATE ON workspace_shadow_runs
      BEGIN
        SELECT RAISE(ABORT, 'SHADOW_RUN_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_shadow_runs_immutable_delete
      BEFORE DELETE ON workspace_shadow_runs
      BEGIN
        SELECT RAISE(ABORT, 'SHADOW_RUN_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_shadow_replays_immutable_update
      BEFORE UPDATE ON workspace_shadow_replays
      BEGIN
        SELECT RAISE(ABORT, 'SHADOW_REPLAY_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_shadow_replays_immutable_delete
      BEFORE DELETE ON workspace_shadow_replays
      BEGIN
        SELECT RAISE(ABORT, 'SHADOW_REPLAY_IMMUTABLE');
      END;
    `);

    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/auto_apply_shadow/.test(jobSql)) {
      db.exec(`
        DROP INDEX IF EXISTS idx_workspace_jobs_ready;
        DROP INDEX IF EXISTS idx_workspace_jobs_aggregate;
        ALTER TABLE workspace_jobs RENAME TO workspace_jobs_legacy_009;
        CREATE TABLE workspace_jobs (
          job_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('candidate_evaluation','candidate_decision','knowledge_revision','resource_capture','resource_verify','operational_delivery','index_build','projection','auto_apply_shadow')),
          status TEXT NOT NULL CHECK(status IN ('pending','leased','retry_wait','succeeded','sent_unverified','needs_action','dead_letter','cancelled')),
          outcome TEXT CHECK(outcome IN ('success','retryable','degraded','rolled_back','needs_action') OR outcome IS NULL),
          aggregate_type TEXT NOT NULL CHECK(aggregate_type IN ('candidate','candidate_batch','knowledge','resource','source_version','delivery','index','projection')),
          aggregate_id TEXT NOT NULL,
          aggregate_version INTEGER NOT NULL CHECK(aggregate_version >= 1),
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          dedupe_key TEXT NOT NULL UNIQUE,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
          max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 100),
          lease_owner TEXT,
          lease_expires_at TEXT,
          run_after TEXT NOT NULL,
          last_error_code TEXT,
          last_error_details TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO workspace_jobs (
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        ) SELECT
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        FROM workspace_jobs_legacy_009;
        DROP TABLE workspace_jobs_legacy_009;
        CREATE INDEX idx_workspace_jobs_ready ON workspace_jobs(status, run_after, created_at);
        CREATE INDEX idx_workspace_jobs_aggregate ON workspace_jobs(aggregate_type, aggregate_id, aggregate_version);
      `);
    }
    db.prepare("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)").run("capability.knowledge_auto_apply_shadow", "shadow");
    db.prepare("UPDATE workspace_meta SET value = 'disabled', updated_at = ? WHERE key = 'capability.knowledge_auto_apply'").run(new Date().toISOString());
  }, (db) => {
    const missing = [];
    for (const table of ["workspace_shadow_runs", "workspace_shadow_replays"]) {
      if (!tableExists(db, table)) missing.push(`table:${table}`);
    }
    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/auto_apply_shadow/.test(jobSql)) missing.push("workspace_jobs.kind:auto_apply_shadow");
    const shadow = db.prepare("SELECT value FROM workspace_meta WHERE key = 'capability.knowledge_auto_apply_shadow'").get()?.value;
    if (shadow !== "shadow") missing.push("workspace_meta.capability.knowledge_auto_apply_shadow");
    const formal = db.prepare("SELECT value FROM workspace_meta WHERE key = 'capability.knowledge_auto_apply'").get()?.value;
    if (formal !== "disabled") missing.push("workspace_meta.capability.knowledge_auto_apply");
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("010-controlled-workspace-switch-and-migration", WORKSPACE_CONTROL_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_migrations (
        migration_id TEXT PRIMARY KEY,
        from_version TEXT NOT NULL,
        to_version TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('pending','registering','fingerprinting','verifying','completed','rolled_back','failed')),
        checkpoint TEXT NOT NULL DEFAULT '',
        processed INTEGER NOT NULL DEFAULT 0 CHECK(processed >= 0),
        skipped INTEGER NOT NULL DEFAULT 0 CHECK(skipped >= 0),
        failed INTEGER NOT NULL DEFAULT 0 CHECK(failed >= 0),
        input_fingerprint TEXT,
        comparison_state TEXT NOT NULL DEFAULT 'pending' CHECK(comparison_state IN ('pending','matching','diverged','complete')),
        supported_source_version TEXT NOT NULL,
        migration_code_version TEXT NOT NULL,
        previous_capabilities_json TEXT NOT NULL DEFAULT '{}',
        database_backup_manifest TEXT,
        object_manifest TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        rolled_back_at TEXT,
        last_error_code TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_migration_items (
        item_id TEXT PRIMARY KEY,
        migration_id TEXT NOT NULL REFERENCES workspace_migrations(migration_id),
        root_key TEXT NOT NULL,
        relative_path TEXT NOT NULL CHECK(relative_path NOT LIKE '/%' AND relative_path NOT LIKE '%..%' AND relative_path NOT LIKE '%\\\\%'),
        identity_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending_fingerprint','fingerprinting','verified','changed_external','skipped','failed')),
        provisional_fingerprint TEXT,
        full_fingerprint TEXT,
        size INTEGER NOT NULL CHECK(size >= 0),
        mtime_ms INTEGER NOT NULL,
        file_id TEXT,
        error_code TEXT,
        processed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(root_key, relative_path)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_migration_items_state ON workspace_migration_items(state, item_id);

      CREATE TABLE IF NOT EXISTS workspace_capability_gates (
        gate_id TEXT PRIMARY KEY,
        capability TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','passed','failed','rolled_back')),
        target_state TEXT NOT NULL CHECK(target_state IN ('disabled','shadow','enabled','contracted')),
        previous_state TEXT NOT NULL CHECK(previous_state IN ('disabled','shadow','enabled','contracted')),
        verified_resource_ids_json TEXT NOT NULL DEFAULT '[]',
        unexplained_fallback_count INTEGER NOT NULL DEFAULT 0 CHECK(unexplained_fallback_count >= 0),
        reason_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_capability_gates_lookup ON workspace_capability_gates(capability, instance_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS workspace_capability_history (
        transition_id TEXT PRIMARY KEY,
        capability TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        previous_state TEXT NOT NULL,
        next_state TEXT NOT NULL,
        gate_id TEXT,
        reason_code TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_capability_history_lookup ON workspace_capability_history(capability, instance_id, created_at DESC);
      CREATE TRIGGER IF NOT EXISTS workspace_capability_history_immutable_update
      BEFORE UPDATE ON workspace_capability_history
      BEGIN
        SELECT RAISE(ABORT, 'CAPABILITY_HISTORY_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_capability_history_immutable_delete
      BEFORE DELETE ON workspace_capability_history
      BEGIN
        SELECT RAISE(ABORT, 'CAPABILITY_HISTORY_IMMUTABLE');
      END;

      CREATE TABLE IF NOT EXISTS workspace_compat_observations (
        observation_id TEXT PRIMARY KEY,
        capability TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        observation_type TEXT NOT NULL CHECK(observation_type IN ('fallback','would_reject','comparison','legacy_read')),
        reason_code TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0 CHECK(count >= 0),
        last_seen_at TEXT NOT NULL,
        details_hash TEXT,
        UNIQUE(capability, instance_id, observation_type, reason_code)
      );

      CREATE TABLE IF NOT EXISTS workspace_capacity (
        instance_id TEXT PRIMARY KEY,
        max_bytes INTEGER NOT NULL CHECK(max_bytes >= 0),
        max_files INTEGER NOT NULL CHECK(max_files >= 0),
        max_ms INTEGER NOT NULL CHECK(max_ms >= 0),
        used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes >= 0),
        used_files INTEGER NOT NULL DEFAULT 0 CHECK(used_files >= 0),
        last_checked_at TEXT,
        state TEXT NOT NULL DEFAULT 'available' CHECK(state IN ('available','paused','exceeded','unknown')),
        updated_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO workspace_capacity(instance_id, max_bytes, max_files, max_ms, updated_at)
        VALUES ('local', 1073741824, 100000, 300000, '${new Date().toISOString()}');

      CREATE TABLE IF NOT EXISTS workspace_rollbacks (
        rollback_id TEXT PRIMARY KEY,
        capability TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        previous_state TEXT NOT NULL,
        next_state TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        cancelled_jobs INTEGER NOT NULL DEFAULT 0 CHECK(cancelled_jobs >= 0),
        backup_overwrite INTEGER NOT NULL DEFAULT 0 CHECK(backup_overwrite = 0),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_rollbacks_created ON workspace_rollbacks(created_at DESC, rollback_id DESC);

      INSERT OR IGNORE INTO workspace_migrations
        (migration_id, from_version, to_version, phase, supported_source_version, migration_code_version, started_at, updated_at)
        VALUES ('workspace-control-local', '009-controlled-workspace-auto-apply-shadow', '010-controlled-workspace-switch-and-migration', 'completed', 'pre-workspace-legacy', '010', '${new Date().toISOString()}', '${new Date().toISOString()}');
    `);

    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/migration_fingerprint/.test(jobSql)) {
      db.exec(`
        DROP INDEX IF EXISTS idx_workspace_jobs_ready;
        DROP INDEX IF EXISTS idx_workspace_jobs_aggregate;
        ALTER TABLE workspace_jobs RENAME TO workspace_jobs_legacy_010;
        CREATE TABLE workspace_jobs (
          job_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('candidate_evaluation','candidate_decision','knowledge_revision','resource_capture','resource_verify','operational_delivery','index_build','projection','auto_apply_shadow','migration_fingerprint')),
          status TEXT NOT NULL CHECK(status IN ('pending','leased','retry_wait','succeeded','sent_unverified','needs_action','dead_letter','cancelled')),
          outcome TEXT CHECK(outcome IN ('success','retryable','degraded','rolled_back','needs_action') OR outcome IS NULL),
          aggregate_type TEXT NOT NULL CHECK(aggregate_type IN ('candidate','candidate_batch','knowledge','resource','source_version','delivery','index','projection')),
          aggregate_id TEXT NOT NULL,
          aggregate_version INTEGER NOT NULL CHECK(aggregate_version >= 1),
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          dedupe_key TEXT NOT NULL UNIQUE,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
          max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 100),
          lease_owner TEXT,
          lease_expires_at TEXT,
          run_after TEXT NOT NULL,
          last_error_code TEXT,
          last_error_details TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO workspace_jobs (
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        ) SELECT
          job_id, kind, status, outcome, aggregate_type, aggregate_id, aggregate_version,
          payload_hash, payload_json, dedupe_key, attempt, max_attempts, lease_owner,
          lease_expires_at, run_after, last_error_code, last_error_details, created_at, updated_at
        FROM workspace_jobs_legacy_010;
        DROP TABLE workspace_jobs_legacy_010;
        CREATE INDEX idx_workspace_jobs_ready ON workspace_jobs(status, run_after, created_at);
        CREATE INDEX idx_workspace_jobs_aggregate ON workspace_jobs(aggregate_type, aggregate_id, aggregate_version);
      `);
    }
  }, (db) => {
    const missing = [];
    for (const table of ["workspace_migrations", "workspace_migration_items", "workspace_capability_gates", "workspace_capability_history", "workspace_compat_observations", "workspace_capacity", "workspace_rollbacks"]) {
      if (!tableExists(db, table)) missing.push(`table:${table}`);
    }
    const jobSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_jobs'").get()?.sql || "";
    if (!/migration_fingerprint/.test(jobSql)) missing.push("workspace_jobs.kind:migration_fingerprint");
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("011-controlled-workspace-acceptance-closure", "workspace export registry and API acceptance closure", (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_exports (
        export_id TEXT PRIMARY KEY,
        source_resource_id TEXT NOT NULL REFERENCES workspace_resources(resource_id),
        resource_id TEXT REFERENCES workspace_resources(resource_id),
        status TEXT NOT NULL CHECK(status IN ('pending','succeeded','failed','needs_action','cancelled')),
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal','sensitive','restricted')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_exports_source ON workspace_exports(source_resource_id, created_at DESC);
    `);
  }, (db) => ({ ok: tableExists(db, "workspace_exports"), missing: tableExists(db, "workspace_exports") ? [] : ["table:workspace_exports"] })),
  makeDefinition("012-controlled-workspace-audit-events", "preserve audit history while adding controlled workspace mutation event types", (db) => {
    db.exec(`
      DROP TRIGGER IF EXISTS workspace_events_immutable_update;
      DROP TRIGGER IF EXISTS workspace_events_immutable_delete;
      CREATE TABLE workspace_events_next (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK(event_type IN ('source_registered','source_version_verified','resource_pinned','evidence_created','candidate_created','candidate_evaluated','candidate_decided','knowledge_revision_created','job_enqueued','job_completed','capability_switched','resource_lifecycle_changed','sensitivity_raised','export_registered')),
        aggregate_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO workspace_events_next (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
        SELECT event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at FROM workspace_events;
      DROP TABLE workspace_events;
      ALTER TABLE workspace_events_next RENAME TO workspace_events;
      CREATE INDEX idx_workspace_events_aggregate ON workspace_events(aggregate_type, aggregate_id, created_at);
      CREATE TRIGGER workspace_events_immutable_update
      BEFORE UPDATE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER workspace_events_immutable_delete
      BEFORE DELETE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => {
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_events'").get()?.sql || "";
    const triggerCount = Number(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name IN ('workspace_events_immutable_update','workspace_events_immutable_delete')").get().count || 0);
    const ok = /resource_lifecycle_changed/.test(sql) && /sensitivity_raised/.test(sql) && /export_registered/.test(sql) && triggerCount === 2;
    return { ok, missing: ok ? [] : ["workspace_events.audit_event_types_or_triggers"] };
  }),
  makeDefinition("013-contact-bindings", "local user-confirmed contact name to email preference bindings", (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS contact_bindings (
        normalized_name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        email TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_contact_bindings_email ON contact_bindings(email);
    `);
  }, (db) => {
    const ok = tableExists(db, "contact_bindings")
      && ["normalized_name", "display_name", "email", "created_at", "updated_at"]
        .every((column) => columnExists(db, "contact_bindings", column))
      && Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_contact_bindings_email'").get());
    return { ok, missing: ok ? [] : ["table:contact_bindings_or_index"] };
  }),
  makeDefinition("014-agent-situations", "versioned local Situation records with immutable status history and audit compatibility", (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS situations (
        situation_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK(version >= 1),
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        priority TEXT NOT NULL CHECK(priority IN ('P0','P1','P2')),
        status TEXT NOT NULL CHECK(status IN ('active','waiting','snoozed','completed','ignored')),
        deadline_at TEXT,
        next_follow_up_at TEXT,
        waiting_on TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK(status <> 'waiting' OR (waiting_on IS NOT NULL AND length(trim(waiting_on)) > 0)),
        CHECK(status <> 'snoozed' OR next_follow_up_at IS NOT NULL)
      );

      CREATE TABLE IF NOT EXISTS situation_emails (
        situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
        email_id INTEGER NOT NULL REFERENCES emails(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (situation_id, email_id)
      );

      CREATE TABLE IF NOT EXISTS situation_threads (
        situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (situation_id, thread_id)
      );

      CREATE TABLE IF NOT EXISTS situation_status_history (
        history_id TEXT PRIMARY KEY,
        situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        previous_status TEXT,
        next_status TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_situations_status_updated
        ON situations(status, priority, updated_at DESC, situation_id DESC);
      CREATE INDEX IF NOT EXISTS idx_situation_emails_email
        ON situation_emails(email_id, situation_id);
      CREATE INDEX IF NOT EXISTS idx_situation_threads_thread
        ON situation_threads(thread_id, situation_id);
      CREATE INDEX IF NOT EXISTS idx_situation_status_history_situation
        ON situation_status_history(situation_id, version DESC, created_at DESC);

      CREATE TRIGGER IF NOT EXISTS situation_status_history_immutable_update
      BEFORE UPDATE ON situation_status_history
      BEGIN
        SELECT RAISE(ABORT, 'SITUATION_STATUS_HISTORY_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS situation_status_history_immutable_delete
      BEFORE DELETE ON situation_status_history
      BEGIN
        SELECT RAISE(ABORT, 'SITUATION_STATUS_HISTORY_IMMUTABLE');
      END;

      DROP TRIGGER IF EXISTS workspace_events_immutable_update;
      DROP TRIGGER IF EXISTS workspace_events_immutable_delete;
      DROP TABLE IF EXISTS workspace_events_next;
      CREATE TABLE workspace_events_next (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK(event_type IN ('source_registered','source_version_verified','resource_pinned','evidence_created','candidate_created','candidate_evaluated','candidate_decided','knowledge_revision_created','job_enqueued','job_completed','capability_switched','resource_lifecycle_changed','sensitivity_raised','export_registered','situation_created','situation_updated')),
        aggregate_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO workspace_events_next (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
        SELECT event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at FROM workspace_events;
      DROP TABLE workspace_events;
      ALTER TABLE workspace_events_next RENAME TO workspace_events;
      CREATE INDEX IF NOT EXISTS idx_workspace_events_aggregate ON workspace_events(aggregate_type, aggregate_id, created_at);
      CREATE TRIGGER workspace_events_immutable_update
      BEFORE UPDATE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER workspace_events_immutable_delete
      BEFORE DELETE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => verifySituations(db)),
  makeDefinition("015-direct-knowledge-foundation", "direct analysis knowledge entries with immutable source references", (db) => {
    const entriesSql = tableSql(db, "knowledge_entries");
    if (!entriesSql.includes("'analysis'")) rebuildKnowledgeTables(db);
    else {
      addColumnIfMissing(db, "knowledge_revisions", "body_markdown", "TEXT");
      addColumnIfMissing(db, "knowledge_revisions", "paragraphs_json", "TEXT");
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_revision_sources (
        revision_id TEXT NOT NULL REFERENCES knowledge_revisions(revision_id) ON DELETE CASCADE,
        source_type TEXT NOT NULL CHECK(source_type IN ('email','attachment')),
        stable_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        excerpt TEXT,
        source_state TEXT NOT NULL CHECK(source_state IN ('reference_resolved','reference_unavailable','snapshot_fixed')),
        source_version_id TEXT REFERENCES source_versions(source_version_id),
        evidence_id TEXT REFERENCES evidence_refs(evidence_id),
        created_at TEXT NOT NULL,
        UNIQUE(revision_id, source_type, stable_id)
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_revision_sources_revision
        ON knowledge_revision_sources(revision_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_knowledge_revision_sources_stable
        ON knowledge_revision_sources(source_type, stable_id, created_at);

      CREATE TRIGGER IF NOT EXISTS workspace_knowledge_revisions_immutable_update
      BEFORE UPDATE ON knowledge_revisions
      BEGIN
        SELECT RAISE(ABORT, 'KNOWLEDGE_REVISION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_knowledge_revisions_immutable_delete
      BEFORE DELETE ON knowledge_revisions
      BEGIN
        SELECT RAISE(ABORT, 'KNOWLEDGE_REVISION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_revision_sources_immutable_update
      BEFORE UPDATE ON knowledge_revision_sources
      BEGIN
        SELECT RAISE(ABORT, 'KNOWLEDGE_REVISION_SOURCE_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_revision_sources_immutable_delete
      BEFORE DELETE ON knowledge_revision_sources
      BEGIN
        SELECT RAISE(ABORT, 'KNOWLEDGE_REVISION_SOURCE_IMMUTABLE');
      END;
    `);

    const workspaceEventsSql = tableSql(db, "workspace_events");
    if (!DIRECT_KNOWLEDGE_EVENT_TYPES.every((eventType) => workspaceEventsSql.includes(`'${eventType}'`))) {
      db.exec(`
        DROP TRIGGER IF EXISTS workspace_events_immutable_update;
        DROP TRIGGER IF EXISTS workspace_events_immutable_delete;
        DROP TABLE IF EXISTS workspace_events_next;
        CREATE TABLE workspace_events_next (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL CHECK(event_type IN ('source_registered','source_version_verified','resource_pinned','evidence_created','candidate_created','candidate_evaluated','candidate_decided','knowledge_revision_created','job_enqueued','job_completed','capability_switched','resource_lifecycle_changed','sensitivity_raised','export_registered','situation_created','situation_updated','knowledge_direct_created','knowledge_direct_updated')),
          aggregate_type TEXT NOT NULL,
          aggregate_id TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          actor TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO workspace_events_next (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
          SELECT event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at FROM workspace_events;
        DROP TABLE workspace_events;
        ALTER TABLE workspace_events_next RENAME TO workspace_events;
        CREATE INDEX IF NOT EXISTS idx_workspace_events_aggregate ON workspace_events(aggregate_type, aggregate_id, created_at);
      `);
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS workspace_events_immutable_update
      BEFORE UPDATE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS workspace_events_immutable_delete
      BEFORE DELETE ON workspace_events
      BEGIN
        SELECT RAISE(ABORT, 'WORKSPACE_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => verifyDirectKnowledge(db)),
  makeDefinition("016-mail-drafts", "immutable local mail draft revisions, managed attachment references, and append-only delivery audit events", (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mail_drafts (
        draft_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        current_revision_id TEXT REFERENCES mail_draft_revisions(revision_id),
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','awaiting_confirmation','sending','sent','sent_unverified','failed','cancelled')),
        approved_revision_id TEXT REFERENCES mail_draft_revisions(revision_id),
        approved_content_hash TEXT,
        approval_expires_at TEXT,
        approval_confirmed_at TEXT,
        sent_api_mid TEXT,
        sent_rfc_message_id TEXT,
        last_error_code TEXT,
        last_error_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mail_drafts_status_updated
        ON mail_drafts(status, updated_at DESC, draft_id DESC);
      CREATE INDEX IF NOT EXISTS idx_mail_drafts_current_revision
        ON mail_drafts(current_revision_id);

      CREATE TABLE IF NOT EXISTS mail_draft_revisions (
        revision_id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL REFERENCES mail_drafts(draft_id) ON DELETE RESTRICT,
        revision_no INTEGER NOT NULL CHECK(revision_no >= 1),
        content_hash TEXT NOT NULL,
        to_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(to_json) = 1 AND json_type(to_json) = 'array'),
        cc_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(cc_json) = 1 AND json_type(cc_json) = 'array'),
        bcc_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(bcc_json) = 1 AND json_type(bcc_json) = 'array'),
        subject TEXT NOT NULL,
        html_body TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('new','reply','threaded-forward')),
        reply_to_api_mid TEXT,
        reply_target_rfc_message_id TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(draft_id, revision_no),
        CHECK(
          (mode = 'new' AND reply_to_api_mid IS NULL)
          OR (mode IN ('reply','threaded-forward') AND reply_to_api_mid IS NOT NULL AND length(trim(reply_to_api_mid)) > 0)
        )
      );
      CREATE INDEX IF NOT EXISTS idx_mail_draft_revisions_draft_revision
        ON mail_draft_revisions(draft_id, revision_no DESC);

      CREATE TABLE IF NOT EXISTS mail_draft_revision_attachments (
        revision_id TEXT NOT NULL REFERENCES mail_draft_revisions(revision_id) ON DELETE RESTRICT,
        attachment_order INTEGER NOT NULL CHECK(attachment_order >= 0),
        resource_id TEXT NOT NULL REFERENCES workspace_resources(resource_id) ON DELETE RESTRICT,
        filename TEXT NOT NULL,
        media_type TEXT,
        size INTEGER NOT NULL CHECK(size >= 0),
        content_hash TEXT NOT NULL,
        PRIMARY KEY(revision_id, attachment_order),
        UNIQUE(revision_id, resource_id)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_draft_revision_attachments_resource
        ON mail_draft_revision_attachments(resource_id, revision_id);

      CREATE TABLE IF NOT EXISTS mail_draft_events (
        event_id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL REFERENCES mail_drafts(draft_id) ON DELETE RESTRICT,
        revision_id TEXT REFERENCES mail_draft_revisions(revision_id) ON DELETE RESTRICT,
        event_type TEXT NOT NULL CHECK(event_type IN ('created','revised','approval_requested','approval_confirmed','confirmation_invalidated','sending','sent','sent_unverified','failed','cancelled')),
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json) = 1),
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mail_draft_events_draft_created
        ON mail_draft_events(draft_id, created_at DESC, event_id DESC);
      CREATE INDEX IF NOT EXISTS idx_mail_draft_events_revision_created
        ON mail_draft_events(revision_id, created_at DESC, event_id DESC);

      CREATE TRIGGER IF NOT EXISTS mail_drafts_revision_refs_insert
      BEFORE INSERT ON mail_drafts
      BEGIN
        SELECT CASE WHEN NEW.current_revision_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM mail_draft_revisions
           WHERE revision_id = NEW.current_revision_id AND draft_id = NEW.draft_id
        ) THEN RAISE(ABORT, 'MAIL_DRAFT_CURRENT_REVISION_INVALID') END;
        SELECT CASE WHEN NEW.approved_revision_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM mail_draft_revisions
           WHERE revision_id = NEW.approved_revision_id AND draft_id = NEW.draft_id
        ) THEN RAISE(ABORT, 'MAIL_DRAFT_APPROVED_REVISION_INVALID') END;
        SELECT CASE WHEN NEW.approved_revision_id IS NOT NULL AND (
          NEW.approved_content_hash IS NULL OR NOT EXISTS (
            SELECT 1 FROM mail_draft_revisions
             WHERE revision_id = NEW.approved_revision_id
               AND draft_id = NEW.draft_id
               AND content_hash = NEW.approved_content_hash
          )
        ) THEN RAISE(ABORT, 'MAIL_DRAFT_APPROVAL_BINDING_INVALID') END;
      END;

      CREATE TRIGGER IF NOT EXISTS mail_drafts_revision_refs_update
      BEFORE UPDATE ON mail_drafts
      BEGIN
        SELECT CASE WHEN NEW.current_revision_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM mail_draft_revisions
           WHERE revision_id = NEW.current_revision_id AND draft_id = NEW.draft_id
        ) THEN RAISE(ABORT, 'MAIL_DRAFT_CURRENT_REVISION_INVALID') END;
        SELECT CASE WHEN NEW.approved_revision_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM mail_draft_revisions
           WHERE revision_id = NEW.approved_revision_id AND draft_id = NEW.draft_id
        ) THEN RAISE(ABORT, 'MAIL_DRAFT_APPROVED_REVISION_INVALID') END;
        SELECT CASE WHEN NEW.approved_revision_id IS NOT NULL AND (
          NEW.approved_content_hash IS NULL OR NOT EXISTS (
            SELECT 1 FROM mail_draft_revisions
             WHERE revision_id = NEW.approved_revision_id
               AND draft_id = NEW.draft_id
               AND content_hash = NEW.approved_content_hash
          )
        ) THEN RAISE(ABORT, 'MAIL_DRAFT_APPROVAL_BINDING_INVALID') END;
      END;

      CREATE TRIGGER IF NOT EXISTS mail_draft_revision_attachments_managed_resource_insert
      BEFORE INSERT ON mail_draft_revision_attachments
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM workspace_resources
           WHERE resource_id = NEW.resource_id
             AND storage_class = 'managed_object'
             AND object_hash IS NOT NULL
             AND object_hash = NEW.content_hash
             AND availability = 'available'
             AND lifecycle_state = 'active'
        ) THEN RAISE(ABORT, 'DRAFT_ATTACHMENT_RESOURCE_NOT_MANAGED') END;
      END;

      CREATE TRIGGER IF NOT EXISTS mail_draft_revisions_immutable_update
      BEFORE UPDATE ON mail_draft_revisions
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_REVISION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS mail_draft_revisions_immutable_delete
      BEFORE DELETE ON mail_draft_revisions
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_REVISION_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS mail_draft_revision_attachments_immutable_update
      BEFORE UPDATE ON mail_draft_revision_attachments
      BEGIN
        SELECT RAISE(ABORT, 'DRAFT_ATTACHMENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS mail_draft_revision_attachments_immutable_delete
      BEFORE DELETE ON mail_draft_revision_attachments
      BEGIN
        SELECT RAISE(ABORT, 'DRAFT_ATTACHMENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS mail_draft_events_immutable_update
      BEFORE UPDATE ON mail_draft_events
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS mail_draft_events_immutable_delete
      BEFORE DELETE ON mail_draft_events
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => verifyMailDrafts(db)),
  makeDefinition("017-office-contexts", "versioned local project/topic Contexts with explicit Situation/Knowledge links and immutable timeline events", (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS office_contexts (
        context_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK(version >= 1),
        kind TEXT NOT NULL CHECK(kind IN ('project', 'topic')),
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS context_situations (
        context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
        situation_id TEXT NOT NULL REFERENCES situations(situation_id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (context_id, situation_id)
      );

      CREATE TABLE IF NOT EXISTS context_knowledge (
        context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL REFERENCES knowledge_entries(entry_id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (context_id, entry_id)
      );

      CREATE TABLE IF NOT EXISTS context_events (
        event_id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
        version INTEGER NOT NULL CHECK(version >= 1),
        event_type TEXT NOT NULL CHECK(event_type IN ('created', 'updated', 'situation_linked', 'situation_unlinked', 'knowledge_linked', 'knowledge_unlinked')),
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS context_audit_events (
        event_id TEXT PRIMARY KEY CHECK(event_id GLOB 'evt_*'),
        event_type TEXT NOT NULL CHECK(event_type IN ('context_created', 'context_updated', 'context_situation_linked', 'context_situation_unlinked', 'context_knowledge_linked', 'context_knowledge_unlinked')),
        aggregate_type TEXT NOT NULL CHECK(aggregate_type = 'context'),
        aggregate_id TEXT NOT NULL REFERENCES office_contexts(context_id),
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_office_contexts_status_updated
        ON office_contexts(status, updated_at DESC, context_id DESC);
      CREATE INDEX IF NOT EXISTS idx_context_situations_situation
        ON context_situations(situation_id, context_id);
      CREATE INDEX IF NOT EXISTS idx_context_knowledge_entry
        ON context_knowledge(entry_id, context_id);
      CREATE INDEX IF NOT EXISTS idx_context_events_context_created
        ON context_events(context_id, created_at ASC, event_id ASC);
      CREATE INDEX IF NOT EXISTS idx_context_audit_events_aggregate
        ON context_audit_events(aggregate_type, aggregate_id, created_at ASC, event_id ASC);
      CREATE INDEX IF NOT EXISTS idx_context_audit_events_created
        ON context_audit_events(created_at DESC, event_id DESC);

      CREATE TRIGGER IF NOT EXISTS context_events_immutable_update
      BEFORE UPDATE ON context_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS context_events_immutable_delete
      BEFORE DELETE ON context_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_EVENT_IMMUTABLE');
      END;

      CREATE TRIGGER IF NOT EXISTS context_audit_events_immutable_update
      BEFORE UPDATE ON context_audit_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_AUDIT_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS context_audit_events_immutable_delete
      BEFORE DELETE ON context_audit_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_AUDIT_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => verifyContexts(db)),
  makeDefinition("018-pipeline-observability", PIPELINE_OBSERVABILITY_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pipeline_run_events (
        event_id          INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id            TEXT NOT NULL REFERENCES pipeline_runs(run_id) ON DELETE CASCADE,
        event_name        TEXT NOT NULL CHECK(event_name IN (
          'daily_started', 'briefing_ready', 'analysis_started', 'analysis_completed',
          'artifacts_built', 'deploy_started', 'deploy_completed', 'deploy_failed',
          'verification_completed', 'verification_failed'
        )),
        occurred_at       TEXT NOT NULL,
        duration_ms       INTEGER CHECK(duration_ms IS NULL OR duration_ms >= 0),
        input_count       INTEGER CHECK(input_count IS NULL OR input_count >= 0),
        attachment_count  INTEGER CHECK(attachment_count IS NULL OR attachment_count >= 0),
        warning_count     INTEGER CHECK(warning_count IS NULL OR warning_count >= 0),
        created_at        TEXT NOT NULL,
        UNIQUE(run_id, event_name)
      );
      CREATE INDEX IF NOT EXISTS idx_pipeline_run_events_run
        ON pipeline_run_events(run_id, event_id ASC);
    `);
  }, (db) => verifyPipelineObservability(db)),
  makeDefinition("019-today-focus", TODAY_FOCUS_SOURCE, (db) => {
    addColumnIfMissing(
      db,
      "action_items",
      "situation_id",
      "TEXT REFERENCES situations(situation_id) ON DELETE RESTRICT"
    );
    addColumnIfMissing(db, "action_items", "planned_for", "TEXT");
    addColumnIfMissing(db, "action_items", "snoozed_until", "TEXT");
    addColumnIfMissing(db, "situations", "reviewed_inbound_id", "INTEGER NOT NULL DEFAULT 0");
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_action_items_situation_status
        ON action_items(situation_id, status);
    `);
    db.exec(`
      UPDATE situations
      SET reviewed_inbound_id = COALESCE((
        SELECT MAX(e.id)
        FROM situation_emails se
        JOIN emails e ON e.id = se.email_id
        WHERE se.situation_id = situations.situation_id
          AND e.direction = 'inbound'
      ), 0)
      WHERE reviewed_inbound_id = 0;
    `);
  }, (db) => verifyTodayFocus(db)),
  makeDefinition("020-action-item-audit-durability", ACTION_ITEM_AUDIT_DURABILITY_SOURCE, (db) => {
    const eventsSql = tableSql(db, "action_item_events");
    const cascadesFromActionItems = /REFERENCES\s+action_items\(\s*id\s*\)\s+ON\s+DELETE\s+CASCADE/i.test(eventsSql);
    const supportsDeleteEvent = eventsSql.includes("'delete'");
    if (cascadesFromActionItems || !supportsDeleteEvent) {
      // Rebuild the audit table in place: SQLite cannot alter a column's FK
      // clause or CHECK constraint. Rows (including ids) are copied verbatim,
      // so history written before this migration stays queryable afterwards.
      db.exec(`
        DROP TABLE IF EXISTS action_item_events_next;
        CREATE TABLE action_item_events_next (
          id                   INTEGER PRIMARY KEY AUTOINCREMENT,
          action_item_id       INTEGER NOT NULL,
          email_id             INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
          event_type           TEXT NOT NULL CHECK(event_type IN ('create','update','complete','skip','reopen','delete')),
          before_json          TEXT,
          after_json           TEXT,
          actor                TEXT NOT NULL DEFAULT 'local_user',
          external_sync_status TEXT DEFAULT 'none',
          created_at           TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO action_item_events_next (
          id, action_item_id, email_id, event_type, before_json, after_json, actor, external_sync_status, created_at
        )
          SELECT
            id, action_item_id, email_id, event_type, before_json, after_json, actor, external_sync_status, created_at
          FROM action_item_events;
        DROP TABLE action_item_events;
        ALTER TABLE action_item_events_next RENAME TO action_item_events;
        CREATE INDEX IF NOT EXISTS idx_action_events_item ON action_item_events(action_item_id);
      `);
    }
  }, (db) => verifyActionItemAuditDurability(db)),
  makeDefinition("021-human-compose-sessions", HUMAN_COMPOSE_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS human_compose_sessions (
        compose_id           TEXT PRIMARY KEY CHECK(compose_id GLOB 'hc_*'),
        version              INTEGER NOT NULL CHECK(version >= 1),
        status               TEXT NOT NULL CHECK(status IN (
          'editing', 'sending', 'sent_verified', 'sent_unverified', 'failed', 'discarded'
        )),
        to_json              TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(to_json)),
        cc_json              TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(cc_json)),
        bcc_json             TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(bcc_json)),
        subject              TEXT NOT NULL DEFAULT '',
        html_body            TEXT NOT NULL DEFAULT '',
        text_body            TEXT NOT NULL DEFAULT '',
        active_send_id       TEXT,
        sent_api_mid         TEXT,
        sent_rfc_message_id  TEXT,
        last_error_code      TEXT,
        last_error_at        TEXT,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL,
        sent_at              TEXT,
        discarded_at         TEXT
      );

      CREATE TABLE IF NOT EXISTS human_compose_attachments (
        attachment_id TEXT PRIMARY KEY CHECK(attachment_id GLOB 'ha_*'),
        compose_id    TEXT NOT NULL REFERENCES human_compose_sessions(compose_id) ON DELETE CASCADE,
        filename      TEXT NOT NULL,
        media_type    TEXT NOT NULL,
        size          INTEGER NOT NULL CHECK(size >= 0),
        content_hash  TEXT NOT NULL,
        storage_key   TEXT NOT NULL UNIQUE,
        created_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS human_compose_send_attempts (
        send_id             TEXT PRIMARY KEY CHECK(send_id GLOB 'hs_*'),
        compose_id          TEXT NOT NULL REFERENCES human_compose_sessions(compose_id) ON DELETE CASCADE,
        request_id          TEXT NOT NULL CHECK(request_id GLOB 'req_*'),
        payload_hash        TEXT NOT NULL,
        state               TEXT NOT NULL CHECK(state IN ('sending', 'completed')),
        result_status       TEXT CHECK(result_status IN ('sent_verified', 'sent_unverified', 'failed_before_accept', 'blocked', 'send_in_progress') OR result_status IS NULL),
        server_accepted     INTEGER NOT NULL DEFAULT 0 CHECK(server_accepted IN (0, 1)),
        sent_api_mid        TEXT,
        sent_rfc_message_id TEXT,
        verification_json   TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(verification_json)),
        result_json         TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
        error_code          TEXT,
        error_message       TEXT,
        started_at          TEXT NOT NULL,
        finished_at         TEXT,
        UNIQUE(compose_id, request_id)
      );

      CREATE TABLE IF NOT EXISTS human_compose_events (
        event_id     TEXT PRIMARY KEY CHECK(event_id GLOB 'he_*'),
        compose_id   TEXT NOT NULL REFERENCES human_compose_sessions(compose_id) ON DELETE CASCADE,
        event_type   TEXT NOT NULL CHECK(event_type IN (
          'created', 'updated', 'attachment_added', 'attachment_removed', 'send_started',
          'send_finished', 'send_verified', 'send_unverified', 'send_failed', 'discarded'
        )),
        payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json)),
        actor        TEXT NOT NULL DEFAULT 'local_user',
        created_at   TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_human_compose_sessions_status_updated
        ON human_compose_sessions(status, updated_at DESC, compose_id DESC);
      CREATE INDEX IF NOT EXISTS idx_human_compose_attachments_session
        ON human_compose_attachments(compose_id, created_at ASC, attachment_id ASC);
      CREATE INDEX IF NOT EXISTS idx_human_compose_send_attempts_session
        ON human_compose_send_attempts(compose_id, started_at DESC, send_id DESC);
      CREATE INDEX IF NOT EXISTS idx_human_compose_events_session
        ON human_compose_events(compose_id, created_at ASC, event_id ASC);

      CREATE TRIGGER IF NOT EXISTS human_compose_events_immutable_update
      BEFORE UPDATE ON human_compose_events
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER IF NOT EXISTS human_compose_events_immutable_delete
      BEFORE DELETE ON human_compose_events
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => {
    const missing = [];
    for (const table of [
      "human_compose_sessions",
      "human_compose_attachments",
      "human_compose_send_attempts",
      "human_compose_events",
    ]) {
      if (!tableExists(db, table)) missing.push(`table:${table}`);
    }
    for (const index of [
      "idx_human_compose_sessions_status_updated",
      "idx_human_compose_attachments_session",
      "idx_human_compose_send_attempts_session",
      "idx_human_compose_events_session",
    ]) {
      if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = ?").get(index)) {
        missing.push(`index:${index}`);
      }
    }
    for (const trigger of ["human_compose_events_immutable_update", "human_compose_events_immutable_delete"]) {
      if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) {
        missing.push(`trigger:${trigger}`);
      }
    }
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("022-human-compose-send-identity", HUMAN_COMPOSE_SEND_ID_SOURCE, (db) => {
    addColumnIfMissing(db, "human_compose_sessions", "last_send_id", "TEXT");
  }, (db) => ({
    ok: tableExists(db, "human_compose_sessions") && columnExists(db, "human_compose_sessions", "last_send_id"),
    missing: tableExists(db, "human_compose_sessions") && columnExists(db, "human_compose_sessions", "last_send_id")
      ? []
      : ["human_compose_sessions.last_send_id"],
  })),
  makeDefinition("023-human-compose-intent", HUMAN_COMPOSE_INTENT_SOURCE, (db) => {
    addColumnIfMissing(db, "human_compose_sessions", "compose_mode", "TEXT NOT NULL DEFAULT 'new' CHECK(compose_mode IN ('new','reply','forward'))");
    addColumnIfMissing(db, "human_compose_sessions", "reply_scope", "TEXT NOT NULL DEFAULT 'sender' CHECK(reply_scope IN ('sender','all'))");
    addColumnIfMissing(db, "human_compose_sessions", "source_email_id", "INTEGER REFERENCES emails(id) ON DELETE RESTRICT");
    addColumnIfMissing(db, "human_compose_sessions", "reply_to_api_mid", "TEXT");
    addColumnIfMissing(db, "human_compose_sessions", "reply_target_rfc_message_id", "TEXT");
    addColumnIfMissing(db, "human_compose_sessions", "target_snapshot_json", "TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(target_snapshot_json))");
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS human_compose_intent_insert_valid
      BEFORE INSERT ON human_compose_sessions
      WHEN (
        (NEW.compose_mode = 'new' AND (NEW.source_email_id IS NOT NULL OR NEW.reply_to_api_mid IS NOT NULL OR NEW.reply_target_rfc_message_id IS NOT NULL))
        OR (NEW.compose_mode IN ('reply', 'forward') AND (NEW.source_email_id IS NULL OR NEW.reply_to_api_mid IS NULL OR length(trim(NEW.reply_to_api_mid)) = 0))
        OR (NEW.compose_mode <> 'reply' AND NEW.reply_scope <> 'sender')
      )
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_INTENT_INVALID');
      END;

      CREATE TRIGGER IF NOT EXISTS human_compose_intent_update_valid
      BEFORE UPDATE OF compose_mode, reply_scope, source_email_id, reply_to_api_mid, reply_target_rfc_message_id, target_snapshot_json
      ON human_compose_sessions
      WHEN (
        (NEW.compose_mode = 'new' AND (NEW.source_email_id IS NOT NULL OR NEW.reply_to_api_mid IS NOT NULL OR NEW.reply_target_rfc_message_id IS NOT NULL))
        OR (NEW.compose_mode IN ('reply', 'forward') AND (NEW.source_email_id IS NULL OR NEW.reply_to_api_mid IS NULL OR length(trim(NEW.reply_to_api_mid)) = 0))
        OR (NEW.compose_mode <> 'reply' AND NEW.reply_scope <> 'sender')
      )
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_INTENT_INVALID');
      END;
    `);
  }, (db) => {
    const requiredColumns = [
      "compose_mode",
      "reply_scope",
      "source_email_id",
      "reply_to_api_mid",
      "reply_target_rfc_message_id",
      "target_snapshot_json",
    ];
    const missing = requiredColumns
      .filter((column) => !columnExists(db, "human_compose_sessions", column))
      .map((column) => `human_compose_sessions.${column}`);
    for (const trigger of ["human_compose_intent_insert_valid", "human_compose_intent_update_valid"]) {
      if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) {
        missing.push(`trigger:${trigger}`);
      }
    }
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("024-human-compose-intent-immutability", HUMAN_COMPOSE_INTENT_IMMUTABILITY_SOURCE, (db) => {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS human_compose_intent_immutable_update
      BEFORE UPDATE OF compose_mode, reply_scope, source_email_id, reply_to_api_mid, reply_target_rfc_message_id, target_snapshot_json
      ON human_compose_sessions
      WHEN OLD.compose_mode IS NOT NEW.compose_mode
        OR OLD.reply_scope IS NOT NEW.reply_scope
        OR OLD.source_email_id IS NOT NEW.source_email_id
        OR OLD.reply_to_api_mid IS NOT NEW.reply_to_api_mid
        OR OLD.reply_target_rfc_message_id IS NOT NEW.reply_target_rfc_message_id
        OR OLD.target_snapshot_json IS NOT NEW.target_snapshot_json
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_INTENT_IMMUTABLE');
      END;
    `);
  }, (db) => ({
    ok: Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = 'human_compose_intent_immutable_update'").get()),
    missing: db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = 'human_compose_intent_immutable_update'").get()
      ? []
      : ["trigger:human_compose_intent_immutable_update"],
  })),
  makeDefinition("025-workspace-resource-display-name", WORKSPACE_RESOURCE_DISPLAY_NAME_SOURCE, (db) => {
    addColumnIfMissing(db, "workspace_resources", "display_name", "TEXT");
  }, (db) => ({
    ok: tableExists(db, "workspace_resources") && columnExists(db, "workspace_resources", "display_name"),
    missing: tableExists(db, "workspace_resources") && columnExists(db, "workspace_resources", "display_name")
      ? []
      : ["workspace_resources.display_name"],
  })),
  makeDefinition("026-human-compose-material-release", HUMAN_COMPOSE_MATERIAL_RELEASE_SOURCE, (db) => {
    const sql = tableExists(db, "human_compose_events")
      ? db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'human_compose_events'").get()?.sql || ""
      : "";
    if (sql.includes("attachments_released")) return;
    db.exec(`
      DROP TRIGGER IF EXISTS human_compose_events_immutable_update;
      DROP TRIGGER IF EXISTS human_compose_events_immutable_delete;
      CREATE TABLE human_compose_events_next (
        event_id     TEXT PRIMARY KEY CHECK(event_id GLOB 'he_*'),
        compose_id   TEXT NOT NULL REFERENCES human_compose_sessions(compose_id) ON DELETE CASCADE,
        event_type   TEXT NOT NULL CHECK(event_type IN (
          'created', 'updated', 'attachment_added', 'attachment_removed', 'send_started',
          'send_finished', 'send_verified', 'send_unverified', 'send_failed', 'discarded',
          'attachments_released'
        )),
        payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json)),
        actor        TEXT NOT NULL DEFAULT 'local_user',
        created_at   TEXT NOT NULL
      );
      INSERT INTO human_compose_events_next (event_id, compose_id, event_type, payload_json, actor, created_at)
        SELECT event_id, compose_id, event_type, payload_json, actor, created_at FROM human_compose_events;
      DROP TABLE human_compose_events;
      ALTER TABLE human_compose_events_next RENAME TO human_compose_events;
      CREATE INDEX IF NOT EXISTS idx_human_compose_events_session ON human_compose_events(compose_id, created_at ASC, event_id ASC);
      CREATE TRIGGER human_compose_events_immutable_update
      BEFORE UPDATE ON human_compose_events
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_EVENT_IMMUTABLE');
      END;
      CREATE TRIGGER human_compose_events_immutable_delete
      BEFORE DELETE ON human_compose_events
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_EVENT_IMMUTABLE');
      END;
    `);
  }, (db) => {
    const sql = tableExists(db, "human_compose_events")
      ? db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'human_compose_events'").get()?.sql || ""
      : "";
    const triggerCount = Number(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name IN ('human_compose_events_immutable_update','human_compose_events_immutable_delete')").get().count || 0);
    const ok = /attachments_released/.test(sql) && triggerCount === 2;
    return { ok, missing: ok ? [] : ["human_compose_events.attachments_released_or_triggers"] };
  }),
  makeDefinition("027-spam-filter-support", SPAM_FILTER_SUPPORT_SOURCE, (db) => {
    const sql = tableExists(db, "email_triage")
      ? db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'email_triage'").get()?.sql || ""
      : "";
    if (!sql.includes("'spam'")) {
      db.exec(`
        CREATE TABLE email_triage_next (
          email_id      INTEGER PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
          state         TEXT NOT NULL CHECK(state IN ('open','handled','snoozed','spam')),
          snoozed_until TEXT,
          version       INTEGER NOT NULL DEFAULT 0,
          created_at    TEXT DEFAULT (datetime('now')),
          updated_at    TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO email_triage_next (email_id, state, snoozed_until, version, created_at, updated_at)
          SELECT email_id, state, snoozed_until, version, created_at, updated_at FROM email_triage;
        DROP TABLE email_triage;
        ALTER TABLE email_triage_next RENAME TO email_triage;
        CREATE INDEX IF NOT EXISTS idx_email_triage_state ON email_triage(state);
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS spam_tokens (
        token         TEXT PRIMARY KEY,
        spam_count    INTEGER NOT NULL DEFAULT 0,
        ham_count     INTEGER NOT NULL DEFAULT 0,
        updated_at    TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_spam_tokens_counts ON spam_tokens(spam_count, ham_count);

      CREATE TABLE IF NOT EXISTS spam_stats (
        key           TEXT PRIMARY KEY,
        value         INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO spam_stats (key, value) VALUES ('total_spam_docs', 0), ('total_ham_docs', 0);
    `);
  }, (db) => {
    const missing = [];
    const sql = tableExists(db, "email_triage")
      ? db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'email_triage'").get()?.sql || ""
      : "";
    if (!sql.includes("'spam'")) {
      missing.push("email_triage.state_spam");
    }
    if (!tableExists(db, "spam_tokens")) {
      missing.push("table:spam_tokens");
    }
    if (!tableExists(db, "spam_stats")) {
      missing.push("table:spam_stats");
    }
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("028-agent-query-generation", AGENT_QUERY_GENERATION_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_query_generation (
        scope      TEXT PRIMARY KEY,
        generation INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT OR IGNORE INTO agent_query_generation (scope, generation) VALUES ('mail_search', 1);
    `);

    // Triggers fire on exactly the columns the search projection and the FTS
    // document read — not on every write to the table. Marking a mail read or
    // archiving it does not move the keyset, and a patrol run that does nothing
    // but flip is_read would otherwise invalidate every live cursor for no
    // reason. Anything that does move the result set (new mail, edits, deletes,
    // classification changes, action-item transitions, attachment renames) does
    // bump the generation, so a continued page can never mix two result sets.
    const bump = `
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
    `;
    const emailColumns = [
      "message_id", "api_mid", "subject", "from_addr", "from_name",
      "to_addr", "cc_addr", "date", "text_body", "html_body",
      "to_list", "cc_list", "thread_id", "direction", "has_attachment", "archived_at",
    ].join(", ");
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_emails_ai
        AFTER INSERT ON emails BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_emails_au
        AFTER UPDATE OF ${emailColumns} ON emails BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_emails_ad
        AFTER DELETE ON emails BEGIN ${bump} END;

      CREATE TRIGGER IF NOT EXISTS agent_query_generation_attachments_ai
        AFTER INSERT ON attachments BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_attachments_au
        AFTER UPDATE OF email_id, filename, content_summary ON attachments BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_attachments_ad
        AFTER DELETE ON attachments BEGIN ${bump} END;

      CREATE TRIGGER IF NOT EXISTS agent_query_generation_classifications_ai
        AFTER INSERT ON classifications BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_classifications_au
        AFTER UPDATE ON classifications BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_classifications_ad
        AFTER DELETE ON classifications BEGIN ${bump} END;

      CREATE TRIGGER IF NOT EXISTS agent_query_generation_action_items_ai
        AFTER INSERT ON action_items BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_action_items_au
        AFTER UPDATE ON action_items BEGIN ${bump} END;
      CREATE TRIGGER IF NOT EXISTS agent_query_generation_action_items_ad
        AFTER DELETE ON action_items BEGIN ${bump} END;
    `);
  }, (db) => {
    const missing = [];
    if (!tableExists(db, "agent_query_generation")) {
      missing.push("table:agent_query_generation");
      return { ok: false, missing };
    }
    const row = db.prepare("SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'").get();
    if (!row || !Number.isSafeInteger(Number(row.generation)) || Number(row.generation) < 1) {
      missing.push("agent_query_generation.mail_search_row");
    }
    // Every source table needs all three events, or a delete/insert would keep
    // paging against a stale generation.
    for (const table of ["emails", "attachments", "classifications", "action_items"]) {
      for (const event of ["ai", "au", "ad"]) {
        const name = `agent_query_generation_${table}_${event}`;
        const found = db.prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = ?",
        ).get(name);
        if (!found) missing.push(`trigger:${name}`);
      }
    }
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("029-mcp-approval-and-delivery", MCP_APPROVAL_DELIVERY_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mail_approval_requests (
        request_id           TEXT PRIMARY KEY,
        draft_id             TEXT NOT NULL REFERENCES mail_drafts(draft_id) ON DELETE RESTRICT,
        revision_id          TEXT NOT NULL REFERENCES mail_draft_revisions(revision_id) ON DELETE RESTRICT,
        content_hash         TEXT NOT NULL,
        policy_fingerprint   TEXT NOT NULL,
        requested_actor      TEXT NOT NULL,
        purpose              TEXT NOT NULL CHECK(purpose IN ('mcp_send')),
        status               TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','revoked','expired','consumed')),
        created_at           TEXT NOT NULL,
        expires_at           TEXT NOT NULL,
        approved_at          TEXT,
        approved_by          TEXT,
        force_approved       INTEGER NOT NULL DEFAULT 0 CHECK(force_approved IN (0,1)),
        consumed_delivery_id TEXT,
        UNIQUE(draft_id, revision_id, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_approval_requests_draft_status
        ON mail_approval_requests(draft_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mail_approval_requests_expiry
        ON mail_approval_requests(status, expires_at);

      CREATE TABLE IF NOT EXISTS mail_delivery_attempts (
        delivery_id        TEXT PRIMARY KEY,
        request_id         TEXT NOT NULL UNIQUE,
        draft_id           TEXT NOT NULL REFERENCES mail_drafts(draft_id) ON DELETE RESTRICT,
        revision_id        TEXT NOT NULL REFERENCES mail_draft_revisions(revision_id) ON DELETE RESTRICT,
        approval_request_id TEXT NOT NULL REFERENCES mail_approval_requests(request_id) ON DELETE RESTRICT,
        content_hash       TEXT NOT NULL,
        actor              TEXT NOT NULL,
        stage              TEXT NOT NULL CHECK(stage IN ('prepared','remote_started','accepted','verified','not_sent','unknown')),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        owner_id           TEXT,
        lease_expires_at   TEXT,
        server_api_mid     TEXT,
        server_rfc_message_id TEXT,
        safe_error_code    TEXT,
        verification_json  TEXT CHECK(verification_json IS NULL OR json_valid(verification_json) = 1)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_delivery_attempts_draft
        ON mail_delivery_attempts(draft_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_mail_delivery_attempts_recovery
        ON mail_delivery_attempts(stage, updated_at);

      -- The revision a request names must still be the draft's current one at
      -- insert time. A later revision is what revokes it, not a bad row.
      CREATE TRIGGER IF NOT EXISTS mail_approval_requests_revision_insert
        BEFORE INSERT ON mail_approval_requests
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM mail_drafts
           WHERE draft_id = NEW.draft_id
             AND current_revision_id = NEW.revision_id
        ) THEN RAISE(ABORT, 'APPROVAL_REQUEST_REVISION_STALE') END;
        SELECT CASE WHEN NEW.content_hash NOT LIKE 'sha256:%' THEN
          RAISE(ABORT, 'APPROVAL_REQUEST_CONTENT_HASH_INVALID') END;
      END;

      -- A delivery attempt may only exist against an approved request, and the
      -- content it carries must be the content that was approved. This is the
      -- database-level half of "no approval, no delivery".
      CREATE TRIGGER IF NOT EXISTS mail_delivery_attempts_approved_insert
        BEFORE INSERT ON mail_delivery_attempts
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM mail_approval_requests
           WHERE request_id = NEW.approval_request_id
             AND status = 'approved'
             AND draft_id = NEW.draft_id
             AND revision_id = NEW.revision_id
             AND content_hash = NEW.content_hash
        ) THEN RAISE(ABORT, 'DELIVERY_ATTEMPT_NOT_APPROVED') END;
      END;

      -- Delivery stages follow an explicit allowlist, not an ordering. Stage
      -- names are words, so comparing them would order "prepared" after
      -- "remote_started" and silently permit nonsense. Only reconciliation may
      -- promote "unknown", and only a crash between the durable write and the
      -- remote call may produce it — there is deliberately no path back to
      -- "prepared", which is the duplicate-send bug this table prevents.
      CREATE TRIGGER IF NOT EXISTS mail_delivery_attempts_stage_forward
        BEFORE UPDATE OF stage ON mail_delivery_attempts
      BEGIN
        SELECT CASE WHEN NEW.stage <> OLD.stage AND NOT (
          (OLD.stage = 'prepared'      AND NEW.stage IN ('remote_started','not_sent','unknown'))
          OR (OLD.stage = 'remote_started' AND NEW.stage IN ('accepted','not_sent','unknown'))
          OR (OLD.stage = 'accepted'   AND NEW.stage IN ('verified','unknown'))
          OR (OLD.stage = 'unknown'    AND NEW.stage IN ('accepted','verified','not_sent'))
        ) THEN RAISE(ABORT, 'DELIVERY_ATTEMPT_STAGE_TRANSITION_INVALID') END;
      END;
    `);
  }, (db) => {
    const missing = [];
    for (const table of ["mail_approval_requests", "mail_delivery_attempts"]) {
      if (!tableExists(db, table)) missing.push(table);
    }
    if (missing.length > 0) return { ok: false, missing };
    const violations = db.prepare("PRAGMA foreign_key_check").all();
    if (violations.length > 0) missing.push(`foreign_key_check:${violations.length}`);
    for (const trigger of [
      "mail_approval_requests_revision_insert",
      "mail_delivery_attempts_approved_insert",
      "mail_delivery_attempts_stage_forward",
    ]) {
      if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)) {
        missing.push(`trigger:${trigger}`);
      }
    }
    return { ok: missing.length === 0, missing };
  }),
  makeDefinition("030-recall-approval", RECALL_APPROVAL_SOURCE, (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mail_recall_approval_requests (
        request_id        TEXT PRIMARY KEY,
        email_id          INTEGER NOT NULL REFERENCES emails(id) ON DELETE RESTRICT,
        server_mid        TEXT NOT NULL,
        mboxa             TEXT NOT NULL DEFAULT '',
        preview_hash      TEXT NOT NULL,
        requested_actor   TEXT NOT NULL,
        status            TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','revoked','expired','consumed')),
        created_at        TEXT NOT NULL,
        expires_at        TEXT NOT NULL,
        approved_at       TEXT,
        approved_by       TEXT,
        consumed_at       TEXT,
        UNIQUE(email_id, server_mid, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_recall_approval_status
        ON mail_recall_approval_requests(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_mail_recall_approval_email
        ON mail_recall_approval_requests(email_id, created_at DESC);

      -- A recall may only ever name a message this mailbox actually sent, and
      -- the mid recorded must be the one that message resolves to now. If a
      -- resync later changes it, the mismatch is caught here rather than by a
      -- human noticing the preview was stale.
      CREATE TRIGGER IF NOT EXISTS mail_recall_approval_requests_target_insert
        BEFORE INSERT ON mail_recall_approval_requests
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM emails
           WHERE id = NEW.email_id
             AND direction = 'outbound'
             AND REPLACE(COALESCE(api_mid, message_id, ''), '1:', '') = NEW.server_mid
        ) THEN RAISE(ABORT, 'RECALL_APPROVAL_TARGET_INVALID') END;
        SELECT CASE WHEN NEW.preview_hash NOT LIKE 'sha256:%' THEN
          RAISE(ABORT, 'RECALL_APPROVAL_PREVIEW_HASH_INVALID') END;
      END;

      -- One approval, one recall. A consumed row cannot be consumed again even
      -- by the same caller with the same request_id, which is what makes a
      -- retried turn safe without making a retry impossible.
      CREATE TRIGGER IF NOT EXISTS mail_recall_approval_requests_single_consume
        BEFORE UPDATE OF status ON mail_recall_approval_requests
        WHEN NEW.status = 'consumed' AND OLD.status <> 'consumed'
      BEGIN
        SELECT CASE WHEN OLD.status <> 'approved' THEN
          RAISE(ABORT, 'RECALL_APPROVAL_NOT_APPROVED') END;
        SELECT CASE WHEN NEW.consumed_at IS NULL THEN
          RAISE(ABORT, 'RECALL_APPROVAL_CONSUMED_AT_MISSING') END;
      END;
    `);
  }, (db) => verifyRecallApproval(db)),
  makeDefinition("031-cli-ui-approval", "shared CLI send purpose with UI approval and preserved delivery history",
    upgradeCliUiApproval, verifyCliUiApproval),
];

export function migrationDefinitions() {
  return DEFINITIONS.slice();
}
