import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const TEXT_FILE_PATTERN = /\.(?:cjs|conf|css|env(?:\..*)?|html|ini|js|json|key|md|mjs|pem|plist|ps1|sh|svg|toml|ts|tsx|txt|xml|yaml|yml)$/i;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PRIVATE_KEY_PATTERN = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const TOKEN_PATTERNS = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
];
const PRIVATE_NETWORK_PATTERN = /\b(?:(?:10)\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01])\.(?:[0-9]{1,3}\.)[0-9]{1,3}|192\.168\.(?:[0-9]{1,3}\.)[0-9]{1,3})\b/;
const ORGANIZATION_PATTERNS = [
  [new RegExp(`\\b${["zy", "bank"].join("")}\\b`, "i"), "organization-identifier"],
  [new RegExp(`\\b${["z", "y", "b"].join("")}\\b`, "i"), "organization-identifier"],
  [new RegExp(["he", "luo"].join(""), "i"), "organization-identifier"],
  [new RegExp(["xiao", "yuan"].join(""), "i"), "organization-identifier"],
  [new RegExp("\\u5c0f\\u539f", "u"), "organization-identifier"],
  [new RegExp([
    "\\u4e2d\\u539f\\u94f6\\u884c",
    "\\u4e2d\\u539f\\u90ae\\u7bb1",
    "\\u4e2d\\u539f\\u79d1\\u6280",
    "\\u4e2d\\u539f\\u91d1\\u878d",
  ].join("|"), "u"), "organization-identifier"],
];
const RESERVED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.test",
  "example.invalid",
  "localhost",
]);
/**
 * A replacement character in a tracked text file means an encode or decode was
 * lost somewhere, and the sentence it sits in is no longer the sentence anyone
 * wrote or will read. It is not a stylistic problem: it ships.
 *
 * One file is exempt, and the exemption is deliberate rather than a gap.
 * `test/email-template-profile.test.js` asserts that a template store
 * round-trips emoji, a BOM and a literal U+FFFD, so the character there is the
 * subject under test. Renaming that file fails the scan, which is the correct
 * outcome: the exemption has to be re-decided, not silently lost.
 */
const REPLACEMENT_CHARACTER_ALLOWLIST = new Set([
  "test/email-template-profile.test.js",
]);
export const DEFAULT_IGNORED_PREFIXES = [
  ".omo/",
  ".superpowers/",
  ".git/",
  ".worktrees/",
  "data/",
  "desktop/src-tauri/staged-sidecar/",
  "desktop/src-tauri/target/",
  "dist/",
  "downloads/",
  "node_modules/",
  "output/",
  "webui/dist/",
];

function normalizedPath(path) {
  return path.split(sep).join("/");
}

function shouldIgnore(path, ignoredPrefixes) {
  return ignoredPrefixes.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix));
}

/**
 * Dependency trees are never authored content: their package manifests
 * legitimately carry third-party author addresses and license text. The
 * default prefixes only prune a top-level `node_modules/`, but a build can
 * embed one deeper (the marketplace bundle carries a runnable product tree
 * under `packages/dsh-mail/bootstrap/`). Pruning by name at every depth keeps
 * the scan on project-controlled files instead of the dependency closure.
 */
const PRUNED_DIRECTORY_NAMES = new Set(["node_modules"]);

function walkFiles(root, current = root, files = []) {
  if (!existsSync(current)) return files;
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) {
      if (PRUNED_DIRECTORY_NAMES.has(entry.name)) continue;
      walkFiles(root, path, files);
    } else if (entry.isFile()) files.push(path);
  }
  return files;
}

function selectedFiles(root, filePaths) {
  if (!Array.isArray(filePaths)) return walkFiles(root);
  const absoluteRoot = resolve(root);
  const files = [];
  for (const value of filePaths) {
    const requested = normalizedPath(String(value || ""));
    if (!requested || isAbsolute(requested) || requested.split("/").includes("..")) continue;
    const absolutePath = resolve(absoluteRoot, requested);
    if (absolutePath !== absoluteRoot && !absolutePath.startsWith(absoluteRoot + sep)) continue;
    try {
      const entry = lstatSync(absolutePath);
      if (entry.isFile() || entry.isSymbolicLink()) files.push(absolutePath);
    } catch {}
  }
  return files;
}

