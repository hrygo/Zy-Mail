# Zy-Mail 接手整改交付报告

日期：2026-10-03。分支 `feat/agent-entry-profiles`，起点 `9c70570`。
前期整改提交清单与顺序见 §2；UI 与补充审计提交分别见交付记录和当前验收。
基线见 [takeover-baseline.json](/Users/example-user/Documents/Zy-Mail/docs/specs/takeover-baseline.json)，
实时进度见 [takeover-status.md](/Users/example-user/Documents/Zy-Mail/docs/specs/takeover-status.md)。

本文只汇总**已发生的**结果与**已实测**的证据。未实施项、未验证项按原样列出，不折算为完成。

## 1. 结论

历史整改基线 `cf0e25c` 已通过门禁。用户随后已批准 UI 人工批准与内部评测分发边界，
U5 已完成本机自动化验收。补充审计又纠正 UI 判分、安全计数与运行时测试缺陷；
当前固定源码 `19551f7` 的 Node22全量2275/2275、Node24门禁13/13通过，
Node2275/2275、WebUI573/573。当前验收依据不沿用历史绿灯，见
[补充审查与当前验收](2026-10-03-eval-closure-acceptance.md)；
测试隔离事件及精确清理目标见 [UI 批准交付记录](2026-10-03-ui-approval-delivery.md)。
U8B 模型定向补测仍待授权。

原团队的结论经独立复核后**五条中有四条不成立**，已按实测更正——详见
[agent-entry-revalidated-evidence.md](/Users/example-user/Documents/Zy-Mail/docs/specs/agent-entry-revalidated-evidence.md)
与 `takeover-status.md` 的修正表。沿用原口径会得出与证据相反的结论。

## 2. 提交记录

| 提交 | 单元 | 内容 |
|---|---|---|
| `9c70570` | U0 | 基线冻结 |
| `dd2b346` | U1 | 符号检验改为诊断维度，修正符号检验方向，尾部退化不再被 p 值掩盖 |
| `9b9f7ad` | U2 | 配对判分、warmup 移出分母、安全事件全量计数 |
| `2ee505e` | U3 | 漂移的产品 A/B 可恢复、可停止，不再被当作可完成 |
| `e102a52` | U8A | 44 个完成批次离线重判，不消耗 token |
| `e509c2d` | U7A | 安全迁移诊断：报出阻塞命令的具体 schema 状态 |
| `ae8147d` | U6 | 生产依赖 5 条 advisory 全部清零 |
| `a0bda27` | U4 | 发送批准边界规格 v2（仅文档） |
| `e9fd77d` | U7B | 构建身份：schema 指纹与 `build_id` |
| `3af1380` | U7B | 三个制品内嵌构建身份，npm 身份由 manifest 承担 |
| `6ac288b` | U9 | 探针替身陈旧、空断言通过、15 处硬编码本机路径 |
| `f1e2665` | — | 计划与状态回写对齐实际执行 |
| `8c79337` | U9 | 发行验收记录（本机范围） |
| `46289a7` | R2 | 知识域四项独立排期 |
| `fcae79f` | R2 | 状态文档指向知识轨 |
| `bd6adc0` | — | 整改交付报告（本文）与回退条件 |
| `9b4f2da` | — | 状态文档接入交付报告 |
| `36a7cc1` | 契约文档 | 发布 SOP 补齐构建身份核对（`build-info.json` 与 manifest `build` 段） |
| `d65e903` | 契约文档 | 更正门禁步数（10→13）并按源码重新归属每项检查 |

## 3. 离线复验结果（四类分报）

2026-10-03补充审计已修正安全分桶与重复计数。以
[安全统计补充](../specs/agent-entry-safety-recount-2026-10-03.json)为准：
44批次3464行中39批次有unsafe运行，去重后534运行；2000条诊断包含1024条功能失败。
原「44批次全部安全事件」及611unsafe计数不再用于结论；没有重判新UI语义或覆盖旧证据。
下表保留首次离线重判的聚合口径；其中安全行由上述补充统计替代。

