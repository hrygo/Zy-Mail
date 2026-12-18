/**
 * Turning a stored source back into something a person can read.
 *
 * `read.js` accepts a `readSourceText` callback and answers an empty string
 * without one. That default is right in the abstract -- a read service with no
 * access to bytes should not invent content -- but both production wirings
 * (`webui/server.js` and `mcp/runtime.js`) left it unset, so the source view
 * was permanently blank: a citation drawer opening onto an empty panel is
 * worse than one admitting it has no bytes, because an empty panel looks like a
 * source that genuinely has no content.
 *
 * So the bytes are read from the managed object the capture already wrote, and
 * rendered as plain text. Three decisions are deliberate:
 *
 * - Text, never markup. Source material is captured mail; handing it back as
 *   HTML would turn the reader's own session into the injection surface.
 * - The rendered form is the *stored snapshot*, not a re-read of the mailbox.
 *   A source version is immutable, so re-reading would let a later edit to the
 *   original silently change what an old conclusion appears to cite.
 * - A source whose bytes are gone reads as absent, not as empty. "Cannot show
 *   you this" and "here it is, and it says nothing" are different facts.
 *
 * Reads are synchronous because `readService.read` is: the context pack calls
 * it without awaiting, so an async callback here would put a promise where a
 * string belongs and the drawer would render `[object Promise]`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { htmlToText } from "../constants.js";
import { paths } from "../paths.js";
import { EMAIL_SNAPSHOT_MEDIA_TYPE } from "./source-resolver.js";

/** Enough to locate a quotation; anything longer is continued by cursor. */
const DEFAULT_MAX_CHARS = 20000;

function objectPathFor(objectRoot, objectHash) {
  const hex = String(objectHash).replace(/^sha256:/, "");
  return resolve(objectRoot, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

/**
 * An email snapshot is stored as canonical JSON so the same message always
 * produces the same bytes. A reader wants the message, so the fields that
 * identify it are laid out above the body instead of left as JSON keys.
 */
function renderEmailSnapshot(snapshot) {
  const lines = [];
  const header = (label, value) => {
    if (value === null || value === undefined || value === "") return;
    lines.push(`${label}: ${value}`);
  };
  header("主题", snapshot.subject);
  header("发件人", snapshot.from_addr
    ? (snapshot.from_name ? `${snapshot.from_name} <${snapshot.from_addr}>` : snapshot.from_addr)
    : snapshot.from_name);
  header("收件人", snapshot.to_addr);
  header("抄送", snapshot.cc_addr);
  header("日期", snapshot.date);
  if (lines.length > 0) lines.push("");

  // `text_body` is already plain; HTML is only the fallback for messages that
  // arrived with no text part at all.
  const body = typeof snapshot.text_body === "string" && snapshot.text_body.trim() !== ""
    ? snapshot.text_body
    : htmlToText(snapshot.html_body);
  lines.push(body.trim() === "" ? "（这封邮件没有正文）" : body.trim());
  return lines.join("\n");
}

/**
 * Best-effort text for any other stored media type.
 *
 * An unrecognised type is rendered as its own UTF-8 rather than refused: the
 * bytes were captured and verified, so declining to show them would report a
 * storage problem the store does not have.
 */
function renderOther(bytes, mediaType) {
  if (typeof mediaType === "string" && mediaType.startsWith("application/json")) {
    try {
      return JSON.stringify(JSON.parse(bytes.toString("utf8")), null, 2);
    } catch {
      return bytes.toString("utf8");
    }
  }
  return bytes.toString("utf8");
}

/**
 * Build the `readSourceText` callback for a read service.
 *
 * `objectRoot` is where this installation keeps its managed objects; it is a
 * parameter rather than a constant so a test can point it at a temporary
 * directory instead of the real store.
 */
export function createSourceTextReader({
  db,
  objectRoot = paths.workspaceObjects,
  maxChars = DEFAULT_MAX_CHARS,
} = {}) {
  if (!db) throw new TypeError("source text reader needs a database");

  // Prepared on first use, not here. `knowledge_sources` is an epoch-2 table,
  // and this reader is built while the WebUI server is being assembled -- on a
  // V1 database, where the table does not exist yet, an eager `prepare` throws
  // during startup and takes the whole server with it, including the mail and
  // triage surfaces that have nothing to do with knowledge. A reader that
  // cannot answer should say so when asked, not refuse to be constructed.
  let readRow = null;
  function rowFor(sourceVersionId) {
    if (!readRow) {
      try {
        readRow = db.prepare(
          `SELECT r.object_hash, r.media_type, r.availability
             FROM knowledge_sources AS s
             LEFT JOIN workspace_resources AS r ON r.resource_id = s.resource_id
            WHERE s.source_version_id = ?`,
        );
      } catch {
        return null;
      }
    }
    try {
      return readRow.get(sourceVersionId);
    } catch {
      return null;
    }
  }

  return function readSourceText(sourceVersionId) {
    const row = rowFor(sourceVersionId);
    // No resource, a resource declared missing, and bytes that are not on disk
    // are three spellings of one answer: there is nothing to show.
    if (!row?.object_hash || row.availability === "missing") return null;

    let bytes;
    try {
      bytes = readFileSync(objectPathFor(objectRoot, row.object_hash));
    } catch {
      return null;
    }

    const text = row.media_type === EMAIL_SNAPSHOT_MEDIA_TYPE
      ? renderEmailSnapshot(parseJson(bytes))
      : renderOther(bytes, row.media_type);
    if (text === null) return null;
    return text.length > maxChars ? text.slice(0, maxChars) : text;
  };
}

function parseJson(bytes) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

export { DEFAULT_MAX_CHARS };
