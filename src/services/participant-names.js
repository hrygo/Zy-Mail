/**
 * Participant display names for the WebUI read paths.
 *
 * Mail read back from the server keeps the display names the sender's client
 * wrote, so an inbox row shows `张伟 <zhangwei@example.test>`.  Mail the local
 * compose path sent carries bare addresses instead, and the WebUI then falls
 * back to the local part of the address, so the very same person shows up as
 * `zhangwei@example.test` in the sent folder.
 *
 * This module fills those gaps at read time from local directories only —
 * the enterprise address book, locally extracted entities, and names already
 * observed in local mail history.  Existing display names always win, nothing is
 * written back to the database, and no outbound header is touched, so sending
 * and receiving keep working exactly as before.
 */
import { extractEmail } from "../constants.js";

const DISPLAY_NAME_PATTERN = /^\s*"?([^"<]+?)"?\s*<\s*([^<>]+?)\s*>\s*$/;
// One batch per read request is expected; the cap only bounds pathological input.
const MAX_LOOKUP_ADDRESSES = 200;

function normalizeAddress(value) {
  const email = extractEmail(String(value ?? "").trim());
  return email.includes("@") ? email : "";
}

/**
 * Split one participant entry into its display name and address.
 * Accepts `Name <addr>`, `"Name" <addr>`, `Name<addr>` and a bare `addr`.
 * @returns {{raw: string, name: string, email: string}|null}
 */
export function splitParticipantEntry(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const match = text.match(DISPLAY_NAME_PATTERN);
  if (match) {
    const email = normalizeAddress(match[2]);
    return email ? { raw: text, name: match[1].trim(), email } : null;
  }
  const email = normalizeAddress(text);
  return email ? { raw: text, name: "", email } : null;
}

/**
 * Parse a stored participant field: a JSON array, a JSON string of one entry,
 * or a delimiter-joined plain string (the `to_addr` / `cc_addr` shape).
 * @returns {Array<{raw: string, name: string, email: string}>}
 */
export function parseParticipantEntries(value) {
  if (!value) return [];
  let items = [];
  if (Array.isArray(value)) {
    items = value.map((item) => String(item));
  } else {
    const text = String(value).trim();
    if (!text) return [];
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) items = parsed.map((item) => String(item));
      else if (typeof parsed === "string") items = [parsed];
      else return [];
    } catch {
      items = text.split(/[,;]/);
    }
  }
  return items.map(splitParticipantEntry).filter(Boolean);
}

function collectNames(db, sql, params, names) {
  let rows = [];
  try {
    rows = db.prepare(sql).all(...params);
  } catch {
    // The directory tables are optional until their first sync.
    return;
  }
  for (const row of rows) {
    const email = normalizeAddress(row.email);
    const name = String(row.name ?? "").trim();
    if (email && name && !names.has(email)) names.set(email, name);
  }
}

/**
 * Resolve display names for bare addresses, first source wins.
 * Order: enterprise address book → extracted entities → observed mail history.
 * @returns {Map<string, string>} lowercase address → display name
 */
export function lookupParticipantNames(db, addresses) {
  const names = new Map();
  const unique = [...new Set((addresses || []).map(normalizeAddress).filter(Boolean))]
    .slice(0, MAX_LOOKUP_ADDRESSES);
  if (unique.length === 0) return names;

  const placeholders = unique.map(() => "?").join(",");
  collectNames(db,
    `SELECT email, name FROM oab_contacts WHERE email IN (${placeholders})`,
    unique, names);
  collectNames(db,
    `SELECT email_addr AS email, name FROM entities WHERE email_addr IN (${placeholders})`,
    unique, names);
  collectNames(db,
    `SELECT from_addr AS email, from_name AS name
       FROM emails
      WHERE direction = 'inbound' AND LOWER(from_addr) IN (${placeholders})
      ORDER BY date DESC`,
    unique, names);
  return names;
}

function rebuildValue(original, entries) {
  const values = entries.map((entry) => entry.raw);
  if (Array.isArray(original)) return values;
  if (typeof original === "string" && original.trim().startsWith("[")) return JSON.stringify(values);
  return values.join(", ");
}

/**
 * Fill missing display names in participant fields, in place.
 * Entries that already carry a name are returned untouched, so server-written
 * display names stay authoritative.
 *
 * @param {object} db database handle
 * @param {object|object[]} rows one row or an array of rows
 * @param {string[]} fields participant fields to enrich, e.g. `["to_list", "cc_list"]`
 * @returns {object|object[]} the same rows, enriched
 */
export function enrichParticipantFields(db, rows, fields) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (!db || list.length === 0 || !Array.isArray(fields) || fields.length === 0) return rows;

  const targets = [];
  const unresolved = [];
  for (const row of list) {
    if (!row) continue;
    for (const field of fields) {
      const value = row[field];
      if (!value) continue;
      const entries = parseParticipantEntries(value);
      if (entries.length === 0) continue;
      targets.push({ row, field, value, entries });
      for (const entry of entries) {
        if (!entry.name) unresolved.push(entry.email);
      }
    }
  }
  if (targets.length === 0 || unresolved.length === 0) return rows;

  const names = lookupParticipantNames(db, unresolved);
  if (names.size === 0) return rows;

  for (const target of targets) {
    let changed = false;
    const entries = target.entries.map((entry) => {
      const name = entry.name ? "" : names.get(entry.email);
      if (!name) return entry;
      changed = true;
      return { ...entry, name, raw: `${name} <${entry.email}>` };
    });
    if (changed) target.row[target.field] = rebuildValue(target.value, entries);
  }
  return rows;
}