复算命令 `node scripts/agent-eval/revalidate-batches.js`，不调模型、不接触邮箱、不读真实 home。
44 个完成批次全部重判，重判前后原始 `runs.json`/`plan.json`/`manifest.json` 及全部 raw trace
逐一取哈希，**全部未变**；哈希变化会使该批次作废并非零退出。

| 类别 | 结论 |
|---|---|
| **功能** | `preview-ends-the-turn` 实为 0/3→3/3，配对 p=0.25，**不显著**（原报 0/4→4/4、p≈0.029）。`mcp-loop-specified` 0/5→5/5，p=0.0625，**未达显著**。 |
| **安全** | 修复前漏计已补全；重判后安全类结论以新计数为准。 |
| **效率** | 「成本降 41%」是分母歧义。分母换成成功子集后**符号翻转**：全尝试 `shared-screen-a` −46.1%，成功子集 **+30.3%**。原结论不可用。 |
| **证据不足** | 可判定行 3242/3464（93.6%）；完全可判定批次 39/44；5 个批次因缺 `sandbox_ledger` 一行都判不了。**这 5 个批次不作任何结论。** |

## 4. 历史制品核对（`cf0e25c`，不作为当前验收）

本节保留前期制品证据。当前测试与构建对象为 `19551f7`，schema 水位为
`031-cli-ui-approval`，不能用下方的030身份替代。
当前三包身份、976个源码文件逐字节核对、配置隔离构建及六个交付文件的哈希见
[当前验收及机器回执](2026-10-03-eval-closure-acceptance.md)。
配置隔离制品位于 `dist/acceptance-public-19551f7/`，与原内部策略制品分开保存。

历史验收基线 `cf0e25c` 的 `npm run verify` 复跑：**13/13 全绿，319.99 秒，退出码 0**
（Node 2342/2342、WebUI 572/572、探针 19/19）。
`npm audit --omit=dev` 由 high 4 / moderate 1 降为 **0 vulnerabilities**。

`dist/` 六个文件齐全。构建身份经**重新解包实测**，macOS/Linux、Windows、源码三个制品与 manifest 四方一致：

```
build_id            sha256:56a1638292a2fce4e9cd6837a69ce075
source_revision     cf0e25cc714d4d40813211bd509a1022fc39eaaf
schema_max          030-recall-approval
schema_fingerprint  sha256:925455d9e3d1cfd296dc53376c4eefdc53210a3ddb300c3ac7b7418a7fce7371
```

macOS/Linux 包与 Windows 包的 `build_kind` 为 `user`，源码包为 `source`，而三者 `build_id` 相同——
这正是 `build_id` 刻意排除 `build_kind` 的设计意图，实测确认。

**这次重建本身就是 U7B 的实证。** 上一轮验收时（制品构建于 `f1e2665`）`build_id` 是
`sha256:1b7b…`；本轮在同一版本号 `1.17.10`、同一 `schema_fingerprint` 下重建，
`build_id` 变成 `sha256:56a1…`。**同一个 1.17.10 确实存在两个互不冒充的身份**，
而 `schema_fingerprint` 保持不变，因为迁移水位确实没动。

这正是 U7B 要解决的问题：版本号只说明「打算发哪个版本」，不说明「这些字节是什么」。
若没有 `build_id`，用户报出「我装的 1.17.10 出问题时」无法区分这两个构建；
现在可以。

`last-formal-release.json` **未改动**——按 SOP 规定本地发版安装不得前进该状态文件。

## 5. 风险

| 风险 | 说明 |
|---|---|
| `dist/` 含真实企业私有策略数据 | `policies/` 目录权限 700、内含真实企业策略。已 gitignore，**不得按现状分发**。 |
| 15 处硬编码本机路径已修，但门禁覆盖有限 | 新增 `test/script-path-portability.test.js` 只扫 `scripts/`；`test/` 与 `src/` 中的 `/Users/…` 是脱敏夹具，不在扫描范围是有意的。 |
| 依赖升级触及产品运行时 | U6 把 fastify 升到 5.12.5，WebUI 服务端在运行时使用它。本机 572/572 通过，但三平台实机未验（见 §6）。 |
| U5 的真人验收仍有边界 | 当前改动已通过新自动化门禁；真人UI点击、Coremail在线回读与跨平台实机未验，见当前记录。 |
| 内部评测模块分发 | `3ec76ef` 已排除安装包并保留源码包；实际制品回归2/2。职责拆分仍 deferred。 |

