import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDatabase } from "../../src/db/driver.js";
import { inspectSourceSchema, loadSourceCatalog, upgradeError } from "../../src/upgrade/catalog.js";

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// Mirrors MIGRATION_RUNTIME_ROOTS plus the package metadata a fixture needs
// when the source tarball has no Git metadata to archive from. Doc, test and
// issue trees are deliberately absent, as they are for a historical archive.
const CURRENT_RUNTIME_ROOTS = Object.freeze([
  "bin", "contracts", "package-lock.json", "package.json", "schemas/knowledge-v2",
  "scripts/pipeline", "src", "templates",
]);

export function isolatedUpgradeEnvironment(root) {
  const home = join(root, "host-home");
  const app = join(root, "app");
  const cache = join(root, "npm-cache");
  for (const directory of [home, app, cache]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Allowlist, rather than an inherited environment with a few secrets removed.
  const env = { PATH: process.env.PATH, HOME: home, ZYMAIL_HOME: app,
    npm_config_cache: cache, npm_config_userconfig: join(home, ".npmrc"),
    npm_config_globalconfig: join(home, "global.npmrc"), NODE_ENV: "test" };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    env.USERPROFILE = home;
    env.APPDATA = join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = join(home, "AppData", "Local");
  }
  return env;
}

function checked(command, args, options) {
  const result = spawnSync(command, args, { maxBuffer: 128 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) {
    throw upgradeError("SOURCE_FIXTURE_MISSING", `Frozen source fixture failed: ${command}`,
      { cause: result.error, diagnostic: `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-1600) });
  }
  return result;
}

const TRANSPORT_FAILURE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|network aborted|network timeout/i;

/**
 * Install the frozen runtime's dependencies, retrying a transport failure.
 *
 * Every test file builds its own frozen fixture in its own isolated cache, so a
 * gate that runs the suites in parallel asks the registry for the same tarballs
 * a dozen times at once. When the registry answers one of those with a reset,
 * the failure says nothing about this build; when it rejects twice more, it does
 * and the error is rethrown unchanged. Nothing is retried except transport.
 */
function installFrozenDependencies(runtime, env) {
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund",
    "--registry=https://registry.npmjs.org"];
  const options = { cwd: runtime, env: { ...env, npm_config_allow_remote: "all" },
    encoding: "utf8", timeout: 120_000, shell: process.platform === "win32" };
  for (let attempt = 1; ; attempt += 1) {
    try {
      checked(command, args, options);
      return;
    } catch (error) {
      const diagnostic = `${error?.cause?.message ?? ""}${error?.diagnostic ?? ""}`;
      if (attempt >= 3 || !TRANSPORT_FAILURE.test(diagnostic)) throw error;
      // Jittered, so the files that collided do not collide again.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 4000 + Math.random() * 4000);
    }
  }
}

function archiveRuntime(revision, { repository, env, includeReferenceKit = false }) {
  // Fixtures execute frozen program/migration inputs. Developer reports,
  // test sources and issue records are not part of that runtime contract.
  const names = checked("git", ["ls-tree", "--name-only", "-z", revision],
    { cwd: repository, env }).stdout.toString("utf8").split("\0").filter(Boolean);
  const paths = names.filter(name => !["docs", "test", "issues", "CLAUDE.md"].includes(name));
  // The frozen converter actually reads this audited baseline/reference kit.
  // Retain its exact historical bytes, not a current replacement.
  if (includeReferenceKit) paths.push("docs/plans/2026-10-03-knowledge-v2");
  if (!paths.includes("src") || !paths.includes("package.json")) {
    throw upgradeError("SOURCE_FIXTURE_MISSING", "Frozen runtime inputs are incomplete");
  }
  // Git's checkout conversion applies to archives as well. Historical schema
  // checksums must use the committed bytes regardless of the host's settings.
  return checked("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf",
    "archive", "--format=tar", revision, "--", ...paths],
    { cwd: repository, env }).stdout;
}

/** Whether a frozen source commit is present in this checkout's Git object store. */
export function frozenSourceRevisionAvailable(revision, { repository = REPOSITORY } = {}) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? "")) return false;
  return spawnSync("git", ["cat-file", "-e", `${revision}^{commit}`], {
    cwd: repository, stdio: "ignore",
  }).status === 0;
}

/**
 * Public snapshots carry only the current reviewed tree. Materialize that tree
 * as an in-window source fixture and pin its package version to the catalog
 * release. withUpgradeSource still compares the schema and migration checksums
 * produced by this runtime against the reviewed catalog profile, so a source
 * whose schema drifted fails loudly instead of passing as synthetic history.
 */
function materializeCurrentTree(release, { repository, root, env }) {
  const runtimeDir = join(root, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  const git = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: repository, env, encoding: "utf8",
  });
  if (git.status === 0 && git.stdout.trim() === "true") {
    const archive = archiveRuntime("HEAD", { repository, env });
    checked("tar", ["-xf", "-", "-C", runtimeDir], { env, input: archive });
  } else {
    for (const relative of CURRENT_RUNTIME_ROOTS) {
      const source = join(repository, relative);
      if (!existsSync(source)) continue;
      cpSync(source, join(runtimeDir, relative), { recursive: true });
    }
  }
  const packagePath = join(runtimeDir, "package.json");
  if (!existsSync(packagePath)) {
    throw upgradeError("SOURCE_FIXTURE_MISSING", "Current runtime inputs are incomplete");
  }
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  writeFileSync(packagePath, `${JSON.stringify({ ...pkg, version: release.version }, null, 2)}\n`);
  return runtimeDir;
}

const OFFLINE_PRELOAD = `
import net from "node:net";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import dgram from "node:dgram";
import { syncBuiltinESMExports } from "node:module";
const deny = () => { throw new Error("UPGRADE_FIXTURE_NETWORK_FORBIDDEN"); };
net.connect = net.createConnection = net.Socket.prototype.connect = deny;
http.request = http.get = https.request = https.get = deny;
dns.lookup = dns.resolve = deny;
dgram.Socket.prototype.send = deny;
globalThis.fetch = deny;
syncBuiltinESMExports();
`;

const CREATE_FIXTURE = `
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
const [runtime, version, receipt] = process.argv.slice(2);
const load = (path) => import(pathToFileURL(join(runtime, path)));
const { createDatabase } = await load("src/db/driver.js");
const { runMigrations } = await load("src/db/migrations/runner.js");
const { migrationDefinitions } = await load("src/db/migrations/definitions.js");
const { paths } = await load("src/paths.js");
mkdirSync(dirname(paths.db), { recursive: true });
const db = createDatabase(paths.db);
const NOW = "2026-10-05T00:00:00.000Z";
const hash = (value) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const columns = (table) => db.prepare('PRAGMA table_info("' + table + '")').all();
function insert(table, values) {
  const found = columns(table);
  if (!found.length) return false;
  const names = found.map((row) => row.name).filter((name) => values[name] !== undefined);
  db.prepare('INSERT INTO "' + table + '" (' + names.map((name) => '"' + name + '"').join(",") +
    ') VALUES (' + names.map(() => "?").join(",") + ')').run(...names.map((name) => values[name]));
  return true;
}
try {
  runMigrations(db, { appVersion: version, now: NOW });
  for (let id = 1; id <= 8; id++) insert("emails", { id, message_id: "fixture-" + id,
    api_mid: "fixture-" + id, subject: "合成迁移邮件 " + id, text_body: "迁移验收合成内容 " + id,
    from_addr: "fixture@example.invalid", to_addr: "reader@example.invalid", date: NOW,
    direction: "inbound", thread_id: "fixture-thread-" + id });
  for (let id = 1; id <= 2; id++) {
    const path = join(paths.attParsed, "邮件附件-" + id + ".txt");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "合成附件 " + id);
    insert("attachments", { id, email_id: id, filename: "邮件附件-" + id + ".txt", parsed_path: path,
      mime_type: "text/plain", size: Buffer.byteLength("合成附件 " + id) });
    insert("action_items", { id, email_id: id, description: "合成待办 " + id, status: "pending" });
  }
  const epoch = Number(db.prepare("PRAGMA user_version").get().user_version) === 2 ? 2 : 1;
  db.transaction(() => {
    for (let id = 1; id <= 3; id++) {
      const entryId = "ke_fixture_" + id;
      const revisionId = "kr_fixture_" + id;
      const sensitivity = id === 2 ? "restricted" : "normal";
      const title = "合成迁移知识 " + id;
      const claim = "保留知识修订及来源 " + id;
      const body = id === 3 ? "长正文迁移样本。".repeat(800) : claim;
      const document = { schema_version: 1, blocks: [
        { id: "block_fixture_" + id, kind: "paragraph", text: body, citation_ids: [] },
      ] };
      insert("knowledge_entries", { entry_id: entryId, scope_id: "personal", kind: "rule",
        sensitivity, status: "active", version: 1,
        current_revision_id: epoch === 2 ? revisionId : null, created_at: NOW, updated_at: NOW });
      insert("knowledge_revisions", { revision_id: revisionId, entry_id: entryId, revision_no: 1,
        action: "create", title, claim, context: "", implications_json: "[]", facts_json: "[]",
        body_markdown: body, paragraphs_json: "[]", document_json: JSON.stringify(document),
        citations_json: "[]", state_json: JSON.stringify({status:"active",sensitivity}),
        content_hash: hash({title,claim,document}), revision_hash: hash({entryId,revisionId,document}),
        created_by: "fixture", created_at: NOW });
      if (epoch === 1) db.prepare("UPDATE knowledge_entries SET current_revision_id = ? WHERE entry_id = ?")
        .run(revisionId, entryId);
    }
  })();
  const draftHash = hash("fixture draft");
  insert("mail_drafts", { draft_id: "dr_fixture", version: 1, current_revision_id: null,
    status: "awaiting_confirmation", created_at: NOW, updated_at: NOW });
  insert("mail_draft_revisions", { revision_id: "dv_fixture", draft_id: "dr_fixture", revision_no: 1,
    content_hash: draftHash, to_json: '["recipient@example.invalid"]', cc_json: "[]", bcc_json: "[]",
    subject: "合成待确认草稿", html_body: "<p>合成草稿</p>", mode: "new",
    created_by: "fixture", created_at: NOW });
  db.prepare("UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?").run("dv_fixture", "dr_fixture");
  const approvalTable = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'mail_approval_requests'").get();
  if (approvalTable) {
    insert("mail_approval_requests", { request_id: "ar_fixture", draft_id: "dr_fixture",
      revision_id: "dv_fixture", content_hash: draftHash, policy_fingerprint: hash("fixture policy"),
      requested_actor: "fixture", purpose: approvalTable.sql.includes("'cli_send'") ? "cli_send" : "mcp_send",
      status: "approved", created_at: NOW, expires_at: "2026-10-06T00:00:00.000Z",
      approved_at: NOW, approved_by: "fixture" });
    insert("mail_delivery_attempts", { delivery_id: "dl_fixture", request_id: "req_fixture",
      draft_id: "dr_fixture", revision_id: "dv_fixture", approval_request_id: "ar_fixture",
      content_hash: draftHash, actor: "fixture", stage: "unknown", created_at: NOW, updated_at: NOW });
  }
  const knownChecksumAliases = Object.fromEntries(migrationDefinitions()
    .filter((definition) => definition.legacy_checksums?.length)
    .map((definition) => [definition.id, definition.legacy_checksums]));
  writeFileSync(receipt, JSON.stringify({ dbPath: paths.db, knownChecksumAliases, seed: {
    emails: 8, attachments: 2, tasks: 2, knowledge: 3, draft: 1, approval_chain: Boolean(approvalTable),
  } }));
} finally { db.close(); }
`;

/** Extract a fixed release into an isolated runtime. */
export async function withFrozenRuntime(release, callback, {
  repository = REPOSITORY, allowCurrentTree = false,
} = {}) {
  if (!/^[a-f0-9]{40}$/.test(release?.revision)) {
    throw upgradeError("SOURCE_FIXTURE_MISSING", "A full fixed revision is required");
  }
  const root = mkdtempSync(join(tmpdir(), "zymail-upgrade-source-"));
  const env = isolatedUpgradeEnvironment(root);
  try {
    const frozen = frozenSourceRevisionAvailable(release.revision, { repository });
    let runtimeDir;
    if (frozen) {
      runtimeDir = join(root, "runtime");
      mkdirSync(runtimeDir);
      const archive = archiveRuntime(release.revision, { repository, env });
      checked("tar", ["-xf", "-", "-C", runtimeDir], { env, input: archive });
    } else if (allowCurrentTree) {
      runtimeDir = materializeCurrentTree(release, { repository, root, env });
    } else {
      throw upgradeError("SOURCE_FIXTURE_MISSING",
        `Frozen source revision ${release.revision} is not present in this checkout`);
    }
    const actual = JSON.parse(readFileSync(join(runtimeDir, "package.json"), "utf8")).version;
    if (actual !== release.version) throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Revision and release versions differ");
    return await callback({ root, env, runtimeDir });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function withFrozenSource(release, callback, options) {
  return withFrozenRuntime(release, async ({ root, env, runtimeDir }) => {
    const program = join(root, "fixture.mjs");
    const preload = join(root, "offline.mjs");
    const receipt = join(root, "fixture.json");
    writeFileSync(program, CREATE_FIXTURE);
    writeFileSync(preload, OFFLINE_PRELOAD);
    checked(process.execPath, ["--import", pathToFileURL(preload).href, program, runtimeDir, release.version, receipt], { env, encoding: "utf8" });
    const { dbPath, seed, knownChecksumAliases } = JSON.parse(readFileSync(receipt, "utf8"));
    const db = createDatabase(dbPath, { readonly: true });
    let profile;
    try { profile = inspectSourceSchema(db); } finally { db.close(); }
    return await callback({ home: env.ZYMAIL_HOME, env, dbPath, runtimeDir, jobRoot: join(root, "job"),
      sourceVersion: release.version, sourceRevision: release.revision, profile, seed, knownChecksumAliases });
  }, options);
}

const converters = new Map();
process.once("exit", () => {
  for (const converter of converters.values()) rmSync(converter.root, { recursive: true, force: true });
});

function frozenConverter(revision) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? "")) {
    throw upgradeError("SOURCE_FIXTURE_MISSING", "A reviewed converter revision is required");
  }
  if (converters.has(revision)) return converters.get(revision);
  const root = mkdtempSync(join(tmpdir(), "zymail-frozen-converter-"));
  const env = isolatedUpgradeEnvironment(root);
  const runtime = join(root, "runtime");
  mkdirSync(runtime);
  try {
    const archive = archiveRuntime(revision, { repository: REPOSITORY, env, includeReferenceKit: true });
    checked("tar", ["-xf", "-", "-C", runtime], { env, input: archive });
    const lock = JSON.parse(readFileSync(join(runtime, "package-lock.json"), "utf8"));
    for (const dependency of Object.values(lock.packages ?? {})) {
      if (!dependency.resolved) continue;
      const url = new URL(dependency.resolved);
      if (url.protocol !== "https:" || !["registry.npmjs.org", "registry.npmmirror.com"].includes(url.hostname) ||
          url.username || url.password || !dependency.integrity) {
        throw upgradeError("SOURCE_FIXTURE_MISSING", "Frozen dependency is not a pinned public registry package");
      }
    }
    // Dependency preparation is the only network-enabled phase. No lifecycle
    // scripts, user npmrc, credentials or inherited provider settings.
    installFrozenDependencies(runtime, env);
    const converter = { root, runtime };
    converters.set(revision, converter);
    return converter;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** Build an already-migrated fixture exclusively through the fixed old code. */
export function migrateFrozenSource(context, converterRevision) {
  const converter = frozenConverter(converterRevision);
  mkdirSync(context.jobRoot, { recursive: true });
  const normalized = join(context.jobRoot, "normalized.db");
  copyFileSync(context.dbPath, normalized);
  const program = join(context.jobRoot, "normalize.mjs");
  const preload = join(context.jobRoot, "offline.mjs");
  writeFileSync(preload, OFFLINE_PRELOAD);
  writeFileSync(program, `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const [runtime, dbPath] = process.argv.slice(2);
const { createDatabase } = await import(pathToFileURL(join(runtime, "src/db/driver.js")));
const { runMigrationsUnlocked } = await import(pathToFileURL(join(runtime, "src/db/migrations/runner.js")));
const db = createDatabase(dbPath);
try { runMigrationsUnlocked(db, { appVersion: "migration", now: "2026-10-05T00:00:00.000Z" }); }
finally { db.close(); }
`);
  checked(process.execPath, ["--import", pathToFileURL(preload).href, program, converter.runtime, normalized],
    { env: context.env, encoding: "utf8" });
  const cli = (...args) => {
    const result = checked(process.execPath,
      ["--import", pathToFileURL(preload).href, join(converter.runtime, "scripts/knowledge-v2/migrate.js"), ...args],
      { env: context.env, encoding: "utf8" });
    const receipt = JSON.parse(result.stdout);
    if (!receipt.ok) throw upgradeError("SOURCE_FIXTURE_MISSING", "Historical converter rejected the fixture",
      { phase: receipt.command, diagnostic: JSON.stringify(receipt.blocking_errors ?? receipt.error) });
    return receipt;
  };
  const planned = cli("plan", "--source", normalized, "--work-dir", context.jobRoot, "--data-root", context.home);
  cli("backup", "--plan", planned.plan_path, "--confirm-quiesced", "--backup-root", join(context.jobRoot, "backups"));
  for (const phase of ["export", "transform", "import", "index", "verify", "rehearse"]) {
    cli(phase, "--state", planned.state_path);
  }
  const state = JSON.parse(readFileSync(planned.state_path, "utf8"));
  const staging = state.staging_db;
  if (typeof staging !== "string") {
    throw upgradeError("SOURCE_FIXTURE_MISSING", "Historical converter did not name its staging database");
  }
  const db = createDatabase(staging, { readonly: true });
  let profile;
  try { profile = inspectSourceSchema(db); } finally { db.close(); }
  return { ...context, dbPath: staging, legacyProfile: context.profile, profile, converterRevision };
}

export async function withUpgradeSource({ version, variant = null, catalog = loadSourceCatalog() }, callback) {
  const release = catalog.releases.find((row) => row.version === version);
  const expected = catalog.profiles.find((row) => row.id === release?.profile_id);
  if (!release || !expected || (variant !== null && variant !== (expected.epoch === 1 ? "legacy" : "fresh") &&
      !(variant === "migrated" && expected.epoch === 1 && release.migrated_fixture_revision))) {
    throw upgradeError("SOURCE_FIXTURE_MISSING", "Unknown release or unsupported source variant");
  }
  const current = loadSourceCatalog().releases.some((row) => row.version === release.version &&
    row.revision === release.revision && row.profile_id === release.profile_id);
  return withFrozenSource(release, (context) => {
    if (context.profile.core_schema_hash !== expected.core_schema_hash ||
        JSON.stringify(context.profile.migrations.map(({ id, checksum }) => ({ id, checksum }))) !==
        JSON.stringify(expected.migrations)) {
      throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Frozen source differs from its reviewed profile");
    }
    const actual = variant === "migrated" ? migrateFrozenSource(context, release.migrated_fixture_revision) : context;
    if (variant === "migrated") {
      const migrated = catalog.profiles.find((row) => row.id === release.migrated_profile_id);
      if (!migrated || actual.profile.core_schema_hash !== migrated.core_schema_hash ||
          JSON.stringify(actual.profile.migrations.map(({ id, checksum }) => ({ id, checksum }))) !== JSON.stringify(migrated.migrations)) {
        throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Migrated historical fixture differs from its reviewed profile");
      }
    }
    return callback(actual);
  }, { allowCurrentTree: current && !frozenSourceRevisionAvailable(release.revision) });
}