function isReservedDomain(domain) {
  const normalized = domain.toLowerCase();
  return RESERVED_EMAIL_DOMAINS.has(normalized)
    || normalized.endsWith(".example.com")
    || normalized.endsWith(".example.org")
    || normalized.endsWith(".example.net");
}

const RETINA_ASSET_DOMAIN_PATTERN = /^[234]x\.(?:png|jpe?g|webp|gif|svg)$/i;

function hasExternalEmail(text) {
  EMAIL_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(EMAIL_PATTERN)) {
    const domain = match[0].slice(match[0].lastIndexOf("@") + 1);
    if (RETINA_ASSET_DOMAIN_PATTERN.test(domain)) continue;
    if (!isReservedDomain(domain)) return true;
  }
  return false;
}

function finding(file, rule) {
  return { file, rule };
}

function decodeUtf8Text(bytes) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return null; }
}

export function scanSensitiveContent(root, {
  ignoredPrefixes = DEFAULT_IGNORED_PREFIXES,
  filePaths = null,
  binaryAllowlist = {},
  rejectUnreviewedBinaries = false,
  deniedNames = [],
} = {}) {
  const absoluteRoot = String(root || "");
  const explicitFiles = Array.isArray(filePaths);
  const allowedBinaries = new Map(Object.entries(binaryAllowlist || {}).map(([file, sha256]) => [
    normalizedPath(String(file || "")),
    String(sha256 || "").toLowerCase(),
  ]));
  const findings = [];
  // Ordered so a finding can name which entry of the caller's own list matched.
  // The name itself is never echoed: a finding gets pasted into issues and
  // logs, and the whole point of the list is that these names are not meant to
  // travel. An index is enough to find the line that has to be fixed.
  const denied = [...new Set(
    (Array.isArray(deniedNames) ? deniedNames : [])
      .map((name) => String(name ?? "").trim())
      .filter(Boolean),
  )];
  for (const absolutePath of selectedFiles(absoluteRoot, filePaths)) {
    const file = normalizedPath(relative(absoluteRoot, absolutePath));
    if (shouldIgnore(file, ignoredPrefixes)) continue;

    const entry = lstatSync(absolutePath);
    const bytes = entry.isSymbolicLink()
      ? Buffer.from(readlinkSync(absolutePath), "utf8")
      : readFileSync(absolutePath);
    const text = decodeUtf8Text(bytes);
    if (text === null) {
      const expectedHash = allowedBinaries.get(file);
      const actualHash = createHash("sha256").update(bytes).digest("hex");
      if (rejectUnreviewedBinaries && expectedHash !== actualHash) findings.push(finding(file, "unreviewed-binary"));
      continue;
    }
    if (!explicitFiles && !TEXT_FILE_PATTERN.test(file)) continue;

    if (hasExternalEmail(text)) findings.push(finding(file, "external-email"));
    if (PRIVATE_KEY_PATTERN.test(text)) findings.push(finding(file, "private-key"));
    if (TOKEN_PATTERNS.some((pattern) => pattern.test(text))) findings.push(finding(file, "known-token"));
    if (PRIVATE_NETWORK_PATTERN.test(text)) findings.push(finding(file, "private-network-address"));
    // Spelled as an escape on purpose: a literal one would put the very
    // character this rule looks for into the file that defines the rule, and
    // the scan would fail on itself.
    if (text.includes("\uFFFD") && !REPLACEMENT_CHARACTER_ALLOWLIST.has(file)) {
      findings.push(finding(file, "replacement-character"));
    }
    for (const [pattern, rule] of ORGANIZATION_PATTERNS) {
      if (pattern.test(text)) {
        findings.push(finding(file, rule));
        break;
      }
    }
    for (const [index, name] of denied.entries()) {
      if (text.includes(name)) {
        findings.push({ file, rule: "denied-name", list_entry: index + 1 });
        break;
      }
    }
  }
  return findings.sort((left, right) => left.file.localeCompare(right.file) || left.rule.localeCompare(right.rule));
}
