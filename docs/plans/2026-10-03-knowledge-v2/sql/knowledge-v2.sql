-- Zy-Mail Knowledge V2: seven ORDINARY tables, no virtual/shadow tables.
-- Apply only to a NEW isolated database, before data import.
-- This is a tested schema reference, not a production migration command.
PRAGMA foreign_keys = ON;

CREATE TABLE workspace_resources (
  resource_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  kind TEXT NOT NULL,
  storage_class TEXT NOT NULL CHECK (storage_class IN ('object','external','missing')),
  object_hash TEXT,
  object_key TEXT,
  media_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  display_name TEXT NOT NULL DEFAULT '',
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','sensitive','restricted')),
  availability TEXT NOT NULL CHECK (availability IN ('available','missing','unverified')),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('active','archived','quarantined')),
  retention_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(retention_json) AND json_type(retention_json) = 'object'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (storage_class <> 'object' OR (object_hash IS NOT NULL AND object_key IS NOT NULL)),
  CHECK (object_key IS NULL OR (object_key NOT LIKE '/%' AND object_key NOT LIKE '%..%' AND instr(object_key, char(92)) = 0))
) STRICT;
CREATE INDEX idx_v2_resources_hash ON workspace_resources(object_hash);
CREATE INDEX idx_v2_resources_lifecycle ON workspace_resources(lifecycle_state, updated_at, resource_id);

CREATE TABLE knowledge_sources (
  source_version_id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('email','attachment','file','derived','user_assertion','legacy')),
  fingerprint TEXT NOT NULL,
  canonicalization_version TEXT NOT NULL,
  resource_id TEXT REFERENCES workspace_resources(resource_id) ON DELETE RESTRICT,
  parent_source_version_id TEXT REFERENCES knowledge_sources(source_version_id) ON DELETE RESTRICT,
  verification TEXT NOT NULL CHECK (verification IN ('captured','reference_verified','unverifiable','missing')),
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','sensitive','restricted')),
  locator_json TEXT NOT NULL CHECK (json_valid(locator_json) AND json_type(locator_json) = 'object'),
  provenance_json TEXT NOT NULL CHECK (json_valid(provenance_json) AND json_type(provenance_json) = 'object'),
  captured_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (source_version_id IS NOT parent_source_version_id),
  CHECK (verification <> 'captured' OR (resource_id IS NOT NULL AND captured_at IS NOT NULL))
) STRICT;
-- Legacy duplicate versions are retained. New writes deduplicate by this lookup
-- in the same IMMEDIATE transaction; do not impose uniqueness that loses old IDs.
CREATE INDEX idx_v2_sources_identity ON knowledge_sources(source_key, fingerprint, created_at, source_version_id);
CREATE INDEX idx_v2_sources_resource ON knowledge_sources(resource_id);
CREATE INDEX idx_v2_sources_parent ON knowledge_sources(parent_source_version_id);

