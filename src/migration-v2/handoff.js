import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { hashSourceValue } from "../upgrade/hash.js";
import { MigrationError } from "./errors.js";
import { hashFile } from "./backup.js";
import { atomicWriteJson } from "./journal.js";

export const MIGRATION_GUIDE_FILE = "MIGRATION_GUIDE.md";
export const MIGRATION_HANDOFF_FILE = "handoff.json";
const SHA256 = /^sha256:[a-f0-9]{64}$/u;

function timestamp() {
  return new Date().toISOString().replace(/[.:]/g, "-");
}

function atomicText(path, value) {
  const temporary = `${path}.${process.pid}.${Date.now()}.partial`;
  try {
    writeFileSync(temporary, value, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
    renameSync(temporary, path);
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* never read as final output */ }
  }
}

function backupRootPaths(backupDir) {
  const object = (kind) => join(backupDir, "objects", kind);
  return {
    workspace_objects: object("workspace_objects"),
    attachments: object("attachments"),
    obsidian_output: object("obsidian_output"),
    workspace_exports: object("workspace_exports"),
    workspace_trash: object("workspace_trash"),
    policy: object("policy"),
  };
}

export function migrationHandoffRoot(paths) {
  return join(paths.data ?? join(paths.zymailHome, "data"), "migration", "handoffs");
}

export function readMigrationHandoff(path) {
  const resolved = resolve(path);
  let value;
  try {
    const file = statSync(resolved);
    if (!file.isFile() || file.size > 128 * 1024) throw new Error("not a bounded regular file");
    value = JSON.parse(readFileSync(resolved, "utf8"));
  } catch (error) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The migration handoff is unreadable", {
      reason: error?.code ?? "parse",
    });
  }
  const { handoff_hash: hash, ...body } = value ?? {};
  if (value?.schema_version !== 1 || !["pending", "completed", "superseded"].includes(value.status) ||
      hash !== hashSourceValue(body) ||
      typeof value.handoff_id !== "string" || typeof value.backup_path !== "string" ||
      typeof value.backup_manifest_path !== "string" || typeof value.guide_path !== "string" ||
      typeof value.source_version !== "string" || typeof value.target_version !== "string" ||
      typeof value.source_runtime !== "string" || typeof value.target_runtime !== "string" ||
      !SHA256.test(value.guide_sha256 ?? "")) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The migration handoff failed integrity validation");
  }
  let guideValid = false;
  try {
    const guide = statSync(value.guide_path);
    guideValid = guide.isFile() && guide.size <= 256 * 1024 &&
      `sha256:${createHash("sha256").update(readFileSync(value.guide_path)).digest("hex")}` === value.guide_sha256;
  } catch { /* reported as an invalid handoff below */ }
  if (!guideValid) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The migration guide changed after handoff publication");
  }
  return Object.freeze(value);
}

export function updateMigrationHandoff(path, status, extra = {}) {
  const current = readMigrationHandoff(path);
  if (!["pending", "completed", "superseded"].includes(status)) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The handoff status is invalid");
  }
  const { handoff_hash: _hash, ...previous } = current;
  const body = { ...previous, ...extra, status, updated_at: new Date().toISOString() };
  const next = { ...body, handoff_hash: hashSourceValue(body) };
  atomicWriteJson(path, next);
  return Object.freeze(next);
}

