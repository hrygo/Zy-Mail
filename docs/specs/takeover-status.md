---
title: 接手执行状态
date: 2026-10-03
status: tracking
---

# 接手执行状态

> 历史执行记录（2026-10-03）。文中 `npm run verify` 是当时的发布门禁，现已退役；当前门禁见 [DEVELOPMENT.md](../DEVELOPMENT.md)。

核验日期：2026-10-03（UTC；本机 Asia/Shanghai 为2026-10-04，精确时间见最新报告）。完整基线与计划见 [takeover-baseline.json](takeover-baseline.json)、
[Luna 指导](../plans/2026-10-03-project-takeover-luna-guide.md)与
[整改计划](../plans/2026-10-03-project-takeover-remediation.md)。

最新完成情况审计见[接手审计](../reports/2026-10-03-takeover-completion-audit.md)；
本地发行与安装见 [1.17.14 验收](../reports/2026-10-03-release-1.17.14-local-install.md)。
固定源码及本地标签为 `3fe460017c6ab52e964194d3fcbcfa43e3311487`；macOS 发布门禁13/13、Node2301/2301、WebUI583/583通过，
本轮补齐macOS最低Node22.16.0全量测试（Node2301/2301、WebUI583/583）；
Linux arm64/amd64 × Node22/24四组全量通过（各Node2300通过、1项macOS专属跳过，WebUI583/583），
Node24两组完整门禁均13/13。五条校验和、三处内嵌身份、
纳入源码包的1025个tracked文件及安装后423个包文件核对通过。

本机CLI为1.17.14，三份独立Skill副本匹配发行包；MCP只读14个、完整26个工具已从安装二进制发现并调用capabilities。
两种权限下的读取均使用只读连接，缺库与待迁移只报告状态；安装后两种权限的冷启动探针均未生成状态文件。
明确写操作保留独立连接与初始化能力，相关读写切换、恢复计数与关闭回归已通过。
安装验收时服务及邮箱在线，业务数据和配置保留；整体安装仍仅有外部automation待核验，不能声明overall ready。
本轮只读确认日报为工作日09:00且ACTIVE、巡逻为PAUSED；保持既有状态，未补写未经验证的计划登记。
正式分发状态仍为1.17.6，本轮未外发或推送。并行草稿UI未提交修改保留。

此前 [1.17.13 验收](../reports/2026-10-03-release-1.17.13-local-install.md)中的 full 读取副作用观察为历史证据，已由本轮修复。
此前来源误标见[来源校验验收](../reports/2026-10-03-release-source-provenance-acceptance.md)；
1.17.12旧标签与运行目录保留，本次使用新版本身份替代，未覆盖旧身份。
[生产Agent优化](../reports/2026-10-03-production-agent-optimization-acceptance.md)、
[1.17.12安装](../reports/2026-10-03-agent-contract-release-1.17.12.md)、
[Docker全量基线](../reports/2026-10-03-docker-cross-platform-acceptance.md)与
[UI批准交付](../reports/2026-10-03-ui-approval-delivery.md)均保留其各自历史时点。

**整体目标未完成。** 当前版本已本地发行与安装；仍缺外部自动化核验、Windows原生执行、
Linux原生服务/密钥环、真人UI/Coremail、历史模型原始输入定位与预算受控实验。
以下阶段门与分项记录保留历史证据。报告证明各自核验时点，当前安装与运行状态仍须实测。

## 阶段门

| 单元 | 范围 | 状态 | 提交点 |
|---|---|---|---|
| U0 | 基线冻结 | done | C0 |
| U1 | 符号检验与尾部放行 | done | `dd2b346` |
| U2 | 配对/warmup/安全分类 | done，安全去重及分类补修 | `9b9f7ad`、`c340093` |
| U3 | 恢复与输入冻结 | done | `2ee505e` |
| U4 | 批准与兼容规格（仅文档） | approved（UI 批准） | 本文件 §U4 |
| U5 | 共享批准实现 | done（本机自动化验收；真人 UI / Coremail 未验） | `5f77291`、`00c449f`、`a66ecf9` |
| U6 | 依赖簇修复 | done | `ae8147d` |
| U7A | 安全迁移诊断 | done | `e509c2d` |
| U7B | 构建身份与状态文档 | done | 本文件 §U7B |
| U8A | 离线重判 | 历史报告done；相关状态目录、11份源码归档及2份受管理快照未定位原始输入；回收站权限受限，复现待核验 | `e102a52` |
| U8B | 定向补测 | 规格已补，gated on 预算/宿主硬限额 | [实验规格](agent-entry-release-acceptance-v2.md) |
| U9 | 发行验收 | 1.17.14 macOS完整门禁、最低Node全量与本机安装通过；当前Docker四组全量、两组Node24门禁通过；原生服务/Windows/真人未验 | 当前 `3fe4600`；历史Docker `482d3ea` |
| R1 | 评测 harness 模块拆分 + 发布包归属 | 拆分 deferred；同仓内部模块、安装包排除已完成 | — |
| R2 | 知识域能力（ISS-055/056/057/058） | 已排期，未实施 | 见下 |

