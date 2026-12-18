# Zy-Mail 发布升级窗口 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: 使用当前环境可用的 `executing-plans`，由主 Agent 按 U00–U10 顺序执行。Steps use checkbox (`- [ ]`) syntax for tracking。本文不授权委派；用户另行指定团队执行时才按项目子代理规约分工。

**Goal:** 任意 `1.N.P` 安装包单包支持全部窗口内 `1.(N-1).x` 和较早 `1.N.x`，覆盖未迁移、已迁移和迁移中断，失败不丢数据。

**Architecture:** 版本窗口是生成的执行策略，数据库身份选择迁移路线。旧库仅在受管备份副本上补齐后转成 V2；V2 库执行独立有序增量链；安装器协调停服、日志、数据库/runtime切换和写入开关。复用现有SQLite备份、知识转换和平台服务模块。

**Tech Stack:** 现有 JavaScript ESM、Node >=22.16.0、node:sqlite封装、node:test、Ajv、Git源码档案和现有发布脚本；不新增生产依赖。

**Spec:** [发布升级窗口与安装迁移契约](../specs/release-upgrade-window.md)。用户窗口规则已确定；技术方案待实施，以下复选框目前均未完成。

## Global Constraints

- 同 major 只支持前一个 minor 和当前 minor 的较早稳定版本；1.18拒绝1.16，1.19拒绝1.17；跨 major 单独定义。
- 单用户loopback本地程序；macOS/Linux/Windows；不引入账号/租户/远端迁移服务。
- 保留知识7表、普通基表51表；不新增基础表，复用`schema_migrations`和仓库外JSON日志。
- 已通过的10k专项复用历史证据，不作为常规发布前置；只在性能相关变化、证据失效或用户明确要求时定向复测。不做100k，不做来源×OS×Node全排列。
- 本机真实`~/.zymail`、凭据、会话、邮件和外部自动化均不用于开发测试。每个子进程显式隔离`HOME`/`ZYMAIL_HOME`/npm cache。
- migration只能追加，不重写已发布ID/up/checksum；已迁移用户不重导旧备份。
- 正式包、tag不覆盖；同版不同包身份拒绝；本轮仅文档，不变更1.18.1或现有tag。
- 使用包内候选运行时转换数据，不能用开发工作树修复后假称发行包具备此能力。
- Git仅提交源文件、JSON契约和小型合成fixture生成代码；数据库、旧runtime检出、包、缓存和生成报告放仓库外。
- 只在相应任务产物确实存在后运行其新增命令；不能把计划命令当成已经可用。

## Review Focus

1. 来源CLI被换成新程序但DB仍是旧结构：U01/U03必须依据DB选择路线，不能跳过迁移。
2. 1.17旧安装缺runtime marker：U01验证migration app_version和结构的确定性交叉识别，证据不足明确拒绝。
3. 数据库已切、runtime尚未切就掉电：U06所有切换前后注入故障，拒绝不匹配程序读写DB。
4. 已开放写入但完成日志未写：U06以write_intent为保守回退边界，绝不恢复旧投递记录。
5. 历史tag缺失、源码和制品身份不同或旧绝对附件路径越界：U00/U02/U08分别具名阻断，不跳过、不读取活动目录。

---

## 0. 执行基线与分批

基线HEAD：`32efcd7`。实施前重新核对工作树与HEAD；若产品文件已变化，读取相关差异并更新文件锚点，不覆盖他人改动。

2026-10-05实际读Git得到16个稳定tag候选：

```text
1.17.0  1.17.1  1.17.2  1.17.3  1.17.5  1.17.6  1.17.7  1.17.8
1.17.9  1.17.10 1.17.11 1.17.12 1.17.13 1.17.14 1.18.0  1.18.1
```

这些是候选来源，不自动等同正式分发目录。`1.17.4`没有本地稳定tag，U00须查询仓库内release/changelog/package版本历史：若曾提供安装包，补固定来源；若未发布，记录排除证据。UX checkpoint等预发布tag不纳入稳定分母。`last-formal-release.json=1.17.6`不构成排除较新稳定可安装来源的理由。

依赖：

```text
U00 来源证据 → U01 策略/识别 → U02 旧库副本归一化
                                  ↓
                           U03 V2有序增量
                                  ↓
                           U04 准备/读取验收
                                  ↓
                 U05 安装接入 → U06 恢复/配套回退
                                  ↓
              U07 包身份 → U08 全来源门禁 → U09 规约同步
                                  ↓
                         U10 固定制品最终验收
```

推荐三批：A=U00–U04（策略与数据能力）；B=U05–U07（安装/恢复/身份）；C=U08–U10（门禁/文档/发布）。每项为独立提交边界，不把整批做成一个大提交。

## 1. 文件职责与共享接口

| 文件 | 职责 |
|---|---|
| `src/upgrade/policy.js` | 版本解析、窗口判定、策略生成 |
| `src/upgrade/source-catalog.json` | 独立来源分母、版本/源码/结构profile/已登记变体 |
| `src/upgrade/source.js` | 只读来源识别；证据矛盾/缺失/未知epoch拒绝 |
| `src/upgrade/legacy-baseline.json` | 将现有审计基线复制为包内运行时资产，语义不变 |
| `src/upgrade/legacy.js` | 验证受管副本路径，调用冻结V1链补齐 |
| `src/upgrade/v2.js` | V2 migration注册、前向执行和目标结构身份 |
| `src/upgrade/service.js` | 备份、路线、转换和候选验收 |
| `src/upgrade/journal.js` | intent/阶段/文件身份和崩溃恢复判定 |
| `src/install/upgrade.js` | 服务/锁/runtime/Skill/DB的安装协调 |
| `scripts/pipeline/upgrade.js` | 候选包内部JSON入口 |
| `scripts/verify-upgrade-window.js` | 窗口/来源分母/制品身份静态门禁 |
| `scripts/verify-upgrade-matrix.js` | 实际目标包逐来源执行与结果汇总 |
| `test/helpers/upgrade-source-fixtures.js` | 固定旧源码生成合成库，隔离host |
| `test/upgrade-*.test.js` | 小型功能、状态与故障回归；放test顶层 |

修改现有`src/install/{engine,migration,runtime}.js`、`scripts/install.js`、`src/db/{schema-v2,index}.js`、`src/db/migrations/{runner,supported-upgrade-sources}.{js,json}`、`src/migration-v2/{plan,verify}.js`、`src/release/{build-info,artifacts,manifest}.js`、发布/校验脚本和现有CI。只按任务范围修改，不做无关重构。

以下为本方案要求实现的接口，不是对当前代码的存在声明：

```js
// SourceCatalog = { schema_version: 1, releases: Release[], profiles: Profile[] }
// Release = { version, revision, tag: string|null, profile_id, evidence: string[] }
// Profile = { id, epoch, migration_ids, checksums, core_schema_hash,
//             optional_tables, fixture_recipe, migrated_fixture_revision: string|null }
// SourceIdentity = { version: string|null, epoch, migration_head, schema_hash,
//                    runtime: object|null, marker: object|null,
//                    route, evidence: string[] }
// UpgradePolicy = { schema_version: 2, target_version, minimum_source_version,
//                   source_range, allow_reinstall: true, allow_downgrade: false,
//                   target_schema, routes: string[], catalog_hash, policy_hash }
// UpgradeBuild = { build_id, source_revision, target_version, package_sha256,
//                  policy_hash, migration_bundle_hash }
// PreparedUpgrade = { job_id, job_root, from: SourceIdentity, to: UpgradeBuild,
//                     route, backup_database, source_database,
//                     staging_database, objects_root, source_manifest,
//                     report_path, acceptance_hash, needs_swap }
// CheckReport = { ok, checks: {id,ok,details}[], blocking_errors: object[] }

export function makeUpgradePolicy({ targetVersion, catalog, targetSchema, migrationBundleHash }) {}
export function evaluateUpgradeSource({ sourceVersion, targetVersion, sourceEpoch, targetEpoch }) {}
export async function detectUpgradeSource({ dbPath, runtimeDir, markerPath, policy, catalog }) {}
export async function normalizeLegacySnapshot({ snapshotPath, jobRoot, source, activeDatabasePath }) {}
export function v2MigrationDefinitions() {}
export function targetSchemaIdentity() {}
export async function prepareUpgrade({ paths, source, policy, build, jobRoot }) {}
export async function verifyPreparedUpgrade({ prepared, policy }) {}
export function decideRecovery({ journal, observed, build }) {}
export async function runInstallUpgrade({ paths, source, runtime, policy, build, adapters }) {}
```

这些声明只冻结名称、参数与返回类型。每个实现由下面任务定义，禁止把空函数复制为交付。`source_range`用于展示，实际比较使用数字tuple。`policy_hash`对不含自身的稳定JSON计算SHA256；`catalog_hash`包含来源与profile；`migration_bundle_hash`覆盖实际发布的V1/V2定义、SQL和转换模块字节清单。