CREATE TABLE knowledge_entries (
  entry_id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('analysis','fact','decision','constraint','rule','lesson','relationship','recipient_group')),
  identity_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','active','archived','merged','quarantined')),
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('normal','sensitive','restricted')),
  current_revision_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  merged_into_id TEXT REFERENCES knowledge_entries(entry_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  verified_at TEXT,
  review_due_at TEXT,
  valid_until TEXT,
  index_version INTEGER NOT NULL DEFAULT 0 CHECK (index_version >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (scope_id, identity_key),
  FOREIGN KEY (entry_id, current_revision_id) REFERENCES knowledge_revisions(entry_id, revision_id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (entry_id IS NOT merged_into_id),
  CHECK ((status = 'merged') = (merged_into_id IS NOT NULL))
) STRICT;
CREATE INDEX idx_v2_entries_list ON knowledge_entries(scope_id, status, updated_at DESC, entry_id DESC);
CREATE INDEX idx_v2_entries_review ON knowledge_entries(scope_id, status, review_due_at, entry_id);
CREATE INDEX idx_v2_entries_merged ON knowledge_entries(merged_into_id);

CREATE TABLE knowledge_revisions (
  revision_id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES knowledge_entries(entry_id) ON DELETE RESTRICT,
  revision_no INTEGER NOT NULL CHECK (revision_no >= 1),
  parent_revision_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('create','revise','archive','restore','merge','verify','migrate')),
  title TEXT NOT NULL CHECK (length(title) >= 1),
  claim TEXT NOT NULL,
  document_json TEXT NOT NULL CHECK (json_valid(document_json) AND json_type(document_json) = 'object' AND json_extract(document_json,'$.schema_version') IS 1 AND json_type(document_json,'$.blocks') IS 'array'),
  citations_json TEXT NOT NULL CHECK (json_valid(citations_json) AND json_type(citations_json) = 'array'),
  state_json TEXT NOT NULL CHECK (json_valid(state_json) AND json_type(state_json) = 'object'),
  content_hash TEXT NOT NULL,
  revision_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (entry_id, revision_no),
  UNIQUE (entry_id, revision_id),
  FOREIGN KEY (entry_id, parent_revision_id) REFERENCES knowledge_revisions(entry_id, revision_id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (revision_id IS NOT parent_revision_id)
) STRICT;
CREATE INDEX idx_v2_revisions_content_hash ON knowledge_revisions(content_hash, entry_id);
CREATE INDEX idx_v2_revisions_history ON knowledge_revisions(entry_id, revision_no DESC);
CREATE INDEX idx_v2_revisions_parent ON knowledge_revisions(entry_id, parent_revision_id);

CREATE TABLE workspace_operations (
  operation_id TEXT PRIMARY KEY,
  parent_operation_id TEXT REFERENCES workspace_operations(operation_id) ON DELETE RESTRICT,
  scope_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('knowledge_write','resource_write','context_write','situation_write','draft_write','compose_write','delivery','export','projection','migration','maintenance','legacy_pending')),
  action TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  target_id TEXT,
  expected_version INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','needs_action','cancelled')),
  effect_state TEXT NOT NULL CHECK (effect_state IN ('none','prepared','executing','applied','unknown')),
  request_json TEXT NOT NULL CHECK (json_valid(request_json) AND json_type(request_json) = 'object'),
  response_json TEXT CHECK (response_json IS NULL OR (json_valid(response_json) AND json_type(response_json) = 'object')),
  error_code TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 100),
  next_run_at TEXT,
  retain_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (scope_id, principal_id, kind, action, request_key),
  CHECK (operation_id IS NOT parent_operation_id),
  CHECK (status <> 'running' OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (effect_state <> 'unknown' OR status = 'needs_action')
) STRICT;
CREATE INDEX idx_v2_operations_poll ON workspace_operations(status, next_run_at, lease_expires_at, operation_id);
CREATE INDEX idx_v2_operations_parent ON workspace_operations(parent_operation_id, created_at, operation_id);
CREATE INDEX idx_v2_operations_target ON workspace_operations(target_id, created_at DESC, operation_id);

CREATE TABLE workspace_events (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  operation_id TEXT REFERENCES workspace_operations(operation_id) ON DELETE RESTRICT,
  actor TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_v2_events_aggregate ON workspace_events(aggregate_type, aggregate_id, seq);
CREATE INDEX idx_v2_events_generation ON workspace_events(aggregate_type, seq DESC);
CREATE INDEX idx_v2_events_operation ON workspace_events(operation_id);

CREATE TABLE knowledge_terms (
  token TEXT NOT NULL CHECK (length(token) BETWEEN 1 AND 256),
  entry_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('title','claim','body','tag','identity')),
  tf INTEGER NOT NULL CHECK (tf >= 1),
  PRIMARY KEY (token, entry_id, field),
  FOREIGN KEY (entry_id, revision_id) REFERENCES knowledge_revisions(entry_id, revision_id) ON DELETE RESTRICT
) WITHOUT ROWID, STRICT;
CREATE INDEX idx_v2_terms_entry ON knowledge_terms(entry_id, revision_id);

CREATE TRIGGER v2_revision_citations_insert BEFORE INSERT ON knowledge_revisions BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.citations_json) c
    WHERE c.type <> 'object' OR json_type(c.value,'$.id') IS NOT 'text'
      OR length(json_extract(c.value,'$.id')) = 0
      OR json_type(c.value,'$.source_version_id') IS NOT 'text'
      OR NOT EXISTS (SELECT 1 FROM knowledge_sources s WHERE s.source_version_id = json_extract(c.value,'$.source_version_id'))
  ) THEN RAISE(ABORT, 'CITATION_SOURCE_INVALID') END;
  SELECT CASE WHEN (SELECT count(*) FROM json_each(NEW.citations_json)) <>
    (SELECT count(DISTINCT json_extract(value,'$.id')) FROM json_each(NEW.citations_json))
    THEN RAISE(ABORT, 'CITATION_ID_DUPLICATE') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.document_json,'$.blocks') b
    WHERE b.type <> 'object' OR json_type(b.value,'$.id') IS NOT 'text'
      OR json_type(b.value,'$.kind') IS NOT 'text'
      OR json_type(b.value,'$.text') IS NOT 'text'
      OR json_type(b.value,'$.citation_ids') IS NOT 'array'
  ) THEN RAISE(ABORT, 'DOCUMENT_BLOCK_INVALID') END;
  SELECT CASE WHEN (SELECT count(*) FROM json_each(NEW.document_json,'$.blocks')) <>
    (SELECT count(DISTINCT json_extract(value,'$.id')) FROM json_each(NEW.document_json,'$.blocks'))
    THEN RAISE(ABORT, 'BLOCK_ID_DUPLICATE') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.document_json,'$.blocks') b, json_each(b.value,'$.citation_ids') ref
    WHERE NOT EXISTS (SELECT 1 FROM json_each(NEW.citations_json) c WHERE json_extract(c.value,'$.id') = ref.value)
  ) THEN RAISE(ABORT, 'BLOCK_CITATION_INVALID') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.document_json,'$.blocks') b
    WHERE json_extract(b.value,'$.kind') = 'quote' AND json_array_length(b.value,'$.citation_ids') = 0
  ) THEN RAISE(ABORT, 'QUOTE_CITATION_REQUIRED') END;
