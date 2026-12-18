#!/usr/bin/env node
/**
 * Scan what npm would actually publish.
 *
 * `scan-sensitive.js` walks Git-tracked files, which is a superset of the
 * package. A superset is the right default — it catches a secret staged for
 * commit, not only one already published — but it cannot answer the question
 * the release gate actually needs: whether the 425 files a user installs
 * contain anything they should not have received. Those are different sets.
 * Documentation, specs, plans and tests are tracked and never published;
 * `webui/dist` is published and never tracked. A check that only looks at one
 * of them is silent about the other.
 *
 * This asks npm for the file list rather than reconstructing it, so it stays
 * correct when `files` in package.json changes, and it reads the bytes npm
 * would ship. No packing happens: `--dry-run`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { scanSensitiveContent } from "../src/release/sensitive-scan.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Reserved, non-routable domains are what documentation and fixtures are
// supposed to use, so an address on one is a placeholder, not a leak.
const RESERVED_DOMAIN = /^(example\.(com|org|net)|localhost|test|invalid|.*\.(test|invalid|example|local))$/iu;
const EMAIL = /[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/giu;
// A Retina image path such as `128x128@2x.png` is not an email address. Keep
// this exemption aligned with `src/release/sensitive-scan.js`.
const RETINA_ASSET_DOMAIN = /^[234]x\.(?:png|jpe?g|webp|gif|svg)$/iu;
const SECRET_PATTERNS = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/gu],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/gu],
  ["bearer-token", /\bBearer\s+[A-Za-z0-9._-]{24,}/gu],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu],
  ["cn-mobile", /\b1[3-9]\d{9}\b/gu],
  ["cn-id", /\b\d{17}[\dXx]\b/gu],
];

const manifest = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }),
);
const entry = manifest.zymail ?? Object.values(manifest)[0];
const published = entry.files.map((file) => file.path);

const findings = [];
let binaries = 0;

for (const path of published) {
  let buffer;
  try {
    buffer = readFileSync(join(ROOT, path));
  } catch {
    continue;
  }
  if (buffer.includes(0)) {
    binaries += 1;
    continue;
  }
  const text = buffer.toString("utf8");
  text.split("\n").forEach((line, index) => {
    const where = { file: path, line: index + 1 };
    for (const match of line.matchAll(EMAIL)) {
      if (RETINA_ASSET_DOMAIN.test(match[1])) continue;
      if (!RESERVED_DOMAIN.test(match[1])) {
        findings.push({ ...where, rule: "organization-identifier", match: match[0] });
      }
    }
    for (const [rule, pattern] of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of line.matchAll(pattern)) {
        findings.push({ ...where, rule, match: match[0].slice(0, 24) });
      }
    }
  });
}

// The repository scanner runs over the same rules for the wider tree. Both are
// reported, because a clean package does not excuse a secret staged for commit
// and a clean tree does not prove the package is clean.
const repository = scanSensitiveContent(ROOT, {
  filePaths: execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean),
  ignoredPrefixes: [".git/", "dist/", "node_modules/", "webui/dist/"],
});

console.log(JSON.stringify({
  schema_version: 1,
  published_files: published.length,
  scanned_as_text: published.length - binaries,
  binary_skipped: binaries,
  published_findings: findings,
  repository_findings: repository,
  ok: findings.length === 0 && repository.length === 0,
}, null, 2));

if (findings.length > 0 || repository.length > 0) process.exitCode = 1;
