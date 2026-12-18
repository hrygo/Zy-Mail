import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix, resolve, win32 } from "node:path";

import { hasInstalledRecipientPolicy, installPolicyPackage, packPolicyPackage } from "./package.js";
import { normalizeRecipient } from "./recipient-policy.js";
import { validateProductProfileDocument } from "../product-profile.js";

const LEGACY_NAME_PATTERN = /\b(?:PROTECTED|BLOCKED|DENY|FORBIDDEN)[A-Z0-9_]*\b/i;

export function legacyPolicyRoots({ paths, npmGlobalPrefix = "", platform = process.platform } = {}) {
  const pathApi = platform === "win32" ? win32 : posix;
  return [
    paths?.currentLink,
    paths?.previousLink,
    paths?.versionsDir,
    npmGlobalPrefix ? pathApi.join(npmGlobalPrefix, "node_modules", "zymail") : "",
  ].filter(Boolean);
}

function regularFile(path) {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function legacyPackageRoot(root) {
  const value = resolve(root);
  if (basename(value) === "zymail" && regularFile(join(value, "src", "constants.js"))) return value;
  const candidate = join(value, "node_modules", "zymail");
  return regularFile(join(candidate, "src", "constants.js")) ? candidate : null;
}

function findLegacyPackage(legacyRoots = []) {
  for (const root of legacyRoots) {
    const candidate = legacyPackageRoot(root);
    if (candidate) return candidate;
    let children = [];
    try { children = readdirSync(resolve(root), { withFileTypes: true }); } catch { continue; }
    for (const child of children.filter((entry) => entry.isDirectory()).sort((left, right) => right.name.localeCompare(left.name))) {
      const nested = legacyPackageRoot(join(root, child.name));
      if (nested) return nested;
    }
  }
  return null;
}

function decodeString(quote, value) {
  if (quote === '"') {
    try { return JSON.parse(`"${value}"`); } catch { return null; }
  }
  return value.replaceAll("\\'", "'").replaceAll("\\\\", "\\");
}

function balancedArray(text, start) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "[") depth += 1;
    else if (character === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function recipientsFromLegacySource(source) {
  const result = new Set();
  const declaration = /\b((?:PROTECTED|BLOCKED|DENY|FORBIDDEN)[A-Z0-9_]*)\b\s*=\s*(?:new\s+Set\s*\()?/gi;
  for (const match of source.matchAll(declaration)) {
    const arrayStart = match.index + match[0].length;
    const firstBracket = source.indexOf("[", arrayStart);
    if (firstBracket < 0) continue;
    const array = balancedArray(source, firstBracket);
    if (!array) continue;
    for (const item of array.matchAll(/(['"])((?:\\.|(?!\1)[^\\])*)\1/g)) {
      const decoded = decodeString(item[1], item[2]);
      if (!decoded) continue;
      try { result.add(normalizeRecipient(decoded)); } catch { /* Ignore unrelated constants. */ }
    }
  }
  return [...result].sort();
}

function literal(source, pattern) {
  const match = source.match(pattern);
  return match?.[1] || null;
}

function profileFromLegacyPackage(packageRoot) {
  const profilePath = join(packageRoot, "src", "product-profile.js");
  if (!regularFile(profilePath)) return null;
  const source = readFileSync(profilePath, "utf8");
  const webmailUrl = literal(source, /\bWEBMAIL_URL\s*=\s*["']([^"']+)["']/);
  const apiBase = literal(source, /\bcoremailApiBase\s*:\s*["']([^"']+)["']/)
    || (webmailUrl ? `${webmailUrl.replace(/\/$/, "")}/coremail` : null);
  const credentialService = literal(source, /\bcredentialService\s*:\s*["']([^"']+)["']/);
  const serviceSourcePath = join(packageRoot, "src", "install", "service.js");
  const serviceSource = regularFile(serviceSourcePath) ? readFileSync(serviceSourcePath, "utf8") : "";
  const serviceName = literal(source, /\bSERVICE_NAME\s*=\s*["']([^"']+)["']/)
    || literal(source, /\bserviceName\s*:\s*["']([^"']+)["']/)
    || literal(serviceSource, /\bSERVICE_NAME\s*=\s*["']([^"']+)["']/);
  if (!webmailUrl || !apiBase || !credentialService || !serviceName) return null;
  try {
    return validateProductProfileDocument({
      kind: "zymail-product-profile",
      schema_version: 1,
      profile_id: "migrated-profile",
      webmail_url: webmailUrl,
      coremail_api_base: apiBase,
      credential_service: credentialService,
      service_name: serviceName,
    });
  } catch {
    return null;
  }
}

/**
 * Import a legacy installed package exactly once. The source is read from a
 * known installed-version directory, packed into a temporary data-only ZIP,
 * and removed after the versioned private store is published.
 */
export async function migrateLegacyPolicy({ legacyRoots = [], policyRoot, appVersion = null, now = new Date() } = {}) {
  if (!policyRoot) throw new TypeError("policyRoot is required");
  const targetRoot = resolve(policyRoot);
  if (hasInstalledRecipientPolicy({ policyRoot: targetRoot })) return { status: "reused" };

  const legacyPackage = findLegacyPackage(legacyRoots);
  if (!legacyPackage) return { status: "unavailable", code: "POLICY_LEGACY_NOT_FOUND" };
  const source = readFileSync(join(legacyPackage, "src", "constants.js"), "utf8");
  const recipients = recipientsFromLegacySource(source);
  if (!recipients.length) return { status: "unavailable", code: "POLICY_LEGACY_NOT_FOUND" };

  const temporaryRoot = mkdtempSync(join(tmpdir(), "zymail-policy-migration-"));
  const inputDir = join(temporaryRoot, "source");
  const archive = join(temporaryRoot, "private-policy.zip");
  try {
    mkdirSync(inputDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(inputDir, "recipient-policy.json"), JSON.stringify({
      kind: "zymail-recipient-policy",
      schema_version: 1,
      policy_version: "0.0.0-migrated",
      match_mode: "exact_email",
      issued_at: new Date(now).toISOString(),
      protected_recipients: recipients,
    }, null, 2) + "\n", { mode: 0o600 });
    const profile = profileFromLegacyPackage(legacyPackage);
    if (profile) writeFileSync(join(inputDir, "product-profile.json"), JSON.stringify(profile, null, 2) + "\n", { mode: 0o600 });
    packPolicyPackage({ inputDir, outputPath: archive, repositoryRoot: legacyPackage, now });
    const installed = await installPolicyPackage({
      packagePath: archive, policyRoot: targetRoot, appVersion, now, preserveExisting: true,
    });
    if (installed.status === "reused") return installed;
    return {
      status: "migrated",
      version: installed.version,
      profile: Boolean(profile),
      ...(typeof installed.commit === "function" ? { commit: installed.commit } : {}),
      ...(typeof installed.rollback === "function" ? { rollback: installed.rollback } : {}),
    };
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

export { recipientsFromLegacySource };