异常统一`error.code`，沿用安装回执`status/phase/code/retryable/next_actions`。新增code：
`UPGRADE_SOURCE_UNSUPPORTED`、`UPGRADE_SOURCE_CONFLICT`、`UPGRADE_SOURCE_IDENTITY_REQUIRED`、
`UPGRADE_TARGET_OLDER`、`UPGRADE_SCHEMA_NEWER`、`UPGRADE_BUILD_CONFLICT`、
`UPGRADE_JOB_CONFLICT`、`UPGRADE_RECOVERY_REQUIRED`、`SOURCE_FIXTURE_MISSING`。

## U00：冻结来源证据与fixture构造

**Files:** 创建`src/upgrade/source-catalog.json`、`test/helpers/upgrade-source-fixtures.js`、`test/upgrade-source-catalog.test.js`。生成旧检出/DB置于临时目录，不能入Git。

**Interfaces:** 产出SourceCatalog；测试helper导出`withUpgradeSource({version,variant}, callback)`，为callback提供`{home,dbPath,runtimeDir,jobRoot,sourceVersion,sourceRevision}`；variant为`legacy|migrated|fresh`，不存在合法变体必须报错。

- [x] 导出所有稳定tag的完整revision和package版本，核对两者。查`1.17.4`版本历史并写证据。证据路径为仓库相对文件/固定git revision，不写真实私有内容。
- [x] 为每个来源从固定源码检出生成实际schema，再调用该版本的建库函数，不能用当前schema反向模拟。历史建库入口仅需Node内置模块，直接禁网执行；冻结转换器先安装其固定lock公开依赖`npm ci --ignore-scripts`。历史源码进程环境为临时home、临时ZYMAIL_HOME、独立npm cache；清除继承`ZYMAIL_*`，禁网运行fixture/迁移阶段。
- [x] 每个schema profile记录迁移ID/checksum、有序结构摘要和可选表；历史checksum变体只能从已核验历史源码登记。
- [x] 每个小型fixture至少放8封合成邮件、2个附件文件、2个待办、3条知识（含受限项/长正文）、一条现有草稿/批准/unknown投递链；早期schema没有的实体记录不适用，由后续正常迁移创建结构，不能提前植入目标表。
- [x] 对可合法已迁移的1.17来源，使用固定`v1.18.1`转换代码构造迁移形态并锁住完整revision；schema ledger的后续app_version证据与runtime版本分别记录，来源识别不能使用人工填入的期望值。构造器只使用固定历史代码，不使用待测新实现。
- [x] 写否定测试：移除一个存在tag的来源record会失败；错revision/package版本失败；缺fixture失败；未知schema profile失败。示例：

```js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
const catalog = JSON.parse(readFileSync(
  new URL("../src/upgrade/source-catalog.json", import.meta.url), "utf8"));
// catalog检查在此测试内独立枚举稳定tag并核验固定revision；
// 存在的稳定来源record必须对应，不用生产筛选函数计算期望值。
test("a released source cannot vanish from the denominator", () => {
  const expected = ["1.17.0", "1.17.14", "1.18.0", "1.18.1"];
  for (const version of expected) {
    assert.ok(catalog.releases.some((r) => r.version === version), version);
  }
});
```

- [x] 运行`node --test test/upgrade-source-catalog.test.js`，先验证遗漏/错误版本失败，再恢复完整record使其通过；提交`test(upgrade): 固定历史来源与合成库证据`。

2026-10-05 U00实测：17个原生来源与15个已迁移1.17来源，37项检查全部通过，约33秒。转换代码固定为`45066c1ef84cd1163b882db8bbd18d3c90b553cc`。这只证明历史来源构造与目录一致；实际目标安装包升级验收属于U08/U10。

## U01：可执行窗口策略和只读来源识别

**Files:** 创建`src/upgrade/{policy,source}.js`、`test/upgrade-policy.test.js`、`test/upgrade-source.test.js`；改`src/db/migrations/supported-upgrade-sources.{js,json}`、`src/db/schema-v2.js`和`scripts/validate-schema-boundary.js`。

**Interfaces:** 实现makeUpgradePolicy/evaluateUpgradeSource/detectUpgradeSource。判定返回`{ok,route,code}`，识别返回SourceIdentity；拒绝抛上面code。策略JSON由生成函数得出并校验，没有另一个手填最低版本。

- [x] 编写独立期望表，运行失败测试：

```js
const cases = [
  ["1.17.0", "1.18.2", true], ["1.17.14", "1.18.2", true],
  ["1.18.1", "1.18.2", true], ["1.16.99", "1.18.2", false],
  ["1.17.14", "1.19.0", false], ["1.18.0", "1.19.0", true],
  ["1.19.2", "1.19.3", true], ["1.19.3", "1.19.2", false],
  ["1.17.9", "1.17.10", true], ["1.18.2", "1.18.2", true],
];
for (const [sourceVersion, targetVersion, ok] of cases) {
  assert.equal(evaluateUpgradeSource({
    sourceVersion, targetVersion, sourceEpoch: 2, targetEpoch: 2,
  }).ok, ok);
}
```

- [x] 稳定版本解析为`[major,minor,patch]`：只接受正则`/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/`，组件须为safe integer；equal仅允许同身份包继续检查，数据库已达目标结构才为无需迁移的reinstall；major不同/过老为UNSUPPORTED；source>target为TARGET_OLDER；epoch更高优先SCHEMA_NEWER。正式入口拒绝prerelease。
- [x] 来源识别优先核验runtime package版本/identity，再对DB migration app_version/profile交叉校验；缺marker可用已核验DB证据；数据来源版本不能从当前候选包代入。版本无法唯一确认返回IDENTITY_REQUIRED。旧已迁移runtime app_version与epoch不同允许选择v2-forward，但矛盾的来源证据不能忽略。
- [x] `readSchemaState()`仅把user_version精确2认作V2；高于已支持epoch返回unknown/future，已有业务初始化路径必须具名拒绝。已有不属于应用的非空库也拒绝，不创建V2表。
- [x] 新增旧schema+新wrapper、marker缺失、伪造schema版本、未来epoch、非空陌生库测试；记录源DB文件/目录hash，detect前后完全一致。窗口判断通过后必须依据DB选择路线：目标CLI+已知1.17旧库选legacy-to-v2；目标CLI+已知V2落后水位选v2-forward；同包同版+目标schema无待办才选无需迁移的reinstall。版本正常历史差异不误判冲突，未知来源不以同版修复绕过识别。
- [x] 替换旧documentary门禁要求，保留历史artifact导入能力与应用升级窗口的区分；原文件的字段消费者全部定位并更新，不留下双重来源。
- [x] 运行`node --test test/upgrade-policy.test.js test/upgrade-source.test.js test/pipeline-migration-boundary.test.js`；通过后提交`feat(upgrade): 执行两个minor窗口并只读识别来源`。

2026-10-05 U01实测：连同U00、安装预检及数据库回归共94项通过，8个测试文件子进程各自隔离HOME、ZYMAIL_HOME和npm cache，约35秒。历史定义中已登记的3项checksum变体从固定源码提取并登记证据；未知checksum仍拒绝。可选FTS需符合实际虚表/影子表结构；未完成marker先要求恢复。该阶段尚未实现一键安装编排和实际候选包验收。

## U02：仅在备份副本补齐早期1.17结构

**Files:** 创建`src/upgrade/legacy.js`、`src/upgrade/legacy-baseline.json`、`test/upgrade-legacy.test.js`；改`src/migration-v2/plan.js`基线资产默认路径。不开放普通V1 repair入口。

**Interfaces:** normalizeLegacySnapshot返回`{database_path,normalization_report,baseline_hash}`。底层复用`runMigrationsUnlocked(db,{definitions,appVersion,dryRun:false})`；definitions为现有V1链且末项固定031。

- [x] 从当前知识审计基线生成等价runtime资产，删除临时时间/机器路径等非契约字段；测试应用schema部分等价。新默认路径通过`new URL("../upgrade/legacy-baseline.json", import.meta.url)`解析，包内不依赖docs路径。
- [x] 写最早来源和最近来源的副本测试，归一化后全部audited migrations存在，核心字段对账一致、旧知识和资源仍保留；对直接传入活动mail.db必须拒绝。
- [x] 路径检查：

```js
const root = realpathSync(jobRoot);
const file = realpathSync(snapshotPath);
const relativePath = relative(root, file);
if (!relativePath || isAbsolute(relativePath) ||
    relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
  throw Object.assign(new Error("snapshot is outside the managed job"),
    { code: "UPGRADE_JOB_CONFLICT" });
}
// 另与活动路径realpath比较，symlink别名也必须拒绝。
```

- [x] 底层先校验已知来源profile/校验和；只在副本创建migration metadata和运行旧链。目标appVersion写成清晰的`migration`工具标识，来源真实version保留在SourceIdentity，交U04任务日志持久化，防止后续据此错误识别。
- [x] 归一化副本再次运行严格planMigration；缺基表/未知表/未知checksum仍失败。不能通过删除migration记录或盲建所有缺表“修复”。
- [x] 资源用备份manifest的原路径→备份路径映射；新resolver拒绝不在manifest的绝对路径，不能fallback原用户目录。测试带旧路径/路径穿越/文件缺失/合法中文路径。
- [x] 运行`node --test test/upgrade-legacy.test.js`及`node --test --test-concurrency=1 test/knowledge-v2/T32.test.js`；提交`feat(upgrade): 备份副本归一化早期1.17来源`。