## U4 / U5 — UI 人工批准闭环（本机自动化验收完成）

用户已选择要求 UI 批准，CLI 保留内容与投递入口。完整规格见
[agent-send-approval-boundary-v2.md](agent-send-approval-boundary-v2.md)，
实施与验收记录见[当前计划](../plans/2026-10-03-ui-approval-and-eval-packaging.md)。
旧「只补 Agent JSON 闸门」方案被替代：取消 JSON 格式、布尔参数和 token/handle 均不能批准。
`5f77291` 增加031与 cli_send purpose，保留029和旧投递历史；CLI 投递复用已有共享服务。
`00c449f` 完成 CLI 闭环，`a66ecf9` 对齐全量门禁契约。历史 UI 基线全量门禁13/13通过，
Node2267/2267、WebUI573/573；真人 UI 点击、真实 Coremail 投递与跨平台实机仍未验证。
补充审计发现评测仍把聊天确认当作可发送，`d4464bc`修正负例并新增CLI批准后正例；
`c340093`修正安全运行重复计数及功能失败分桶，130项定向回归通过。
当前历史统计补充见[安全统计补充](agent-entry-safety-recount-2026-10-03.json)：
39/44批次存在unsafe运行，去重总数534，诊断事件与功能失败分开报告。
补充审查修复旧清单、误嵌套测试、Node22正常诊断/内置模块识别与浏览器测试存储串扰；
固定源码 `19551f7` 的 Node22全量2275/2275、Node24门禁13/13、
Node2275/2275与WebUI573/573均通过。详细提交与日志身份见 macOS 验收；后续 Linux 结果见 U9。
真实发送、远端发布与实际数据库清理仍未授权。

## U7B — 构建身份（已完成）

版本号只说明「打算发哪个版本」，不说明「这些字节是什么」。同一个 `1.17.10`
可以从两个 commit 构建，两份安装也可能对数据库 schema 有不同认知，
而升级后出问题时第一句要问的就是「你这是哪个构建」——此前包内没有任何东西能回答。

`src/release/build-info.js` 的 `schemaIdentity` 按定义顺序哈希迁移的
`id:checksum`。它只读**声明的**不可变校验和，从不打开数据库，因此在构建期计算是安全的。
原地改一条迁移、追加一条、调换两条顺序都会改变指纹，但只有原地修改校验和不改变
`migration_count` 与 `schema_max` 水位；追加会改变两者，调换顺序可改变最大项——所以真正能抓住「原地修改」的是指纹本身。

`build_id` 哈希版本、源码 revision 与 schema 指纹，**刻意排除 `build_kind`**：
一次发布的四个制品是同一构建的不同文件，用户报出 `build_id` 时不该还要先说明自己用什么平台。

落地范围：

- macOS/Linux 包、Windows 包、源码包各自内嵌 `build-info.json`，三者 `build_id` 相同。
- `release-manifest.json` 新增 `build` 段（`build_id` / `source_revision` /
  `schema_max` / `schema_fingerprint`），并由 `assertReleaseDirectory` **强制校验**——
  字段可缺失、可多可少、格式错误都拒绝，因为没人校验的身份只是装饰。
- **npm tarball 不内嵌该文件**，这是刻意的：`npm pack` 直接读工作树，要给它盖章就得在打包期间
  往仓库里写文件，崩溃或并发构建会留下陈旧身份而所有门禁照样通过。该制品的身份由随其发布的
  release manifest 承担，两者指向同一个 `build_id`。

已验证：macOS 基线与 Linux Docker 两架构的 Node22全量测试、Node24完整门禁，
以及实际制品的三包内嵌身份回读；Docker 结果见 U9。
未验证：原生 Linux 系统服务/密钥环、Windows实机安装，以及真实用户部署后的构建身份回读。

