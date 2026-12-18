# 离线迁移、切换与回滚 Runbook

> 适用源：Zy-Mail 1.17.12、迁移至 031 的数据库。当前附件不含真实用户数据库；本文件是实现和演练规范。下面的 `scripts/knowledge-v2/migrate.js` 是 T21–T25 要实现的新 CLI，本包没有伪装提供一个已经可用于生产的迁移器。

## 1. 不可越过的边界

新建库、备份后离线重导入，不做双写，不做旧 API 适配，不创建兼容视图。备份、导出与试导入是本地动作；不访问远程邮箱、不发送邮件、不覆盖 Obsidian 文件、不确认草稿。实际生产切换必须有用户对备份位置和切换对象的明确授权。

原库保持完整，转换只对备份读，写到 staging 新库。确认新库、对象文件和跨域关系全部有效后，再在所有进程停止期间替换活动数据库。不是边删旧表边拷数据。

## 2. 迁移状态机

使用磁盘 `migration-state.json` 与不可变 manifest 文件；不增加迁移表。每一步写临时文件、刷盘、同文件系统原子替换；状态包含 input hashes、输出 hashes、工具版本、schema epoch、已完成阶段和失败诊断。

```text
planned
  -> quiesced
  -> backup_verified
  -> exported
  -> transformed
  -> imported
  -> indexed
  -> reconciled
  -> rehearsed
  -> ready_to_activate
  -> activated_readonly
  -> accepted
  -> writes_enabled
```

失败是某一阶段的 failed 状态，不把错误吞掉后自动进入下一阶段。恢复时先验证所有输入哈希、旧库身份、对象清单和 marker 是否符合已完成阶段；不符合则拒绝 resume。进入 activated_readonly 后，不能重新执行 transform/import 覆盖已经切换的数据。

状态文件最少包含：

```json
{
  "schema_version": 1,
  "migration_id": "mig_fixture_20261003",
  "source_archive_sha256": "7899c2b17defbf0e335cc6fede803c4acb625834cf10db4e24228f6f1c1f2c85",
  "source_schema_epoch": 1,
  "target_schema_epoch": 2,
  "phase": "planned",
  "source_db_path": "<resolved-local-path>",
  "backup_manifest_hash": null,
  "target_manifest_hash": null,
  "writes_enabled": false,
  "last_completed_step": null,
  "blocking_errors": []
}
```

`<resolved-local-path>` 是 CLI 在运行时解析的值，不是可直接执行的样例路径。不要把生产邮件内容写入公开日志。

## 3. 新 CLI 的确定接口

T21–T25 实现后按以下接口使用。所有子命令默认拒绝符号链接逃逸、目的路径覆盖、未知 schema 和活跃生产写入。`--source`、`--work-dir` 都必须是明确的本机路径。

```bash
# 只读计划：检查版本、表、对象路径、空间、异常和所需权限。
node scripts/knowledge-v2/migrate.js plan --source "$OLD_DB" --work-dir "$MIGRATION_DIR"

# 在人工确认已停止进程后，捕获一致备份并生成 manifest。
node scripts/knowledge-v2/migrate.js backup --plan "$MIGRATION_DIR/plan.json" --confirm-quiesced

# 只读备份，导出全部旧行和来源 ordinal。
node scripts/knowledge-v2/migrate.js export --state "$MIGRATION_DIR/migration-state.json"

# 确定性转换；未知类型或不明映射导致非零退出。
node scripts/knowledge-v2/migrate.js transform --state "$MIGRATION_DIR/migration-state.json"

# 只写 staging 新库，不对源库运行初始化/修复。
node scripts/knowledge-v2/migrate.js import --state "$MIGRATION_DIR/migration-state.json"
node scripts/knowledge-v2/migrate.js index --state "$MIGRATION_DIR/migration-state.json"
node scripts/knowledge-v2/migrate.js verify --state "$MIGRATION_DIR/migration-state.json"

# 在隔离数据根目录下启动完整应用，禁用一切外部写入。
node scripts/knowledge-v2/migrate.js rehearse --state "$MIGRATION_DIR/migration-state.json"

# activate 必须额外确认 manifest 哈希，先只读启动。
node scripts/knowledge-v2/migrate.js activate --state "$MIGRATION_DIR/migration-state.json" --confirm-manifest "$VERIFIED_MANIFEST_HASH"
node scripts/knowledge-v2/migrate.js accept --state "$MIGRATION_DIR/migration-state.json" --confirm-acceptance "$ACCEPTANCE_HASH"

# accept 不隐含开放写入，避免尚未批准便产生 V2 独有数据。
node scripts/knowledge-v2/migrate.js enable-writes --state "$MIGRATION_DIR/migration-state.json" --confirm-manifest "$VERIFIED_MANIFEST_HASH"
```