export async function verifyMigrationHandoffBackup(handoff) {
  let manifest;
  try {
    const file = statSync(handoff.backup_manifest_path);
    if (!file.isFile() || file.size > 16 * 1024 * 1024) throw new Error("manifest is not a bounded regular file");
    manifest = JSON.parse(readFileSync(handoff.backup_manifest_path, "utf8"));
  } catch {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The backup manifest is unreadable");
  }
  const { manifest_hash: manifestHash, ...body } = manifest ?? {};
  if (manifestHash !== hashSourceValue(body) || manifest.verification?.integrity !== "ok" ||
      manifest.verification?.foreign_key_violations !== 0 ||
      typeof manifest.database?.sha256 !== "string") {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The backup manifest failed verification");
  }
  const actual = await hashFile(handoff.backup_path);
  if (actual.sha256 !== manifest.database.sha256 || actual.size !== manifest.database.byte_size) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The migration backup changed after capture");
  }
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (files.length > 100_000) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The migration backup manifest is unexpectedly large");
  }
  const backupDir = resolve(dirname(handoff.backup_manifest_path));
  for (const file of files) {
    const relative = file?.backup_path;
    const absolute = typeof relative === "string" ? resolve(backupDir, relative) : "";
    if (!absolute.startsWith(`${backupDir}${sep}`)) {
      throw new MigrationError("MIGRATION_HANDOFF_INVALID", "A backup object escapes its managed snapshot");
    }
    const copied = await hashFile(absolute);
    if (copied.sha256 !== file.sha256 || copied.size !== file.byte_size) {
      throw new MigrationError("MIGRATION_HANDOFF_INVALID", "A backup object changed after capture");
    }
  }
  return Object.freeze({
    ok: true,
    manifest,
    database_sha256: actual.sha256,
    database_bytes: actual.size,
    object_files: files.length,
  });
}

function guideText(handoff) {
  const q = (value) => `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `# Zy-Mail ${handoff.source_version} → ${handoff.target_version} 数据迁移

旧版本仍是当前活动版本，旧数据库没有被本交接替换。所有迁移工作只使用已校验的只读快照；不要直接修改活动库。

## 资料

- 来源版本：${handoff.source_version}
- 目标版本：${handoff.target_version}
- 数据库快照：\`${handoff.backup_path}\`
- 快照清单：\`${handoff.backup_manifest_path}\`
- 目标运行时：\`${handoff.target_runtime}\`
- 目标 CLI：\`${handoff.target_cli}\`

以下命令必须用目标 CLI 执行。活动 \`zy-mail\` 仍指向旧版本，不能用于本次迁移。

## Agent 执行步骤

1. 先执行 \`inspect\`，核对备份 SHA-256、完整性、邮件/附件/知识计数和数据版本方向。
2. 执行 \`prepare\`。工具在隔离快照上完成计划、备份、导出、转换、导入、索引、对账和演练；任一步失败都停止，不切换运行时。
3. 执行 \`status\`，核对准备回执中的阻断项、quarantine、计数和源指纹。无法映射的数据须保留在快照或 quarantine。
4. 旧版在交接后继续产生数据时，按本次授权执行 \`refresh\` 生成新快照，用新交接重新执行 \`prepare\` 和 \`status\`。
5. 演练通过且活动源仍与快照一致时，向用户展示原版本、目标版本、计数、quarantine 和服务切换影响，停止并等待用户明确确认本次切换。\`acceptance_hash\` 仅绑定准备回执，用户确认单独取得。
6. 用户确认后，使用同一回执的 \`state_path\` 和 \`acceptance_hash\` 执行 \`apply\`。工具会短暂停止旧服务，复核源指纹，启用迁移库，切换运行时并检查服务。
7. 任一步失败后确认旧运行时、旧数据库和旧服务仍在运行。不要删除快照、quarantine 或维护标记。

## 用户可用命令

\`\`\`text
node ${q(handoff.target_cli)} migration inspect --handoff ${q(handoff.handoff_path)}
node ${q(handoff.target_cli)} migration prepare --handoff ${q(handoff.handoff_path)}
node ${q(handoff.target_cli)} migration status --handoff ${q(handoff.handoff_path)}
node ${q(handoff.target_cli)} migration refresh --handoff ${q(handoff.handoff_path)}
node ${q(handoff.target_cli)} migration apply --handoff ${q(handoff.handoff_path)} --state <state.json> --confirm <acceptance_hash>
\`\`\`

## 安全边界

- 不删除或移动旧数据库、附件、对象文件和迁移快照。
- 不绕过 \`acceptance_hash\`、源指纹或健康检查。
- 数据版本比目标新、SQLite 完整性失败、外键失败或备份哈希变化时立即停止。
- 迁移失败后旧版本继续可用；恢复完成前不切换活动指针。
`;
}