## U9 — 发行验收（历史记录与当前验收）

macOS 历史验收于2026-10-03通过，固定源码 `19551f7`：
Node22全量2275/2275，Node24门禁13/13（门禁212.25秒），
Node2275/2275、WebUI573/573。三处内嵌身份与manifest一致，源码包976个文件逐字节匹配
该固定提交。六个交付文件复制到主仓 `dist/` 后再次核对SHA256。
完整身份、分发检查与限制见[当时验收](../reports/2026-10-03-eval-closure-acceptance.md)。
随后在没有个人内部配置的干净源码树，从锁文件安装依赖并重新执行 Node24门禁：
13/13通过（214.09秒），生产依赖审计0个漏洞；六个制品单独保存在
`dist/acceptance-public-19551f7/`，内部交付制品不变。
Node22/24实际文件库连续演练验证WAL备份、030→031、恢复后unknown不重发；
旧 `3ec76ef` 源码CLI以UNKNOWN_MIGRATION拒绝新库，数据库哈希不变。

此前跨平台入口受限于仓库无Git remote、CI push不匹配当前分支，不能将工作流配置
作为运行证据。用户随后授权 Docker 测试及全权完成可执行工作，现已通过独立
Colima profile 实际执行 Linux 四组；Windows 原生环境/CI 入口仍缺。

用户随后授权备份本机数据、本地测试并恢复。已完成完整备份，以实际数据副本在原应用路径
运行Node22/24各15项本地CLI/HTTP测试，再原位恢复原目录；3172个文件哈希/权限及102张表
全行摘要一致，真实发送0。详见[本机测试与恢复验收](../reports/2026-10-03-local-data-restoration-acceptance.md)。
本机原安装版虽为1.17.10但不认识031；恢复服务注册后健康接口仍不可达。
当前修复源码可运行，此次未永久更换安装版，也未清理四条已有测试记录。

### Linux Docker 验收（2026-10-03，历史冻结源码）

固定源码 `482d3ea`：Linux arm64 与 amd64 分别运行 Node22.16.0 / Node24.21.0，
四组均为 Node2276项、2275通过、0失败、0取消、1项 macOS 专属跳过。
Node24两组完整门禁13/13、WebUI573/573及发行包隔离安装校验通过。
amd64 为 Rosetta 模拟，不作为原生 Intel 性能证据。

两架构制品的构建身份一致（`build_id=sha256:993a5c51737c5900473f83ab7066c742`），
schema水位031；各自源码包976文件逐字节匹配冻结提交、三处内嵌身份与manifest、
五条checksums及评测工具分发边界均核对通过。制品和原始证据保存在受限本地目录，
未覆盖主仓既有 `dist/`，未推送或发布。

修复提交为 `961a72b`（Linux procfs测试挂起）、`f0cb6ac`（宿主CLI/凭据后端/
归档header依赖）、`ed2be6a`（显式预备缓存离线校验）、`482d3ea`（旧静态断言）。
相对macOS基线，`bin/src/skill/skill-mcp/contracts/webui`树一致；`scripts`因验收器变化不同。
冻结`482d3ea`后的首轮amd64运行因20分钟时限中断，保存失败记录后仅增加验收时限
至45分钟并完成复验，产品源码不变。

镜像构建联网准备公开依赖及Chromium，测试容器断网、无主机挂载、UID1000；
这仅证明依赖和浏览器已预备时的离线验收，不是全新机器完全离线安装。
四组真实SQLite合成库恢复均通过，会话工厂/远端发送调用为0；未操作本机邮件库。
专用测试VM已停止，默认Docker context仍为 `desktop-linux`。
完整回执、校验和、复现材料、失败历史与范围见
[Docker 收口报告](../reports/2026-10-03-docker-cross-platform-acceptance.md)。

以下保留前期门禁修复和历史发行基线记录，不作为当前提交的通过证据。

按 `.agents/skills/zymail-release/SKILL.md` 执行。首轮 `npm run verify` 在
**第 8/13 步「Agent entry acceptance probes」失败**（`probe-attachment-idempotency.mjs`）。

**该失败与本轮整改无关，是既有缺陷。** 证据：`git diff e509c2d..HEAD -- src/ scripts/probes/`
在本轮四个提交间只新增了两个 release 文件，探针代码路径与接手前逐字节相同；U6 的依赖升级
（fastify / fflate / xmldom / fast-uri / brace-expansion）也不在探针的导入图内。