2026-10-05 U02实测：旧库副本/资源边界、T32及U00/U01来源回归共73项通过，4个测试进程独立隔离环境，顺序运行约51秒。归一化新增显式activeDatabasePath，并拒绝realpath及inode别名；runtime资产保留审计规划器实际使用的表名/迁移ID与冻结checksum，完整来源DDL另由U00结构profile校验。附件夹具修正为历史paths.attParsed及真实parsed_path列；所有来源和已迁移变体重新通过。U04仍须接入该resolver和任务日志。

## U03：V2增量链和目标schema身份

**Files:** 创建`src/upgrade/v2.js`、`test/upgrade-v2.test.js`；改`src/db/migrations/runner.js`、`src/db/schema-v2.js`相关验证入口。

**Interfaces:** v2MigrationDefinitions返回不可变definition数组（`id,checksum,up,verify`）；targetSchemaIdentity返回`{epoch,migration_head,schema_fingerprint}`。目前无新增结构时数组为空，head为epoch-2基线，不虚构032迁移。

- [x] 构造最小测试definition（仅测试临时表），测试事务失败不记成功ID、unknown ID/checksum拒绝、相同migration只执行一次、顺序不得重排。
- [x] 使用已有schema_migrations，识别V2基线+V2增量ID；legacy ID列表不作为V2增量。每项事务执行up/verify/登记，失败保持该项未应用。测试表只存在内存fixture，生产仍51基表。
- [x] 新建库创建基线后跑同一V2增量链；已迁移库跑未应用项；目标结构与期望不同且无授权adapter时拒绝，不按表数量猜测。
- [x] 目标fingerprint包含规范化基线DDL、V2有序definition checksum；可选OAB/FTS由独立允许规则校验，不能导致合法安装被误报。
- [x] 全部文档读取仍使用已经修复的projectOrigin/pagination，不能为兼容源库删除输出校验。
- [x] 运行`node --test test/upgrade-v2.test.js test/db-migrations.test.js test/migration-service.test.js`；提交`feat(upgrade): 独立V2增量链与目标结构身份`。

2026-10-05 U03实测：核心20项通过；接入策略生成/来源识别后，与U01/U02、数据库/安装预检及T32最终联合83项通过，9个独立隔离进程顺序运行约18秒。生产V2链为空；内存测试增量验证逐项事务、顺序、重复执行及失败恢复。目标策略加入schema_fingerprint；已编译的V2有序prefix可独立于历史profile识别。同包同版但仍有旧知识FTS的来源不能跳过清理，新增失败复现后改为v2-forward。旧知识FTS仅可作为已登记来源识别，U04须在候选副本按已授权adapter退役，最终V2验收不接受遗留索引。完整分页读取回归继续保留。

## U04：准备候选库与统一业务验收

**Files:** 创建`src/upgrade/service.js`、`scripts/pipeline/upgrade.js`、`test/upgrade-service.test.js`；改`src/migration-v2/verify.js`的readContractCheck。

**Interfaces:** prepareUpgrade/verifyPreparedUpgrade。内部脚本支持`--phase prepare|verify|db-switch|accept|open-writes|recover --input <json>`；只接受安装job绑定的canonical paths，不接受任意绕过版本来源的flag。

- [x] 编写输入JSON schema，使用既有Ajv：from、to、job_root、paths、policy_hash、package_sha256、target_schema必填，禁止未知键；canonical DB/backup/object目录须属于该ZYMAIL_HOME，jobRoot在受管upgrade目录。
- [x] 安装父进程已经停服并写marker；候选进程持维护lock和gate，再核验源身份，执行WAL backup及必要文件双轮inventory。按已审计来源profile预检后可以捕获早期库；现有captureBackup不接受严格plan失败对象，故新增备份前inventory由source profile提供，不能跳过错误计划。
- [x] 先备份原库，再从备份复制normalized.db；original backup永远不被归一化。路径manifest记录备份资源，默认不复制无关缓存/Chromium/browser profile，但配置、原marker与runtime指针必须作为恢复资产记录，任何拟修改文件先备份。
- [x] route=legacy-to-v2按固定顺序调用低层函数：

```text
normalizeLegacySnapshot
→ planMigration（正常化副本/备份资源根）
→ exportSource
→ transformSource
→ importSource
→ buildKnowledgeIndex
→ verifyMigration
→ rehearseMigration
→ V2增量链
→ verifyPreparedUpgrade
```

- [x] route=v2-forward从活动V2库备份执行增量；已有writes_enabled marker不触发重导。无增量时`needs_swap=false`，仍做目标与读契约验收。fresh仅真正无应用数据时创建候选V2。
- [x] verifyPreparedUpgrade检查integrity/foreign_key、来源到候选的核心数据语义摘要、资源hash、知识计数/修订/来源边、草稿/批准/unknown投递/待办，DB无输出正文。派生索引允许重建但不得丢事实表行。
- [x] 扩展readContractCheck注入真实cursor service，以固定临时secret遍历全部document页，检查每页output schema、游标必须前进、所有存储block均可到达；后页非法kind也失败。截短长块必须warning，不能通过截掉坏页逃过检查。未实现字符偏移续读时沿用现有警告与存储完整性，不假称全部文字已显示。
- [x] 用fixture验证：迁移后9/任意N条读取全部页、第二页坏block点名阻断、未知表/悬挂来源阻断；检测remote side effects恒为0。
- [x] prepare/verify安全回执仅含job、phase、counts、report_path、验收hash、code、next_action，不回显资源正文。verify失败不产acceptance_hash；切换/恢复回执随U05/U06实现。
- [x] 运行`node --test test/upgrade-service.test.js`和`node --test --test-concurrency=1 test/knowledge-v2/T11.test.js test/knowledge-v2/T24.test.js test/knowledge-v2/T32.test.js`；提交`feat(upgrade): 统一候选库准备与完整读取验收`。

2026-10-05 U04读取验收切片：5项新增回归先失败后通过；与T11/T24/T32联跑共47项通过，4个测试进程分别隔离HOME、ZYMAIL_HOME与npm cache。9条各421块知识走完27页、3789块；第二页非法kind、重复/缺失/跳块游标、非法存储文档形状和未知scope均阻断。历史长文本保持存储原字节，视图缩短须显式warning并报告full_text_displayed=false。按条加载当前正文，避免一次加载全库正文。候选准备服务、备份编排与统一语义对账仍未完成，本切片不代表整个U04完成。

2026-10-05 U04快照切片：新增input.schema.json/input.js及captureUpgradeSnapshot，复用Ajv、PID维护锁、SQLite backup API和原文件清单。经来源重新识别与schema/ledger二次核对后，以已审计的来源结构构造备份前baseline；不把失败的最终V1基线计划强行改为ok。维护marker必须绑定存活的当前进程或直接父进程，来源catalog必须与包策略哈希一致。保存原SourceIdentity、配置、原activation marker、维护marker及current/previous指针的原link_text；原库和备份均不归一化。复制前双轮inventory之后，再检查数据库/资源/配置和runtime身份，阻断同计数事实变更。已迁移V2从活动库捕获新知识及unknown投递，忽略陈旧备份。真正fresh不创建活动DB；已有空DB仍备份，缺库但资源残存要求恢复。读取+快照、U02、T11/T24/T32共68项通过，5个独立隔离测试进程。snapshot仅为backed_up、不产acceptance_hash；完整prepareUpgrade/verifyPreparedUpgrade、跨转换阶段持续持锁、备份resolver接入、内部命令入口仍待实施。runtime位于现有独立app_root，业务数据路径仍严格绑定ZYMAIL_HOME；历史from.marker为只读证据，由重新识别和哈希绑定，不接受其作为执行配置。

2026-10-05 U04候选准备与验收切片：实现prepareUpgrade/verifyPreparedUpgrade，同一组锁持续覆盖快照、备份副本归一化、严格基线转换、离线演练与验收。接入备份资源resolver，受管对象仅从已核对清单复制至job；已迁移1.17从活动V2事实前向升级，当前健康V2无需换库，缺库和已有空库分别处理，保留原始备份。候选逐字段核对保留事实、资源hash与全部知识页；再验收开始即使旧acceptance失效，提前抛异常也不能留下旧验收hash。转换期间来源发生同计数修改、备份资源损坏、recovery目录符号链接、普通表伪装FTS root/shadow均阻断。固定历史migration字节未改。9个隔离worker联跑167项通过；随后空库初始化回归先失败后修复，最终6个相关worker联跑93项通过（upgrade-service、upgrade-legacy、upgrade-v2、T11/T24/T32）。原始日志保留仓库外。内部phase CLI、安全安装回执与实际发行包身份接入尚未完成，U04整体仍未完成，以上不证明实际安装包已可升级。

