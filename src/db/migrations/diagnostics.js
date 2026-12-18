/**
 * Safe diagnostics for schema states that block a command.
 *
 * Two rules shape what may appear here:
 *
 * - **Static text only.** The migration id, the recorded and expected
 *   checksums and the SQL that produced them stay in the error the runner
 *   threw. What crosses the boundary is a fixed sentence and a fixed action.
 * - **Read-only.** The recommended action inspects state. Nothing here runs a
 *   repair, because repairing a schema the running build cannot name is how a
 *   local mailbox gets rewritten by a downgrade.
 *
 * The list lives beside the codes that throw rather than inside each command
 * family, so adding a migration failure mode means adding it once.
 */
export const MIGRATION_INSPECTION_ACTION = Object.freeze({
  code: "INSPECT_MIGRATION_STATE",
  command: "zy-mail migrate --dry-run",
  interactive: false,
  secret: false,
});

export const MIGRATION_DIAGNOSTICS = Object.freeze({
  // The database has a migration this build does not define. Almost always an
  // older binary against a newer install; never something to work around by
  // writing rows.
  UNKNOWN_MIGRATION: Object.freeze({
    message: "Database schema is newer than this build understands",
    nextAction: MIGRATION_INSPECTION_ACTION.code,
  }),
  // The database recorded a different checksum for a migration this build does
  // define: the file was edited in place, or two builds disagree about it.
  MIGRATION_CHECKSUM_MISMATCH: Object.freeze({
    message: "Database migration history does not match this build",
    nextAction: MIGRATION_INSPECTION_ACTION.code,
  }),
});

/**
 * Turn a migration failure into a code, a fixed message and a fixed action —
 * or null when the failure is not one this module speaks for.
 *
 * A null return is not an error: the caller keeps whatever it already did with
 * unknown codes. This widens what survives sanitization for exactly the codes
 * listed above and nothing else.
 */
export function safeMigrationDiagnostic(error) {
  const code = error?.migrationCode ?? error?.code;
  if (typeof code !== "string") return null;
  const known = Object.hasOwn(MIGRATION_DIAGNOSTICS, code) ? MIGRATION_DIAGNOSTICS[code] : null;
  if (!known) return null;
  return {
    code,
    message: known.message,
    nextAction: known.nextAction,
    // Not retryable: running the same command again meets the same schema. An
    // agent that reads this as "try once more" will loop against a state only
    // a different build can resolve.
    retryable: false,
  };
}
