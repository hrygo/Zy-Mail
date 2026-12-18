# 执行入口：Zy-Mail 知识模块 V2

> **⚠️ 本入口已过期（2026-10-04 完成实施）**
>
> 本文件写于实施前，描述的是「尚未开始」时的任务下达与恢复规则，**不再反映当前状态**。
> 32 项任务 T00–T31 已全部 `passed` 并经 `8bb229e` 合入 `main`。接手者请直接读
> [`implementation-report.md`](../../reports/2026-10-03-knowledge-v2/implementation-report.md)、
> [`release-checklist.md`](../../reports/2026-10-03-knowledge-v2/release-checklist.md) 与
> `docs/reports/evidence/2026-10-03-knowledge-v2/acceptance.json`。

## 给执行 Agent 的任务

依据本包，在对应 Zy-Mail 源码上完成知识模块 V2 的破坏性重构；不能只给建议、只改数据库或只改前端。实现人类旅程、Agent 入口、统一服务、7 表存储、受影响的共享模块、离线迁移工具、回归与交付。

本包中 `tasks.json` 是任务顺序及状态记录，`scenarios.json` 是必需验收场景，`acceptance.json` 是发布门禁。它们初始的 not_started/not_run 是真实状态；本包已有参考测试通过不代表产品已完成。

## 第一个工作增量

先读 `README.md`、`01-总体方案与用户旅程.md` 的边界、`03-Agent逐任务执行手册.md` 的 T00；完成 capability preflight 和基准核对。然后通读 02/04/05/06，运行参考测试，开始 T00。

遵循仓库实际 `AGENTS.md`、贡献与提交约定。固定源码归档哈希或 Git repo/base branch/base SHA，保留用户脏工作区。源码包没有 Git 历史时不得虚构 commit 或远端状态。若有 Git 权限，feature 分支、首个有意义且已验证增量尽早开 Draft PR，后续原子提交追加；未经要求不 merge。

将本包复制到仓库 `docs/plans/2026-10-03-knowledge-v2/`，不要覆盖仓库根。文档中的 `contracts/`、`sql/`、`evidence/` 等相对本包；`src/`、`webui/`、`test/`、`scripts/` 相对仓库根。

## 固定决策，不要在执行中擅自换题

- 38 张知识及完整受控工作区域表变成 7 张普通表；其余 44 张核心表保留，总计 51。禁止用 FTS shadow、额外持久数据库、普通视图外的持久表等绕过计数。
- 七表见 DDL；不是把所有原表行塞到万能 JSON 表。JSON 仅放有严格 Schema 的聚合载荷；热点、关系、CAS、过滤和约束字段明确列化。
- 四工具：knowledge_search / knowledge_read / knowledge_write / knowledge_operation；HTTP/CLI/MCP 共用服务与策略。read 是按需展开，write 一次返回可直接更新 UI 的回执。
- 直接记录、变化才修订、先查重；普通 Agent 不逐条人工审批。只分析不写、patrol 不写、daily 按既有规则与授权执行。确认收件人组必须是真实人类行为。
- 不向后兼容；V1 仅离线导入，不保留旧候选/影子回放/自动投影门禁。保留单向显式 Markdown/Obsidian 输出，并保留文件冲突保护。
- 未引用独立 evidence 的全文搜索退役；保留知识当前全文检索、邮件原生搜索与具体来源读取。资料和历史审计不得因此丢弃。
- 来源、修订、审计不可篡改；部分更新不丢字段；所有读取统一敏感策略；外部结果未知不能自动重发。
- 不新增向量库、ORM、分布式队列、多租户平台或双向同步。

## 单任务循环

1. 选择所有 depends_on 已通过的最小任务；先读指定原文件和调用者。目标基准变化时记录差异并修正接入点，不创建无人调用的替代实现。
2. 编写任务测试，再完成生产代码、接入与负例；文档列出的新测试文件必须实际创建，不能用空测试、skip 或总为 true 的脚本代替。
3. 执行任务命令，记录退出码、关键断言、改动文件及实际产物 hash；失败就修复，不跳过。
4. 在 `docs/reports/evidence/2026-10-03-knowledge-v2/Txx/` 保存 test.log / result.json。只有证据对应实际最终代码，才能标记任务 passed。
5. 受改动影响的已通过任务、场景和门禁必须重新验证；不能复用旧提交通过状态。每个里程碑完整检查接入、diff、测试和实际可用 CI。

result.json 至少包含 task_id、source_sha（无 Git 时用明确标识的源码快照 hash）、command、exit_code、assertions、artifact_hashes、remaining。报告不得把“参考 SQL 成功”表述为“产品实现成功”。

## 大任务中断与恢复

每次停止前写 `docs/reports/evidence/2026-10-03-knowledge-v2/HANDOFF.md`：实际基准、已提交/未提交改动、通过任务和证据、失败命令、当前任务、下一项、数据库/文件变更边界。下一个 Agent 先读 HANDOFF 与状态 JSON，核验对应 hash，再恢复，不重复做已经有证据的无关全量研究。

发现契约错误可以修正，但必须写明具体反例，并同步 Schema/DDL/任务/映射/场景，保持 7 表和完整性约束；不能私自削弱用户旅程或把必需场景改成可选来获取绿色结果。

## 迁移与安全边界

始终先在隔离用户目录/数据库进行验证，不能触达真实邮箱或发送真实消息。迁移器依 Runbook 实现；plan/备份/逐表逐行对账通过后才可在授权窗口切换。授权发信和授权迁移不是同一权限。没有实际数据就保留“生产迁移未进行”的状态，不伪造对账。

V2 开放写入后，禁止直接恢复 V1 旧备份覆盖新增数据；未知外部投递效果必须核对，不能自动重试。敏感明文不可进入普通日志、测试附件、远端 PR 或演示数据。

## 最终交付

所有 32 任务、80 场景、11 门禁必须在最终源码与正式构建上都有证据；先完成 dry-run、故障注入、完整产品回归和 lazy 建表复查，再交接上线。CI 不存在时写“无 checks”，不能写“CI passed”；生产切换未授权/无实际数据库时明确记录，不能将该门禁标为完成。

最终输出代码/构建身份、改动概览、全部验收证据、迁移报告、旧功能退役说明、剩余阻断。没有阻断且实际通过才称全部完成。