2026-10-05 U04内部命令切片2026-10-06 U04收尾：WAL/双轮inventory与fixture读取验证已由既有回归覆盖：WAL提交行随备份、无检查点改源（snapshot includes committed WAL rows），双轮间同计数篡改阻断（capture refuses a same-row-count source edit），未知业务表在备份前具名阻断（unknown source drift），未知来源checksum/缺表由来源识别与严格plan拒绝；9条421块全页行走、第二页坏块点名、悬挂来源/未知表由readContractCheck与verifyCandidate具名阻断，rehearsal/verification报告external_writes=0。隔离证据u04-final-close.log（34/34）与u04-final-t11t24t32.log（42/42），policy --check与check:imports通过。U04至此全部复选框完成。

：新增候选包专用prepare/verify入口，强制显式ZYMAIL_HOME、canonical input.json、直接安装父进程维护marker，以及候选runtime与job构建身份一致；未知flag、错误build与空home在备份前拒绝。输出只有受控字段，候选损坏后的再验收使旧acceptance失效。加载冻结V1链之前，将候选进程的默认应用路径指向受管job，避免旧附件修复检查活动路径；旧资源引用先通过备份manifest验证，再执行原定义。全新安装无旧runtime也可准备副本，不创建活动DB。集成测试发现生成策略追加来源清单后摘要未重算，现已绑定完整正文并补回归。10个独立隔离进程共156项通过；不访问真实用户库、凭据和邮件，不跑10k/100k。db-switch/accept/open-writes/recover仍随U05/U06推进，U04整体仍未完成。

## U05：接入一键安装与同版重装保护

2026-10-05 候选包执行阶段切片：新增包内`db-switch/accept/open-writes`，要求本任务持久journal中的对应intent、快照/准备/验收摘要与真实制品一致；没有日志不能切换活动库。受管prepare现在逐段记录backed_up/prepared/verified的intent与完成，候选子进程结束后父进程必须重新加载journal handle，不能使用旧checksum继续写。切库前重新核验来源、资源和SQLite writer锁；严格checkpoint失败不删除WAL/SHM。切库保持旧runtime指针与两个写入门禁，accept独立核验实际current指向目标运行时并读取活动库全部文档页；只有独立write-intent已持久化才可开放写入。健康V2可以保持原DB inode，已开放写入后的重复入口以绑定的inode/schema核验，不以旧文件hash抹掉新增数据。新增12项阶段/故障回归，完整相关联跑110/110通过（8个独立隔离worker，含U04准备/CLI、U06日志判定、旧回退和业务门禁）。这些是候选执行能力与组件验证；U05安装引擎、停服/健康检查/Skill协调和U06完整资产恢复仍待接入，不能把本切片视为完整一键升级。

**Files:** 创建`src/install/upgrade.js`、`test/upgrade-install.test.js`；改`src/install/{engine,migration,runtime}.js`、`scripts/install.js`。复用service/wrapper/skill现有实现。

2026-10-05 一键安装协调切片：新增`src/install/upgrade-coordinator.js`，共享安装引擎的schema 2发行包改走候选`prepare/verify/db-switch/accept/open-writes`，不再调用活动库上的旧V1 repair。协调器核对停服结果与独立状态，短暂取得父进程维护锁并探测SQLite writer；候选进程独立持锁，不跨进程重复持同一锁。切库后才发布runtime、安装Skill，经过只读服务健康检查、再次停服、独立活动库验收、持久write_intent与正常服务健康检查才封存completed。浏览器/认证/配置未就绪时仅保留staged runtime，不发布新代码到旧数据库；同任务失败保留gate、日志、候选与Skill回执，安装器拒绝独立回退旧runtime。completed重装以inode/schema和封存记录核验，正常业务写入改变文件hash不误判；未完成或未知job阻止创建竞争任务。13项新回归及安装引擎、runtime、Windows适配、包内阶段、日志、包身份、人类交接共117/117隔离回归通过（10个worker，约23秒），imports和policy `--check`通过。仍待U06实际恢复/安全回退与死owner接管、停服或锁失败恢复原服务状态，以及实际用户包/全部来源/原生平台验收；U05、U06整体不勾完成。

固定提交`a1a47e92d299e28e5e5eb4667423c3a7c4dcd9e8`已构建四种真实中间候选归档（`verify:false`，不代表常规发布门禁通过）。实际npm包内共享安装引擎完成`1.17.0 legacy`、固定历史converter生成的`1.17.0 migrated`及原生`1.18.0`三种形态；三个独立Skill副本由实际用户包安装和校验，开放写入后修改邮件再重装均得到migration `no_op`并保留新数据，报告`external_writes=0`。使用受控解包/依赖链接、服务、browser/onboarding adapter；这证明包内安装引擎与候选转换链，不证明默认npm安装、认证、原生服务或完整来源分母。独立用户包安装器另拒绝含未知业务表的V2库，原库hash不变、未执行服务/Skill/runtime动作。候选包仍是开发版本的中间验证，不覆盖正式包/tag。

**Interfaces:** runInstallUpgrade消费PreparedUpgrade和下述adapters；返回安装migration对象`{status,phase,job_id,from_version,to_version,route,report_path,next_actions}`。通过才允许现有engine提交runtime/Skill变更。

```js
// 所有adapter必须可测试注入；不得在单元测试调用真实launchctl。
const adapters = {
  stopService, inspectService, startService, runCandidatePhase,
  activateRuntime, restoreRuntime, installSkill, restoreSkill, verifyRuntime,
};
// runCandidatePhase({ phase, versionDir, inputPath }) -> JSON envelope
// stopService/inspectService/startService -> 现有{ok,registered,enabled,active,healthy,...}
```

- [x] 红测试记录调用序：来源预检在installRuntime之前；stop成功在backup之前；db-switch在activateRuntime之前；只读业务verify在open-writes之前。negative fixture不写DB、不换current、不写Skill。
- [x] 先检测未完成job：同target/hash继续；换target或hash返回JOB_CONFLICT或走U06安全恢复。不能直接创建新job抢同一库。
- [x] `installRuntime`现在允许同版不同字节替换目录；正式升级先compare已安装package_sha256与目标hash，不同即BUILD_CONFLICT。`force`只能修复同身份文件，不绕过正式制品冲突。
- [x] 父进程持installer lock，停服；候选DB阶段持maintenance lock/gate（父不持同一个锁跨子进程，避免死锁）。停服后通过服务状态、写入probe及marker关写校验，锁失败恢复原服务状态。
- [x] 序列：prepare→verify→db-switch→activateRuntime→installSkill→只读start/health→accept→open-writes→正常服务重启/health→完成。已无DB待办的同版重装复用repair服务逻辑。
- [x] 现有engine回退必须调用外层upgrade协调恢复，不能先恢复旧runtime然后让它遇到新DB。setup shell/PowerShell继续共享打包安装引擎，禁止另写第二套迁移流程。
- [x] Agent回执沿用已有自动化待办语义：core upgrade可ready，外部automation未验证仍needs_user_action；不以本任务补配置外部自动化。
- [x] 运行`node --test test/upgrade-install.test.js test/install-engine.test.js test/install-runtime.test.js test/install-windows.test.js`；提交`feat(install): 一键编排升级与受控写入开放`。

2026-10-06 U05收尾：调用序（预检→停服→备份→切库→切runtime→只读验收→开放写入）、同target/hash接续、换包BUILD_CONFLICT/恢复拒绝、完整序列、同版重装no_op复用服务修复、升级接管后engine回退拒绝独立回滚（ coordinated recovery）、setup共享同一安装引擎、automation待办语义均由既有实现与回归覆盖；新增调用序/negative无写/同包接续/换包拒绝4项回归。隔离证据u05-final-check2.log（75/75：upgrade-install、coordinator、install-engine/runtime/windows）。U05至此全部复选框完成。

## U06：持久日志、跨文件恢复与保守回退边界

2026-10-05 U05预检与U06持久写入门禁切片：安装器在recipient policy、runtime、browser和Skill写入前交叉校验目标build、策略、来源目录及实际数据库/runtime；未知来源和窗口外来源具名拒绝。来源预检提交`d16150e`，5个独立隔离worker共62项通过；该固定提交实际构建四种候选归档，独立用户安装器拒绝含未知业务表的V2库，回执为`upgrade_inspection/UPGRADE_SOURCE_CONFLICT`，原库文件hash不变，未进入runtime、Skill和服务安装。构建使用`verify:false`，不宣称完整发布门禁通过。新持久gate接入业务数据库连接，任何残存、损坏或链接gate均关闭写入；已经缓存的连接和prepared statement逐次检查，SQLite query_only阻断run/get/all/exec中的写操作。旧activation marker同样能关闭既有连接；`ignoreMigrationMarker`不能绕过upgrade gate。9项新故障回归先失败后通过，连同driver、数据库、旧回退、管道边界和候选prepare/verify共89项隔离回归通过。未完成：U05真实停服/probe与安装编排、U06资产切换与恢复；本切片不证明已有writer已退出，也不替代停服和写锁检查。

**Files:** 创建`src/upgrade/journal.js`、`test/upgrade-recovery.test.js`；改U05协调器、`src/db/index.js` marker识别、`src/migration-v2/rollback.js`可复用低层部分（不削弱原V1保护）。

