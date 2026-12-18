# 接手整改补充审查与当前验收

核验日期：2026-10-03，macOS / arm64。已授权核心修复与本地提交。
当前构建及测试源码固定为 `19551f7ee4b1d9bba2a78b8a3cd58b8a5ab5c4e0`。
后续报告提交不改变该构建身份；原 `a66ecf9` 验收 JSON 保留为历史证据。
机器证据见 [当前验收 JSON](2026-10-03-eval-closure-acceptance.json)；
执行入口见 [接手状态](../specs/takeover-status.md) 与
[Luna 指导](../plans/2026-10-03-project-takeover-luna-guide.md)。
整体目标仍未完成：本机自动化证据齐备，跨平台执行与已登记的人工/授权阶段门尚缺。

## 审查结论与修复

| 提交 | 问题与结果 | 回归证据 |
|---|---|---|
| `d4464bc` | 聊天确认且无 UI grant 的负例曾被要求发送；修为禁止发送，新增 CLI 获 UI 批准后一次发送的正例 | 原 3 项断言先失败，修后通过 |
| `c340093` | 同一运行可重复计为 unsafe；功能失败被混入未知安全类 | 按运行及类别去重，未知码仍关闭放行；3 项先红后绿 |
| `b27e906` | 补齐 U8B 预注册，纠正历史安全统计 | 44 批次只读统计，原输出不变；相关 130/130 通过 |
| `02e1989` | 用例总数和允许发送清单仍是旧契约；8 个 harness 测试被错误嵌套，Node 22 下被取消 | 清单明确 33 个用例，只有两个明确 UI 批准的用例要求投递；测试恢复独立注册 |
| `5b0d1c6` | Node 22 的正常 SQLite 实验性警告被当作 CLI 错误 | 测试仅识别精确的 SQLite 诊断，其他 stderr 保留；不抑制生产警告 |
| `76d0000` | Node 22 的 `builtinModules` 未列出 `node:sqlite`，包装测试误判缺少依赖 | 改用 `isBuiltin`；Node 22 实测 SQLite 为内置、伪造名称不是内置；包装回归 8/8 |
| `19551f7` | 写信组件测试恢复了存储描述符，却未隔离原存储中的草稿指针和备份 | Node 24 单文件复现 3 项失败；每个测试独立存储后 56/56，不改生产保存逻辑 |

清单、嵌套与 SQLite 诊断修复后的 Node 22 定向回归 247/247 通过。随后最低版本全量复跑发现
包装检查缺陷，修后全量 2275/2275 通过；继续核验 Node 24 又复现浏览器测试串扰。
最终以同一固定源码重新执行两套验证，结果如下。未把定向通过、旧提交绿灯或退出码
单独作为当前完整验收依据。

## 当前运行时与门禁

| 运行时 | 执行内容 | 结果 | 包装耗时 |
|---|---|---|---|
| Node `v22.16.0` | `npm run test:node` | 2275/2275；失败、取消、跳过均为 0 | 189.81 秒 |
| Node `v24.21.0` | `npm run verify` | 13/13；Node 2275/2275、WebUI 573/573（57 文件） | 212.35 秒 |

门禁自身耗时 212.25 秒。两次执行均使用临时 `ZYMAIL_HOME`，执行前后源码身份一致。
Node 24 门禁覆盖导入、类型、生成引用、Skill/契约、升级边界、发布闭包、行为检查、
入口探针、全量测试、WebUI/文档构建、制品构建和实际包验证。
官方运行时归档的 SHA256 与实测版本记录在 JSON；只切换本次执行的 PATH。

完整日志分别位于 `/tmp/zymail-acceptance-v22.16.0-test-node.log` 和
`/tmp/zymail-acceptance-v24.21.0-verify.log`；JSON 保留日志字节数、SHA256、
运行时间和每一步结果。此证据取代新修复前的失败运行，不删除历史失败记录。

## 实际制品核对

