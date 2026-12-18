/**
 * Where every legacy table goes, stated once.
 *
 * The Runbook requires each of the 38 knowledge-domain tables to have its own
 * mapper and an explicit disposition, and it forbids leaving the decision to a
 * runtime guess. The table below *is* that decision: a table missing from it is
 * not "probably fine", it is an unmapped table and the transform refuses.
 *
 * The 44 retained core tables travel unchanged, with exactly two exceptions
 * that the mapping document names: `schema_migrations` is archived rather than
 * imported (the new database records only the V2 baseline plus later V2
 * migrations), and `attachments.source_id` is renamed to `source_version_id`
 * and resolved through the source mapping instead of being copied as a value
 * that no longer points anywhere.
 */
export const DISPOSITIONS = Object.freeze(["imported", "archived", "rebuilt", "explicitly_retired"]);


/** One row per knowledge-domain table: disposition, V2 targets, mapper. */
export const DOMAIN_DISPOSITIONS = Object.freeze({
  "api_idempotency": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_operations"]), mapper: "apiIdempotency" }),
  "attachment_sources": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_sources"]), mapper: "attachmentSource" }),
  "candidate_evidence": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "candidateEvidence" }),
  "derived_sources": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_sources"]), mapper: "derivedSource" }),
  "email_sources": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_sources"]), mapper: "emailSource" }),
  "evidence_refs": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_sources"]), mapper: "evidenceRef" }),
  "knowledge_candidate_batches": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "candidateBatch" }),
  "knowledge_candidates": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_entries", "knowledge_revisions"]), mapper: "candidate" }),
  "knowledge_entries": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_entries"]), mapper: "knowledgeEntry" }),
  "knowledge_evidence": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_revisions"]), mapper: "knowledgeEvidence" }),
  "knowledge_revision_sources": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_revisions"]), mapper: "revisionSource" }),
  "knowledge_revisions": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_revisions"]), mapper: "knowledgeRevision" }),
  "legacy_file_sources": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_sources"]), mapper: "legacyFileSource" }),
  "source_versions": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_sources"]), mapper: "sourceVersion" }),
  "workspace_capability_gates": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "capabilityGate" }),
  "workspace_capability_history": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "capabilityHistory" }),
  "workspace_capacity": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "capacity" }),
  "workspace_compat_observations": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "compatObservation" }),
  "workspace_delivery_receipts": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_operations"]), mapper: "deliveryReceipt" }),
  "workspace_delivery_runs": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_operations"]), mapper: "deliveryRun" }),
  "workspace_events": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_events"]), mapper: "workspaceEvent" }),
  "workspace_exports": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_operations"]), mapper: "workspaceExport" }),
  "workspace_index_documents": Object.freeze({ disposition: "rebuilt", targets: Object.freeze([]), mapper: "indexDocument" }),
  "workspace_index_meta": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "indexMeta" }),
  "workspace_jobs": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_operations"]), mapper: "workspaceJob" }),
  "workspace_meta": Object.freeze({ disposition: "imported", targets: Object.freeze([]), mapper: "workspaceMeta" }),
  "workspace_migration_items": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "migrationItem" }),
  "workspace_migrations": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "migrationBatch" }),
  "workspace_projection_events": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "projectionEvent" }),
  "workspace_projection_files": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_operations"]), mapper: "projectionFile" }),
  "workspace_projection_policies": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "projectionPolicy" }),
  "workspace_projections": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_operations"]), mapper: "projection" }),
  "workspace_resources": Object.freeze({ disposition: "imported", targets: Object.freeze(["workspace_resources"]), mapper: "workspaceResource" }),
  "workspace_retrieval_traces": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "retrievalTrace" }),
  "workspace_rollbacks": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "rollback" }),
  "workspace_shadow_replays": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "shadowReplay" }),
  "workspace_shadow_runs": Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "shadowRun" }),
  "workspace_sources": Object.freeze({ disposition: "imported", targets: Object.freeze(["knowledge_sources"]), mapper: "workspaceSource" }),
});

/** The 44 retained core tables. All pass through except the two named above. */
export const CORE_TABLE_OVERRIDES = Object.freeze({
  schema_migrations: Object.freeze({ disposition: "archived", targets: Object.freeze([]), mapper: "schemaMigrations" }),
  attachments: Object.freeze({ disposition: "imported", targets: Object.freeze(["attachments"]), mapper: "attachment" }),
});

/**
 * Runtime auxiliaries that travel with the data they cache.
 *
 * `oab_contacts` is the enterprise directory cache: 19k rows on a working
 * machine, and the product creates it on first sync rather than through a
 * migration. The migration carries it across instead of making the switch
 * depend on a re-sync that needs the network -- and because it is a cache, a
 * database that has never synced simply has nothing to carry.
 *
 * It is deliberately not in `CORE_TABLES`: that list is the 44-table baseline
 * the new schema asserts, and a cache whose presence depends on feature use
 * cannot be one of its rows.
 */
export const AUXILIARY_DISPOSITIONS = Object.freeze({
  oab_contacts: Object.freeze({
    disposition: "imported",
    targets: Object.freeze(["oab_contacts"]),
    mapper: "corePassthrough",
    auxiliary: true,
  }),
});

export const CORE_TABLES = Object.freeze([
  "action_item_events",
  "action_items",
  "agent_query_generation",
  "attachments",
  "classification_feedback",
  "classification_suggestions",
  "classifications",
  "contact_bindings",
  "context_audit_events",
  "context_events",
  "context_knowledge",
  "context_situations",
  "email_entities",
  "email_triage",
  "emails",
  "entities",
  "human_compose_attachments",
  "human_compose_events",
  "human_compose_send_attempts",
  "human_compose_sessions",
  "mail_approval_requests",
  "mail_delivery_attempts",
  "mail_draft_events",
  "mail_draft_revision_attachments",
  "mail_draft_revisions",
  "mail_drafts",
  "mail_recall_approval_requests",
  "office_contexts",
  "pipeline_cursors",
  "pipeline_run_events",
  "pipeline_runs",
  "runs",
  "schema_migrations",
  "senders",
  "situation_emails",
  "situation_status_history",
  "situation_threads",
  "situations",
  "spam_stats",
  "spam_tokens",
  "webui_jobs",
  "webui_meta",
  "webui_sync_failures",
  "webui_sync_state",
]);