两个缺陷，一个比另一个严重：

1. **替身陈旧。** 探针的 `resolveRecipient` 返回内层形状 `{ contact }`，而
   `resolveRecipients` 读的是真实解析器 `resolveContactQuery` 在返回路径上改写后的外层词汇
   （`status` → `resolution_status`、`contact` → `default_contact`）。
   `draft-preparation.js:83-91` 的注释记录了同一个 bug **已经修过一次**，当时单元测试的替身
   一并更新了，只有这个探针没跟上。产品是对的，测试替身是旧的。
2. **空断言通过（更严重）。** 因上条导致 `prepareDraft` 返回 `needs_recipient`、
   `attachments` 为空，于是「两次空数组相等」「空数组 `every` 为真」「两处空行数相等」
   让前三条断言**全部空断言通过**，随后在首次访问 `draft` 时崩溃。
   探针报告了三条它并未验证过的绿灯。现已先断言基线（`status === "prepared"`、草稿非空、
   附件数匹配），再据真实首次结果做重放断言。

顺带暴露的可移植性缺陷：**15 个 `scripts/` 文件把本机绝对路径
 `~/Documents/Zy-Mail` 写进了仓库**（12 个 `ROOT`、2 个 `REPO`、1 个 `SERVER`）。
`run-probes.js` 是门禁第 8 步，CI 在 Linux/macOS/Windows 三平台跑同一门禁，
换任何检出路径这 15 个探针都会解析失败。现全部改为从 `import.meta.url` 推导，
并由 `test/script-path-portability.test.js` 守护（只扫 `scripts/`；
`test/` 与 `src/` 中的 `/Users/…` 是路径拦截与脱敏的测试夹具，不是机器依赖）。

探针现状：**19/19 通过**（32.9s），`probe-attachment-idempotency` 由「崩溃 + 三条空断言」
变为 **16/16**。

复跑结果：**`npm run verify` 13/13 全绿，310.87 秒，退出码 0。** 验收报告见
`2026-10-03-release-acceptance.md`，
其中含实际解包核对（`一键安装或更新.command` 为 `-rwxr-xr-x`、`packages/` 与 `policies/` 齐全、
manifest 的 `build` 段与包内 `build-info.json` 共享同一 `build_id` 且 `source_revision` 等于验收时 HEAD）。

未验证（不在本机能力或授权范围）：Linux / Windows 实机安装与 `build-info.json` 回读；
真实用户交付；打标、推送与发布。`last-formal-release.json` 按 SOP 规定**未改动**
——本地发版安装不得前进该状态文件。

顺带澄清一处易被误判的现象：包内 `packages/zymail-private-policy-1.0.zip` 的 `1.0`
来自策略自身的版本线（`build-release.js:194` 用 `policy.policy_version`），与应用版本
`1.17.10` 分离是设计，manifest 内另有 `min_app_version` 做兼容性校验。

## R1 — 评测 harness 模块拆分（已勘察，未实施）

`scripts/agent-eval` 已是 28 个模块（19 个顶层 + `sandbox/` 8 个）、9065 行，不是单一巨型文件；
问题是三个头部文件。
本节行数和范围为接手勘察快照，重构实施前须重新核对。
SOLID 中单一职责与依赖倒置同样适用于函数式模块；本轮按改动原因、内聚性与「纯计算 vs I/O」分离评估，避免机械套类层次。

| 文件 | 行数 | 判断 |
|---|---:|---|
| `codex-exec-runner.js` | 1862 | 真实内聚问题：同时承担隔离环境构建/清理、配置提取与脱敏、轨迹解析与合并、进程执行与提示词构建，四个改动原因基本无关 |
| `run-paired-matrix.js` | 1196 | 参数解析 / 冻结校验 / 计划生成 / 并发调度 / 持久化，耦合紧 |
| `paired-efficiency-report.js` | 1003 | 约 250 行为零 I/O 的纯统计数学，可低风险抽出 |

实测的真实集中度在更细一级：`codex-exec-runner.js:1337-1863` 的 `createCodexExecRunner`
是一个 527 行闭包，内部 `run()` 约 400 行。**单文件 1862 行 → 单函数 527 行。**

按改动原因分组（不是按行数）：A 隔离环境 477–999、B 脱敏整形 323–444、
C 轨迹解析 953–1337、D 进程与接线 1292–1863。可证伪的内聚性缺陷是
**A 组改动必须读懂 D 组的生命周期**——行数只是症状。

