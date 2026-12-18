---
title: 升级能力与辅助迁移契约
date: 2026-11-21
status: implemented
---

# 升级能力与辅助迁移契约

升级路线由目标运行时对真实 SQLite 数据库的能力探测决定，版本号距离不单独构成拒绝或桥接条件。目标能直接读取并演进当前结构时单步升级；不能转换但数据可读时保留旧版运行并生成 Agent 辅助迁移交接；数据库更新、损坏或不可读时在写入前阻止。

## 1. 目标与范围

正式安装包必须支持单包升级。目标安装器先执行只读能力探测：

| 实测结果 | 路线 |
|---|---|
| 目标运行时可读取并演进当前 V2 前缀 | `direct`：停写快照、候选迁移、运行时切换和服务验收 |
| 数据库可读，但为 V1 或目标运行时无法直接转换的结构 | `assisted_migration`：保留旧运行时和旧库，安装独立目标运行时，生成快照与 Agent 交接 |
| SQLite 损坏、源 schema 高于目标或无法读取 | `blocked`：写入前拒绝，旧安装保持可用 |

补丁和稳定版本仍按数字比较。降级、同版本不同制品和未来 schema 继续拒绝。版本范围只作为发行矩阵与最低产品版本的表达，不再是“必须逐段安装桥接版”的运行规则。

同版本、同正式制品允许修复安装，数据库无待办则不重复迁移；同版本、不同正式制品拒绝覆盖；较新版本或较新 schema 禁止降级。全新安装直接创建目标 schema；数据库路径存在但无法识别的库不得当作空库初始化。

“单包升级”指用户只解压和运行目标包。直接路线在目标包内完成迁移；辅助路线不替换旧安装，而是由安装器生成一次性快照、目标运行时和迁移指南，之后由确定性 `zy-mail migration` 工具完成准备、演练和切换。禁止要求用户补装中间程序。

应用为单用户、loopback 本地程序，支持 macOS/Linux/Windows。不得为本方案引入服务端协调、用户账号、租户隔离或新数据库基础表。10k 专项已经验收通过，复用已有证据，不作为常规发布前置；不做 100k。

## 2. 当前证据与差距

基线：`32efcd7`（2026-10-05），产品版本 `1.18.1`，本轮只读查看源码；不是全来源升级通过的证明。

| 文件 | 现状 | 必须改成 |
|---|---|---|
| `src/db/migrations/supported-upgrade-sources.json` | documentary，最低版本 1.6.0；不是路由契约 | 生成的执行策略，来源窗口随目标 minor 推导 |
| `src/install/migration.js` | 候选运行时调用 `scripts/pipeline/migrate.js --repair` | 候选运行时调用统一 upgrade 入口，各阶段返回安装器 |
| `src/db/migrations/runner.js` | 持久化 V1 写迁移报 MIGRATION_REQUIRED；V2 仅检查基线 | 业务入口继续拒绝 V1；专用副本归一化 + V2 增量链 |
| `src/migration-v2/plan.js` | 来源必须满足审计基线全部表和迁移 ID | 先验证已知来源结构，副本补齐后再调用原严格审计 |
| `src/db/schema-v2.js` | `user_version >= 2` 都识别为 V2 | epoch 精确识别；未知更高 epoch 拒绝 |
| `src/release/build-info.js` | schema 身份来自旧 031 链 | 明确目标 epoch、目标迁移水位与升级策略/转换器摘要 |

原有知识 V2 实施包仍负责转换语义，本方案复用其转换、对账和退役索引规则。已迁移用户从活动 V2 库前向升级，不重导旧备份。

## 3. 单一契约与来源识别

版本范围由 `package.json.version` 生成；来源目录独立维护、提交审查，不能由策略筛选结果反过来生成“应测试分母”。

建议职责：

