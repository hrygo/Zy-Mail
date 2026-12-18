#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CONTRACT_FILES } from "../src/contracts/index.js";
import { DEFAULT_IGNORED_PREFIXES, scanSensitiveContent } from "../src/release/sensitive-scan.js";
import { loadDeniedNames } from "./sensitive-name-list.js";
import { validateSkillBundle } from "../src/skill/validator.js";
import { verifyReleaseManifest } from "../src/release/manifest.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const FORBIDDEN_CONTENT = [
  /(?:^|[\s`(])~\/?(?:\.zymail|\.local|Library)(?:[\s`)]|$)/i,
  /\$HOME|process\.cwd|ZYMAIL_HOME/i,
  /(?:^|[\s`])\/(?:Users|home|private\/var)\//i,
  /[A-Za-z]:[\\/]Users[\\/]/i,
  /\bSubAgents?\b/i,
  /\b(?:password|passwd|cookie|sid|authorization|access[_-]?token)\s*[:=]\s*[^\s,;]+/i,
];

function walkFiles(root, current = root, files = []) {
  if (!existsSync(current)) return files;
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) walkFiles(root, path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function checkForbiddenContent(skillRoot) {
  const findings = [];
  for (const path of walkFiles(skillRoot)) {
    if (!/\.(?:md|yaml|yml|json)$/i.test(path)) continue;
    const text = readFileSync(path, "utf8");
    for (const pattern of FORBIDDEN_CONTENT) {
      if (pattern.test(text)) findings.push({ file: path.slice(skillRoot.length + 1).replaceAll("\\", "/"), pattern: pattern.source });
    }
  }
  return findings;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function contractReport(root) {
  const contractRoot = join(root, "contracts");
  const missing = [];
  const invalid = [];
  for (const [name, file] of Object.entries(CONTRACT_FILES)) {
    const path = join(contractRoot, file);
    if (!existsSync(path)) {
      missing.push({ name, file });
      continue;
    }
    try {
      const schema = readJson(path);
      const isOpenApi31 = schema.openapi === "3.1.0";
      const hasOpenApiShape = isOpenApi31
        && schema.info && typeof schema.info.title === "string" && typeof schema.info.version === "string"
        && schema.paths && typeof schema.paths === "object"
        && schema.components && typeof schema.components === "object";
      if (!isOpenApi31 && !String(schema.$schema || "").includes("2020-12")) invalid.push({ name, reason: "schema is not Draft 2020-12" });
      if (isOpenApi31 && !hasOpenApiShape) invalid.push({ name, reason: "invalid OpenAPI 3.1 contract" });
    } catch (error) {
      invalid.push({ name, reason: String(error?.message || error).slice(0, 200) });
    }
  }
  return { ok: missing.length === 0 && invalid.length === 0, missing, invalid };
}

function skillManifestEntries(manifest) {
  if (!Array.isArray(manifest?.files)) return null;
  return {
    files: manifest.files
      .filter((entry) => String(entry?.path || "").startsWith("skill/"))
      .map((entry) => ({ ...entry, path: String(entry.path).slice("skill/".length) })),
  };
}

function releaseReport(root, manifest) {
  if (!manifest) return { ok: true, checked: false, mismatches: [] };
  if (Array.isArray(manifest.artifacts)) {
    const mismatches = [];
    for (const artifact of manifest.artifacts) {
      const path = join(root, basename(String(artifact.file || "")));
      if (!artifact.file || basename(artifact.file) !== artifact.file || !existsSync(path)) {
        mismatches.push({ file: artifact.file || "", reason: "missing or unsafe artifact" });
      } else if (hashFile(path) !== artifact.sha256) {
        mismatches.push({ file: artifact.file, reason: "sha256 mismatch" });
      }
    }
    return { ok: mismatches.length === 0, checked: true, mismatches };
  }
  return { checked: true, ...verifyReleaseManifest({ root, manifest }) };
}

/** Validate a source Skill or extracted release bundle without external calls. */
export function validatePublishedArtifact({ releaseRoot = ROOT, allowInternalConfig = false } = {}) {
  const root = resolve(releaseRoot);
  const manifestPath = join(root, "release-manifest.json");
  let manifest = null;
  const errors = [];
  if (existsSync(manifestPath)) {
    try { manifest = readJson(manifestPath); }
    catch (error) { errors.push(`release manifest: ${String(error?.message || error).slice(0, 200)}`); }
  }

  const skillRoot = existsSync(join(root, "skill", "SKILL.md")) ? join(root, "skill") : root;
  let skill;
  try {
    skill = { ...validateSkillBundle(skillRoot, skillManifestEntries(manifest), { profile: "cli" }) };
  } catch (error) {
    skill = { ok: false, error: String(error?.message || error).slice(0, 300) };
  }
  const contracts = contractReport(root);
  const forbiddenContent = checkForbiddenContent(skillRoot);
  // The repository's installed dependencies are development inputs, not
  // published content. Scan project-controlled files while excluding the
  // dependency tree, whose licenses and fixtures legitimately contain
  // arbitrary external email-like text.
  const workspaceLocal = root === ROOT;
  const sensitiveContent = scanSensitiveContent(root, {
    ignoredPrefixes: [
      // Inherit, do not replace: the scanner's defaults already encode which
      // trees are local scratch rather than source. Passing a bare list here
      // silently re-enabled scanning of `.git/`, `dist/`, `.worktrees/` and
      // `.superpowers/`, which is how a git-excluded baseline worktree copy of a
      // test fixture failed a release gate.
      ...DEFAULT_IGNORED_PREFIXES,
      "node_modules/",
      ...(workspaceLocal ? ["config/internal-release.yaml"] : []),
      ...(allowInternalConfig || workspaceLocal ? ["policies/"] : []),
    ],
    deniedNames: loadDeniedNames(ROOT),
  });
  const release = releaseReport(root, manifest);
  let packageVersion = null;
  const packagePath = join(root, "package.json");
  if (existsSync(packagePath)) {
    try { packageVersion = readJson(packagePath).version || null; } catch (error) { errors.push(`package.json: ${String(error?.message || error).slice(0, 160)}`); }
  }
  const versions = {
    ok: (!packageVersion || VERSION_PATTERN.test(packageVersion))
      && (!manifest || (manifest.cli_version === manifest.skill_version && VERSION_PATTERN.test(manifest.cli_version || ""))),
    package: packageVersion,
    cli: manifest?.cli_version || packageVersion,
    skill: manifest?.skill_version || null,
    contract: manifest?.contract_version || "1.0",
    minimum_cli: manifest?.minimum_cli_version || packageVersion,
  };
  return {
    schema_version: 1,
    ok: errors.length === 0 && skill.ok && contracts.ok && forbiddenContent.length === 0 && sensitiveContent.length === 0 && release.ok && versions.ok,
    skill,
    contracts,
    forbidden_content: forbiddenContent,
    sensitive_content: sensitiveContent,
    release,
    versions,
    errors,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = validatePublishedArtifact({ releaseRoot: process.argv[2] || ROOT });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
