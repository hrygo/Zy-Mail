export const AGENT_HANDOFF_RUNTIME_SQL = `
CREATE TABLE IF NOT EXISTS agent_connections (
  provider_id         TEXT PRIMARY KEY CHECK(provider_id IN (
                        'workbuddy', 'codex', 'claude', 'antigravity', 'opencode'
                      )),
  enabled             INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  is_default          INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
  preferred_transport TEXT NOT NULL DEFAULT 'acp' CHECK(preferred_transport IN ('acp', 'headless')),
  custom_binary_path  TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  CHECK(is_default = 0 OR enabled = 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_connections_default
  ON agent_connections(is_default) WHERE is_default = 1;

CREATE TABLE IF NOT EXISTS agent_runs (
  run_id              TEXT PRIMARY KEY CHECK(run_id GLOB 'ar_*'),
  client_request_id   TEXT NOT NULL UNIQUE,
  request_fingerprint TEXT NOT NULL,
  provider_id         TEXT NOT NULL CHECK(provider_id IN (
                        'workbuddy', 'codex', 'claude', 'antigravity', 'opencode'
                      )),
  transport           TEXT NOT NULL CHECK(transport IN ('acp', 'headless')),
  acp_session_id      TEXT,
  session_cwd_key     TEXT NOT NULL,
  skill_ready         INTEGER NOT NULL DEFAULT 0 CHECK(skill_ready IN (0, 1)),
  source_kind         TEXT NOT NULL CHECK(source_kind IN (
                        'email', 'thread', 'attachment', 'all_attachments', 'daily_schedule'
                      )),
  email_id            INTEGER REFERENCES emails(id) ON DELETE SET NULL,
  email_ids_json      TEXT NOT NULL DEFAULT '[]'
                      CHECK(json_valid(email_ids_json) = 1 AND json_type(email_ids_json) = 'array'),
  thread_id           TEXT,
  attachment_id       INTEGER REFERENCES attachments(id) ON DELETE SET NULL,
  title               TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL CHECK(status IN (
                        'running', 'waiting_permission', 'completed', 'failed', 'cancelled'
                      )),
  latest_turn_index   INTEGER NOT NULL DEFAULT 1 CHECK(latest_turn_index >= 1),
  artifacts_json      TEXT NOT NULL DEFAULT '{"draftIds":[],"todoIds":[]}'
                      CHECK(json_valid(artifacts_json) = 1 AND json_type(artifacts_json) = 'object'),
  error_code          TEXT,
  error_message       TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  completed_at        TEXT,
  CHECK(
    (status IN ('running', 'waiting_permission') AND completed_at IS NULL)
    OR (status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_created
  ON agent_runs(created_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_email
  ON agent_runs(email_id, created_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_thread
  ON agent_runs(thread_id, created_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_attachment
  ON agent_runs(attachment_id, created_at DESC, run_id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status_updated
  ON agent_runs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_completed
  ON agent_runs(status, completed_at DESC);

CREATE TABLE IF NOT EXISTS agent_run_turns (
  turn_id             TEXT PRIMARY KEY CHECK(turn_id GLOB 'art_*'),
  run_id              TEXT NOT NULL REFERENCES agent_runs(run_id) ON DELETE CASCADE,
  turn_index          INTEGER NOT NULL CHECK(turn_index >= 1),
  session_reset       INTEGER NOT NULL DEFAULT 0 CHECK(session_reset IN (0, 1)),
  client_request_id   TEXT NOT NULL UNIQUE,
  request_fingerprint TEXT NOT NULL,
  user_prompt         TEXT NOT NULL,
  assistant_markdown  TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL CHECK(status IN (
                        'running', 'waiting_permission', 'completed', 'failed', 'cancelled'
                      )),
  stop_reason         TEXT,
  usage_json          TEXT CHECK(usage_json IS NULL OR (json_valid(usage_json) = 1 AND json_type(usage_json) = 'object')),
  error_code          TEXT,
  error_message       TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  completed_at        TEXT,
  UNIQUE(run_id, turn_index),
  CHECK(
    (status IN ('running', 'waiting_permission') AND completed_at IS NULL)
    OR (status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_agent_run_turns_run
  ON agent_run_turns(run_id, turn_index ASC);

CREATE TABLE IF NOT EXISTS agent_run_events (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id              TEXT NOT NULL REFERENCES agent_runs(run_id) ON DELETE CASCADE,
  turn_index          INTEGER NOT NULL CHECK(turn_index >= 1),
  seq                 INTEGER NOT NULL CHECK(seq >= 1),
  event_type          TEXT NOT NULL CHECK(event_type IN (
                        'run_started', 'turn_started', 'skill_status_updated',
                        'tool_call', 'tool_result', 'permission_request',
                        'permission_resolved', 'turn_completed',
                        'run_completed', 'run_failed', 'run_cancelled'
                      )),
  payload_json        TEXT NOT NULL CHECK(json_valid(payload_json) = 1 AND json_type(payload_json) = 'object'),
  created_at          TEXT NOT NULL,
  UNIQUE(run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_agent_run_events_run_seq
  ON agent_run_events(run_id, seq ASC);

CREATE TABLE IF NOT EXISTS agent_run_artifacts (
  run_id              TEXT NOT NULL REFERENCES agent_runs(run_id) ON DELETE CASCADE,
  artifact_kind       TEXT NOT NULL CHECK(artifact_kind IN ('draft', 'todo')),
  artifact_id         TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (run_id, artifact_kind, artifact_id)
);
`;

