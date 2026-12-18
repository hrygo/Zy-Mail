# 知识模块 V2 实施完成报告（T31）

- 分支：`codex/knowledge-v2`
- 工程最终提交：`d6792542f9fc57a8b7bccf8e7c6e3a7b06731e95`（T30 收尾：存储门禁接入真实运行路径 + 探针漂移修复）；本报告与验收表的提交在其之上，只含文档与产物
- 任务台账：`docs/plans/2026-10-03-knowledge-v2/tasks.json`（T00–T31）
- 验收表：`docs/reports/evidence/2026-10-03-knowledge-v2/acceptance.json`（由 `scripts/knowledge-v2/acceptance.js` 从产物推导）
- 门禁运行记录：`docs/reports/evidence/2026-10-03-knowledge-v2/gate-runs.json`（逐条命令与真实退出码）

## 一、状态摘要

| 状态 | 值 |
|---|---|
| 工程实现 | 32 项任务全部 `passed`，每项都有真实产物与退出码 |
| 发布门禁 | 见第七节的逐条记录；`ready_to_ship` 由门禁推导，不由人工填写 |
| 真实用户库迁移 | **未迁移**（详见第八节与 `docs/reports/evidence/2026-10-03-knowledge-v2/production-migration-state.json`） |
| 远端 CI | 无 checks（本地等价门禁已逐条运行，不伪造远端结果） |
| 真实模型交互实验 | not_run（无 runner；确定性测试与固定轨迹承担验收） |

工程完成与用户数据切换是两个独立状态：本报告只声明前者。

## 二、存储结论：7 / 51 / 34

命令：`node scripts/knowledge-v2/validate.js`

- 知识域**恰好 7 张表**，整库**普通表恰好 51 张**，34 个退役表名全部不存在。
- 计数不是只做一次：建库后依次调用真实入口（搜索、导出、上下文、附件读取、doctor），
  并在邮件 FTS 重建后再次计数；每个时点都必须成立，未知表与退役表回收一律失败。
- 邮件索引 `emails_fts*` 是唯一允许新增的表家族，显式白名单，单独计数。
- 验收表里 G02 的证据取自 `docs/reports/evidence/2026-10-03-knowledge-v2/gate-runs.json` 中同一条命令的真实退出码与计数。

## 三、回归与三入口

- `npm run test:node`：2161/2161 通过（含邮件捕获、草稿、审批、投递、situation、context、附件路径等核心路径）；该结果在发布门禁运行中于本提交上再次实测（见第六节）。
- `npm run test:webui`：58 个文件 593 项通过。
- 知识验收套件 `node scripts/knowledge-v2/test.js`：最终一次全量运行 **T00–T31 共 508 项全绿**（提交 `cc71d8b`，见 `docs/reports/evidence/2026-10-03-knowledge-v2/T31/result.json`）；另有 T00–T30 的 501 项全绿记录（提交 `d679254`，见 `docs/reports/evidence/2026-10-03-knowledge-v2/T30/result.json`）。
- Agent 入口探针 `node scripts/run-probes.js`：19/19 通过。本轮修掉两处只有最终门禁才会暴露的漂移：
  录制桩仍在发布退役的 `knowledge list/show/find/create/revise`，以及 draft 读 schema 探针直接使用环境里的真实数据根。
- 三入口（HTTP / CLI / MCP）业务结果、授权、错误与副作用经归一化后一致（T29 套件）。

## 四、性能与检索质量：10k 是唯一口径

依据：`performance.md`、`docs/reports/evidence/2026-10-03-knowledge-v2/T28/performance.json`。

- 标准集：固定 seed，10k 条、平均正文 4128 字节。
- S77（10k）：list p95 0.05 ms、search p95 48.34 ms、write p95 33.49 ms、持锁 p95 32.56 ms，均在 100/200/200/100 ms 预算内。
- S78（10k）：Recall@10 = 0.9872，旧版 `b116663` 为 0.9573；过期知识泄漏 0（旧版 15 条），确定性安全/ID 用例 100%。
- 存储成本：10k 语料对应 729.2 MB 库、`knowledge_terms` 3,527,643 行；中文单字+双字索引的直接代价，若需降低属分词契约变更，须单独立项。
- **不做 100k**：按 2026-10-04 的决定，10k 之外不是验收内容，不进 CI、不阻断发布；T28 的套件在最终全量运行中实测的也是 10k。

## 五、已退役与清零

