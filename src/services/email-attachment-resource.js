import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createObjectStore } from "../workspace/object-store.js";
import { createResourceService } from "../knowledge/resources.js";
import { resolveExistingAttachmentPath } from "./attachment-path.js";
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { assertEmailNotSpam } from "./agent-spam-guard.js";
import { paths } from "../paths.js";
import { WorkspaceError } from "../workspace/errors.js";
import { sensitivityRank } from "../workspace/sensitivity.js";

// Must be a WorkspaceError: WebUI routes honour that type's status/code, else an opaque 500.
function attachmentError(code, message, status, details = {}, cause) {
  return new WorkspaceError(code, message, {
    status,
    details,
    ...(cause === undefined ? {} : { cause }),
  });
}

const ATTACHMENT_SELECT = `
  SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path, resource_id, object_hash
  FROM attachments WHERE id = ?
`;

/**
 * The name the object store will give these bytes.
 *
 * Computed here only so an existing resource can be found before the write, and
 * handed back to `registerObject` as `expected_hash` -- so the store still
 * verifies that what it stored is what was asked for, rather than this
 * function's arithmetic being taken on trust.
 */
function hashBytes(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export async function registerEmailAttachmentResource({
  db,
  attachmentId,
  sensitivity,
  createdBy = "attachment-register",
  refreshExisting = false,
  root = paths.attachments,
} = {}) {
  if (!db || typeof db.prepare !== "function") {
    throw attachmentError("ATTACHMENT_RESOURCE_DB_REQUIRED", "A database handle is required", 500);
  }
  const row = db.prepare(ATTACHMENT_SELECT).get(attachmentId);
  if (!row) throw attachmentError("ATTACHMENT_NOT_FOUND", `Attachment ${attachmentId} is not available`, 404, { attachmentId });
  if (isAgentHandoffCaller() && row.email_id !== null && row.email_id !== undefined) {
    assertEmailNotSpam(db, row.email_id);
  }
  if (row.resource_id && !refreshExisting) return { ...row, already_registered: true };

  const filePath = resolveExistingAttachmentPath(row.parsed_path, { root });
  if (!filePath) {
    throw attachmentError("ATTACHMENT_FILE_UNAVAILABLE", `Attachment ${attachmentId} has no readable local file`, 409, { attachmentId });
  }
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    throw attachmentError("ATTACHMENT_FILE_READ_FAILED", `Attachment ${attachmentId} could not be read`, 500, { attachmentId }, error);
  }

  const objectStore = createObjectStore();
  const resources = createResourceService({ db, objects: objectStore, root: null });
  // Refreshing an already-registered attachment must not lower its
  // classification merely because the repair command carries no sensitivity.
  // The old resource stays immutable for existing citations; the attachment
  // pointer moves to new bytes at the same or stricter classification.
  const previous = row.resource_id ? resources.get(row.resource_id) : null;
  const requestedSensitivity = sensitivity ?? previous?.sensitivity ?? "normal";
  const effectiveSensitivity = previous && sensitivityRank(requestedSensitivity) < sensitivityRank(previous.sensitivity)
    ? previous.sensitivity
    : requestedSensitivity;
  // Same bytes, same resource. `object_hash` is indexed but not unique -- an id
  // is a promise to a particular citation, so retiring one must not renumber
  // another -- which means reuse is asked for explicitly rather than falling
  // out of the write. Registering the same attachment twice would otherwise
  // leave two resources for one file, free to drift apart on `display_name`.
  const objectHash = hashBytes(bytes);
  const existing = resources.getByObjectHash(objectHash);
  if (existing && sensitivityRank(existing.sensitivity) >= sensitivityRank(effectiveSensitivity)) {
    db.prepare("UPDATE attachments SET resource_id = ?, object_hash = ? WHERE id = ?").run(
      existing.resource_id,
      existing.object_hash,
      row.id,
    );
    return { ...row, resource_id: existing.resource_id, object_hash: existing.object_hash, already_registered: true };
  }

  // `registerObject` writes the bytes first and the row second. The reverse
  // order would leave a row naming content that was never stored, which is the
  // failure that reports success for a file that is not there.
  const result = await resources.registerObject({
    kind: "attachment",
    media_type: row.mime_type || "application/octet-stream",
    input: bytes,
    expected_hash: objectHash,
    sensitivity: effectiveSensitivity,
    display_name: row.filename || "",
  });

  const resourceId = result.resource_id;
  db.prepare("UPDATE attachments SET resource_id = ?, object_hash = ? WHERE id = ?").run(
    resourceId,
    result.object_hash,
    row.id,
  );
  return { ...row, resource_id: resourceId, object_hash: result.object_hash, already_registered: !result.created };
}

export async function registerEmailAttachmentsForEmail({ db, emailId, sensitivity, createdBy }) {
  if (isAgentHandoffCaller()) {
    assertEmailNotSpam(db, emailId);
  }
  const rows = db.prepare("SELECT id FROM attachments WHERE email_id = ? AND resource_id IS NULL").all(emailId);
  const registered = [];
  const errors = [];
  for (const row of rows) {
    try {
      const result = await registerEmailAttachmentResource({ db, attachmentId: row.id, sensitivity, createdBy });
      registered.push(result);
    } catch (error) {
      errors.push({ attachment_id: row.id, code: error?.code, message: error?.message });
    }
  }
  return { registered, errors };
}