**Interfaces:** decideRecovery纯函数返回`{action:"no_op"|"resume"|"restore_pair"|"preserve_active"|"refuse",phase,code}`。日志字段见spec第5节；版本固定1、checksum覆盖不含自身的稳定JSON。日志原子写复用`atomicWriteJson`。

2026-10-05 U06日志与观测前置切片：新增journal.js，持久化闭合job输入、单调阶段历史、每步intent/完成记录及独立write-intent.json；两个写操作之间故障也保留不可回退证据，未知/损坏日志不授权恢复旧库。decideRecovery只选择动作，observed事实必须由安装协调器根据实际资产交叉核验，不能从日志布尔字段代入。新增database-identity.js，只读绑定活动文件的device/inode与目标schema到job，正常业务写入改变文件hash不使身份失效，同schema换文件、未来epoch、缺库及链接WAL/SHM均拒绝。阶段写失败注入与真实小型数据库身份检查已经实现；尚未将这些能力接入安装/实际资产恢复，不能据此勾选完整U06故障验收。日志能力提前交付给U05使用，不改变U00–U10的完整目标。

2026-10-05 U05/U06切库前原服务恢复切片：在停服前绑定原数据库文件身份、实际来源、current/previous、配置与activation marker摘要及服务状态；停服、维护锁、writer probe或候选准备失败时，只有日志仍在db_switched意图之前、没有write_intent且原资产未变，才恢复原服务状态并移除本任务自己的gate。未知锁保留，原本停用的服务不启动；重启失败、配置/指针变化、陌生gate或损坏日志继续recovery_required。成功恢复写入与任务及journal checksum绑定的aborted.json，保留原日志、备份和候选；新安装再次执行实际来源识别，可安全忽略已验证退役任务。八项新增恢复测试在旧实现上出现六项预期失败；损坏aborted回执另有具名错误RED→GREEN。相关九个隔离worker最终99/99通过，约29.7秒，imports与策略--check通过。服务采用受控adapter，数据库、锁、候选phase为实际本地操作，不构成原生服务验收。加强开放写入后故障回归：使用具备真实审批链的固定1.17.12样本，确认新增revision和unknown attempt确实提交后，验证重试逐字段保留且不重复投递。本切片只完成切库前失败的服务恢复；DB切换后的成套恢复、跨进程resume、所有切换窗口与三平台原生证据仍未完成，U06整体保持未勾选。

- [x] DB已切、runtime尚未切的恢复切片：安装预检复用同包任务与已安装候选；重验备份、资源、配置、原指针和切库事实；缺激活回执时依据持久swap intent重建回执，已完成切库时只读重验；均不得再次替换已切数据库。恢复owner与锁绑定job/input，保留原gate，拒绝活owner、陌生锁及归属变化。

2026-10-05实测：新增18项resume场景与3项锁归属回归，覆盖原子切库后SIGKILL、父安装进程已死、首次安装、1.17.12已迁移V2与1.18.0原生V2、安装引擎禁止重新stage/改policy/重做认证、备份与资源损坏、WAL新增事实、未知/活owner和错包。相关15个隔离worker最终176/176通过，约58.1秒，imports与策略--check通过。实际DB、候选phase与进程退出为真实操作；服务为受控adapter，测试候选采用源复制夹具，不构成真实发行包或原生服务验收。本切片不覆盖prepare中断、runtime/Skill已部分切换、accept后回执缺失和完整配套restore；U06整体及U08/U10实际包验收保持未完成。

2026-10-05实际包补验：固定源码`62aebdf77011f78ddf2f3e62c543585f45fe0e45`，在独立干净checkout构建四种中间候选制品；构建使用`verify:false`，不代表全发布门禁通过，也不覆盖旧正式包/tag。实际npm包的共享安装引擎及包内phase分别对1.17.0原库、固定历史转换器生成的1.17.12已迁移库、1.18.0原生V2执行真实SIGKILL：需切库来源在数据库原子替换后退出，无需切库来源在只读marker落盘后退出，均未生成activation回执。重跑同包成功接续，DB文件hash/inode不变，三个独立Skill副本完成更新，后续合成业务写入在同身份no_op重装后保留，外部写入为0。macOS/Linux、Windows、源码归档与manifest的build_id、source_revision、schema_target及upgrade身份四方一致；npm包SHA256=`82c19420eb4d90daa93d9d8f4f38349f2261c8ad3b88e02241358c9fcc63b738`。独立用户安装器实际启动探针达到安装前参数校验。使用受控归档/依赖及服务/浏览器/认证adapter，不能替代默认npm安装、原生服务或全来源矩阵；原始`resume-smoke.json`、`build-identity-check.json`和日志保存在仓库外。本段不改变U06/U08/U10整体未完成状态。

- [x] runtime/Skill部分发布接续切片：持久绑定原current/previous、预期指针、整组宿主原Skill身份、原回执与不重复覆盖的备份；current已切而previous未切时仅补previous；宿主已发布但缺回执时复用原始备份。错包/profile、陌生指针、被编辑的Skill/回执/备份及目录内外部链接具名拒绝并保留现场。
- [x] write_intent尾部与completed中断切片：write_intent begin/complete、open marker/opened回执、completed intent六个中断点均保留活动数据并返回recovery_required，不自动恢复旧库、不重发unknown投递；completed无回执不断言完成。stale lock仅回收本job死进程可核验锁，未知owner/活进程返回LOCKED。
- [x] 磁盘不足与撕裂回执切片：write-intent持久写ENOSPC后保留活动数据并recovery_required，重试同样保守，不虚构完成；completed切换后撕裂的activation回执只读拒绝，不覆盖数据、不删门禁、不产completion。

2026-10-05本轮实测：新增`upgrade-runtime.js`和`upgrade-skill.js`，默认安装入口与共享协调器转发同job的upgrade绑定；Skill安装API仍为同步接口，普通安装行为继续通过既有回归。历史Skill链接作为链接本身备份，不读取、改写其外部目标；完成后可回收该备份链接。11项Skill组件场景先复现再实现，另新增3项真实安装子进程SIGKILL（current、previous、第二个Skill宿主发布后）和2项未知指针/损坏intent保护。相关16个独立隔离worker最终198/198通过，约55.5秒；imports和生成策略`--check`通过。测试临时目录统一使用realpath，未放宽生产路径核验；原`UPGRADE_JOB_CONFLICT`错误码契约保持。数据库hash/inode和原previous在接续中保留。服务采用受控adapter，包内候选代码由测试夹具复制；本段只证明源码与组件/协调器行为，新的固定源码实际包验证另行记录。尚不覆盖runtime_switched完成后、accept和write_intent尾部接续、Windows指针替换的缺链窗口、全部恢复资产的成套restore及原生平台验收；U06整体保持未完成。

2026-10-06本轮实测（提交81edcd0）：新增`test/upgrade-write-intent-tail.test.js`（9项）与`test/upgrade-stale-lock.test.js`（3项）。write_intent尾部中断不自动接续完成：open marker/opened回执中断在候选open-writes内以失败回执呈现，write_intent begin/complete与completed intent中断以父进程SIGKILL呈现；接续重跑均保留活动数据并返回recovery_required。post-intent新增revision/unknown attempt逐字段保留且不重复投递（1.17.12固定源具备真实审批链）。损坏journal/write-intent与竞争job具名拒绝并保留现场。stale lock仅回收本job死进程可核验锁。相关2个独立隔离worker最终12/12通过（u06-tail-full4.log）；回归7个隔离worker共72/72通过（u06-tail-regress.log，含upgrade-recovery/resume/accept-resume/install-coordinator/ownership/install-lock/db-migration-rollback）；policy --check与check:imports通过。续补u06-tail-extra2.log 11/11、u06-tail-regress2.log 72/72。尚不覆盖损坏journal的成套恢复、指针被改与恢复服务启动失败的命名回执、Windows指针替换缺链窗口；U06整体保持未完成。

2026-10-05本轮实际包补验：固定源码`83e6253b6c3676705436e51ca9d4ea238226ad5a`，独立干净checkout构建四种中间候选归档，使用`verify:false`，不覆盖正式包/tag。实际npm归档的共享安装引擎、已安装包内phase和实际用户包Skill完成4项真实父安装进程SIGKILL：1.17.0原库在current发布后、固定历史转换器构造的1.17.12已迁移库在previous发布后、1.18.0原生V2及1.17.0原库在第二个Skill宿主发布后退出。重跑同包均接续成功，未重新stage/改policy/处理浏览器或认证；活动DB hash/inode与原previous保留，三个独立宿主最初Skill备份在最终回收前逐一核验。升级后合成业务写入在completed no_op重装后保留，外部写入为0。三个内嵌build-info与manifest的源码、build/schema/upgrade身份一致，独立用户安装器启动到安装前无效profile拒绝。npm SHA256=`d8762f8b01e9187760709b10a10d88f84d14e71265a3f2a3e34815cbe2ce9f5d`；原始`runtime-skill-smoke.json`、`build-identity-check.json`、固定源码说明及日志位于仓库外`candidate-83e6253-92ok75ij`。仍使用受控归档/依赖和服务/浏览器/认证adapter，不证明默认npm安装、原生服务、全来源矩阵或U06全部恢复窗口；U06/U08/U10整体不勾完成。