- `src/upgrade/policy.js`：稳定版本解析、升级方向、目标策略与构建身份。
- `src/upgrade/capability.js`：读取实际数据库完整性、schema 方向和已审阅迁移前缀，输出 `direct`、`assisted_migration` 或 `blocked`。
- `src/upgrade/source-catalog.json`：正式可安装历史来源、固定源码 revision、源结构 profile、已知 checksum 变体；真实用户已取得的稳定本地发行也纳入，不能只取 `last-formal-release.json`。
- `src/upgrade/source.js`：只读识别 runtime、数据库、marker 和恢复日志。
- `src/upgrade/legacy.js`：仅在受管副本上运行冻结 V1 链，输出标准转换基线。
- `src/upgrade/service.js`：准备与验收目标副本、选择路线。
- `src/upgrade/journal.js`：跨数据库/运行时指针切换的恢复日志。
- `src/install/upgrade.js`：停服、维护锁、切换、复核与开放写入。
- `scripts/pipeline/upgrade.js`：候选运行时的内部入口；不新增普通用户命令。

数据库身份包括 epoch、按执行顺序的 migration ID/checksum、实际表/索引/触发器结构。runtime 身份包括 version、package_sha256，后续新增 build_id/source_revision。仅依靠 CLI 版本或 `user_version` 不足以选择路线。

升级方向判定与数据库路线选择分开：换成目标 CLI 或 wrapper 不代表数据库已经迁移。同版本同包也只有数据库已达目标结构时才能选择无需迁移的 reinstall；已知旧库仍走相应转换、增量或辅助迁移路线。runtime 与迁移登记的版本不同不自动构成冲突，须按来源 profile 区分正常历史记录与不相容证据。

旧安装缺少 runtime 身份时，从完整历史 migration 的 `app_version` 和已知源结构交叉定位；必须排除 `migration`、`unknown` 及候选目标写入的版本等工具占位值。多组证据相冲突返回 `UPGRADE_SOURCE_CONFLICT`；证据不能确定版本返回 `UPGRADE_SOURCE_IDENTITY_REQUIRED`，不把推测伪装成已支持来源。

人工维护者补证只能提交经过审查的结构/历史 checksum profile；不提供 `--force` 或任意 `--source-version` 绕过。

应用版本处于范围内但结构未知，仍拒绝修改。已登记的邮件 FTS、废弃知识 FTS、可选通讯录表按现有分类处理；来源 fingerprint 的核心结构与这些合法可选项分别校验。

## 4. 路线和输出

| route | 输入 | 行为 |
|---|---|---|
| fresh | DB 不存在，或经审计确认完全无应用表 | 建目标结构；不跑旧链 |
| legacy-to-v2 | 目标运行时可直接处理的 epoch 1 | 完整备份 → 副本旧链补齐 → 原知识 V2 转换 → 目标增量链 |
| v2-forward | 目标运行时可读取并演进的 V2 前缀 | 活动库快照 → V2 有序增量迁移；无待办则校验、复用 |
| archive-and-install | V1 或目标不能直接转换的可读结构 | 停写快照 → 恢复旧服务 → 发布独立目标运行时不切 `current` → 生成 handoff 与迁移指南 |
| migration apply | Agent 已完成隔离准备和演练 | 停旧服务 → 复核源指纹 → 切换数据库与运行时 → 只读健康检查 → 开放写入 → 服务健康检查 |
| reinstall | 同版本、同包身份、结构相容 | 修复 runtime/Skill/服务；不重导知识 |
| resume | 可信未完成日志 | 按构建、原库、备份和阶段校验恢复，不能猜测下一步 |

`runMigrationsUnlocked()` 已存在且接受 definitions，可作为副本归一化底层；不得重新开放普通 V1 业务入口。冻结 V1 definitions 的 checksum、顺序和正常化目标；V2 新 migration 使用独立有序定义，不把 031 往后接到 V1 执行器。

同 epoch 的 migration 继续登记在已有 `schema_migrations`。基线 epoch 标记不动，新 ID 只追加，禁止改写历史 `up()` 和 checksum。全新库和任一支持来源迁移到同一目标结构。