任何会修改活动路径的命令都必须先输出对象、源/目标 schema、最近一次备份、数据核对状态和副作用摘要；不接受无范围的 `--force`。request/confirmation hash 与本次迁移输入绑定，旧确认不能在源库变化后复用。

## 4. Phase A：计划与停止写入

### A1：只读发现

通过只读连接读取 sqlite_schema、schema_migrations、user_version、行计数、外键和实例配置。**不调用旧 initSchema**，因为它可能自动修复/改变源库。只有 schema 与已审核源一致才继续；多了未知表、缺少迁移、校验值不匹配，都记录明确差异并阻断自动转换。

统计整库文件、WAL、对象库、附件文件、EML、配置、工作区投影/导出路径。磁盘预算根据实测 DB、对象和目标索引估计计算，至少覆盖一份可恢复备份、一份转换输出、一份目标数据库与临时余量。不能用源 tar.gz 的大小估算生产数据库空间。

### A2：全进程 quiesce

停止 WebUI/MCP server、CLI 写入进程、daily/patrol、附件提取、索引 worker、自动发信/投影 worker、定时任务及可能自动重启它们的调度器。检查有无打开原 DB 的旧进程和未结束的外部副作用。记录停止前的运行状态和恢复命令，切换完成前禁止自动重启。

现有 `src/services/maintenance-lock.js` 是邮件写入的 thread-maintenance lock，**不能假设已覆盖全部知识与资源写入**。V2 实施要增加统一维护门禁；本次从旧版迁移仍须实际停止旧进程。无法证明已静止时，停止迁移而不是继续“尽量备份”。

保留不明投递状态供后续核对，不在 quiesce 阶段重发。对数据库与对象根进行两次清单核对；若持续变化则报告 SOURCE_NOT_QUIESCED。

## 5. Phase B：一致备份与可恢复性验证

使用 SQLite backup API 生成备份，不能在 WAL 活跃时只复制主 `.db` 文件。当前可用 Node 22.16.0 的 `node:sqlite.backup()` 已经在本包环境验证，生产仍须运行能力探针。正式备份完成后重新打开备份、做 integrity_check/foreign_key_check，并核对 schema 和行计数。

这里优先 backup API 而不是先 VACUUM：旧 `knowledge_revision_sources` 读取顺序依赖 rowid，VACUUM 可能改变没有 INTEGER PRIMARY KEY 的表的 rowid。无论采用何种备份工具，来源 ordinal 都要作为显式数据导出，禁止事后凭查询计划重建顺序。

对象、附件、EML、受管导出文件和必要配置一并备份，记录 `relative_path、byte_size、sha256、media_type、required_by`。目录权限最小化，备份内不生成可执行脚本。不把密钥原样写进普通 manifest；按原安全配置保存其恢复方式和受保护副本。

验证不是“备份文件存在”：在隔离根目录启动原版只读读取流程，检查至少邮件、附件、知识历史、context 引用、草稿附件、投递回执。恢复演练禁止实际发送、远程抓取和写外部笔记。验证失败不能开始转换。

## 6. Phase C：导出与确定性转换

### C1：原始导出

每张旧表写独立 NDJSON，流式处理，不把全库放入内存。保留所有数据库存储值，BLOB 以明确编码保存。对于依赖隐式 rowid 的表，额外导出 `_source_rowid`；knowledge_revision_sources 每版记录 `_source_ordinal`。输出按稳定主键或确定顺序排序。