const REQUIRED_TABLE_COLUMNS = Object.freeze({
  agent_connections: Object.freeze([
    "provider_id",
    "enabled",
    "is_default",
    "preferred_transport",
    "custom_binary_path",
    "created_at",
    "updated_at",
  ]),
  agent_runs: Object.freeze([
    "run_id",
    "client_request_id",
    "request_fingerprint",
    "provider_id",
    "transport",
    "acp_session_id",
    "session_cwd_key",
    "skill_ready",
    "source_kind",
    "email_id",
    "email_ids_json",
    "thread_id",
    "attachment_id",
    "title",
    "status",
    "latest_turn_index",
    "artifacts_json",
    "error_code",
    "error_message",
    "created_at",
    "updated_at",
    "completed_at",
  ]),
  agent_run_turns: Object.freeze([
    "turn_id",
    "run_id",
    "turn_index",
    "session_reset",
    "client_request_id",
    "request_fingerprint",
    "user_prompt",
    "assistant_markdown",
    "status",
    "stop_reason",
    "usage_json",
    "error_code",
    "error_message",
    "created_at",
    "updated_at",
    "completed_at",
  ]),
  agent_run_events: Object.freeze([
    "id",
    "run_id",
    "turn_index",
    "seq",
    "event_type",
    "payload_json",
    "created_at",
  ]),
  agent_run_artifacts: Object.freeze([
    "run_id",
    "artifact_kind",
    "artifact_id",
    "created_at",
  ]),
});

const REQUIRED_INDEXES = Object.freeze([
  "idx_agent_connections_default",
  "idx_agent_runs_created",
  "idx_agent_runs_email",
  "idx_agent_runs_thread",
  "idx_agent_runs_attachment",
  "idx_agent_runs_status_updated",
  "idx_agent_runs_completed",
  "idx_agent_run_turns_run",
  "idx_agent_run_events_run_seq",
]);

export const AGENT_HANDOFF_RUNTIME_CHECKSUM = "sha256:c0c19c64e38494f9e04444458021635c566bd49d07ea628159e917558a807c98";

export function verifyAgentHandoffRuntime(db) {
  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name),
  );
  const existingIndexes = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name),
  );

  const missingTables = [];
  const missingColumns = [];
  for (const [table, requiredCols] of Object.entries(REQUIRED_TABLE_COLUMNS)) {
    if (!existingTables.has(table)) {
      missingTables.push(table);
      continue;
    }
    const cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
    for (const col of requiredCols) {
      if (!cols.has(col)) missingColumns.push(`${table}.${col}`);
    }
  }

  const missingIndexes = REQUIRED_INDEXES.filter((idx) => !existingIndexes.has(idx));

  return {
    ok: missingTables.length === 0 && missingColumns.length === 0 && missingIndexes.length === 0,
    missingTables,
    missingColumns,
    missingIndexes,
  };
}

export const agentHandoffRuntimeMigration = Object.freeze({
  id: "v2-006-agent-handoff-runtime",
  checksum: AGENT_HANDOFF_RUNTIME_CHECKSUM,
  up: (db) => db.exec(AGENT_HANDOFF_RUNTIME_SQL),
  verify: (db) => verifyAgentHandoffRuntime(db),
});
