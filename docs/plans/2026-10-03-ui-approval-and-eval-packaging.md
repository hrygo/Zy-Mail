# UI 批准闭环与内部评测工具分发实施计划

日期：2026-10-03。用户已决定「要求 UI 批准」及「同仓内部模块、npm/用户安装包排除、源码包保留」。
延续核心修复、本地提交授权；生产迁移、真实发送、模型实验和远端发布不在本次范围。

## 目标与架构

CLI 保留为草稿与发送请求入口，预览不再签发 token/handle，批准仅由受保护的 UI 路由写入。
投递只使用 `mail-approval-grants`、`mail-delivery-attempts` 与 `sendAuthorizedDraft()`。
`--agent-json` 只决定输出格式；`--approved`、`--confirm`、`--force` 和旧令牌均不能授予发送权限。
UI 中用户直接撰写邮件的人工发送流程保留；外部 CLI/MCP 请求由 UI 批准，CLI/MCP 再消费批准。

## 单元与验收

1. **分发边界**：修改 `package.json` 的 npm 文件白名单，排除 `scripts/agent-eval` 及其
   `scripts/run-agent-trace-eval.js` 入口；源码包保留。`test/release-package.test.js`
   必须对实际 npm tarball、Unix/Windows 包的内嵌 npm tarball及源码包断言，先红后绿。
2. **持久化批准**：追加迁移扩展 `cli_send`，不编辑 029；允许同一批准服务处理 CLI。
   覆盖旧 pending/approved/consumed rows、delivery attempts、FK、索引、触发器、失败原子回滚、
   purpose 冲突和重跑幂等。所有数据库仅内存或临时文件。
3. **CLI 入口闭环**：`draft preview` 创建持久化 UI 请求；`draft send` 接受批准请求 ID 与
   投递幂等键，复用共享投递；旧 token/handle/单次确认拒绝，去掉 JSON 模式也不得绕过。
   旧 `send` 的内容入口保留为草稿/预览入口，投递引导至批准后的草稿路径；移除重复远端发送实现。
4. **契约与操作指引**：catalog/schema/Skill 源、生成副本、批准说明按 UI 规则更新；
   修正前次审查指出的报告、排期与发布 SOP 错误。批准页面复用现有审阅路由，不引入新服务。
5. **验证与交付**：真实受保护 HTTP 路由+合成 Coremail session 验证：未批准 send 次数为零、
   失效不消费、并发只有一次、unknown 重放不再发送。定向测试后按改动风险执行完整门禁；
   报告分别标明构建提交、验收提交、运行环境，保留跨平台未验证项。

## 实施纪律

每个独立单元必要验证通过、审查暂存差异后创建本地提交，显式暂存本任务文件。
`issues/2026-10-02/**` 与 `.worktrees/` 为他人改动，保持不动。
迁移 DDL 以当前 FK/触发器实测为准：旧规格声称 child trigger 无需重建尚未经验证，
不能据此删除被引用的父表。不得在事务中关闭 FK，失败必须回滚全部状态。

## 进度

- 已批准产品决定；原 U4 中 T2 令牌可直接发送的建议由本计划替代。
- 分发边界：完成。实际 npm tarball 排除评测模块/入口，Unix/Windows 内嵌包逐字节一致；
  源码包保留。`node --test test/release-package.test.js` 2/2，通过前已观察新增排除断言失败。
- 持久化批准：031 已实现并在内存旧库验证。外键全程开启，先快照父子表、重建父子表、
  恢复旧数据后恢复原索引/触发器；旧 consumed 与 attempt 保留，029 checksum 不变。
  故障注入确认 DDL/数据/迁移登记整体回滚；CLI purpose 与重放绑定已覆盖。
- CLI 与契约：已提交 `00c449f`，复用共享投递链，旧参数任何输出模式均拒绝。
  定向102/102、导入与类型检查通过；指南及模板发现的旧指引另补齐。
- 验收：完成本机自动化范围。固定源码提交 `a66ecf92a28ead8181305d1bffff45bb2b528b3e`，
  隔离 `ZYMAIL_HOME` 全量门禁13/13通过（328.76秒），Node2267/2267、WebUI573/573。
  实际三处内嵌身份与manifest一致，源码包970个文件逐字节匹配该提交；
  npm/Unix/Windows安装包排除评测工具、源码包保留，内嵌npm字节一致。
  真人UI/Coremail、Linux/Windows与Node22/24实机另列未验证；报告提交不改变构建源码身份。
- 测试隔离事件：旧测试未隔离home，误应用实际库031并留下4条pending测试请求，
  对应attempt为0；已修测试，实际数据未自行清理。精确目标与恢复提案见当前交付记录。

## 当前目录与后续顺序

| 路径 | 归属与下一步 |
|---|---|
| `src/services/mail-draft-workflow.js` 与现有批准/投递服务 | 本轮共享批准闭环已验收 |
| `src/db/migrations/definitions.js` | 031已新增；历史校验和保留，实际库恢复另评审 |
| `scripts/agent-eval/` | 同仓内部模块；不进入安装包，保留源码审计能力 |
| `docs/specs/takeover-status.md` | 当前阶段状态；U5/U9本机范围完成 |
| `docs/specs/knowledge-track-scheduling.md` | 知识域独立排期，不与评测拆分混做 |
| `docs/reports/2026-10-03-ui-approval-delivery.md` | 验收、事故记录与精确清理目标 |
| `dist/` | 已验收本地制品，含私有策略，不代表已发布 |

先决定4条测试记录有界清理；再按用户选择安排真人UI/Coremail与跨平台验收、
U8B模型补测预算及知识域实施窗口。评测职责拆分继续deferred，
按config-redaction → trace-parsing → isolated-home → 薄装配层推进，每步冻结行为并回归；
不为文件行数单独引入类层次或独立版本线。