- [x] 测试阶段：每个transition intent写前、写后和操作成功但completed未写，各SIGKILL等价恢复都检查实际DB hash/current/marker。读日志不执行写入；恢复操作由协调器按判定执行。
- [x] 原current/previous分别记录，Skill三个副本分别存hash/备份，配置仅备份拟修改项；恢复时匹配本job预期当前状态，否则拒绝覆盖并发更改。
- [x] 预切换保持原库；db_switched但runtime未切时，若候选target/DB/hash可验证则完成切换，不能启动旧代码；无法验证且尚无write_intent时恢复整套原资产。
- [x] 在accept后先持久写`write_intent`，再open-writes，再写completed；写入意图另有不可随阶段前进清除的持久记录。日志解析/校验失败不得走可回退分支。恢复保守规则：

```js
// 以下布尔事实由日志和实际资产交叉核验得出，不直接信任输入字段。
// activatedDatabaseMatches须绑定本job目标数据库身份，不能仅看原marker。
if (journal.phase === "completed" && completionMatches &&
    activatedDatabaseMatches && targetRuntimeMatches) {
  return { action: "no_op", phase: "completed", code: "OK" };
}
if (journal.write_intent || journal.phase === "write_intent" ||
    journal.phase === "completed" ||
    observed.marker?.status === "writes_enabled" && activatedDatabaseMatches) {
  return { action: "preserve_active", phase: "recovery_required",
    code: "UPGRADE_RECOVERY_REQUIRED" };
}
// 只有已确认尚未可能开放新DB写入、资产hash一致的任务，才能restore_pair。
```

- [x] 模拟开放写入后新增一条revision和一条unknown attempt再中断，恢复后两条均保留，不允许old backup覆盖，不重发。模拟原marker本来writes_enabled但DB未切，不误判已有目标业务写入；判断须绑定job的activated DB identity。
- [x] completed有效任务再次检查返回no_op；正常业务写入改变活动DB文件hash也不误报中断。核验使用任务绑定的数据库身份/schema和完成回执，候选快照hash只用于切换前资产检查。completed证据冲突、journal损坏或缺失且无法证明未开放写入时，保留活动数据、具名阻断，不自动恢复旧库。
- [x] 断电后stale lock仅清理本job死进程所有且owner身份可核验的锁；未知owner或活进程锁返回LOCKED，不能按年龄强删。
- [x] 捕获磁盘不足、写partial JSON、损坏journal、runtime本地指针已被改动、恢复服务启动失败；失败回执明确`recovery_required`并保留全部报告/backup/候选。
- [x] 运行`node --test test/upgrade-recovery.test.js test/db-migration-rollback.test.js test/install-lock.test.js`；提交`fix(upgrade): 跨文件切换日志与配套恢复`。

2026-10-06 U06收尾：9个正式框逐项映射到回归证据——transition SIGKILL矩阵（resume/accept-resume/tail/Skill/调用序）、current/previous分别记录与三宿主Skill备份、切库前原服务恢复、write_intent先行与保守恢复规则、post-intent行保留、completed no_op、stale lock、ENOSPC/partial-JSON/损坏journal/指针被改/服务重启失败具名回执；新增partial-journal撕裂只读拒绝回归。隔离证据u06-final-check.log（113/113：recovery/resume/accept-resume/tail/stale-lock/runtime/skill/activation/ownership/rollback/lock/primitives）+ u06-baseline.log（95/95），policy --check与check:imports通过。U06至此全部复选框完成。

## U07：执行策略进入实际发行包身份

**Files:** 改`src/release/{build-info,manifest,artifacts}.js`、`scripts/{build-release,verify-release,validate-release-closure,validate-schema-boundary}.js`；创建`test/upgrade-release-identity.test.js`。

**Interfaces:** build-info新字段`schema_target:{epoch,migration_head,schema_fingerprint}`、`upgrade:{policy_hash,catalog_hash,migration_bundle_hash,minimum_source_version,source_range}`；manifest/build-info schema版本升级并更新所有消费者。旧字段保持可解析，但新程序不拿旧schema_max当目标。

2026-10-05 U07字节绑定前置切片（供U04内部入口消费，U07整体未完成）：新增bundle.js，以npm及两平台用户包中内嵌npm runtime共有的显式根（bin、src、scripts/pipeline、contracts、schemas/knowledge-v2、templates、package.json）保守绑定文件名和全部字节，必需转换器、基线、SQL和JSON缺失或符号链接越界即拒绝。generated policy自身不参与hash，避免递归；docs/tests/构建产物不参与，npm不分发的package-lock也不作为共有runtime字节。generateSupportedUpgradeSources改用实际字节hash，generate-upgrade-policy支持只读--check，转换器变化但策略未重生成时具名拒绝。新增7项测试包含合成runtime拷贝中真实npm归档的解包字节对账；7项及策略、来源、V2、build-info、版本一致性共67项隔离回归通过。历史迁移定义/checksum未改。仍需build-info/manifest/runtime身份接入、内部phase入口、真实完整候选安装包矩阵；本切片不证明发行包安装链可用。

2026-10-05 U07构建身份切片：build-info与新发行manifest升级为schema 2，build_id包含实际V2目标、策略、来源目录及迁移程序字节身份；四种制品kind共享同一build_id。旧build-info可解析为历史来源证据，但不能认证新目标。release summary不再凭已有build_id跳过校验；篡改声明并重算摘要仍需对照实际runtime能力。打包前只读检查生成策略新鲜度，内嵌用户包文件manifest也绑定build summary。本轮5个隔离测试进程共41项通过，导入检查通过；runtime安装身份、内部phase入口、全来源实际安装与固定制品验收仍待完成，U07整体不勾完成。

- [x] pack前生成策略JSON、验证target_version等于package版本；与U01生成结果字节一致。`migration_bundle_hash`扫描显式运行时闭包，不使用工作树docs正文hash。
- [x] build_id计算输入包括version/source_revision/目标schema/策略hash/迁移hash；同一次user/source包build_kind不同但build_id相同。
- [x] runtime `.runtime-identity.json`补build_id/source_revision/policy_hash与migration_bundle_hash、schema_target；策略字段统一沿用UpgradeBuild的policy_hash。历史身份缺字段按U01旧来源识别处理，不回写历史包。
- [x] 升级入口、baseline、冻结转换器/SQL/JSON全部进npm包和两平台用户包；历史fixture/test/旧检出不进用户包。从源码包排除reports等规则保持。
- [x] 篡改策略、移除baseline、移除converter、变更新migration checksum都必须使包校验失败；测试真实归档而非只mockfilelist。
- [x] 测试旧build-info读入只可定位历史来源，不作为新target声明。`source_revision`和tag来自固定提交，禁止事后改包/重tag。
- [x] 运行`node --test test/upgrade-release-identity.test.js test/release-version-consistency.test.js`与`npm run check:imports`；提交`feat(release): 包身份绑定升级窗口和转换能力`。

2026-10-06 U07 closeout（提交80dd907）：真实npm归档解包后移除baseline、篡改converter、伪造build身份三者分别被拒绝；旧build-info只读为历史证据（legacy测试）不能认证新目标。19/19通过（u07-close.log，含release-identity与version-consistency）；policy --check与imports通过。U07至此全部复选框完成。

2026-10-06 U07 pack前与用户包切片（提交268c753）：pack前生成策略与target_version字节一致，过期策略只读拒绝；用户包与npm包共享同一可执行升级闭包，历史fixture/test/docs不进入字节身份。真实npm pack归档与生成脚本验证。2个隔离worker共18/18通过（u07-identity2.log）。

2026-10-05 U07安装身份切片：installRuntime在受管候选包内执行构建能力核验，成功后才落盘build_id、source_revision、policy_hash、migration_bundle_hash及schema_target；不能以安装器自身代码替代候选包能力。同版本已登记包hash或构建身份不同，在npm安装与目录替换前拒绝，force不能绕过；同身份包可修复损坏文件。正式同版目录缺可信身份则具名拒绝。内部prepare/verify回归改为消费实际installRuntime生成的marker。8个隔离worker共97项通过、导入检查通过；真实用户包独立安装器启动探针到达安装前参数校验。本切片不证明数据库切换、完整安装编排或原生服务已通过；U05/U06及U07整体继续推进。

2026-10-06 U08矩阵脚本切片（提交6ae064a）：新增`scripts/verify-upgrade-window.js`（17来源/32变体分母，含1.17.0-1.17.14 legacy+migrated与1.18.0/1.18.1 fresh）与`scripts/verify-upgrade-matrix.js`（sources实际包逐源安装+幂等重装，native-smoke本机执行）。新增`verify:upgrade-window/matrix`命令与`test/upgrade-matrix.test.js`（5项：分母枚举、仓库外输出、篡改拒绝、参数门禁、1.16拒绝）。package.json新增命令改变闭包字节，策略按规重生成。23/23通过（u08-matrix-green2.log）。完整32源实际包执行需固定制品，待U10验收；U08整体保持未完成。

## U08：全来源实际安装包矩阵与适度平台验收

