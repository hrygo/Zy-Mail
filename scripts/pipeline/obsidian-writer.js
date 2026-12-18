#!/usr/bin/env node
/**
 * Obsidian vault deployer — file placement and protected index updates only.
 *
 * Agent-generated Markdown remains the source of semantic content. This
 * script validates the output, writes it atomically, and maintains only its
 * own marker blocks in the configured Vault.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { config } from "../../src/config.js";
import { paths } from "../../src/paths.js";
import { replacePath } from "../../src/install/atomic.js";
import { workflowDateFromRun } from "../../src/services/daily-workflow-state.js";
import { readArtifactManifest } from "../../src/services/pipeline-artifacts.js";
import { contentDigest } from "../../src/cli/agent-result.js";

const MARKERS = Object.freeze({
  index: ["<!-- zy-mail:email-index:start -->", "<!-- zy-mail:email-index:end -->"],
  daily: ["<!-- zy-mail:mail-summary:start -->", "<!-- zy-mail:mail-summary:end -->"],
  entity: ["<!-- zy-mail:entity-update:start -->", "<!-- zy-mail:entity-update:end -->"],
});

function fail(message) {
  throw new Error(message);
}

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");

function valueAfter(flag) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : null;
}

const expectedConfig = valueAfter("--expected-vault-config");
if (expectedConfig && expectedConfig !== contentDigest(config.obsidian)) fail("Obsidian Vault configuration changed");
if (!config.has("obsidian")) {
  console.log("[obsidian-writer] Obsidian not configured — skipping vault deploy.");
  console.log("  To enable: set [obsidian] vault_path in ~/.zymail/config.toml");
  process.exit(0);
}

const VAULT_ROOT = resolve(config.obsidian.vaultPath);

function nearestExistingPath(candidate) {
  let current = resolve(candidate);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function isWithin(root, candidate) {
  const rootPath = resolve(root);
  const candidatePath = resolve(candidate);
  const pathFromRoot = relative(rootPath, candidatePath);
  if (pathFromRoot === "" || pathFromRoot === ".") return true;
  if (isAbsolute(pathFromRoot) || pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`)) return false;

  // Resolve existing path components as well, so a configured symlink cannot
  // silently redirect a write outside the Vault.
  try {
    const realRoot = realpathSync(nearestExistingPath(rootPath));
    const realCandidate = realpathSync(nearestExistingPath(candidatePath));
    const realRelative = relative(realRoot, realCandidate);
    return !isAbsolute(realRelative)
      && realRelative !== ".."
      && !realRelative.startsWith(`..${sep}`);
  } catch {
    return false;
  }
}

function inside(root, candidate, label) {
  const target = resolve(candidate);
  if (!isWithin(root, target)) fail(`${label} is outside the Obsidian Vault`);
  return target;
}

const EMAIL_DIR = inside(
  VAULT_ROOT,
  config.obsidian.emailDir || join(VAULT_ROOT, "3-Resources", "邮件"),
  "email_dir",
);
const PERSON_DIR = config.obsidian.personDir
  ? inside(VAULT_ROOT, config.obsidian.personDir, "person_dir")
  : null;
const SYSTEM_DIR = config.obsidian.systemDir
  ? inside(VAULT_ROOT, config.obsidian.systemDir, "system_dir")
  : null;
const DAILY_NOTES_DIR = config.obsidian.dailyNotesDir
  ? inside(VAULT_ROOT, config.obsidian.dailyNotesDir, "daily_notes_dir")
  : null;

const analysisFile = valueAfter("--analysis");
const sourceDir = resolve(valueAfter("--from-dir") || paths.obsidianOut);
const manifestPath = valueAfter("--manifest");
const artifactManifest = manifestPath ? readArtifactManifest(manifestPath) : null;
const allowedMarkdown = artifactManifest ? new Set(artifactManifest.files.markdown) : null;

function safeInline(value) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/<!--|-->/g, "");
}

function parseFrontmatter(content) {
  const match = String(content).match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
  if (!match) return {};
  const result = {};
  for (const line of match[1].split("\n")) {
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!field) continue;
    let value = field[2].trim();
    if ((value.startsWith("\"") && value.endsWith("\""))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[field[1]] = value;
  }
  return result;
}

function parseInteger(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) fail(`${label} must be a non-negative integer`);
  return number;
}

function localDigestMetadata(filename, content) {
  const frontmatter = parseFrontmatter(content);
  if (!frontmatter.source && !frontmatter.run_id) return null;
  if (frontmatter.source !== "local-db"
    || !frontmatter.run_id
    || frontmatter.index_start === undefined
    || frontmatter.index_end === undefined
    || frontmatter.email_ids === undefined) {
    fail(`${filename} has incomplete local-db frontmatter`);
  }
  return {
    filename,
    content,
    frontmatter,
    runId: safeInline(frontmatter.run_id),
    indexStart: parseInteger(frontmatter.index_start, `${filename}.index_start`),
    indexEnd: parseInteger(frontmatter.index_end, `${filename}.index_end`),
    date: safeInline(frontmatter.date || filename.slice(0, 8)),
  };
}

function collectFiles() {
  const files = [];
  if (existsSync(sourceDir)) {
    for (const filename of readdirSync(sourceDir)
      .filter((name) => name.endsWith(".md"))
      .filter((name) => !allowedMarkdown || allowedMarkdown.has(name))
      .sort()) {
      files.push({ filename, content: readFileSync(join(sourceDir, filename), "utf8") });
    }
  }
  if (analysisFile && existsSync(analysisFile)) {
    const analysis = JSON.parse(readFileSync(analysisFile, "utf8"));
    if (!Array.isArray(analysis.outputFiles)) fail("analysis.outputFiles must be an array");
    for (const output of analysis.outputFiles) {
      if (!output || typeof output.filename !== "string" || typeof output.content !== "string") {
        fail("analysis.outputFiles entries require filename and string content");
      }
      if (allowedMarkdown && !allowedMarkdown.has(output.filename)) continue;
      const index = files.findIndex((file) => file.filename === output.filename);
      const value = { filename: output.filename, content: output.content };
      if (index >= 0) files[index] = value;
      else files.push(value);
    }
  }
  return files;
}

function replaceMarker(content, [startMarker, endMarker], body) {
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker);
  const block = `${startMarker}\n${body.trim()}\n${endMarker}`;
  if (start < 0 && end < 0) {
    return `${content.replace(/\s*$/, "")}\n\n${block}\n`;
  }
  if (start < 0 || end < start + startMarker.length) {
    fail("malformed protected marker block");
  }
  return `${content.slice(0, start)}${block}${content.slice(end + endMarker.length)}`;
}

function markerBody(content, [startMarker, endMarker]) {
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker);
  if (start < 0 && end < 0) return "";
  if (start < 0 || end < start + startMarker.length) fail("malformed protected marker block");
  return content.slice(start + startMarker.length, end).trim();
}

function mergeRunLines(existingContent, markers, incoming) {
  const byRun = new Map();
  for (const line of markerBody(existingContent, markers).split("\n")) {
    const match = line.match(/run_id:\s*([^|\s]+)/);
    if (match) byRun.set(match[1], line);
  }
  for (const item of incoming) byRun.set(item.runId, item.line);
  return [...byRun.entries()]
    .sort((left, right) => left[1].localeCompare(right[1], "zh-Hans"))
    .map((entry) => entry[1])
    .join("\n");
}

function atomicWrite(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(temporaryPath, content, "utf8");
    replacePath(temporaryPath, filePath, { platform: process.platform });
  } finally {
    try { unlinkSync(temporaryPath); } catch {}
  }
}

function titleForDigest(digest) {
  return safeInline(
    digest.frontmatter.title
      || digest.content.match(/^#\s+(.+)$/m)?.[1]
      || basename(digest.filename, ".md"),
  );
}

function dateForDigest(digest) {
  const value = digest.frontmatter.date || digest.filename.slice(0, 8);
  if (/^\d{8}$/.test(value)) return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  return safeInline(value);
}

function buildIndexLine(digest) {
  const p0 = safeInline(digest.frontmatter.p0 || "0");
  const p1 = safeInline(digest.frontmatter.p1 || "0");
  const p2 = safeInline(digest.frontmatter.p2 || "0");
  return {
    runId: digest.runId,
    line: `- [[${basename(digest.filename, ".md")}]] — ${dateForDigest(digest)} · ${titleForDigest(digest)} · P0 ${p0} / P1 ${p1} / P2 ${p2} · run_id: ${digest.runId} · index: ${digest.indexStart}-${digest.indexEnd}`,
  };
}

function writeEmailDigests(files) {
  const valid = [];
  let skipped = 0;
  for (const file of files) {
    if (!/^\d{8}-[^/\\\0]+\.md$/.test(file.filename)) {
      console.log(`  Skip (bad filename): ${file.filename}`);
      skipped++;
      continue;
    }
    const targetPath = inside(EMAIL_DIR, join(EMAIL_DIR, file.filename), "email file");
    if (DRY_RUN) {
      console.log(`  [dry-run] Would write: ${file.filename} (${file.content.length} bytes)`);
      continue;
    }
    atomicWrite(targetPath, file.content);
    const metadata = localDigestMetadata(file.filename, file.content);
    if (metadata) valid.push(metadata);
    console.log(`  → ${file.filename}`);
  }
  return { valid, skipped };
}

function loadEntityUpdates(runIds) {
  if (!existsSync(paths.entityUpdates)) return [];
  let raw;
  try { raw = JSON.parse(readFileSync(paths.entityUpdates, "utf8")); } catch (error) {
    fail(`Invalid entity-updates.json: ${error.message}`);
  }
  const updates = Array.isArray(raw) ? raw : raw?.updates;
  if (!Array.isArray(updates)) fail("entity-updates.json must be an array or an object with updates[]");
  return updates.map((update, index) => {
    if (!update || !["person", "system"].includes(update.type)) {
      fail(`entity update ${index} has an unsupported type`);
    }
    if (typeof update.target !== "string" || !update.target.trim() || isAbsolute(update.target)) {
      fail(`entity update ${index} has an invalid target`);
    }
    if (typeof update.run_id !== "string" || !update.run_id.trim()) {
      fail(`entity update ${index} requires run_id`);
    }
    if (!runIds.has(safeInline(update.run_id))) {
      fail(`entity update ${index} run_id does not match the staged digest`);
    }
    if (typeof update.summary !== "string" || !update.summary.trim()) {
      fail(`entity update ${index} requires summary`);
    }
    const root = update.type === "person" ? PERSON_DIR : SYSTEM_DIR;
    if (!root) fail(`${update.type}_dir is not configured`);
    const targetPath = inside(root, join(root, update.target), `entity update ${index}`);
    if (existsSync(targetPath)) {
      if (!realpathSync(targetPath)) fail(`entity update ${index} target is not readable`);
    } else if (update.create !== true) {
      fail(`entity update ${index} target does not exist; set create=true to create it`);
    }
    return {
      ...update,
      runId: safeInline(update.run_id),
      targetPath,
      summary: safeInline(update.summary),
      backlinks: Array.isArray(update.email_backlinks)
        ? update.email_backlinks.map(safeInline).filter(Boolean)
        : [],
    };
  });
}

function writeMoc(digests) {
  if (digests.length === 0 || DRY_RUN) return;
  const mocPath = inside(EMAIL_DIR, join(EMAIL_DIR, "MOC-邮件索引.md"), "email MOC");
  const existing = existsSync(mocPath) ? readFileSync(mocPath, "utf8") : "# 邮件索引\n";
  const body = mergeRunLines(existing, MARKERS.index, digests.map(buildIndexLine));
  atomicWrite(mocPath, replaceMarker(existing, MARKERS.index, body));
}

function sameDayWorkflowDigests(date, staged) {
  const byRun = new Map(staged.map(digest => [digest.runId, digest]));
  const stagedFiles = new Set(staged.map(digest => digest.filename));
  const filePrefix = `${date.replaceAll('-', '')}-`;
  for (const entry of readdirSync(EMAIL_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(filePrefix) || !entry.name.endsWith('.md') || stagedFiles.has(entry.name)) continue;
    try {
      const path = inside(EMAIL_DIR, join(EMAIL_DIR, entry.name), 'existing email digest');
      const digest = localDigestMetadata(entry.name, readFileSync(path, 'utf8'));
      if (digest && workflowDateFromRun(digest.runId) === date && dateForDigest(digest) === date && !byRun.has(digest.runId))
        byRun.set(digest.runId, digest);
    } catch {
      // A different file in the vault does not invalidate the staged digest.
    }
  }
  return [...byRun.values()];
}

function writeDailyNotes(digests) {
  if (!DAILY_NOTES_DIR || digests.length === 0 || DRY_RUN) return;
  const byDate = new Map();
  for (const digest of digests) {
    const date = dateForDigest(digest);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(digest);
  }
  for (const [date, staged] of byDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const dayDigests = args.includes('--digest-only') && staged.some(digest => workflowDateFromRun(digest.runId) === date)
      ? sameDayWorkflowDigests(date, staged) : staged;
    const target = inside(DAILY_NOTES_DIR, join(DAILY_NOTES_DIR, `${date}.md`), "Daily Note");
    const existing = existsSync(target) ? readFileSync(target, "utf8") : `# ${date}\n`;
    const total = dayDigests.reduce((sum, digest) => sum + Number(digest.frontmatter.total || 0), 0);
    const p0 = dayDigests.reduce((sum, digest) => sum + Number(digest.frontmatter.p0 || 0), 0);
    const p1 = dayDigests.reduce((sum, digest) => sum + Number(digest.frontmatter.p1 || 0), 0);
    const p2 = dayDigests.reduce((sum, digest) => sum + Number(digest.frontmatter.p2 || 0), 0);
    const lines = [
      `- 邮件速览：${total} 封（P0 ${p0} / P1 ${p1} / P2 ${p2}）`,
      ...dayDigests
        .sort((left, right) => left.indexEnd - right.indexEnd || left.filename.localeCompare(right.filename))
        .map((digest) => `- 摘要：[[${basename(digest.filename, ".md")}]] · run_id: ${digest.runId} · index: ${digest.indexStart}-${digest.indexEnd}`),
    ];
    atomicWrite(target, replaceMarker(existing, MARKERS.daily, lines.join("\n")));
  }
}

function writeEntityUpdates(updates) {
  if (updates.length === 0 || DRY_RUN) return;
  for (const update of updates) {
    const existing = existsSync(update.targetPath) ? readFileSync(update.targetPath, "utf8") : "";
    const line = `- ${update.summary} · run_id: ${update.runId}${update.backlinks.length ? ` · ${update.backlinks.join(" ")}` : ""}`;
    const body = mergeRunLines(existing, MARKERS.entity, [{ runId: update.runId, line }]);
    atomicWrite(update.targetPath, replaceMarker(existing, MARKERS.entity, body));
  }
}

function main() {
  const files = collectFiles();
  const localDigests = files
    .map((file) => localDigestMetadata(file.filename, file.content))
    .filter(Boolean);
  const runIds = new Set(localDigests.map((digest) => digest.runId));
  const updates = args.includes("--digest-only") ? [] : loadEntityUpdates(runIds);
  if (files.length === 0 && updates.length === 0) {
    console.log("No files or entity updates to deploy.");
    return;
  }

  const { valid, skipped } = writeEmailDigests(files);
  const digests = valid.length > 0 ? valid : localDigests;
  writeMoc(digests);
  writeDailyNotes(digests);
  writeEntityUpdates(updates);

  if (DRY_RUN) {
    console.log(`\n[dry-run] ${files.length} files and ${updates.length} entity update(s) would be deployed.`);
  } else {
    console.log(`\nDeployed: ${files.length - skipped} files to ${EMAIL_DIR}`);
    if (skipped) console.log(`Skipped: ${skipped} (bad filename)`);
    if (digests.length > 0) console.log(`Updated: email MOC${DAILY_NOTES_DIR ? " + Daily Note" : ""}`);
    if (updates.length > 0) console.log(`Updated: ${updates.length} entity marker(s)`);
  }
}

try {
  main();
} catch (error) {
  console.error(`[obsidian-writer] ${error.message || String(error)}`);
  process.exitCode = 1;
}
