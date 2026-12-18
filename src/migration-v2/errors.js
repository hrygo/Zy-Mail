/**
 * Migration failures are named, and each name says what may happen next.
 *
 * The offline migration replaces a live database, so an error that merely says
 * "migration failed" is worse than useless: the operator cannot tell a retry
 * from a data-loss event. Every code below is one of the Runbook's stable
 * outcomes, `retryable` is false for all of them because none of these are
 * cured by running the same command again, and `next_action` is the single
 * move the operator is allowed to make from that state.
 */
export const MIGRATION_ERROR_CATALOG = Object.freeze({
  SOURCE_SCHEMA_UNSUPPORTED: Object.freeze({
    message: "Source database schema does not match the audited baseline",
    next_action: "inspect_source_differences",
  }),
  SOURCE_NOT_QUIESCED: Object.freeze({
    message: "Source database or object roots are still changing",
    next_action: "stop_all_writers_and_retry",
  }),
  SOURCE_FINGERPRINT_MISMATCH: Object.freeze({
    message: "A migration input no longer matches the hash the state recorded",
    next_action: "replan_from_current_source",
  }),
  BACKUP_OBJECTS_MISSING: Object.freeze({
    message: "Objects referenced by the plan are absent from the backup",
    next_action: "rerun_backup_including_objects",
  }),
  BACKUP_VERIFICATION_FAILED: Object.freeze({
    message: "The captured backup did not verify against the source",
    next_action: "inspect_backup_and_retry",
  }),
  BACKUP_DATABASE_NOT_FILE_BACKED: Object.freeze({
    message: "A file-backed SQLite database is required",
    next_action: "point_at_a_file_database",
  }),
  BACKUP_SOURCE_MISSING: Object.freeze({
    message: "The source database does not exist",
    next_action: "point_at_an_existing_database",
  }),
  BACKUP_TARGET_EXISTS: Object.freeze({
    message: "A backup already exists at the target path",
    next_action: "choose_an_empty_target",
  }),
  MIGRATION_JOURNAL_CORRUPT: Object.freeze({
    message: "The migration state file is unreadable or malformed",
    next_action: "restore_the_state_file_from_backup",
  }),
  MIGRATION_INPUT_CHANGED: Object.freeze({
    message: "A migration input changed after the state was written",
    next_action: "replan_from_current_source",
  }),
  MIGRATION_PHASE_INVALID: Object.freeze({
    message: "The requested migration phase is not reachable from the current state",
    next_action: "read_the_state_file",
  }),
  MIGRATION_STEP_NOT_IMPLEMENTED: Object.freeze({
    message: "This migration step is not implemented yet",
    next_action: "use_a_later_release",
  }),
  SYMLINK_ESCAPE: Object.freeze({
    message: "A path in the source roots is a symlink that leaves its root",
    next_action: "inspect_source_differences",
  }),
  // ---- transform blockers -------------------------------------------------
  // These are the codes the mappers and the transform report. They are named
  // here for the same reason the rest are: an operator has to be able to tell a
  // data question from a retry, and relabelling an unlisted code would destroy
  // exactly that information. The Runbook names several of them explicitly
  // (ORDINAL_AMBIGUOUS, UNMAPPED_JOB_KIND, SOURCE_FINGERPRINT_MISMATCH...).
  UNMAPPED_SOURCE_VALUE: Object.freeze({
    message: "A source value has no enumerated mapping",
    next_action: "implement_the_mapper",
  }),
  UNMAPPED_JOB_KIND: Object.freeze({
    message: "A legacy job kind has no enumerated mapping",
    next_action: "implement_the_mapper",
  }),
  ORDINAL_AMBIGUOUS: Object.freeze({
    message: "A paragraph source index does not resolve to exactly one citation",
    next_action: "inspect_source_differences",
  }),
  SOURCE_HEAD_MISSING: Object.freeze({
    message: "A source version has no source head",
    next_action: "inspect_source_differences",
  }),
  CANDIDATE_TARGET_UNRESOLVED: Object.freeze({
    message: "An accepted candidate's produced entry cannot be resolved",
    next_action: "inspect_source_differences",
  }),
  CURRENT_REVISION_UNRESOLVED: Object.freeze({
    message: "An entry's current revision is not present in the source",
    next_action: "inspect_source_differences",
  }),
  REVISION_ENTRY_MISSING: Object.freeze({
    message: "A revision's entry is not present in the source",
    next_action: "inspect_source_differences",
  }),
  REVISION_CITATIONS_UNRESOLVED: Object.freeze({
    message: "A revision's citations could not be built",
    next_action: "inspect_source_differences",
  }),
  MERGE_TARGET_UNRESOLVED: Object.freeze({
    message: "A merged entry's target cannot be resolved",
    next_action: "inspect_source_differences",
  }),
  TRANSFORM_MAPPER_MISSING: Object.freeze({
    message: "A table has no transform stage of its own",
    next_action: "implement_the_mapper",
  }),
  OPERATION_ID_CONFLICT: Object.freeze({
    message: "Two legacy rows map onto the same operation id",
    next_action: "inspect_source_differences",
  }),
  OPERATION_FIELD_INVALID: Object.freeze({
    message: "A mapped operation is missing a field the target requires",
    next_action: "implement_the_mapper",
  }),
  EVENT_ID_CONFLICT: Object.freeze({
    message: "Two rows map onto the same event id",
    next_action: "inspect_source_differences",
  }),
  CORE_HASH_MISMATCH: Object.freeze({
    message: "A retained core table row does not match the source it came from",
    next_action: "inspect_source_differences",
  }),
  UNKNOWN_EXTERNAL_EFFECT: Object.freeze({
    message: "An external effect may or may not have happened",
    next_action: "reconcile_the_external_effect",
  }),
  // ---- import blockers ----------------------------------------------------
  IMPORT_TARGET_EXISTS: Object.freeze({
    message: "A completed staging database already exists at the target path",
    next_action: "rerun_with_rebuild_or_choose_an_empty_directory",
  }),
  IMPORT_INCOMPLETE_STAGING: Object.freeze({
    message: "An incomplete staging file is left at the target path",
    next_action: "rerun_with_rebuild",
  }),
  IMPORT_ROW_INVALID: Object.freeze({
    message: "A row cannot be written into the new schema as it stands",
    next_action: "inspect_source_differences",
  }),
  IMPORT_FOREIGN_KEY_VIOLATION: Object.freeze({
    message: "A relationship in the imported rows has no target",
    next_action: "inspect_source_differences",
  }),
  // ---- reconciliation and rehearsal blockers ------------------------------
  // Phase E is the last gate that can still refuse the new database, so its
  // codes name the question that failed rather than a generic "verify failed".
  RECONCILIATION_FAILED: Object.freeze({
    message: "A source row is not accounted for in the imported database",
    next_action: "inspect_source_differences",
  }),
  KNOWLEDGE_NOT_IMPORTED: Object.freeze({
    message: "The imported database holds no effective knowledge to accept",
    next_action: "inspect_source_differences",
  }),
  TABLE_RESURRECTED: Object.freeze({
    message: "A retired table exists in the imported database",
    next_action: "inspect_source_differences",
  }),
  RESOURCE_HASH_MISMATCH: Object.freeze({
    message: "A managed object no longer matches the hash the row recorded",
    next_action: "restore_the_object_from_the_backup",
  }),
  REHEARSAL_FAILED: Object.freeze({
    message: "A user journey failed against the imported database",
    next_action: "inspect_source_differences",
  }),
  REHEARSAL_EXTERNAL_WRITE: Object.freeze({
    message: "The isolated rehearsal attempted an external write",
    next_action: "read_the_state_file",
  }),
  ACTIVATION_STATE_CONFLICT: Object.freeze({
    message: "The activation marker and the database disagree",
    next_action: "read_the_state_file",
  }),
});

export class MigrationError extends Error {
  constructor(code, message = null, details = {}) {
    const named = typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code);
    if (!named) throw new TypeError(`MigrationError needs a stable SCREAMING_SNAKE code, got ${String(code)}`);
    const entry = MIGRATION_ERROR_CATALOG[code];
    super(message || entry?.message || "migration failed");
    this.name = "MigrationError";
    // The code is never rewritten to a more familiar one: a caller reading the
    // exit code must see the failure that actually happened. A code that has no
    // catalog entry yet still surfaces, with the blockers file as the next step.
    this.code = code;
    this.known = Boolean(entry);
    this.next_action = entry?.next_action ?? "inspect_blockers_file";
    this.retryable = false;
    this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      next_action: this.next_action,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

/** A stable code for anything that reached the CLI, never a stack trace. */
export function migrationErrorCode(error) {
  return typeof error?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(error.code)
    ? error.code
    : "BACKUP_VERIFICATION_FAILED";
}