/**
 * Publish the durable handoff only after the snapshot has been captured and
 * independently verified. The guide and JSON live together so an Agent can
 * start from one path without discovering product internals.
 */
export async function createMigrationHandoff({
  paths, source, build, versionDir, snapshot, sourceRuntime, jobId,
} = {}) {
  if (!paths?.zymailHome || !source?.version || !build?.target_version || !versionDir ||
      !snapshot?.backup_database || !snapshot?.backup_root || !snapshot?.backup_manifest) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The migration handoff inputs are incomplete");
  }
  const backupDir = snapshot.backup_root;
  const backupManifestPath = join(backupDir, "manifest.json");
  const backupVerification = await verifyMigrationHandoffBackup({
    backup_path: snapshot.backup_database,
    backup_manifest_path: backupManifestPath,
  });
  const recoveryConfig = (snapshot.recovery_assets ?? []).find((asset) => asset.kind === "config");
  const configPath = recoveryConfig?.exists ? join(snapshot.job_root, recoveryConfig.backup_path) : null;
  const handoffId = `mh_${timestamp()}_${createHash("sha256").update(jobId ?? backupDir).digest("hex").slice(0, 8)}_${randomUUID().slice(0, 8)}`;
  const handoffDir = join(migrationHandoffRoot(paths), handoffId);
  mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
  const handoffPath = join(handoffDir, MIGRATION_HANDOFF_FILE);
  const guidePath = join(handoffDir, MIGRATION_GUIDE_FILE);
  const targetCli = join(versionDir, "node_modules", "zymail", "bin", "zy-mail.js");
  const targetRuntime = join(versionDir, "node_modules", "zymail");
  if (!existsSync(targetCli)) {
    throw new MigrationError("MIGRATION_HANDOFF_INVALID", "The staged target runtime has no CLI entry");
  }
  const body = {
    schema_version: 1,
    handoff_id: handoffId,
    status: "pending",
    created_at: new Date().toISOString(),
    source_version: source.version,
    target_version: build.target_version,
    source_runtime: resolve(sourceRuntime),
    target_runtime: resolve(targetRuntime),
    target_version_dir: resolve(versionDir),
    target_cli: resolve(targetCli),
    source_database: snapshot.source_database ?? snapshot.backup_manifest.source?.database_path ?? null,
    backup_path: resolve(snapshot.backup_database),
    backup_manifest_path: resolve(backupManifestPath),
    backup_manifest_sha256: backupVerification.manifest.manifest_hash,
    backup_database_sha256: backupVerification.database_sha256,
    backup_database_bytes: backupVerification.database_bytes,
    backup_object_files: backupVerification.object_files,
    source_fingerprint: snapshot.source_inventory_hash ?? snapshot.manifest_hash,
    backup_root_paths: backupRootPaths(backupDir),
    config_path: configPath ? resolve(configPath) : null,
    snapshot_manifest_path: join(snapshot.job_root, "snapshot.json"),
    guide_path: guidePath,
    handoff_path: handoffPath,
    prompt: `请处理 Zy-Mail ${source.version} → ${build.target_version} 的迁移交接。读取 ${handoffPath} 和指南 ${guidePath}，使用交接的 target_cli 与 handoff_path 执行 migration inspect、prepare、status。核对备份、对账计数、quarantine 和服务切换影响，停止并等待用户明确确认本次切换。确认后使用同一回执的 state_path 和 acceptance_hash 执行 apply。使用目标 CLI ${targetCli}，保留旧版本、备份与 quarantine，并按指南处理失败。`,
  };
  const draft = { ...body };
  const guide = guideText({ ...draft, source_database: body.source_database });
  draft.guide_sha256 = `sha256:${createHash("sha256").update(guide).digest("hex")}`;
  const handoff = { ...draft, handoff_hash: hashSourceValue(draft) };
  atomicText(guidePath, guide);
  atomicWriteJson(handoffPath, handoff);
  return Object.freeze(handoff);
}
