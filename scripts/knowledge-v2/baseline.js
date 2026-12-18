import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const referenceKitRoot = resolve(projectRoot, "docs/plans/2026-10-03-knowledge-v2");
const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function safeRelative(root, target) {
  const value = relative(root, target);
  if (!value || value.startsWith("..") || value.split(sep).includes("..")) {
    throw new Error(`Path escapes reference kit: ${target}`);
  }
  return value.split(sep).join("/");
}

function manifestEntries(root = referenceKitRoot) {
  const manifestPath = resolve(root, "MANIFEST.sha256");
  if (!existsSync(manifestPath)) throw new Error("KNOWLEDGE_V2_MANIFEST_MISSING");
  return readFileSync(manifestPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      const match = /^([a-f0-9]{64})\s+\*?(.+)$/.exec(line);
      if (!match) throw new Error(`Invalid manifest line ${index + 1}`);
      return { expected: match[1], relative: match[2] };
    });
}

export function verifyReferenceKit(root = referenceKitRoot) {
  const missing = [];
  const mismatches = [];
  const entries = manifestEntries(root);
  for (const entry of entries) {
    const target = resolve(root, entry.relative);
    const targetRelative = safeRelative(root, target);
    if (targetRelative !== entry.relative) throw new Error(`Unsafe manifest path: ${entry.relative}`);
    if (!existsSync(target) || !statSync(target).isFile()) {
      missing.push(entry.relative);
      continue;
    }
    const actual = sha256(readFileSync(target));
    if (actual !== entry.expected) mismatches.push(entry.relative);
  }
  return {
    valid: missing.length === 0 && mismatches.length === 0,
    checked: entries.length,
    missing,
    mismatches,
  };
}

function walkFiles(root) {
  const files = [];
  for (const name of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const target = resolve(root, name.name);
    if (name.isDirectory()) {
      if (name.name === ".git") continue;
      files.push(...walkFiles(target));
      continue;
    }
    if (name.isFile()) files.push(target);
  }
  return files;
}

export function fingerprintReferenceKit(root = referenceKitRoot) {
  const hash = createHash("sha256");
  for (const file of walkFiles(root)) {
    const name = safeRelative(root, file);
    if (name === "MANIFEST.sha256") continue;
    if (/^evidence\/(?:.*\.log|.*-results\.json|kit-validation\.json)$/.test(name)) continue;
    hash.update(name);
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

function git(args, root = projectRoot) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_LIMIT,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function gitBaseline(root = projectRoot) {
  const commit = git(["rev-parse", "HEAD"], root);
  return {
    repository: git(["rev-parse", "--show-toplevel"], root),
    branch: git(["branch", "--show-current"], root),
    commit,
    dirty: Boolean(git(["status", "--porcelain"], root)),
  };
}

export function sourceFingerprint(root = projectRoot) {
  const commit = git(["rev-parse", "HEAD"], root);
  const diff = execFileSync("git", ["diff", "--binary", "HEAD"], {
    cwd: root,
    encoding: "buffer",
    maxBuffer: GIT_OUTPUT_LIMIT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `sha256:${sha256(Buffer.concat([Buffer.from(`${commit}\0`), diff]))}`;
}
