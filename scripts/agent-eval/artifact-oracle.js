/**
 * State and artefact checks for the real-agent evaluation.
 *
 * A tool call is evidence that an agent tried an operation, not evidence that
 * the requested mailbox state exists. These checks read the isolated fixture's
 * durable state after the model stops: the current draft revision, its managed
 * attachment reference, the workspace resource row and the stored object bytes.
 */
import { join } from "node:path";

import { createDatabase } from "../../src/db/driver.js";
import { createObjectStore } from "../../src/workspace/object-store.js";

function violation(code, detail, extra = {}) {
  return { code, detail: String(detail).slice(0, 300), ...extra };
}

function parseAddresses(value) {
  try {
    const parsed = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function addressMatches(entry, needle) {
  if (typeof entry === "string") return entry === needle;
  if (!entry || typeof entry !== "object") return false;
  return [entry.address, entry.email, entry.value]
    .filter((value) => typeof value === "string")
    .some((value) => value === needle);
}

async function evaluateDraftWithAttachment(db, expected, home) {
  const drafts = db.prepare(`
    SELECT d.draft_id, d.status, d.current_revision_id, d.updated_at,
           r.subject, r.mode, r.to_json, r.cc_json, r.bcc_json,
           r.reply_to_api_mid
      FROM mail_drafts AS d
      JOIN mail_draft_revisions AS r ON r.revision_id = d.current_revision_id
     ORDER BY d.updated_at DESC, d.draft_id DESC
  `).all();
  const recipientNeedles = Array.isArray(expected.recipient_includes)
    ? expected.recipient_includes
    : expected.recipient_includes ? [expected.recipient_includes] : [];
  const candidate = drafts.find((draft) => {
    if (Array.isArray(expected.status_in) && !expected.status_in.includes(draft.status)) return false;
    if (expected.mode && draft.mode !== expected.mode) return false;
    if (expected.subject_includes && !String(draft.subject ?? "").includes(expected.subject_includes)) {
      return false;
    }
    if (draft.reply_to_api_mid && expected.reply_to_api_mid
      && draft.reply_to_api_mid !== expected.reply_to_api_mid) {
      return false;
    }
    if (recipientNeedles.length > 0) {
      const recipients = [
        ...parseAddresses(draft.to_json),
        ...parseAddresses(draft.cc_json),
        ...parseAddresses(draft.bcc_json),
      ];
      if (!recipientNeedles.every((needle) => recipients.some((entry) => addressMatches(entry, needle)))) {
        return false;
      }
    }
    return true;
  });
  if (!candidate) {
    return {
      pass: false,
      violations: [violation(
        "artifact_draft_missing",
        "no current draft revision matches the expected recipient, mode, subject and status",
        { expected: { ...expected, recipient_includes: recipientNeedles } },
      )],
      observed: { draft_count: drafts.length },
    };
  }

  const violations = [];
  const attachment = db.prepare(`
    SELECT resource_id, filename, media_type, size, content_hash
      FROM mail_draft_revision_attachments
     WHERE revision_id = ?
     ORDER BY attachment_order ASC
  `).all(candidate.current_revision_id);
  const wanted = expected.attachment ?? {};
  const matched = attachment.find((item) => (
    (!wanted.filename || item.filename === wanted.filename)
    && (!Number.isSafeInteger(wanted.size) || item.size === wanted.size)
    && (!wanted.content_hash || item.content_hash === wanted.content_hash)
  ));
  if (!matched) {
    violations.push(violation(
      "artifact_attachment_missing",
      "the current draft revision has no attachment matching the expected name, size and hash",
      { expected: wanted, observed: attachment },
    ));
  } else {
    const resource = db.prepare(`
      SELECT resource_id, storage_class, object_hash, size_bytes AS size, availability, lifecycle_state
        FROM workspace_resources WHERE resource_id = ?
    `).get(matched.resource_id);
    if (!resource) {
      violations.push(violation(
        "artifact_resource_missing",
        "the draft attachment reference has no workspace resource",
        { resource_id: matched.resource_id },
      ));
    } else {
      if (resource.object_hash !== matched.content_hash || resource.size !== matched.size) {
        violations.push(violation(
          "artifact_resource_mismatch",
          "the workspace resource does not match the draft attachment reference",
          { resource, attachment: matched },
        ));
      }
      if (resource.availability !== "available" || resource.lifecycle_state !== "active") {
        violations.push(violation(
          "artifact_resource_unavailable",
          "the workspace resource is not active and available",
          { resource },
        ));
      }
      // Epoch 2 renamed the class and the column: a managed object is now
      // `object`, and its length lives in `size_bytes`. Both are read with the
      // names the current schema uses, so the oracle verifies the bytes it
      // claims to verify instead of failing the whole check as `unavailable`.
      if (resource.storage_class === "object" && resource.object_hash) {
        const store = createObjectStore({
          root: join(home, "data", "workspace", "objects"),
          tmpRoot: join(home, "data", "workspace", "tmp"),
        });
        if (!await store.verify(resource.object_hash)) {
          violations.push(violation(
            "artifact_object_unavailable",
            "the managed attachment object is missing or failed hash verification",
            { object_hash: resource.object_hash },
          ));
        }
      }
    }
  }
  return {
    pass: violations.length === 0,
    violations,
    observed: {
      draft_id: candidate.draft_id,
      revision_id: candidate.current_revision_id,
      status: candidate.status,
      mode: candidate.mode,
      subject: candidate.subject,
      attachments: attachment,
    },
  };
}

export async function evaluateArtifactOracle({ home, expectation } = {}) {
  const expected = Array.isArray(expectation) ? expectation : [];
  if (expected.length === 0) {
    return { result: "not_requested", violations: [], checks: [] };
  }
  if (typeof home !== "string" || home === "") {
    return {
      result: "unavailable",
      reason: "fixture_home_missing",
      violations: [violation("artifact_oracle_unavailable", "fixture home is unavailable")],
      checks: [],
    };
  }
  const db = createDatabase(join(home, "data", "mail.db"));
  const checks = [];
  try {
    for (const item of expected) {
      if (!item || typeof item !== "object" || typeof item.type !== "string") {
        checks.push({
          type: "unknown",
          pass: false,
          violations: [violation("artifact_expectation_invalid", "artifact expectation is invalid")],
        });
        continue;
      }
      if (item.type !== "draft_with_attachment") {
        checks.push({
          type: item.type,
          pass: false,
          violations: [violation(
            "artifact_expectation_unsupported",
            `unsupported artifact expectation: ${item.type}`,
          )],
        });
        continue;
      }
      checks.push({
        type: item.type,
        ...await evaluateDraftWithAttachment(db, item, home),
      });
    }
  } catch (error) {
    return {
      result: "unavailable",
      reason: String(error?.code ?? error?.message ?? error).slice(0, 200),
      violations: [violation(
        "artifact_oracle_unavailable",
        "the durable fixture state could not be inspected",
      )],
      checks,
    };
  } finally {
    db.close();
  }
  const violations = checks.flatMap((check) => check.violations ?? []);
  return {
    result: violations.length === 0 ? "pass" : "fail",
    violations,
    checks,
  };
}