副本中的文件解析严格使用备份 manifest 映射；绝对旧路径只能映射到已备份的同一文件，不回落读取活动路径或其他个人目录。来源保真降级继续写可读 warnings 和迁移记账。

转换器加载的审计 schema 必须在运行时目录，例如 `src/upgrade/legacy-baseline.json`；不能依赖用户包不一定携带的 `docs/plans/` 文件。

## 5. 安装事务与恢复

安装器先检查来源身份和恢复日志，再创建候选 runtime；尤其禁止同版本不同包在身份检查前替换活动版本目录。

```text
inspected → quiesced → backed_up → prepared → verified
→ db_switched → runtime_switched → accepted → write_intent → completed
```

每一步有 `intent`/完成记录；日志必须含 job_id、from/to 身份、policy_hash、数据库与资源备份摘要、原 marker、current/previous 指针、候选库路径/摘要、验收摘要。复用现有原子 JSON 写入与目录同步，不另起存储引擎。

先停服，再持维护锁并校验停服结果，写入持久 marker 关闭业务写入，重新核对源库与预检结果，再做 WAL 一致性备份。已有 writer 尚未退出或维护锁获取失败时不继续。备份不能覆盖既有路径。

复用 `backupDatabase()`、知识备份资源 manifest、`activateMigration()`、`activateVersion()`、`acceptActivation()`、`enableWrites()` 的能力；通用 V2→V2 切换不能复用“仅允许恢复 V1”的回退判定。`activateVersion()` 的局部回退结果必须报告外层协调器，由外层保证 DB/marker/runtime 同步恢复。

候选库校验通过后关闭连接、按既有 sidecar 处理切换 DB，再切 runtime；只读启动服务并验收。维护锁需在持久 marker 已关闭写入后有序释放以允许只读启动；不能释放 marker 或假定所有进程随锁退出。仅应用到迁移本身的内部连接可受控写入。

数据库与指针不是同一个原子事务：崩溃后先查 intent 和实际文件身份，在禁止业务写入条件下决定完成或恢复。正式升级授权包括该已验证安装任务的内部 activate/accept/enable-writes；现有维护 CLI 的人工确认机制保持原样，不能伪造聊天确认或外部凭据。

`write_intent` 之前：失败可自动配套恢复原数据库、runtime、Skill、marker 和服务。

`write_intent` 及之后：不自动回滚旧数据库。写入开关和日志之间无法原子提交，恢复时即便阶段看似未完成，也必须按可能已有业务写入处理，保持活动数据并进入 `recovery_required`。新运行时能安全启动则启动；否则关闭写入并交付诊断。不能恢复旧投递状态后自动重发。

`completed` 且日志、目标 runtime、活动数据库身份与完成回执均有效的任务无需恢复，不应在下一次安装中被误报为中断。开放写入后数据库内容允许正常变化，不能要求活动文件哈希永久等于候选快照哈希；以任务绑定的数据库身份、schema 和完成证据核验。若这些证据矛盾或日志损坏，关闭不安全写入并保留活动数据，不因无法读取 `write_intent` 而推定可恢复旧库。

迁移验证失败要记录 report 与 entry_id，不能只返回 `MIGRATION_REQUIRED` 或打印 `{}`。回执不包含邮箱内容、凭据或资源正文。

## 6. 验收与成本边界

每个已发布来源版本：使用其固定源码生成小型合成库，执行实际目标 npm 包/安装器迁移与业务读验收。源码来源或制品证据缺失是 `SOURCE_FIXTURE_MISSING`，不能跳过计为通过；只为不存在正式发行证据的版本排除时必须记录理由。

同一来源版本分未迁移/已迁移两种合法形态；V2 变体由固定历史转换器生成，不能用待测转换器伪造通过基线。共享 schema profile 只复用 fixture 构造代码，不省略逐版本安装测试。