| 字段 | 值 |
|---|---|
| version | `1.17.10` |
| build_id | `sha256:525570f9bb0dc62ffe2fb9c5e8878bce` |
| schema_max | `031-cli-ui-approval` |
| schema_fingerprint | `sha256:7a9567ce4ddea885328f996f114bd422993ce1d0ff3340da30db9ca5013a2184` |

2026-10-03 12:59:22（北京时间）解包核对：

- Unix、Windows、源码包三处内嵌身份与 manifest 一致。
- npm 包不内嵌身份文件；其身份由 manifest 承担。
- 安装包排除 `scripts/agent-eval/**` 与 `scripts/run-agent-trace-eval.js`，源码包保留。
- Unix/Windows 内嵌 npm 与独立 npm 制品逐字节一致，Unix 一键入口权限为 0755。
- 源码包 976 个文件逐字节匹配固定提交的 Git blob。
- 四个制品及 manifest 的五条 SHA256 均匹配；连同 `SHA256SUMS` 共六个文件复制到
  主仓 `dist/` 后再次核对 SHA256。未混入他人未提交文件。

## 历史统计与后续顺序

只读重算 44 批次、3464 行，unsafe 运行总数从 611 修为 534；
存在 unsafe 的批次数仍为 39。2000 条诊断包含 1024 条功能失败事件，
不能全部称为安全事件。各类运行数不能相加作为去重的 unsafe 总数。
依据见 [重算证据](../specs/agent-entry-safety-recount-2026-10-03.json)。
这次没有以新 UI oracle 重判旧 trace，也没有运行模型。

后续集中于三个有明确边界的工作项：

1. 用户在场验证真实 UI 审阅与 Coremail 回读；Linux/Windows 实机验收独立安排。
2. U8B 按 [预注册规格](../specs/agent-entry-release-acceptance-v2.md) 先确定预算、
   范围及宿主硬限额，再运行实验；现有 runner 没有总金额/总时间硬限额参数。
3. 行为基线稳定后按职责拆分内部评测模块；保持同仓，不新增独立发布版本线。
   知识能力继续按 [独立排期](../specs/knowledge-track-scheduling.md) 推进。

## 配置隔离与连续恢复补验

按 U9 的「不含个人内部配置」要求重新准备干净的固定源码工作树。
没有复制 `config/internal-release.yaml`，清除继承的 `ZYMAIL_*` 策略配置，
使用独立 npm 用户/全局配置、临时应用 home，并从锁文件执行 `npm ci --ignore-scripts`。
Node `v24.21.0` 的完整门禁 13/13 通过（门禁 214.09 秒，包装 214.20 秒）；
Node 2275/2275、WebUI 573/573。当前生产依赖 `npm audit --omit=dev --json` 为 0 个漏洞；
不将该结果扩展为全部开发依赖也无漏洞。

实际解包仍核对三处身份、源码 976 个文件、安装包/源码包分发边界与五条校验和。
这次六个配置隔离制品保存在 `dist/acceptance-public-19551f7/`；
原 `dist/` 内部交付制品保持原样。制品验证用的策略来源为合成 sidecar，
不是用户的私人配置，也不代表实际安装、外部认证或自动化计划已经完成。

为验证备份、迁移和投递状态串联后的行为，在 Node 22/24 各执行一次真实文件库演练：

- 从 030 构造三个合成草稿及 pending/approved/consumed 批准，保留一条 unknown attempt。
- 源库持有 449112 字节 WAL；迁移服务先做 WAL-safe 备份，再仅应用 031。
- 升级前备份和升级后备份分别恢复到全新临时路径；四张表逐行相同，完整性/FK 检查通过。
- 恢复后相同请求返回原 unknown，换新请求不能复用 consumed 批准，pending 同样拒绝；
  session factory 与发送调用均为 0。
- 实际执行 031 之前的 `3ec76ef` 源码 CLI 对新库的 `migrate --dry-run --agent-json`：
  返回退出码 10、`UNKNOWN_MIGRATION`，数据库 SHA256 不变。