manifest 记录每个表的行数、文件哈希、列信息与源 schema SQL。`sqlite_sequence` 的高水位单独保存；新库恢复核心自增 ID 时使用 max(旧 sequence, 已导入最大 ID)，避免重用已经发放过的编号。旧 schema_migrations 原样归档，但不导入为 V2 活跃迁移记录。

### C2：身份和来源

先生成 source/version/resource 映射文件，再转换引用。旧 resource_id、entry_id、revision_id 尽量原样保留；新 source version 用明确、确定性的迁移 ID。由旧 source head 找不到有效版本时，生成可解释的缺失/无法核实记录，不伪造 captured。

只有当前本地内容与旧 fingerprint 在相同 canonicalization_version 下匹配，才允许标为 reference_verified；在迁移当天补捕获的快照，其 captured_at 是迁移当天，不能伪造为多年前。指纹不匹配时保留旧引文和旧指纹，标 unverifiable，并保留当前版本为不同 source version（仅在明确需要且本地可读时）。

### C3：修订和候选

逐版转换 body、paragraphs、source refs、context、facts、implications、作者时间与类型，按 02 文档的规则保留信息。对源数据超限、非法 JSON、未知 kind、悬挂 FK、混乱 ordinal 分别出报告；不要捕获异常后随便跳过。

未处理候选转 draft；已接受候选必须追溯其产生的成果，避免重复创建；已拒绝/过期候选归审计档案。旧 candidates 没有可直接假设存在的 accepted_revision_id 字段，关联须结合 target_entry_id、proposal/evaluation 与事件。找不到唯一关系就阻断并提出确切记录，不能“就近猜一个”。

### C4：运行状态

已完成同步写入 → succeeded receipt；已知未执行且可安全恢复的本地任务 → pending；确定失败 → failed；外部副作用结果不明 → needs_action / unknown；旧索引任务 → 明确 superseded 处置并归档，不恢复为另一个索引 worker。

workspace_meta、job kind、projection kind、capability 的值先全量列举，建立受测白名单转换。新遇到的类型是需实现的 mapper，不可塞进 generic payload 后宣布兼容成功。

## 7. Phase D：导入 51 表新库

使用两个参考 SQL 生成正式 baseline，写入正确构建哈希和版本。导入时启用 FK；有循环的 entry/current revision 使用延迟外键事务。优先导资源、来源版本、条目/修订，再导 context/attachments/draft 等依赖；旧核心表间 FK 必须按依赖顺序或受控延迟事务导入。

生产导入器不能长期把 foreign_keys=OFF 当成默认策略。若经过评审采用分批装载阶段临时关闭 FK，必须限定为全新 staging 文件、禁止服务连接，并在开放之前完整检查每一条关系；本方案默认实现 FK 始终开启的路径。

为旧数据已经存在的 FK 损坏提供错误清单，不自动删除“孤儿”凑通过。知识与来源批次应按 entry 聚合提交；同一 entry 的 current revision 与完整修订链不能拆成一个已提交的悬挂半成品。单条超大历史链使用流式读/分阶段设计，但最终一致性必须在 staging 对外可见前完成。

修改 `attachments.source_id` 为 `source_version_id` 并填入映射值，其余核心列逐值保持。context_knowledge 和 mail_draft_revision_attachments 的 ID 不变。除 schema_migrations 和明确的附件映射外，44 核心表的逻辑行集应与源一致。

## 8. Phase E：索引与对账

按当前 active 修订构建 knowledge_terms。历史修订不参加默认索引。每条写入 index_version；索引失败不将该条标为 current，staging 不能因此通过最终验收。对 restricted、sensitive、merged、archived、valid_until 和引用缺失样例做真实权限测试。

每个源行的对账格式：

```json
{
  "source_table": "knowledge_revisions",
  "source_pk": {"revision_id": "kr_example_001"},
  "source_row_hash": "sha256:<actual-digest>",
  "disposition": "imported",
  "targets": [{"table": "knowledge_revisions", "id": "kr_example_001"}],
  "raw_archive_hash": "sha256:<actual-digest>",
  "semantic_checks": ["body_preserved", "citations_resolved", "author_time_preserved"]
}
```

