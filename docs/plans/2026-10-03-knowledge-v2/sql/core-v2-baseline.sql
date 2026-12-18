-- Generated retained core baseline. New database only.
-- attachments.source_id -> source_version_id; source-head FK -> immutable source-version FK.

CREATE TABLE "action_item_events" (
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

CREATE TABLE action_items (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id      INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    description   TEXT NOT NULL,
    deadline      TEXT,
    status        TEXT DEFAULT 'pending' CHECK(status IN ('pending','done','skipped')),
    obsidian_task INTEGER DEFAULT 0,
    version       INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now'))
  , priority TEXT DEFAULT 'normal' CHECK(priority IN ('high', 'normal')), feishu_task_id TEXT, situation_id TEXT REFERENCES situations(situation_id) ON DELETE RESTRICT, planned_for TEXT, snoozed_until TEXT);

CREATE TABLE agent_query_generation (
        scope      TEXT PRIMARY KEY,
        generation INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE attachments (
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
  , source_version_id TEXT REFERENCES knowledge_sources(source_version_id), resource_id TEXT REFERENCES workspace_resources(resource_id), object_hash TEXT);

CREATE TABLE classification_feedback (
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

CREATE TABLE classification_suggestions (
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

CREATE TABLE classifications (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id      INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    level         TEXT NOT NULL CHECK(level IN ('P0','P1','P2')),
    intent        TEXT,
    confidence    REAL,
    reasoning     TEXT,
    classified_by TEXT DEFAULT 'rule',
    created_at    TEXT DEFAULT (datetime('now'))
  , rule_version TEXT, reason_code TEXT, evidence_json TEXT);

CREATE TABLE contact_bindings (
        normalized_name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        email TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE context_audit_events (
        event_id TEXT PRIMARY KEY CHECK(event_id GLOB 'evt_*'),
        event_type TEXT NOT NULL CHECK(event_type IN ('context_created', 'context_updated', 'context_situation_linked', 'context_situation_unlinked', 'context_knowledge_linked', 'context_knowledge_unlinked')),
        aggregate_type TEXT NOT NULL CHECK(aggregate_type = 'context'),
        aggregate_id TEXT NOT NULL REFERENCES office_contexts(context_id),
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

CREATE TABLE context_events (
        event_id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
        version INTEGER NOT NULL CHECK(version >= 1),
        event_type TEXT NOT NULL CHECK(event_type IN ('created', 'updated', 'situation_linked', 'situation_unlinked', 'knowledge_linked', 'knowledge_unlinked')),
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

CREATE TABLE context_knowledge (
        context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL REFERENCES knowledge_entries(entry_id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (context_id, entry_id)
      );

CREATE TABLE context_situations (
        context_id TEXT NOT NULL REFERENCES office_contexts(context_id) ON DELETE CASCADE,
        situation_id TEXT NOT NULL REFERENCES situations(situation_id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (context_id, situation_id)
      );

CREATE TABLE email_entities (
    email_id      INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    entity_id     INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    role          TEXT,
    PRIMARY KEY(email_id, entity_id)
  );

CREATE TABLE "email_triage" (
          email_id      INTEGER PRIMARY KEY REFERENCES emails(id) ON DELETE CASCADE,
          state         TEXT NOT NULL CHECK(state IN ('open','handled','snoozed','spam')),
          snoozed_until TEXT,
          version       INTEGER NOT NULL DEFAULT 0,
          created_at    TEXT DEFAULT (datetime('now')),
          updated_at    TEXT DEFAULT (datetime('now'))
        );

CREATE TABLE emails (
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
  , source TEXT DEFAULT 'fetch', archived_at TEXT, html_body TEXT, to_list TEXT, cc_list TEXT, is_read INTEGER DEFAULT 0, local_read_override INTEGER NOT NULL DEFAULT 0, has_attachment INTEGER DEFAULT 0, fetched_via TEXT DEFAULT 'eml', api_mid TEXT, direction TEXT DEFAULT 'inbound' CHECK(direction IN ('inbound', 'outbound')));

CREATE TABLE entities (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    type          TEXT NOT NULL CHECK(type IN ('person','system','project','department')),
    name          TEXT NOT NULL,
    email_addr    TEXT,
    obsidian_path TEXT,
    match_aliases TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    UNIQUE(type, name)
  );

CREATE TABLE human_compose_attachments (
        attachment_id TEXT PRIMARY KEY CHECK(attachment_id GLOB 'ha_*'),
        compose_id    TEXT NOT NULL REFERENCES human_compose_sessions(compose_id) ON DELETE CASCADE,
        filename      TEXT NOT NULL,
        media_type    TEXT NOT NULL,
        size          INTEGER NOT NULL CHECK(size >= 0),
        content_hash  TEXT NOT NULL,
        storage_key   TEXT NOT NULL UNIQUE,
        created_at    TEXT NOT NULL
      );

CREATE TABLE "human_compose_events" (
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

CREATE TABLE human_compose_send_attempts (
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

CREATE TABLE human_compose_sessions (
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
      , last_send_id TEXT, compose_mode TEXT NOT NULL DEFAULT 'new' CHECK(compose_mode IN ('new','reply','forward')), reply_scope TEXT NOT NULL DEFAULT 'sender' CHECK(reply_scope IN ('sender','all')), source_email_id INTEGER REFERENCES emails(id) ON DELETE RESTRICT, reply_to_api_mid TEXT, reply_target_rfc_message_id TEXT, target_snapshot_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(target_snapshot_json)));

CREATE TABLE mail_approval_requests (
        request_id           TEXT PRIMARY KEY,
        draft_id             TEXT NOT NULL REFERENCES mail_drafts(draft_id) ON DELETE RESTRICT,
        revision_id          TEXT NOT NULL REFERENCES mail_draft_revisions(revision_id) ON DELETE RESTRICT,
        content_hash         TEXT NOT NULL,
        policy_fingerprint   TEXT NOT NULL,
        requested_actor      TEXT NOT NULL,
        purpose              TEXT NOT NULL CHECK(purpose IN ('mcp_send','cli_send')),
        status               TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','revoked','expired','consumed')),
        created_at           TEXT NOT NULL,
        expires_at           TEXT NOT NULL,
        approved_at          TEXT,
        approved_by          TEXT,
        force_approved       INTEGER NOT NULL DEFAULT 0 CHECK(force_approved IN (0,1)),
        consumed_delivery_id TEXT,
        UNIQUE(draft_id, revision_id, request_id)
      );

CREATE TABLE mail_delivery_attempts (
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

CREATE TABLE mail_draft_events (
        event_id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL REFERENCES mail_drafts(draft_id) ON DELETE RESTRICT,
        revision_id TEXT REFERENCES mail_draft_revisions(revision_id) ON DELETE RESTRICT,
        event_type TEXT NOT NULL CHECK(event_type IN ('created','revised','approval_requested','approval_confirmed','confirmation_invalidated','sending','sent','sent_unverified','failed','cancelled')),
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json) = 1),
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

CREATE TABLE mail_draft_revision_attachments (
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

CREATE TABLE mail_draft_revisions (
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

CREATE TABLE mail_drafts (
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

CREATE TABLE mail_recall_approval_requests (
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

CREATE TABLE office_contexts (
        context_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK(version >= 1),
        kind TEXT NOT NULL CHECK(kind IN ('project', 'topic')),
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

CREATE TABLE pipeline_cursors (
    pipeline         TEXT PRIMARY KEY CHECK (pipeline IN ('patrol', 'daily')),
    committed_index  INTEGER NOT NULL,
    last_run_id      TEXT,
    last_success_at  TEXT,
    updated_at       TEXT NOT NULL
  );

CREATE TABLE pipeline_run_events (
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

CREATE TABLE pipeline_runs (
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

CREATE TABLE runs (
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

CREATE TABLE schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL,
    checksum TEXT NOT NULL,
    app_version TEXT NOT NULL
  );

CREATE TABLE senders (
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

CREATE TABLE situation_emails (
        situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
        email_id INTEGER NOT NULL REFERENCES emails(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (situation_id, email_id)
      );

CREATE TABLE situation_status_history (
        history_id TEXT PRIMARY KEY,
        situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        previous_status TEXT,
        next_status TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

CREATE TABLE situation_threads (
        situation_id TEXT NOT NULL REFERENCES situations(situation_id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (situation_id, thread_id)
      );

CREATE TABLE situations (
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
        updated_at TEXT NOT NULL, reviewed_inbound_id INTEGER NOT NULL DEFAULT 0,
        CHECK(status <> 'waiting' OR (waiting_on IS NOT NULL AND length(trim(waiting_on)) > 0)),
        CHECK(status <> 'snoozed' OR next_follow_up_at IS NOT NULL)
      );

CREATE TABLE spam_stats (
        key           TEXT PRIMARY KEY,
        value         INTEGER NOT NULL DEFAULT 0
      );

CREATE TABLE spam_tokens (
        token         TEXT PRIMARY KEY,
        spam_count    INTEGER NOT NULL DEFAULT 0,
        ham_count     INTEGER NOT NULL DEFAULT 0,
        updated_at    TEXT DEFAULT (datetime('now'))
      );

CREATE TABLE webui_jobs (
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
  , trigger TEXT DEFAULT 'manual');

CREATE TABLE webui_meta (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now'))
  );

CREATE TABLE webui_sync_failures (
    kind TEXT NOT NULL CHECK(kind IN ('inbound','outbound')), api_mid TEXT NOT NULL,
    attempts INTEGER DEFAULT 1, last_error TEXT, last_seen_at TEXT NOT NULL,
    PRIMARY KEY(kind, api_mid)
  );

CREATE TABLE webui_sync_state (
    kind TEXT PRIMARY KEY CHECK(kind IN ('inbound','outbound','session')),
    last_attempt_at TEXT, last_success_at TEXT, next_run_at TEXT,
    consecutive_failures INTEGER DEFAULT 0, last_error TEXT,
    last_inserted_count INTEGER DEFAULT 0, updated_at TEXT DEFAULT (datetime('now'))
  );

CREATE INDEX idx_action_deadline ON action_items(deadline);

CREATE UNIQUE INDEX idx_action_email_desc_uniq
          ON action_items(email_id, substr(description, 1, 100));

CREATE INDEX idx_action_events_item ON action_item_events(action_item_id);

CREATE INDEX idx_action_items_situation_status
        ON action_items(situation_id, status);

CREATE INDEX idx_action_status ON action_items(status);

CREATE INDEX idx_att_email ON attachments(email_id);

CREATE INDEX idx_attachments_resource ON attachments(resource_id);

CREATE INDEX idx_attachments_source ON attachments(source_version_id);

CREATE UNIQUE INDEX idx_class_email_by ON classifications(email_id, classified_by);

CREATE INDEX idx_class_feedback_email ON classification_feedback(email_id);

CREATE INDEX idx_class_level ON classifications(level);

CREATE INDEX idx_class_suggestions_status ON classification_suggestions(status);

CREATE INDEX idx_contact_bindings_email ON contact_bindings(email);

CREATE INDEX idx_context_audit_events_aggregate
        ON context_audit_events(aggregate_type, aggregate_id, created_at ASC, event_id ASC);

CREATE INDEX idx_context_audit_events_created
        ON context_audit_events(created_at DESC, event_id DESC);

CREATE INDEX idx_context_events_context_created
        ON context_events(context_id, created_at ASC, event_id ASC);

CREATE INDEX idx_context_knowledge_entry
        ON context_knowledge(entry_id, context_id);

CREATE INDEX idx_context_situations_situation
        ON context_situations(situation_id, context_id);

CREATE INDEX idx_email_triage_state ON email_triage(state);

CREATE INDEX idx_emails_api_mid ON emails(api_mid);

CREATE INDEX idx_emails_archived ON emails(archived_at);

CREATE INDEX idx_emails_batch ON emails(batch_id);

CREATE INDEX idx_emails_date ON emails(date);

CREATE INDEX idx_emails_direction ON emails(direction);

CREATE INDEX idx_emails_from ON emails(from_addr);

CREATE INDEX idx_emails_source ON emails(source);

CREATE INDEX idx_emails_thread ON emails(thread_id);

CREATE INDEX idx_entities_name ON entities(name);

CREATE INDEX idx_entities_type ON entities(type);

CREATE INDEX idx_human_compose_attachments_session
        ON human_compose_attachments(compose_id, created_at ASC, attachment_id ASC);

CREATE INDEX idx_human_compose_events_session ON human_compose_events(compose_id, created_at ASC, event_id ASC);

CREATE INDEX idx_human_compose_send_attempts_session
        ON human_compose_send_attempts(compose_id, started_at DESC, send_id DESC);

CREATE INDEX idx_human_compose_sessions_status_updated
        ON human_compose_sessions(status, updated_at DESC, compose_id DESC);

CREATE INDEX idx_mail_approval_requests_draft_status
        ON mail_approval_requests(draft_id, status, created_at DESC);

CREATE INDEX idx_mail_approval_requests_expiry
        ON mail_approval_requests(status, expires_at);

CREATE INDEX idx_mail_delivery_attempts_draft
        ON mail_delivery_attempts(draft_id, created_at DESC);

CREATE INDEX idx_mail_delivery_attempts_recovery
        ON mail_delivery_attempts(stage, updated_at);

CREATE INDEX idx_mail_draft_events_draft_created
        ON mail_draft_events(draft_id, created_at DESC, event_id DESC);

CREATE INDEX idx_mail_draft_events_revision_created
        ON mail_draft_events(revision_id, created_at DESC, event_id DESC);

CREATE INDEX idx_mail_draft_revision_attachments_resource
        ON mail_draft_revision_attachments(resource_id, revision_id);

CREATE INDEX idx_mail_draft_revisions_draft_revision
        ON mail_draft_revisions(draft_id, revision_no DESC);

CREATE INDEX idx_mail_drafts_current_revision
        ON mail_drafts(current_revision_id);

CREATE INDEX idx_mail_drafts_status_updated
        ON mail_drafts(status, updated_at DESC, draft_id DESC);

CREATE INDEX idx_mail_recall_approval_email
        ON mail_recall_approval_requests(email_id, created_at DESC);

CREATE INDEX idx_mail_recall_approval_status
        ON mail_recall_approval_requests(status, expires_at);

CREATE INDEX idx_office_contexts_status_updated
        ON office_contexts(status, updated_at DESC, context_id DESC);

CREATE INDEX idx_pipeline_run_events_run
        ON pipeline_run_events(run_id, event_id ASC);

CREATE UNIQUE INDEX idx_pipeline_runs_active ON pipeline_runs(pipeline) WHERE status = 'staging';

CREATE INDEX idx_pipeline_runs_pipeline ON pipeline_runs(pipeline, created_at DESC);

CREATE INDEX idx_situation_emails_email
        ON situation_emails(email_id, situation_id);

CREATE INDEX idx_situation_status_history_situation
        ON situation_status_history(situation_id, version DESC, created_at DESC);

CREATE INDEX idx_situation_threads_thread
        ON situation_threads(thread_id, situation_id);

CREATE INDEX idx_situations_status_updated
        ON situations(status, priority, updated_at DESC, situation_id DESC);

CREATE INDEX idx_spam_tokens_counts ON spam_tokens(spam_count, ham_count);

CREATE UNIQUE INDEX idx_webui_jobs_single_running ON webui_jobs(status) WHERE status = 'running';

CREATE INDEX idx_webui_jobs_started ON webui_jobs(started_at DESC);

CREATE INDEX idx_webui_jobs_status ON webui_jobs(status);

CREATE TRIGGER agent_query_generation_action_items_ad
        AFTER DELETE ON action_items BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_action_items_ai
        AFTER INSERT ON action_items BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_action_items_au
        AFTER UPDATE ON action_items BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_attachments_ad
        AFTER DELETE ON attachments BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_attachments_ai
        AFTER INSERT ON attachments BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_attachments_au
        AFTER UPDATE OF email_id, filename, content_summary ON attachments BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_classifications_ad
        AFTER DELETE ON classifications BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_classifications_ai
        AFTER INSERT ON classifications BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_classifications_au
        AFTER UPDATE ON classifications BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_emails_ad
        AFTER DELETE ON emails BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_emails_ai
        AFTER INSERT ON emails BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER agent_query_generation_emails_au
        AFTER UPDATE OF message_id, api_mid, subject, from_addr, from_name, to_addr, cc_addr, date, text_body, html_body, to_list, cc_list, thread_id, direction, has_attachment, archived_at ON emails BEGIN 
      UPDATE agent_query_generation
         SET generation = generation + 1, updated_at = datetime('now')
       WHERE scope = 'mail_search';
     END;

CREATE TRIGGER context_audit_events_immutable_delete
      BEFORE DELETE ON context_audit_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_AUDIT_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER context_audit_events_immutable_update
      BEFORE UPDATE ON context_audit_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_AUDIT_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER context_events_immutable_delete
      BEFORE DELETE ON context_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER context_events_immutable_update
      BEFORE UPDATE ON context_events
      BEGIN
        SELECT RAISE(ABORT, 'CONTEXT_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER human_compose_events_immutable_delete
      BEFORE DELETE ON human_compose_events
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER human_compose_events_immutable_update
      BEFORE UPDATE ON human_compose_events
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER human_compose_intent_immutable_update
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

CREATE TRIGGER human_compose_intent_insert_valid
      BEFORE INSERT ON human_compose_sessions
      WHEN (
        (NEW.compose_mode = 'new' AND (NEW.source_email_id IS NOT NULL OR NEW.reply_to_api_mid IS NOT NULL OR NEW.reply_target_rfc_message_id IS NOT NULL))
        OR (NEW.compose_mode IN ('reply', 'forward') AND (NEW.source_email_id IS NULL OR NEW.reply_to_api_mid IS NULL OR length(trim(NEW.reply_to_api_mid)) = 0))
        OR (NEW.compose_mode <> 'reply' AND NEW.reply_scope <> 'sender')
      )
      BEGIN
        SELECT RAISE(ABORT, 'HUMAN_COMPOSE_INTENT_INVALID');
      END;

CREATE TRIGGER human_compose_intent_update_valid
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

CREATE TRIGGER mail_approval_requests_revision_insert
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

CREATE TRIGGER mail_delivery_attempts_approved_insert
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

CREATE TRIGGER mail_delivery_attempts_stage_forward
        BEFORE UPDATE OF stage ON mail_delivery_attempts
      BEGIN
        SELECT CASE WHEN NEW.stage <> OLD.stage AND NOT (
          (OLD.stage = 'prepared'      AND NEW.stage IN ('remote_started','not_sent','unknown'))
          OR (OLD.stage = 'remote_started' AND NEW.stage IN ('accepted','not_sent','unknown'))
          OR (OLD.stage = 'accepted'   AND NEW.stage IN ('verified','unknown'))
          OR (OLD.stage = 'unknown'    AND NEW.stage IN ('accepted','verified','not_sent'))
        ) THEN RAISE(ABORT, 'DELIVERY_ATTEMPT_STAGE_TRANSITION_INVALID') END;
      END;

CREATE TRIGGER mail_draft_events_immutable_delete
      BEFORE DELETE ON mail_draft_events
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER mail_draft_events_immutable_update
      BEFORE UPDATE ON mail_draft_events
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_EVENT_IMMUTABLE');
      END;

CREATE TRIGGER mail_draft_revision_attachments_immutable_delete
      BEFORE DELETE ON mail_draft_revision_attachments
      BEGIN
        SELECT RAISE(ABORT, 'DRAFT_ATTACHMENT_IMMUTABLE');
      END;

CREATE TRIGGER mail_draft_revision_attachments_immutable_update
      BEFORE UPDATE ON mail_draft_revision_attachments
      BEGIN
        SELECT RAISE(ABORT, 'DRAFT_ATTACHMENT_IMMUTABLE');
      END;

CREATE TRIGGER mail_draft_revision_attachments_managed_resource_insert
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

CREATE TRIGGER mail_draft_revisions_immutable_delete
      BEFORE DELETE ON mail_draft_revisions
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_REVISION_IMMUTABLE');
      END;

CREATE TRIGGER mail_draft_revisions_immutable_update
      BEFORE UPDATE ON mail_draft_revisions
      BEGIN
        SELECT RAISE(ABORT, 'MAIL_DRAFT_REVISION_IMMUTABLE');
      END;

CREATE TRIGGER mail_drafts_revision_refs_insert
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

CREATE TRIGGER mail_drafts_revision_refs_update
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

CREATE TRIGGER mail_recall_approval_requests_single_consume
        BEFORE UPDATE OF status ON mail_recall_approval_requests
        WHEN NEW.status = 'consumed' AND OLD.status <> 'consumed'
      BEGIN
        SELECT CASE WHEN OLD.status <> 'approved' THEN
          RAISE(ABORT, 'RECALL_APPROVAL_NOT_APPROVED') END;
        SELECT CASE WHEN NEW.consumed_at IS NULL THEN
          RAISE(ABORT, 'RECALL_APPROVAL_CONSUMED_AT_MISSING') END;
      END;

CREATE TRIGGER mail_recall_approval_requests_target_insert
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

CREATE TRIGGER situation_status_history_immutable_delete
      BEFORE DELETE ON situation_status_history
      BEGIN
        SELECT RAISE(ABORT, 'SITUATION_STATUS_HISTORY_IMMUTABLE');
      END;

CREATE TRIGGER situation_status_history_immutable_update
      BEFORE UPDATE ON situation_status_history
      BEGIN
        SELECT RAISE(ABORT, 'SITUATION_STATUS_HISTORY_IMMUTABLE');
      END;

INSERT INTO schema_migrations (id,applied_at,checksum,app_version) VALUES ('v2-0001-baseline','2026-10-03T00:00:00.000Z','REFERENCE_ONLY_REPLACE_WITH_BUILD_SHA256','2.0.0-reference');
PRAGMA user_version = 2000;