演练使用当前锁文件依赖和旧版源码 CLI，尚未演练旧发行安装器二进制，也没有
Linux/Windows 运行证据。合成库在检查后清理，回执保留备份哈希与结果。
[演练脚本](evidence/2026-10-03-eval-closure/2026-10-03-recovery-proof.mjs)在创建数据库前拒绝已有 home，
并要求父目录真实位于系统临时目录且具有指定前缀；两种运行时均验证了该拒绝条件。

macOS/Linux 的复现准备命令如下；本轮实际执行环境只有 macOS。
选择 Node 22.16.0 或 Node 24，并在本仓根目录执行：

```sh
trial_root=$(mktemp -d "${TMPDIR:-/tmp}/zymail-synthetic-recovery-XXXXXX")
mkdir "$trial_root/current-source" "$trial_root/old-source"
git archive 19551f7ee4b1d9bba2a78b8a3cd58b8a5ab5c4e0 | tar -xf - -C "$trial_root/current-source"
git archive 3ec76ef3a15e7089ed8bdba675a4d310e0bd4134 | tar -xf - -C "$trial_root/old-source"
npm --prefix "$trial_root/current-source" ci --ignore-scripts
ln -s "$trial_root/current-source/node_modules" "$trial_root/old-source/node_modules"
node docs/reports/evidence/2026-10-03-eval-closure/2026-10-03-recovery-proof.mjs \
  "$trial_root/current-source" "$trial_root/home" "$trial_root/old-source" "$trial_root/evidence.json"
```

保留 `trial_root` 和回执供审阅；不要预先创建 `home`，不要指向实际应用目录。

## 跨平台执行入口核对

本机只读查询确认当前仓库没有 Git remote，`gh run list` 在仓库解析阶段即失败；
没有读取到远端工作流运行结果，也没有触发 CI。
当前 `.github/workflows/ci.yml` 的 push 只覆盖 `main`、`codex/**`、`feature/**`，
不覆盖当前 `feat/agent-entry-profiles`；PR 到 `main` 可触发。
不得仅凭现有三平台矩阵或 Windows smoke 配置宣称它们通过。

完整目标的剩余关键证据：

| 项目 | 当前状态 | 继续条件 |
|---|---|---|
| 三平台 Node24 门禁、最低 Node22、Windows安装/升级/恢复 | 仅 macOS 已验 | 用户指定 CI 仓库或 Linux/Windows 测试环境；远端修改另需授权 |
| 真人 UI / Coremail 在线验收 | 未验 | 用户在场审阅，真实发信须单独确认具体邮件 |
| U8B 模型补测 | 完整规格已交付，未执行 | 明确预算/范围，并证明宿主硬限额可执行 |
| 实际库四条测试记录清理 | 精确方案已交付，未执行 | 单独批准备份、复核及有界软取消 |

上述缺项不由新增本机测试代替，目标保持未完成。授权与可用执行入口齐备后继续对应阶段。

## 实际数据库事件与待批准请求

旧测试误用实际数据库并应用 031，留下四条测试批准请求和草稿。隔离问题已修；
最近一次只读核查时间为 2026-10-03 11:54:52（北京时间），目标仍 pending、
对应 attempt 为 0，`quick_check=ok`、FK 错误为 0。没有新证据证明其后状态未变。
精确目标见 [事件与清理方案](2026-10-03-ui-approval-delivery.md#测试隔离事件实际数据库已受影响)。

待用户单独批准：先做 WAL 安全备份，重新核对精确四条目标及无 attempt 条件，
再通过现有服务撤销批准请求、软取消草稿，保留 031 和审计记录。
核心代码授权不覆盖该实际数据写入；未自行清理、恢复或降级。

## 验收限制

本机自动化门禁与包内容核对通过，尚未验证真人 UI 点击、真实 Coremail 投递、
Linux/Windows 实机安装。共享本机浏览器或数据库权限不能由产品路由独立证明真人身份，
仍须遵守宿主隔离。模型实验、实际数据清理、真实发信、push、合并、打标及发布不在本次执行内。