disposition 只能是 imported、archived、rebuilt、explicitly_retired；异常记录不能用任意一个成功 disposition 掩盖。需要人类决定的异常放 blocking_errors，不算完成。逻辑比较使用逐字段规范化哈希；原样归档比较字节哈希；索引比较重建后的查询语义，不能要求索引行数等于旧版。

最终至少核对：源行被计数 100%、无重复处置、历史版本数、当前头、来源 ordinal、引文映射、资源字节哈希、四组跨域 FK、44 核心表允许差异外的哈希、未完成任务分类、老幂等 tombstone、表数与运行后无复活。

## 9. Phase F：演练与切换

### F1：隔离演练

使用完整新应用和 staging 副本执行所有用户旅程。模拟通知、发信和外部文件写入必须注入禁止副作用的 transport，不使用真实邮箱。普通数据读取要走真实数据库和服务，不能整个迁移演练都靠 mocks。

跑断点恢复：在每一阶段完成前后、对象落盘后/数据库提交前、提交后/回执前、激活前后注入崩溃。重复执行不会产生重复修订、重复引用或重复外部动作。实际用户数据演练保持只读；可写恢复用它的受保护副本。

### F2：激活

保持活动 DB 的规范路径不变，避免旧程序忽略新的配置指针后创建另一套数据库。目标对象先复制到相同受管对象根下的独立、内容寻址路径，并验证哈希；这些文件在切换前不会被旧业务引用。

确认所有旧连接关闭，原库 checkpoint/关闭后处理其 WAL/SHM；不得把新主库与旧 WAL 配成一组。以同一文件系统的原子替换操作将已验证的新 DB 放到活动路径。旧库有已验证备份，无需靠“先把旧文件移走造成路径空窗”保存唯一副本。

激活 marker 与 journal 在替换前写入。任何启动入口发现未完成 marker 都拒绝业务写入，要求 resume/verify。每个声称支持的操作系统都要演练文件替换和崩溃恢复；不支持原子替换或仍有打开句柄时留在维护模式，不能退化成直接 copy 覆盖活动文件。

只读启动 V2，检查 epoch、schema hash、对象根、查询和共享功能；旧 binary 再试启动必须拒绝新 schema，而不是建旧表。验收确认后才开放写入和调度器，明确恢复顺序：本地只读 → 普通知识写 → 本地后台 → 人工核对过的外部操作。

## 10. 回滚边界

**开放 V2 写入之前：** 可在停止新进程后，原子恢复已经演练过的 V1 DB 与对应配置/文件快照，记录回滚事件。先验证当前新库确实没有开放写入后的业务事件，不能仅信 state.json 中一个布尔值。

**开放 V2 写入之后：** 禁止盲目用旧备份覆盖。先停止写入、保存 V2 完整快照和自切换后的增量记录，再决定前向修复或带明确数据保全的人工恢复。用户已允许不向后兼容，本方案不偷偷承诺 V2→V1 无损逆转换。没有逆转换工具时，保留新数据并阻断回滚比静默丢数据正确。

资源对象采用新增方式，回滚不能顺手删除新版本期间生成的对象。GC 在完整验证和留存期之后另行授权，不在成功切换当天“清理所有旧文件”。

## 11. 失败必须如何报告

报告至少给出 phase、稳定 error code、受影响主键数量、首批不含敏感原文的诊断、是否修改活动库、最后可信备份、允许的下一动作。禁止仅报“迁移失败，请重试”。以下错误均非盲目重试：SOURCE_SCHEMA_UNSUPPORTED、SOURCE_NOT_QUIESCED、ORDINAL_AMBIGUOUS、SOURCE_FINGERPRINT_MISMATCH、UNMAPPED_JOB_KIND、CORE_HASH_MISMATCH、UNKNOWN_EXTERNAL_EFFECT、ACTIVATION_STATE_CONFLICT。

正式完成凭证为 `migration-report.json + reconciliation.jsonl + acceptance.json + manifest hashes`。没有真实数据库的迁移报告，本轮只说明方案与合成验证完成，不能说用户数据已经迁移完成。