性能：复用 [知识 V2 性能专项](../reports/2026-10-03-knowledge-v2/performance.md) 与 [实施报告](../reports/2026-10-03-knowledge-v2/implementation-report.md) 中已通过的 10k 验收。常规发布只执行小型功能、升级与恢复回归，不新增两条 10k 迁移路线，也不要求每次重新生成容量报告。只有性能相关实现变化、既有证据不再适用或用户明确要求时，才评估并执行受影响部分的定向复测；版本号变化本身不触发复测。历史证据不外推为新迁移算法的容量实测。

本节落实 2026-10-05 用户修订，优先于旧专项文档中的“10k 是每次发布门禁”表述；保留历史报告与实测数据，不改写旧验收记录。不做100k，不做全部版本×全部OS×全部Node的乘积。

故障：每次有业务风险的文件/指针/marker写操作前后注入故障；至少覆盖 WAL 活跃、磁盘不足、锁冲突、未知 checksum、未知 epoch、损坏日志、同版本不同包、切换后服务失败、开放写入后中断。

平台：现有三平台 Node24 主门禁和 Node22.16.0 兼容检查复用。全来源矩阵集中一个原生平台，另外两平台执行最早 V1、最近 V2、同版重装与切换失败的小型原生冒烟。没有原生结果不能把容器模拟写成全部平台通过。

业务：完整性/外键、核心保留表逐字段摘要、资源哈希、知识来源/修订关系、知识全部文档页契约、搜索当前版本、草稿/批准/unknown投递记录、待办和配置。验证只读，不发信、不重放未知投递、不创建外部自动化。

新 `test/*.test.js` 放顶层，现有 Node runner 只自动枚举此层。目前 `npm run verify` 仍经 `test:knowledge-v2` 自动运行默认 10k 的 T28；实施时须拆出其中性能专项，保留小型功能回归。常规门禁不调用性能专项，不以缺少本次 10k 报告阻断无相关变化的发布。

## 7. 发布与后续版本

正式制品不可覆盖或重打既有正式 tag。建议下一补丁采用 `1.18.2`，实际执行发布时先核对最新正式/本地版本，若该版本已占用则选择下一个未使用补丁；本轮不改版本号、不重打 tag、不更新正式分发状态。

发布 manifest 保留旧字段便于读取，新增 schema target 与 upgrade 段；新的升级程序以新字段为权威，旧 `schema_max=031` 不再冒充 V2 目标。build_id 必须覆盖目标schema、迁移程序和策略身份，三个用户/源码制品及外部manifest一致。

构建和安装不更新 `last-formal-release.json`；正式交付完成才更新。历史来源目录与该状态文件职责不同，不互相替代。

在发布 `1.N.0` 前冻结 `1.(N-1).x` 的迁移相关数据格式；之后若仍发布上一 minor 的补丁，它必须保持该格式并用所有已发 `1.N.x` 包通过兼容验收。不能让一个旧包预知尚未设计的未来破坏性 schema。若后发补丁无法保持该格式，该变更移到新 minor，禁止以破坏性 backport 破坏既有包的升级承诺。

`1.19.x` 包仅维护 1.18/1.19 所需迁移路线；退役1.17转换代码前，以来源目录证明没有1.18合法安装仍停在需要该转换器的状态。如果确有该状态，保留针对1.18的恢复adapter，而不宣称重新支持1.17直接升级。历史包、来源证据和备份不因窗口滚动删除。

## 8. 完成定义

来源窗口生成与执行一致；每个来源版本、每种合法迁移状态都有实际目标包验收；未迁移1.17.0与已迁移1.17.x同样可一键升级；失败恢复不丢用户数据；更高epoch、旧窗口和降级在修改活动数据前拒绝；每次正式发布均保存来源覆盖与包身份报告。

实施状态以执行方案复选框与后续真实验收报告为准。本文不证明上述机制已经存在或门禁已经通过。
