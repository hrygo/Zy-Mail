import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { defaultProductProfileDocument, validateProductProfileDocument } from "../product-profile.js";
import { validateRecipientPolicyDocument } from "../policy/recipient-policy.js";
import { readPolicyPackageBytes } from "../policy/package.js";

export const INTERNAL_RELEASE_CONFIG = "config/internal-release.yaml";

const PROFILE_FIELDS = new Set([
  "profile_id", "webmail_url", "coremail_api_base", "credential_service", "service_name",
]);
const POLICY_FIELDS = new Set([
  "policy_version", "match_mode", "issued_at", "expires_at", "protected_recipients",
]);

function configError(message, cause) {
  const error = new Error(`internal release config is invalid: ${message}`, cause ? { cause } : undefined);
  error.code = "INTERNAL_RELEASE_CONFIG_INVALID";
  return error;
}

function stripComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if ((char === "\"" || char === "'") && line[index - 1] !== "\\") {
      quote = quote === char ? null : (quote || char);
    }
    if (char === "#" && !quote && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

function scalar(value) {
  const text = value.trim();
  if (!text) throw configError("a scalar value is required");
  if (text === "[]") return [];
  if (text.startsWith("\"") && text.endsWith("\"")) {
    try { return JSON.parse(text); } catch (error) { throw configError("invalid double-quoted scalar", error); }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (/^-?\d+$/.test(text)) return Number(text);
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null") return null;
  if (/^[\[{]/.test(text)) throw configError("inline objects and arrays are not supported; use list entries");
  return text;
}

function parseYaml(text) {
  const root = {};
  let section = null;
  let listKey = null;
  for (const [lineNumber, rawLine] of String(text).split(/\r?\n/).entries()) {
    if (/\t/.test(rawLine)) throw configError(`tabs are not allowed (line ${lineNumber + 1})`);
    const line = stripComment(rawLine).trimEnd();
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (indent === 0) {
      const match = content.match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) throw configError(`invalid top-level entry (line ${lineNumber + 1})`);
      if (Object.hasOwn(root, match[1])) throw configError(`duplicate key ${match[1]}`);
      if (match[2]) root[match[1]] = scalar(match[2]);
      else {
        root[match[1]] = {};
        section = match[1];
        listKey = null;
      }
      continue;
    }
    if (indent !== 2 && indent !== 4) throw configError(`indentation must use two spaces (line ${lineNumber + 1})`);
    if (!section || typeof root[section] !== "object" || Array.isArray(root[section])) {
      throw configError(`nested entry has no section (line ${lineNumber + 1})`);
    }
    if (indent === 2) {
      const match = content.match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
      if (!match) throw configError(`invalid section entry (line ${lineNumber + 1})`);
      if (Object.hasOwn(root[section], match[1])) throw configError(`duplicate key ${section}.${match[1]}`);
      if (match[2]) root[section][match[1]] = scalar(match[2]);
      else {
        root[section][match[1]] = [];
        listKey = match[1];
      }
      continue;
    }
    if (!listKey || !Array.isArray(root[section][listKey]) || !content.startsWith("-")) {
      throw configError(`only list entries are allowed at this indentation (line ${lineNumber + 1})`);
    }
    root[section][listKey].push(scalar(content.slice(1)));
  }
  return root;
}

function readConfig(configPath) {
  const target = resolve(configPath || INTERNAL_RELEASE_CONFIG);
  let stat;
  try { stat = lstatSync(target); } catch (error) {
    const missing = new Error(`internal release config is missing: ${target}`, { cause: error });
    missing.code = "INTERNAL_RELEASE_CONFIG_MISSING";
    throw missing;
  }
  if (!stat.isFile()) throw configError("config path must be a regular file");
  try { return parseYaml(readFileSync(target, "utf8")); }
  catch (error) {
    if (error?.code === "INTERNAL_RELEASE_CONFIG_INVALID") throw error;
    throw configError("could not be read", error);
  }
}

function recipientPolicyDocument(policy, now) {
  return validateRecipientPolicyDocument({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "0.0.0",
    protected_recipients: [],
    ...policy,
    issued_at: policy.issued_at || new Date(now).toISOString(),
  });
}

export function loadInternalReleaseConfig({
  configPath = INTERNAL_RELEASE_CONFIG,
  appVersion = null,
  now = new Date(),
  onlineDevelopment = false,
} = {}) {
  const raw = readConfig(configPath);
  if (raw.schema_version !== undefined && raw.schema_version !== 1) throw configError("schema_version must be 1");
  if (!raw.profile || typeof raw.profile !== "object" || Array.isArray(raw.profile)) throw configError("profile section is required");
  const configuredPolicy = raw.policy === undefined ? {} : raw.policy;
  if (!configuredPolicy || typeof configuredPolicy !== "object" || Array.isArray(configuredPolicy)) {
    throw configError("policy section must be an object");
  }
  if (Object.keys(raw).some((key) => !new Set(["schema_version", "profile", "policy"]).has(key))) {
    throw configError("unsupported top-level field");
  }
  if (Object.keys(raw.profile).some((key) => !PROFILE_FIELDS.has(key))) throw configError("unsupported profile field");
  if (Object.keys(configuredPolicy).some((key) => !POLICY_FIELDS.has(key))) throw configError("unsupported policy field");

  let profile;
  let policy;
  try {
    profile = validateProductProfileDocument({
      kind: "zymail-product-profile",
      schema_version: 1,
      ...raw.profile,
    });
    policy = recipientPolicyDocument(onlineDevelopment ? {} : configuredPolicy, now);
  } catch (error) {
    throw configError(error?.message || "profile or policy schema validation failed", error);
  }
  if (appVersion && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(appVersion))) {
    throw configError("application version is invalid");
  }
  return { profile, policy };
}

export function writeInternalReleaseFiles({
  configPath = INTERNAL_RELEASE_CONFIG,
  outputDir,
  appVersion = null,
  now = new Date(),
  skipInternalConfig = false,
  onlineDevelopment = false,
} = {}) {
  if (!outputDir) throw configError("output directory is required");
  const { profile, policy } = skipInternalConfig
    ? { profile: defaultProductProfileDocument(), policy: recipientPolicyDocument({}, now) }
    : loadInternalReleaseConfig({ configPath, appVersion, now, onlineDevelopment });
  return writeInternalReleaseDocuments({ outputDir, profile, policy });
}

function documentBytes(document) {
  return Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8");
}

/** CI accepts the same canonical profile and policy documents as the release packer. */
export function readCiEnterprisePolicy(archive, { appVersion } = {}) {
  const contents = readPolicyPackageBytes(archive, { appVersion });
  const { profile, policy, profileBytes, policyBytes } = contents;
  if (!profile || profile.profile_id === defaultProductProfileDocument().profile_id || profile.automation !== undefined) {
    throw configError("CI requires the enterprise release profile");
  }
  if (policy.protected_recipients.length !== 0) throw configError("CI requires an empty protected_recipients array");
  if (!documentBytes(profile).equals(profileBytes) || !documentBytes(policy).equals(policyBytes)) {
    throw configError("CI requires canonical policy documents from the release packer");
  }
  return contents;
}

export function writeInternalReleaseDocuments({ outputDir, profile, policy }) {
  if (!outputDir) throw configError("output directory is required");
  const targetDir = resolve(outputDir);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const files = {
    "product-profile.json": profile,
    "recipient-policy.json": policy,
  };
  for (const [name, document] of Object.entries(files)) {
    const path = join(targetDir, name);
    writeFileSync(path, documentBytes(document), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return { outputDir: targetDir, files: Object.keys(files), profile, policy };
}
