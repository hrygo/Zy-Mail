const EMAIL_PATTERN = /^\S+@\S+\.\S+$/;

/**
 * Whether a value is already an address rather than a name.
 *
 * Both entry points take one free-text query, so this is how an explicit
 * address reaches the resolver without either surface growing a flag the
 * other does not have. A user who typed the address has already answered the
 * question the resolver asks, and re-deciding it by name search would let a
 * directory match overrule what they wrote.
 */
export function isContactEmail(value) {
  return EMAIL_PATTERN.test(normalizeContactEmail(value));
}

function bindingError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function normalizeContactName(name) {
  if (typeof name !== "string") return "";
  return name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase();
}

export function normalizeContactEmail(email) {
  if (typeof email !== "string") return "";
  return email.trim().toLocaleLowerCase();
}

function assertBindingInput(displayName, email) {
  const normalizedName = normalizeContactName(displayName);
  if (!normalizedName) throw bindingError("CONTACT_NAME_REQUIRED", "contact name is required");

  const normalizedEmail = normalizeContactEmail(email);
  if (!EMAIL_PATTERN.test(normalizedEmail)) {
    throw bindingError("CONTACT_EMAIL_INVALID", "contact email is invalid");
  }
  return { normalizedName, normalizedEmail };
}

export function getContactBinding(db, name) {
  const normalizedName = normalizeContactName(name);
  if (!normalizedName) return null;
  return db.prepare(`
    SELECT normalized_name, display_name, email, created_at, updated_at
      FROM contact_bindings
     WHERE normalized_name = ?
  `).get(normalizedName) || null;
}

export function listContactBindings(db) {
  return db.prepare(`
    SELECT normalized_name, display_name, email, created_at, updated_at
      FROM contact_bindings
     ORDER BY normalized_name
  `).all();
}

export function upsertContactBinding(db, { displayName, email }) {
  const { normalizedName, normalizedEmail } = assertBindingInput(displayName, email);
  const existing = getContactBinding(db, normalizedName);
  const readableName = String(displayName).normalize("NFKC").trim().replace(/\s+/gu, " ");
  db.prepare(`
    INSERT INTO contact_bindings (normalized_name, display_name, email)
    VALUES (?, ?, ?)
    ON CONFLICT(normalized_name) DO UPDATE SET
      display_name = excluded.display_name,
      email = excluded.email,
      updated_at = datetime('now')
  `).run(normalizedName, readableName, normalizedEmail);
  return { ...getContactBinding(db, normalizedName), replaced: Boolean(existing) };
}

export function deleteContactBinding(db, name) {
  const normalizedName = normalizeContactName(name);
  if (!normalizedName) return false;
  return db.prepare("DELETE FROM contact_bindings WHERE normalized_name = ?").run(normalizedName).changes > 0;
}

function uniqueCandidates(candidates) {
  const seen = new Set();
  return (Array.isArray(candidates) ? candidates : []).filter((candidate) => {
    const email = normalizeContactEmail(candidate?.email);
    if (!EMAIL_PATTERN.test(email) || seen.has(email)) return false;
    seen.add(email);
    return true;
  }).map((candidate) => ({ ...candidate, email: normalizeContactEmail(candidate.email) }));
}

export function resolveContact({ name, candidates = [], binding = null, explicitEmail = null }) {
  const normalizedCandidates = uniqueCandidates(candidates);
  const normalizedExplicitEmail = normalizeContactEmail(explicitEmail);
  if (normalizedExplicitEmail) {
    return {
      status: "explicit",
      contact: { name: String(name || "").trim(), email: normalizedExplicitEmail, source: "explicit" },
      bindingRequired: false,
    };
  }

  const boundEmail = normalizeContactEmail(binding?.email);
  if (boundEmail && EMAIL_PATTERN.test(boundEmail)) {
    const boundCandidate = normalizedCandidates.find((candidate) => candidate.email === boundEmail);
    return {
      status: "bound",
      contact: boundCandidate || {
        name: binding.display_name || String(name || "").trim(),
        email: boundEmail,
        source: "binding",
      },
      bindingRequired: false,
    };
  }

  if (normalizedCandidates.length === 1) {
    return { status: "unique", contact: normalizedCandidates[0], bindingRequired: false };
  }
  if (normalizedCandidates.length > 1) {
    return { status: "ambiguous", contact: null, bindingRequired: true };
  }
  return { status: "missing", contact: null, bindingRequired: false };
}