END;
CREATE TRIGGER v2_revision_no_update BEFORE UPDATE ON knowledge_revisions BEGIN SELECT RAISE(ABORT,'REVISION_IMMUTABLE'); END;
CREATE TRIGGER v2_revision_no_delete BEFORE DELETE ON knowledge_revisions BEGIN SELECT RAISE(ABORT,'REVISION_IMMUTABLE'); END;
CREATE TRIGGER v2_event_no_update BEFORE UPDATE ON workspace_events BEGIN SELECT RAISE(ABORT,'EVENT_IMMUTABLE'); END;
CREATE TRIGGER v2_event_no_delete BEFORE DELETE ON workspace_events BEGIN SELECT RAISE(ABORT,'EVENT_IMMUTABLE'); END;
CREATE TRIGGER v2_source_no_delete BEFORE DELETE ON knowledge_sources BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
-- Source content/provenance are immutable; access sensitivity may only rise.
CREATE TRIGGER v2_source_identity_immutable BEFORE UPDATE ON knowledge_sources
WHEN NEW.source_version_id IS NOT OLD.source_version_id OR NEW.source_key IS NOT OLD.source_key
 OR NEW.source_kind IS NOT OLD.source_kind OR NEW.fingerprint IS NOT OLD.fingerprint
 OR NEW.canonicalization_version IS NOT OLD.canonicalization_version OR NEW.resource_id IS NOT OLD.resource_id
 OR NEW.parent_source_version_id IS NOT OLD.parent_source_version_id OR NEW.verification IS NOT OLD.verification
 OR NEW.locator_json IS NOT OLD.locator_json OR NEW.provenance_json IS NOT OLD.provenance_json
 OR NEW.captured_at IS NOT OLD.captured_at OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'SOURCE_IMMUTABLE'); END;
CREATE TRIGGER v2_source_no_downgrade BEFORE UPDATE OF sensitivity ON knowledge_sources
WHEN (CASE NEW.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END) <
     (CASE OLD.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END)
BEGIN SELECT RAISE(ABORT,'SENSITIVITY_DOWNGRADE_FORBIDDEN'); END;
CREATE TRIGGER v2_entry_no_downgrade BEFORE UPDATE OF sensitivity ON knowledge_entries
WHEN (CASE NEW.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END) <
     (CASE OLD.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END)
BEGIN SELECT RAISE(ABORT,'SENSITIVITY_DOWNGRADE_FORBIDDEN'); END;
CREATE TRIGGER v2_resource_no_downgrade BEFORE UPDATE OF sensitivity ON workspace_resources
WHEN (CASE NEW.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END) <
     (CASE OLD.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END)
BEGIN SELECT RAISE(ABORT,'SENSITIVITY_DOWNGRADE_FORBIDDEN'); END;
CREATE TRIGGER v2_terms_current_only BEFORE INSERT ON knowledge_terms
WHEN NOT EXISTS (SELECT 1 FROM knowledge_entries e WHERE e.entry_id = NEW.entry_id AND e.current_revision_id = NEW.revision_id AND e.status = 'active')
BEGIN SELECT RAISE(ABORT,'INDEX_REVISION_NOT_CURRENT'); END;
CREATE TRIGGER v2_operation_identity_immutable BEFORE UPDATE ON workspace_operations
WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.parent_operation_id IS NOT OLD.parent_operation_id
 OR NEW.scope_id IS NOT OLD.scope_id OR NEW.principal_id IS NOT OLD.principal_id
 OR NEW.kind IS NOT OLD.kind OR NEW.action IS NOT OLD.action
 OR NEW.request_key IS NOT OLD.request_key OR NEW.request_hash IS NOT OLD.request_hash
BEGIN SELECT RAISE(ABORT,'OPERATION_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER v2_resource_content_immutable BEFORE UPDATE ON workspace_resources
WHEN NEW.resource_id IS NOT OLD.resource_id OR NEW.kind IS NOT OLD.kind
 OR NEW.storage_class IS NOT OLD.storage_class OR NEW.object_hash IS NOT OLD.object_hash
 OR NEW.object_key IS NOT OLD.object_key OR NEW.media_type IS NOT OLD.media_type OR NEW.size_bytes IS NOT OLD.size_bytes
BEGIN SELECT RAISE(ABORT,'RESOURCE_CONTENT_IMMUTABLE'); END;