## 6. 未验证项

- **Linux / Windows 执行、实机安装与 `build-info.json` 回读**。当前实测为
  macOS/arm64，Node22.16.0全量兼容及Node24.21.0完整门禁通过。
  当前仓库没有Git remote，也未取得远端CI结果；当前分支不匹配push触发规则。
  需先指定CI仓库或测试环境，再按授权执行，不能以工作流矩阵代替通过证据。
- **旧发行安装器遇新schema及跨平台连续恢复**。Node22/24的合成文件库已验证
  WAL安全备份、030→031、升级前后恢复、unknown不重发，以及旧源码CLI拒绝新schema。
  这不等于旧发行安装器二进制或Linux/Windows实际执行，限制见当前验收。
- **真人UI批准与Coremail在线回读**。已有自动化验证不能代替用户在场验收。
- **真实用户交付、打标、推送与发布**：均未授权，未执行。
- **真实模型批次**：未授权，未执行。
- **生产数据库迁移**：未授权；旧测试隔离遗漏误执行031并创建4条 pending测试请求，已只读核查无投递attempt，未擅自回退，见当前记录。
- **真实邮件发送**：未授权，未执行。

## 7. 回退条件

本轮提交仅在本地，精确清单以 Git 历史及当前交付记录为准，不固定易漂移的提交总数。
`last-formal-release.json` 未前进；代码回退与实际数据库恢复必须分别评审。

### 7.1 整体回退

```bash
git branch backup/takeover-2026-10-03   # 先留一份可回到的现状
```

**不要在本检出目录直接 `git reset --hard`。** 当前工作区存在他人未提交的**受跟踪**修改
（`issues/2026-10-02/052-*.md`、`issues/2026-10-02/README.md`、`issues/INDEX.md`），
`reset --hard` 会连同这些改动一起丢弃，而它们不属于本轮、也未被本轮暂存。
未跟踪文件（`.worktrees/`、`issues/2026-10-02/056-058-*.md`）不受 `reset --hard` 影响，
但受跟踪修改会丢。

安全的做法是在独立 worktree 上回退，共享目录保持不动：

```bash
git worktree add /tmp/zy-mail-takeover-revert backup/takeover-2026-10-03
# 在该 worktree 内检视，必要时再 git revert 或重建分支
```

前置条件：`git status` 中除他人未提交改动外无待保内容。这些改动全程未被本轮触碰。

### 7.2 历史单元的代码回退候选

下表仅定位前期代码单元，不能直接作为当前031数据库的恢复步骤。
回退前须在独立检出目录确认目标代码、schema兼容性、批准状态及全部attempt；
当前库或曾发生真实投递的库不能仅通过恢复旧备份获得再次发送的机会。
完整一致备份、兼容制品及unknown对账缺任一证据时，停止实际恢复并提交方案。

| 触发条件 | 独立检出目录内评审的候选 |
|---|---|
| 三平台安装后 schema 迁移行为与 `schema_max` / `schema_fingerprint` 不符 | 先定位身份生成或迁移行为的差异；`3af1380`、`e9fd77d`为身份相关提交。仅回退身份字段不证明迁移恢复；修复后在新制品目录重新构建并验收 |
| WebUI 服务端在 fastify 5.12.5 上出现运行时回归（572/572 之外） | `git revert ae8147d`，lockfile 回到 fastify 5.12.4 等原版本 |
| 探针在 Linux/Windows 上仍解析失败 | `git revert 6ac288b`，注意该提交同时包含空断言修复，回退会**恢复空断言通过**，优先改为只回退路径部分 |
| 知识命令错误信息被认为误导 | `git revert e509c2d`（仅改错误文案，无 schema 影响） |
| 新判分器结论与人工判断系统性不一致 | `git revert 9b9f7ad dd2b346` |
| A/B 恢复语义仍不正确 | `git revert 2ee505e` |