- 旧知识运行时、路由、工具与表清单见 `docs/reports/evidence/2026-10-03-knowledge-v2/T27/residual-work.json` 与 `route-dispositions.json`。
- 运行时不再引用退役表名或退役模块；前端不再请求退役接口。
- 本轮额外清掉的是**测试侧的残留**：验收探针的契约桩仍以旧知识工具面回答，
  现已改为直接读取产品发布的 schema（`schemaForCommand` / `schemaForSubcommand`），
  桩与产品之间不再存在第二份手写契约。

## 六、发布门禁执行记录

命令清单与逐条真实退出码记录在 `docs/reports/evidence/2026-10-03-knowledge-v2/gate-runs.json`（由
`node scripts/knowledge-v2/acceptance.js run-gates` 执行并写入）。下表是**最终提交 `2f59505`（含全部收尾改动）上重跑**的实测值：

| 命令 | 退出码 | 耗时 |
|---|---:|---:|
| `node scripts/knowledge-v2/validate.js --json`（7/51/34，`failures: []`） | 0 | 0.2 s |
| `npm run check:imports` | 0 | 0.2 s |
| `npm run typecheck` | 0 | 0.9 s |
| `npm run validate:skill` | 0 | 0.8 s |
| `npm run check:skill-profiles` | 0 | 0.2 s |
| `npm run scan:sensitive`（`ok: true`，无发现） | 0 | 0.3 s |
| `npm run scan:published`（`ok: true`，无发现） | 0 | 0.9 s |
| `npm run behavior:eval` | 0 | 1.6 s |
| `npm run test:webui`（58 文件 / 593 项） | 0 | 3.5 s |
| `npm run test:node`（2161 通过 / 0 失败） | 0 | 193.4 s |
| `npm run verify`（含探针 19/19、知识套件 508 项、WebUI 与文档构建、制品构建与安装校验） | 0 | 512.1 s |
| `npm run release:verify` | 0 | 11.4 s |

`npm run release:verify` 在隔离环境里安装并启动正式制品，回读它自己创建的数据库，实测：
`epoch: 2`、`knowledge_tables: 7`、`ordinary_tables: 51`、WebUI 健康检查通过、
`sqlite_runtime: ready`、`chromium_launch: ready`、隔离环境已清理。

远端 CI 未运行，`remote_checks` 记为 `none`；不把本地等价结果写成远端结果。

## 七、备份、迁移与回滚（已演练，未对真实库执行）

真实用户库当前是 **epoch 1（v1）**，本次发布检查没有迁移、没有写入、没有删除任何用户数据；
观测方式与结果记录在 `docs/reports/evidence/2026-10-03-knowledge-v2/production-migration-state.json`（以 readonly 打开数据库，
只读 `PRAGMA user_version`）。真实迁移需要用户另行授权后按 `04-离线迁移与切换Runbook.md` 执行：

1. `node scripts/knowledge-v2/migrate.js plan --source <真实库> --work-dir <目录>`
2. `backup`（静默确认后备份，含校验）→ `export` → `transform` → `import` → `index`
3. `verify`（对账与验收哈希）→ `rehearse`（崩溃点注入演练）→ `activate` → `accept` → `enable-writes`

回滚边界：**一旦 V2 开始写入，禁止盲回滚**。先用 `rehearse` 保存 V2 快照与增量，
再依据迁移日志回滚；T25 套件已对激活、断点恢复与有边界回滚做过演练。

## 八、遗留风险与未做项

1. **附件 `parsed_path` 的导入侧归一化**：V2 离线导入按原样搬运 `attachments.parsed_path`，
   而“陈旧绝对路径归一化”只存在于 V1 迁移链的 003。经核对，读取路径
   （`resolveStoredAttachmentPath`）会按 `…/data/attachments/` 后缀把历史绝对路径映射到当前根，
   因此功能等价、无回归；差异只在数据库里保存的字符串形式。若未来需要与 V1 完全一致，
   在 epoch 2 的启动或导入后补一次 `normalizeStoredAttachmentPaths(db, { root: paths.attachments })` 即可。
2. **远端 CI**：没有运行，报告记为 `none`，不以本地结果冒充。
3. **真实模型交互实验**：`behavior:eval` 的确定性用例全通过；routing 与 agent-trace 两项为
   `not_run`（无 runner），不作为通过证据。
4. **100k 规模**：不做，见第四节。
5. 本机真实数据目录在整个验证过程中只被只读观测一次，未迁移、未写入。

## 九、本报告不声称的事

- 不声称真实用户库已经迁移；它尚未迁移，且未经授权不会迁移。
- 不声称远端 CI 跑过某个 head。
- 不声称用真实模型完成过交互实验。
- 不声称 10k 之外的规模已经验证。
