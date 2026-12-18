/**
 * The mapper registry: table name in, decision out.
 *
 * A table that is not in this registry is not migrated "generically" -- it is
 * an unmapped table, and the transform stops. That is the point: the failure
 * mode this guards against is a new table quietly riding along inside a generic
 * payload and being announced as compatible.
 */
import { MigrationError } from "../errors.js";
import { DERIVED_INDEX_TABLE } from "../../db/schema-v2.js";
import {
  AUXILIARY_DISPOSITIONS,
  CORE_TABLES,
  CORE_TABLE_OVERRIDES,
  DOMAIN_DISPOSITIONS,
} from "./dispositions.js";

export { AUXILIARY_DISPOSITIONS, CORE_TABLES, CORE_TABLE_OVERRIDES, DOMAIN_DISPOSITIONS };

/**
 * A derived index is rebuilt, never migrated.
 *
 * The rows it holds are a projection of rows that do travel, so carrying the
 * index across would carry a second copy of the truth -- and the mail index is
 * rebuilt on demand while the knowledge index is replaced by `knowledge_terms`.
 * A real 1.17.x database may hold several generations of these
 * (`emails_fts`, `knowledge_fts`, `evidence_fts`), which is why the rule is a
 * shape rather than a list of names.
 */
const DERIVED_INDEX_DISPOSITION = Object.freeze({
  disposition: "rebuilt",
  targets: Object.freeze([]),
  mapper: "",
});

/**
 * `attachments.source_id` becomes `attachments.source_version_id`.
 *
 * The old column pointed at `workspace_sources.source_id`; the new one points
 * at `knowledge_sources.source_version_id`. It is a rename *and* a re-pointing,
 * so the value is resolved through the source map rather than copied -- and the
 * identifier is matched whole, because `resource_id` also contains `source_id`.
 */
export function mapAttachmentRow(row, { sourceVersionIdOf }) {
  const { source_id: legacySourceId, ...rest } = row;
  if (legacySourceId === null || legacySourceId === undefined) {
    return { ...rest, source_version_id: null };
  }
  const resolved = sourceVersionIdOf(legacySourceId);
  if (!resolved) {
    throw new MigrationError("SOURCE_FINGERPRINT_MISMATCH", null, {
      reason: "attachment_source_unresolved",
      source_id: legacySourceId,
    });
  }
  return { ...rest, source_version_id: resolved };
}

export function dispositionFor(table) {
  if (Object.hasOwn(DOMAIN_DISPOSITIONS, table)) return DOMAIN_DISPOSITIONS[table];
  if (CORE_TABLE_OVERRIDES[table]) return CORE_TABLE_OVERRIDES[table];
  if (Object.hasOwn(AUXILIARY_DISPOSITIONS, table)) return AUXILIARY_DISPOSITIONS[table];
  if (DERIVED_INDEX_TABLE.test(table)) return DERIVED_INDEX_DISPOSITION;
  if (CORE_TABLES.includes(table)) {
    return Object.freeze({ disposition: "imported", targets: Object.freeze([table]), mapper: "corePassthrough" });
  }
  return null;
}

export function requireDisposition(table) {
  const entry = dispositionFor(table);
  if (!entry) throw new MigrationError("MIGRATION_INPUT_CHANGED", null, { reason: "unmapped_table", table });
  return entry;
}

/** Tables whose current state is intentionally rebuilt rather than copied. */
export const REBUILT_TABLES = Object.freeze(
  Object.entries(DOMAIN_DISPOSITIONS)
    .filter(([, entry]) => entry.disposition === "rebuilt")
    .map(([table]) => table),
);

/** Tables kept only as exported archive: no live V2 rows are produced. */
export const ARCHIVED_TABLES = Object.freeze(
  Object.entries(DOMAIN_DISPOSITIONS)
    .filter(([, entry]) => entry.disposition === "archived")
    .map(([table]) => table),
);