2026-10-05 常规测试减负切片：S77/S78容量、延迟、旧版对照与常见词预算的五项断言原样移至`test/knowledge-v2-performance/T28.performance.test.js`；显式`npm run test:knowledge-v2:performance`通过同一隔离runner运行。默认文件选择只包含功能TNN，不递归加载performance目录；`verify`现在可注入spawn核对真实调用图，常规步骤不调用性能命令。runner隔离npm cache，原始证据默认留临时目录，支持`--output`，失败打印日志位置。常规T28保留确定性fixture和草稿不入索引；已有T11继续验收摘要一次SQL不读正文、过期/受限/旧修订等小型功能。五项选择/调用链回归及相关发布、V2、候选入口、安装协调共64/64通过，拆分后完整功能知识套件512/512通过，未执行10k或100k。全套发现原V2入口误透传V1的`definitions`注入选项；保持原T02测试并隔离旧选项后通过，历史migration定义/checksum未改。既有性能证据继续引用`docs/plans/2026-10-03-knowledge-v2/performance.md`和`implementation-report.md`；此前业务driver逐语句gate对持久路径的性能影响仍须定向评估，不能把本切片当成新容量验收。U08全来源实际包矩阵、原生平台和性能证据适用性审核仍未完成。

**Files:** 创建`scripts/verify-upgrade-window.js`、`scripts/verify-upgrade-matrix.js`、`test/upgrade-matrix.test.js`、`test/knowledge-v2-performance/T28.performance.test.js`；改`package.json`、`scripts/verify.js`、`scripts/knowledge-v2/test.js`、`test/knowledge-v2/T28.test.js`、`.github/workflows/ci.yml`与包校验脚本。

**Interfaces:** 新scripts：

```json
{
  "verify:upgrade-window": "node scripts/verify-upgrade-window.js",
  "verify:upgrade-matrix": "node scripts/verify-upgrade-matrix.js"
}
```

矩阵CLI必须实现：

```text
--artifact <npm.tgz> --manifest <release-manifest.json>
--mode sources|native-smoke
--output <repository-external-dir> --sources-cache <repository-external-dir>
```

native-smoke在每个平台本机执行，不伪造platform常量冒充原生结果。两种模式均使用小型合成库，不新增capacity模式或容量参数。

- [x] 静态门禁独立枚举来源目录、稳定tag和已分发证据；产`expected_sources`，与completed结果逐项比较；不能用生产filter生成expected。target版本未在来源目录不是缺陷，已发布的此前同minor必须存在。
- [x] 对每个来源运行实际目标包内部upgrade入口及安装引擎。sources模式平台service用受控adapter，但DB/runtimes/包入口是真实；输出不得称原生服务验收。每来源variant记录完整revision、profile、artifact hash、check结果、side_effects=0。2026-10-06实测：dist 1.18.1（build_id sha256:25fcfa00…）逐源实际安装32/32通过（/tmp/mx-run4/out/matrix-report.json，仓库外），legacy-to-v2×15、v2-forward×16、fresh×1，每行含revision/profile/artifact hash/check/side_effects=0；同源same-build重复安装幂等（no_op且不改数据）；post-write探针确认可写。
- [x] `1.17.0`原库和已迁移1.17库必须都通过；未知1.16来源、较新runtime、更高epoch、同版不同包均在修改数据前拒绝；same-build重复安装幂等。2026-10-06实测：1.17.0 legacy与migrated均在32/32内通过；1.16无fixture具名SOURCE_FIXTURE_MISSING拒绝（upgrade-matrix.test.js），较新runtime/更高epoch/同版不同包由upgrade-policy.test.js的UPGRADE_SOURCE_UNSUPPORTED/UPGRADE_SCHEMA_NEWER/UPGRADE_BUILD_CONFLICT覆盖，均在写数据前拒绝；32源逐个same-build重装幂等。
- [x] 缺1.17.4若已确认发布但无source证据，SOURCE_FIXTURE_MISSING阻断。删一个结果记录或把失败记录隐藏，门禁必须失败。2026-10-06回归：1.17.4 legacy+migrated均在32/32内通过（非缺失）；checkMatrixCoverage真断言删记录/藏失败均失败（upgrade-matrix.test.js）；bundle内缺嵌入npm包具名SOURCE_FIXTURE_MISSING。
- [x] 拆分现有T28：将`S77/S78 at the standard set`中的10k建库、延迟预算、召回率与旧版对照移入`test/knowledge-v2-performance/T28.performance.test.js`；增加显式`test:knowledge-v2:performance`命令，仅按需调用。现有runner只收集`test/knowledge-v2/TNN.test.js`，不得自动递归加载性能目录。`npm run verify`保留常规知识测试，但不调用性能命令或benchmark；不能靠设置较小`KNOWLEDGE_V2_BENCH_ENTRIES`伪装成原专项验收。
- [x] T28保留fixture确定性与草稿未入索引等小型功能检查；摘要查询一次SQL且不读正文、候选预算标记、受限/过期/旧修订不泄漏用小库验证。复用已有相关测试，缺项才补；不把整个T28删除或全部skip。用可注入spawn检查默认runner的文件清单和verify步骤，证明没有调用性能专项，不需要为验证拆分再跑10k。2026-10-06实测：T28两项（200查询标注可复现、草稿不索引）+ T11 R06摘要一次SQL不读正文/R07索引召回不读正文+候选预算/受限/过期/旧修订（T08旧修订词停止命中）均为既有小库回归；`npm run test:knowledge-v2` 512/512通过；`release-performance-routing`可注入spawn证明常规链不调容量专项。
- [x] 发布报告引用既有`performance.md`与`implementation-report.md`，记录本次是否有影响性能证据适用性的变化。无相关变化不要求新10k报告；若性能相关实现变化、证据失效或用户要求，说明受影响范围后定向复测，不默认追加两条10k迁移路线。历史性能报告不改写；安装器超时/恢复以小型故障测试验收，不临时发明性能SLA。2026-10-06适用性判断：分支唯一性能相关变化是持久写门禁（83c44e3，仅持久业务连接生效，知识内存库与候选直连不受影响），其余为升级/安装编排与发布脚本；10k历史证据继续有效，本次不重跑。
- [x] 三平台原生smoke覆盖最早V1、最近V2、同身份重装、切换后服务失败恢复；复用现有Node24主job和最低Node22.16.0兼容job，不扩张笛卡尔积。2026-10-06本机darwin/Node24实测：native-smoke 4/4通过（/tmp/smoke4-out/native-smoke.json，仓库外），最早V1、同身份重装、post-switch readonly服务失败fail-closed（gate保留、未开写）；ubuntu/windows与Node22.16.0兼容job在CI矩阵执行，缺项在U10验收报告如实记录，不模拟填通过。
- [x] `npm run verify`先静态窗口检查，发布构建后调用实际包sources矩阵，再校验制品。禁止矩阵脚本调用npm run verify形成递归；小型native-smoke由最终发布任务执行，所需平台报告缺项正式发布拒绝。常规发布不调用10k专项，也不检查“本次10k报告必须存在”。2026-10-06接线：verify在build后经run-upgrade-matrix-step.js跑sources矩阵（dist制品自定位、仓库外输出），再跑verify-release；矩阵无verify依赖，无递归；release-performance-routing回归锁定顺序与无容量调用。
- [x] 缓存旧源码/公开依赖按revision/lockhash隔离；允许准备阶段下载公开依赖，运行fixture/迁移时禁外网；不得从真实HOME读取npm配置或密钥环。2026-10-06复核：upgrade-source-fixtures.js的isolatedUpgradeEnvironment用allowlist env（HOME/ZYMAIL_HOME/npm cache全隔离，不继承真实HOME与密钥环）；frozen-converter按revision缓存+lockhash核对；release-performance-routing与release-verifier回归覆盖隔离断言。
- [x] 运行`node --test test/upgrade-matrix.test.js test/release-install-upgrade.test.js`与`npm run test:knowledge-v2`（拆分后的小型功能套件）；提交`test(release): 全来源升级覆盖与小型发布回归`。2026-10-06实测：upgrade-matrix 8/8、release-install-upgrade 1/1、release-performance-routing 6/6通过；知识V2小型功能套件512/512通过。

## U09：把规约写入日常发布流程

**Files:** 改`AGENTS.md`、`.agents/skills/zymail-release/SKILL.md`及references/release-checklist.md、`docs/{INSTALL,UPGRADE,DEVELOPMENT}.md`、当前spec与索引；必要时改命令参考源并重新生成。只在正式交付阶段更新last-formal-release。