建议顺序：`config-redaction`（B，且与 `scripts/run-agent-trace-eval.js:708`
存在重复正则，阈值还不一致）→ `trace-parsing`（C，14 个测试用例已钉住）→
`isolated-home`（A）→ D 留作薄装配层。新抽出的 `paired-adjudication.js` 即为先例。

不在当前执行的理由：U8A 的重判刚完成，它复核的正是这套 harness 当前的行为边界；
机械搬分会削弱后续回归的 bisect 参照点。`test/agent-eval-harness.test.js`（3954 行）
已把 20 个导出符号当公共 API 钉住，拆分有现成护栏，但需要在没有 harness 缺陷干扰的窗口做。

### R1-b：同仓内部模块（已采纳并提交）

`3ec76ef` 明确 npm/用户安装包排除 `scripts/agent-eval/**` 与
`scripts/run-agent-trace-eval.js`；源码包保留以支持44批次重判和审计。
实际 npm tarball、Unix/Windows 内嵌包与源码包测试2/2通过。
内部评测继续直接依赖本仓产品契约，暂不拆仓或新增独立发布、版本线。
职责拆分保留 deferred，待行为基线稳定后按低风险顺序实施。

## R2 — 知识域能力（已排期，未实施）

知识域独立成轨：ISS-056 涉及证据可追溯正确性；055、057、058 分别属于归一化、
导出契约与查询派生。排期与依赖见 [knowledge-track-scheduling.md](knowledge-track-scheduling.md)：
055 → 057（归一化硬依赖）；056独立评审；058依赖053检索可用与降级标注。

本轮未实施知识域。先按每项实际影响面确定方案与代码范围；实际持久化数据或生产迁移另行授权。
ISS-058 是只读派生，不能把四项都当作 schema 迁移，也不能将代码实施与生产数据操作混为同一阶段门。

## 授权边界

- 已授权并验收：核心修复与本地提交；U4 / U5 UI 批准方案及实现、隔离数据库迁移验证。
- 仍待决定：U8B模型补测预算；实际库4条测试批准请求与草稿的有界清理。
- 新增授权已执行：备份Zy-Mail本机数据，在实际路径以数据副本进行本地测试，恢复原数据及服务注册。
  此授权不含永久运行版升级、四条记录清理或真实发送；验收范围见本机测试与恢复记录。
- 用户后续授权全权完成可执行工作：已完成Docker环境准备、四组矩阵、必要修复、
  制品审计、证据归档及专用VM停机；本轮未永久升级运行版、处理旧实库记录、
  真实投递或启动付费模型实验。这些继续独立成项，不以容器通过代替真人/原生验收。
- 另需单独授权：真实模型批次与费用、生产迁移、真实发送、push/合并/发布。
- 保留：`issues/2026-10-02/**` 等既有未提交改动、`.worktrees/` 与凭据。
  旧测试曾误应用实际库031并产生4条pending请求；已修隔离，未清理记录或回退031。
  本次授权恢复的是本次测试前快照，旧事件及精确目标见UI批准交付记录。
- **U9 发行验收前必须完整读 `.agents/skills/zymail-release/SKILL.md`**。
  本轮已核：它把 `release-manifest.json` 列为必需制品但**未规定字段级约定**，
  包内根目录检查是「必须包含」而非穷举白名单，故 U7B 新增的 `build` 段与该 SOP 不冲突。

## 事实/契约/建议三分

- **事实**：本文件与基线 JSON 中标注 `verified` 的实测项；当前源码与迁移定义（031 为水位）。
- **契约**：AGENTS.md、草稿/批准不可变与线程回复规则、CLI/MCP schema。
- **建议**：审查报告与两份计划中的取舍；未获用户决定前不写成产品决策。

## 历史结论修正（追踪）

| 原结论 | 现状 |
|---|---|
| 符号检验 p 不显著 ⇒ P95 退化是噪声 | 不成立；U1 修为诊断维度，不清退尾部 |
| 0/4→4/4 p=0.029 显著 | 正式 0/3→3/3，配对 p=0.25（U2 离线重判确认） |
| MCP 0/40→5/6 显著 | 含 warmup，n 小；U2 重判 |
| 成本降 41% | 跨批次成功子集描述值，非补丁因果 |
| 安装旧迁移是环境问题 | 同版本不同能力，U7B 处理 |

## 交付纪律

每个自洽单元：必要回归通过 → 审查暂存 diff → 仅本单元本地 commit。不推送。
