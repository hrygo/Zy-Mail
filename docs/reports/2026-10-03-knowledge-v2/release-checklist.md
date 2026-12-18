# 知识 V2 发布门禁清单

本清单对应方案 `05-测试与发布验收矩阵.md` 的 G01–G11。每条都要有真实命令、真实退出码和真实产物；
退出码、过滤摘要或计划本身不构成通过证据。任何一条未运行或失败，`ready_to_ship=false`，不允许用
平均完成度掩盖。

## 0. 运行前提

- 全部命令在仓库根目录执行；真实用户数据目录只读、不迁移、不写入。
- 单个测试使用隔离目录：`ZYMAIL_HOME=$(mktemp -d)`；`npm run test:node` 与 `npm run test:knowledge-v2`
  自带隔离。
- 性能口径：**10k 为唯一发布门禁标准集**；100k 只作一次性压力诊断，不进报告、不进 CI、不阻断发布。
- 本清单区分三件事，不得混写：参考资产验证、产品实现验收、真实用户库迁移。

## G01 基准与 32 任务实证完成

- 命令：`npm run test:knowledge-v2`
- 通过条件：T00–T31 全部 `T*.test.js` 通过，0 fail、0 skip；`docs/plans/2026-10-03-knowledge-v2/tasks.json`
  中每个任务 `passed` 且指向真实产物。
- 证据：`docs/reports/evidence/2026-10-03-knowledge-v2/test-suite/result.json`、各任务 `docs/reports/evidence/2026-10-03-knowledge-v2/T*/result.json`。

## G02 七表 / 51 表与 lazy 运行后计数

- 命令：`node scripts/knowledge-v2/validate.js`（等价入口 `npm run validate:knowledge-v2`）
- 通过条件：知识域恰好 7 张；整库普通表恰好 51 张；34 个退役表名全部不存在；知识域无 FTS/shadow；
  调用搜索、导出、上下文、附件读取、doctor 之后重新计数仍成立；邮件 FTS 只在白名单内新增。
- 证据：该命令的 JSON 报告（`checks[]` 逐项、`moments{}` 逐时点、`failures[]`）。

## G03 80 项确定性场景全部通过

- 命令：`npm run test:knowledge-v2`
- 通过条件：S01–S80 每项都有实际执行的产品验收断言，不用 mock 返回或参考 SQL 代替。
- 证据：各任务测试文件与 `docs/reports/evidence/2026-10-03-knowledge-v2/test-suite/test.log`。

## G04 三入口 Schema 与语义差分通过

- 命令：`node --test test/knowledge-v2/T29.test.js`
- 通过条件：同一 fixture 经 HTTP / CLI / MCP 归一化后业务结果、授权、错误与副作用一致；
  入口各自发布 schema 全部通过真实校验。
- 证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T29/result.json`、`test/knowledge-v2/T13.test.js`–`T15.test.js`。

## G05 来源 / 引用 / 敏感 / 版本不变量通过

- 命令：`npm run test:knowledge-v2`
- 通过条件：引用固定到 source version；敏感级别取最大值且不可降密；部分编辑不丢字段；幂等覆盖全部
  语义输入；并发修改返回版本冲突；搜索只命中当前版本。
- 证据：T01、T03、T04、T05、T06、T07、T08、T09、T10、T17 的通过记录。

## G06 44 张核心表及附件 / 草稿 / 投递不退化

- 命令：`npm run test:node`
- 通过条件：全部核心业务测试通过，附件、草稿、审批、投递、situation、context 行为不退化。
- 证据：`npm run test:node` 的 TAP 汇总与 `docs/reports/evidence/2026-10-03-knowledge-v2/T30/test.log`。

## G07 完整备份 / 转换 / 对账 / 崩溃恢复演练通过

- 命令：`node --test test/knowledge-v2/T21.test.js test/knowledge-v2/T22.test.js test/knowledge-v2/T23.test.js test/knowledge-v2/T25.test.js`
- 通过条件：备份校验通过、离线转换逐项对账闭合、崩溃点注入后「数据是什么」和「没有发生什么副作用」
  同时成立；外部结果未知不重发。
- 证据：对应 `docs/reports/evidence/2026-10-03-knowledge-v2/T2*/result.json`。

## G08 性能与检索质量达标

- 命令：`npm run benchmark:knowledge-v2`
- 通过条件：固定硬件下 **10k 标准集**（平均 4KiB）达到 S77 的 p95 预算（list/search/write ≤100/200/200ms，
  持锁 ≤100ms），S78 的 Recall@10 ≥95% 且不低于旧版；报告含硬件、Node/SQLite、数据量、冷热状态、
  样本次数、p50/p95、SQL 次数、读正文字节、库与索引大小。
- 口径说明：**100k 只作一次性诊断**，不进报告、不进 CI，不作为发布门槛。
- 证据：`performance.md`、`docs/reports/evidence/2026-10-03-knowledge-v2/T28/result.json`。

## G09 旧表 / 路由 / 工具 / 运行时依赖清零或明确退役

- 命令：`node --test test/knowledge-v2/T27.test.js`
- 通过条件：运行时不再引用退役表名或退役模块；已注册路由与 `docs/reports/evidence/2026-10-03-knowledge-v2/T27/route-dispositions.json`
  逐条一致；前端不再请求退役接口；退役契约夹具不再被校验。
- 证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T27/result.json`、`residual-work.json`。

## G10 全量既有 CI 与正式制品验证通过

- 命令：`npm run verify`、`npm run release:verify`
- 通过条件：`check:imports`、`typecheck`、`validate:skill`、边界新鲜度、知识存储门禁、知识验收套件、
  Node/WebUI 测试、WebUI 与文档构建、行为评估、`release:build`、`verify-release.js` 全部真实通过；
  制品安装后 WebUI 实际启动，安装出来的库被读回为 epoch 2 / 7 张知识表 / 51 张普通表；
  无 `REFERENCE_ONLY` 占位、无 TODO handler、无旧知识工具、无生产敏感数据。
- 证据：`docs/reports/evidence/2026-10-03-knowledge-v2/T30/result.json`（逐条命令与退出码）。
- 远端 checks：如无远端 CI 运行，如实记录「无 checks」，不伪造。

## G11 实际数据切换状态与回滚边界如实交接

- 命令：`node --test test/knowledge-v2/T25.test.js`（演练）+ 人工核对交接文档
- 通过条件：报告写明真实用户库**是否已经迁移**；未迁移就写未迁移；写入过 V2 数据后拒绝盲回滚，
  并先保存 V2 快照与增量；迁移命令与备份/回滚步骤经过演练。
- 证据：`docs/reports/evidence/2026-10-03-knowledge-v2/acceptance.json`、`implementation-report.md`。

## 本清单不声称的事

- 不声称真实用户库已完成迁移；工程完成与用户数据切换是两个独立状态。
- 不声称远端 CI 已跑过某个 head；没有运行就记录「无 checks」。
- 不声称用真实模型跑过交互实验；没有运行就标注 `not_run`，由固定轨迹与确定性测试承担验收。
- 不把 100k 压测当作发布条件。
