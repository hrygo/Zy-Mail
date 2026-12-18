# 可读旧版的归档安装与 Agent 迁移

目标运行时读取真实数据库后返回 `assisted_migration` 时，受管在线启动器走归档安装。版本号距离本身不触发该路线；已识别旧版仍需保留来源矩阵证据。来源识别失败时按安装回执查证。隔离实测按当次任务指定的范围执行，可以只验交接生成，也可以接续实际迁移。[升级路径](../../../../docs/UPGRADE.md#四agent-辅助迁移)

## 归档安装

1. 确认旧版运行时、目标 `development/dev` 的签名索引和数据库能力探测结果，从实际分发端读回对应平台启动器并核对 SHA-256。设备策略由隔离验收环境提供，复测历史受限源时沿用该场景的预置凭据。隔离验收使用已识别的旧运行时、合成邮件和关联附件，验证 WAL 保全时包含已提交且尚未 checkpoint 的记录。
2. 用运行 Zy-Mail 的账户执行 `sh "$launcher_dir/Zy-Mail-install.sh" --json`，Windows 执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$LauncherDirectory\Zy-Mail-install.ps1" -Json`。按 `phase` 和 `next_actions` 完成业务交接后沿原作业续跑。收到 `recovery_required` 时保留原作业和回执，沿安装恢复契约处理。[安装恢复](../../../../docs/INSTALL.md#交互接力与恢复)
3. 确认回执为 `phase=migration_handoff`、`installation.status=staged`、`migration_handoff.status=pending`。旧 `current` 指针、旧数据库和旧服务必须仍为活动状态；目标运行时只存在于独立版本目录。
4. 核对停机快照由 SQLite backup API 生成，manifest 完整性与外键检查通过，数据库和资源 SHA-256 可回读。确认 WAL 中的已提交记录在快照中，且旧活动库未被替换。记录实际 `install_method`，公网 npm 验收要求 `install_method=npm`。
5. 验证实际旧 CLI、原生服务和工作台仍可用。保留 `handoff_path`、`backup_path`、`backup_manifest_path`、目标 CLI、归档目录和安装回执。

## 可复制的迁移提示词

优先复制安装回执的 `migration_handoff.prompt`。也可以在把交接路径一并交给 Agent 时使用下面的模板。

```text
请处理 Zy-Mail 旧版到目标版本的辅助迁移。读取 migration_handoff.handoff_path 指向的 handoff.json，严格按同目录 MIGRATION_GUIDE.md 执行。先核验只读快照和 SHA-256，再运行目标版本的 zy-mail migration inspect 和 prepare。逐项检查对账、演练、quarantine 与阻断项，不丢弃无法映射的数据。旧版在交接后若有新写入，先 refresh 再重新 prepare。只有 prepare 返回 acceptance_hash 且活动源核对一致时，才能把精确摘要交给 apply。失败时保留快照、quarantine、旧数据库和服务证据，并报告当前活动版本与数据位置。
```

## Agent 实际迁移

1. 使用交接中的 `target_cli` 运行 `migration inspect --handoff <handoff.json>`。确认快照完整性、外键、邮件/附件/知识计数和数据版本方向。
2. 运行 `migration prepare --handoff <handoff.json>`。工具在快照的隔离副本完成 backup、export、transform、import、index、verify 和 rehearse；活动旧库不得变化。
3. 阅读准备回执中的 acceptance hash、对账统计、quarantine、演练结果和阻断项。无法映射的数据保留在快照或 quarantine，不能为了“迁移成功”而丢弃。
4. 旧版在交接后仍有写入时，运行 `migration refresh --handoff <原有 handoff>`，再对返回的新 handoff 重新执行 inspect 和 prepare。
5. 运行 `migration apply --handoff <handoff.json> --state <state.json> --confirm <acceptance_hash>`。工具会再次停写、复核活动源指纹，执行只读激活和目标运行时健康检查，再开放写入并验证目标服务。
6. 交付前核对 `migration status`、目标服务健康和工作台版本。确认旧快照、迁移前备份与 quarantine 仍保留，原归档文件清单及 SHA-256 未变化。把脱敏验收结果写入 `docs/reports/` 并登记索引。

## 失败边界

- `MIGRATION_SOURCE_CHANGED`：不覆盖活动旧库；先恢复旧服务，再 `refresh` 并重新准备。
- 开放写入前的数据库、运行时或只读健康检查失败：工具恢复旧数据库、旧运行时和旧服务。
- 开放写入后的目标服务失败：保留迁移后的数据与目标运行时，不自动覆盖可能已有新写入的数据库；检查服务并按 `migration status` 报告。
- 快照哈希、SQLite 完整性、外键、schema 方向或 acceptance hash 任一不符时停止，不得使用低层脚本绕过。