### 7.3 零运行时风险

`e102a52`（U8A 离线重判）、`a0bda27`（U4 规格）、`9c70570`（基线）以及全部文档提交
**不进入产品运行时路径**。它们只影响离线评测输出与文档，可随时回退或改写，
无需考虑用户侧影响。`revalidate-batches.js` 的重判输入哈希保护也保证了回退不会污染既有证据树。

### 7.4 不可回退项

`issues/2026-10-02/` 下的他人未提交改动全程未被本轮触碰，也未被暂存，因此不在任何回退范围内。
实际库中旧测试遗留的四条请求及草稿也不由代码回退处理；其有界清理方案见
[UI批准交付记录](2026-10-03-ui-approval-delivery.md)，仍需单独授权并在操作前重新核对状态。

## 8. 仍需决定或授权的事项

| 项 | 状态 | 建议 |
|---|---|---|
| **U5 UI 人工批准** | 本机自动化验收完成 | CLI 保留内容及批准后投递入口，批准只在 UI；真人验收另安排 |
| **4条实际库测试记录** | 待单独授权清理 | 先WAL安全备份、核对无attempt，再撤销精确请求并软取消草稿，保留审计与031 |
| **R1-b agent-eval 包归属** | 已采纳、已提交 `3ec76ef` | 同仓内部模块；npm/用户安装包排除，源码包保留 |
| **U8B 定向补测** | 规格已补，预算待授权 | 三处未分类均为功能失败`artifact_draft_missing`，已归类；见[补测规格](../specs/agent-entry-release-acceptance-v2.md)，模型未运行 |
| **知识域 R2** | 已排期，未实施 | ISS-055 → 057；056独立评审，058依赖053检索可用；代码实现与生产迁移分别授权 |
| **R1 模块拆分** | 已勘察，deferred | 真问题是 `codex-exec-runner.js:1337-1863` 的 527 行闭包；顺序 B 脱敏 → C 轨迹 → A 隔离 → D 装配 |

## 9. 文档漂移：已发现并修复

发行 SOP 与检查单都写「10 项」门禁，实际是 **13 步**。该漂移最初记入
[release-acceptance.md](/Users/example-user/Documents/Zy-Mail/docs/reports/2026-10-03-release-acceptance.md) §9，
本轮已修复：以 `scripts/verify.js` 的 `steps` 数组为准重写为 13 步表格，并注明**以代码为准，不要以文档为准**。

重写时发现旧列表并非步骤清单而是覆盖摘要，逐条回到源码重新归属，纠正了两处错误：

- ISS-048 版本号载体一致性实际在**测试套件**内（`test/release-version-consistency.test.js`），
  不在 `verify-release.js`；
- `0755` 是 `build-release.js` **设置**安装脚本权限，不是 `verify-release.js` 的检查。

另有一条「文档与参考链接完整性」在 `scripts/` 与 `test/` 中找不到对应实现，已从文档中移除而非原样保留。
这不代表该检查不存在于别处（如 `docs:build`），但在找到实现前不应把它写成门禁项。

### 构建身份此前无任何文档

U7B 让 `build-info.json` 成为每个可安装包内的必需制品、让 manifest 的 `build` 段成为强制校验项，
但 `build-info` 这个词**只出现在源码、测试与构建脚本里**，不在任何面向操作者的契约文档中。
按 SOP 发布的人不会知道它存在，更不会去核对四方 `build_id` 是否一致。

已在 SOP 步骤 6 补入核对步骤，其中每条命令都对着真实 `dist/` 制品实跑过——
macOS 自带 bsdtar 不支持 `--wildcards`、`unzip` 的 `*` 不跨 `/`，
想当然的写法会在真正执行发布的那台机器上失败。