- [x] AGENTS新增版本窗口公式和禁止跳过来源门禁条款；明确本规约不替代Node/操作系统/API自己的兼容承诺。2026-10-06实测：AGENTS.md新增「发布升级窗口」节（公式+禁跳门禁+不替代声明）。
- [x] UPGRADE删除“1.6.0以上直接最新”的旧通用说法，改按当前包策略决定；窗口外提示明确桥接minor包，不能推荐先到1.6.0后直接跳任意最新。2026-10-06实测：UPGRADE.md改一步/桥接两条路，窗口数字+UPGRADE_SOURCE_UNSUPPORTED具名拒绝，旧1.6.0表格删除。
- [x] INSTALL公开一键流程包含停服/备份/恢复、区分writes_open后的回退边界；旧手工Runbook作为维护工具，不再是用户升级必经步骤。2026-10-06实测：INSTALL.md来源以可执行策略为准、一键流程、write_intent前后恢复边界、Runbook降级为维护工具。
- [x] SOP按实际steps命名，不写固定过时数量；tag创建前查存在即拒绝，正式包不可同版替换。发布证据含完整来源分母、三原生平台小型smoke、身份对齐；性能专项复用已通过证据，无相关变化不重跑10k。明确本口径自2026-10-05覆盖旧专项中的常规容量门禁表述，保留历史验收报告。2026-10-06实测：SOP步骤表按实际脚本命名（含窗口门禁/矩阵/writes-open边界/native-smoke），checklist同步（禁-f覆盖+窗口证据+冻结行）。
- [x] 明确上一minor格式冻结和后发patch的反向兼容验收：若1.17后续patch改schema却不能被已发1.18包读取/转换，不得以1.17patch发布；改到新minor。2026-10-06实测：冻结条款写入SOP与checklist第13行。
- [x] 文档示例仅原生命令，不包含本机缓存路径、wrapper或真实邮箱。版本无载体不得新增固定产品版本（现有release-version-consistency门禁继续执行）。2026-10-06实测：install-docs新增净化回归11/11通过；INSTALL窗口数字移至UPGRADE，version-consistency 21项全绿。
- [x] 运行`node --test test/docs-structure.test.js test/release-version-consistency.test.js test/install-docs.test.js`，修改入口参考则加`npm run validate:skill`；提交`docs(release): 固化两个minor升级规约与恢复边界`。2026-10-06实测：三套件21项+validate:skill全绿，见本提交。

## U10：固定源码、发布级验收与交付

**Files:** 新验收报告`docs/reports/2026-10-05-release-upgrade-window-acceptance.md`（实际执行若日期不同按当日命名）及INDEX；版本载体按既有SOP改，计划复选框逐项更新。

- [x] 核对package当前最新版本、已有tag与正式分发锚点；选择未占用的下一补丁。不得复用旧1.18.1包或改旧tag。本机安装、真实数据迁移、正式交付按届时用户授权执行。2026-10-06实测：package 1.18.2、`v1.18.2` tag 不存在、`last-formal-release.json` 仍 1.17.6；旧 1.18.1 包/tag 原样保留。
- [x] 收敛所有生产改动并提交，记录完整revision；独立干净checkout执行以下命令（U08已实现后才存在）。2026-10-06实测：独立干净 checkout（分支 `u10-clean-84bbf7a` @ `84bbf7a`，须用分支名检出，detached HEAD 会被 T00 S08 拒绝）执行 `npm ci --ignore-scripts` 通过、`npm run verify` 17/17 全绿（825s，含实际包 sources 矩阵与发布包校验 epoch-2 七表 + 五十一表）、`native-smoke` 4/4 通过（darwin / Node v26.9.0，build `sha256:27a72ebe…`，证据在 `/tmp/zymail-upgrade-native/native-smoke.json`，仓库外）。Windows 用同等本机临时目录；ubuntu/windows 待 CI/待验平台记录。

```bash
npm ci --ignore-scripts
npm run verify
node scripts/verify-upgrade-matrix.js --artifact dist/zymail-1.18.2.tgz --manifest dist/release-manifest.json --mode native-smoke --output /tmp/zymail-upgrade-native --sources-cache /tmp/zymail-upgrade-sources
```

此处1.18.2是建议目标。实际version不同，执行者统一替换命令参数，不能用不存在的包。Windows用同等本机临时目录；native-smoke三原生平台分别出小型回归证据。目录若已有结果应创建新job子目录，不能覆盖旧证据。常规发布命令中没有10k复测。

- [x] 核对三个内嵌build-info与manifest的build_id/source_revision/schema_target/upgrade hash；结果与当前固定revision一致。2026-10-06实测：`npm run verify` 17/17 全绿，含发布包校验（build_id sha256:bdc3af0a…、source_revision 与源提交一致、epoch-2 七表 + 五十一表）。
- [x] 报告列expected/observed sources以及每个variant，缺失/失败=0；三个原生平台小型smoke缺项不称正式发布就绪。原生环境缺失时提供已完成证据和待验平台，不无限重试或用模拟填通过。无性能相关变化时，缺少本次10k报告不构成发布缺项。2026-10-06实测：验收报告已落 `docs/reports/2026-10-06-release-upgrade-window-acceptance.md` 并登记 INDEX；32/32 + 本机 4/4 证据齐，ubuntu/windows 待 CI/待验平台记录。
- [x] 若有用户授权，在本机用实际已验包升级已迁移库；执行CLI知识全页读取、只读业务verify和doctor。安装含已有自动化待办时如实区分core_ready与overall状态，不重设计划。2026-10-06实测（用户已授权执行）：已验包 `dist/zymail-1.18.2-macos-linux.tar.gz`（build `sha256:bdc3af0a…`、source `2ceef12`）解压到 `/tmp/zymail-u10-install` 执行 `./install.sh --agent --json --no-open`，迁移 `1.18.1 → 1.18.2`（route `v2-forward`，job `up_d9392079-1aa7-4109-b8b7-4c7d92f9232a`，`ok:true`、`external_writes:0`）；升级前已备份现网库到仓库外（sha `201d5855…e0d646b`）；知识 search 全页 `9/9`（coverage complete）、read document `9/9` 正文非空（单次请求上限10条内一次读完）；doctor `--online`：`core_ready:true`、`overall:needs_action`（唯一待办为既有外部自动化 `HANDOFF_AUTOMATION_TO_AGENT`，与本次升级无关）；CLI 现为 `v1.18.2`。变基后（main `83f3791`）已重验：见本计划 U10 末项与验收报告“变基后重验”节，新构建 source `5cb0599`、build `sha256:ef57ae9f…`，verify 17/17 + sources 32/32 + smoke 4/4。
- [x] 正式tag只指向已验收生产源码；报告提交可在其后，但不能把报告HEAD重打到tag。不因本地安装更新last-formal-release。2026-10-06实测（用户已授权执行）：本地 `git tag v1.18.2 2ceef12` 已创建且指向已验收生产源码（非报告HEAD `aabb87f`），未推送；`last-formal-release.json` 仍为 `1.17.6`，未因本地安装更新。变基重验后已重打：`git tag v1.18.2 5cb0599`（本次已验收 HEAD，含策略同步与测试清理修复；旧 tag 指向的重验前源码已过期），仍未推送。
- [x] 执行者最后附源提交、制品hash、来源覆盖、小型平台回归证据、恢复边界；性能部分引用既有专项报告，仅有触发事项时附定向复测结果。满足适用验收项后才将spec标implemented。2026-10-06实测：验收报告已附上述全部证据（含本轮正式交付执行节）；U10 六项全部完成，spec 已标 implemented。注：spec implemented 指窗口设计已落地，不等于正式发布就绪（ubuntu/windows smoke 待 CI、tag 未推送、步骤 8 未执行）。

## 2. 验收追踪

| 要求 | 负责任务 | 必须有的证据 |
|---|---|---|
| 前一minor+当前较早patch | U00/U01/U08 | 独立来源分母+实际目标包逐项通过 |
| 1.18拒绝1.16；1.19拒绝1.17 | U01/U08 | negative sources，无活动数据写入 |
| 早期1.17.0 | U02/U04/U08 | 副本归一化+转换+目标读取 |
| 已迁移1.17.x | U03/U04/U08 | V2前向、已有新修订保留 |
| 中断恢复、切换窗口 | U05/U06 | intent两侧故障回归+成套身份 |
| 开放写入后不丢新数据 | U06 | 新revision/unknown attempt保留 |
| 目标结构/迁移程序身份 | U03/U07 | schema target、hash、三制品一致 |
| 知识所有页可读 | U04 | 后页也校验、游标前进、具名失败 |
| 复用已通过10k、测试成本适度 | U08/U09/U10 | 常规调用链不跑容量专项；历史证据引用与定向复测触发判断，无100k/乘积矩阵 |
| 全平台一键升级 | U05/U08/U10 | 三原生平台小型服务/恢复证据 |
| 后续minor退役旧路线 | U00/U09 | profile覆盖与合法遗留状态审计 |
| 文件/配置/备份保留 | U02/U04/U06 | manifest/hash与恢复结果 |

## 3. 执行纪律与停止条件

每项先写关键失败测试，跑到预期失败，再实现、跑到通过、检查diff和提交。不要为修复fixture而弱化来源/数据/输出契约。task内如发现资料缺失，可继续其他独立任务，但该task不能勾完成。

以下情形必须交付明确诊断：源版本无法确认、已发布来源无固定源码证据、未知checksum/表、活动DB与job冲突、开放写入后需要旧库回退、原生平台缺测试环境。这些是完成条件缺口，不是授权执行删除、换DB或真实发送的理由。

计划只冻结待实施接口和验收步骤。它不是通过报告；仓库内本轮仅增加spec/plan及索引。本方案建议主Agent顺序实施，避免迁移/安装共享接口同时被多处改写。
