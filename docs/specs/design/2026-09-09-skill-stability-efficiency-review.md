---
title: Zy-Mail Skill 执行稳定性与效率审查
date: 2026-09-09
status: reference
---

# Zy-Mail Skill 执行稳定性与效率审查

验证日期：2026-09-09。范围：项目 skill 源文件与支持其执行路径的局部 CLI 实现。
本次在用户已有未提交修改上增量优化，修改了源 Skill 与巡逻/通知 CLI 的交接接口和回归测试；
未修改已安装 Skill、副本自动化或邮件数据。
源码 CLI 报告版本 1.12.5；这不是已安装运行时版本验证。

## 结论

主要成本来自交接缺项和状态歧义：Agent 不知道分析写到哪里、如何填写骨架、何时算完成，
容易重复读取、发现内部命令或重新执行已提交窗口。此次用明确的输入/输出、阶段判断、
证据复用和有界恢复替代这些隐式决定。所有实际速度收益仍需固定输入的配对运行验证。

## 已实施修正

| 问题与触发场景 | 修正 | 可观察结果 |
| --- | --- | --- |
| ready 被当作整项任务成功 | 结合 code、phase、next_action、side effects 判断阶段 | briefing ready 继续分析，no output 不报部署完成 |
| 分析保存位置未说明 | 使用 data.paths.analysis；缺路径不猜 | 输出绑定本次回执，不污染当前目录 |
| scaffold 填写与校验不完整 | 给出字段、枚举、来源、空值和本地预检规则 | 全邮件一对一覆盖，原 scaffold 保留 |
| 预部署校验步骤实际上不可独立执行 | 区分 Agent 预检与 deploy 内部契约校验 | 不发明 validate 命令，不把 verify 当仅分析校验 |
| P2 正文为空但附件有实质信息 | 按证据不足和结论价值读附件 | 保留 P2 风险，不擅自改变分类或写入不支持的 actions |
| 超时后重跑入口可能重复消费/发送 | 原 run 一次 verify，必要时一次 timeline | 未知结果不当失败，不以缺失事件证明未发送 |
| 查询与模板加载成本过高 | 帮助按版本复用；模板独立引用 | 普通回复不加载完整模板规范 |
| 仅起草被带入审批 | create/revise → show → 草稿 ID 与摘要 | 起草请求在本地草稿回读后完成 |
| 首次路由与正常日报禁止读取相冲突 | 将分界定为首次加载完成、开始命令执行 | 初始加载合法，执行中不再扫描项目文件 |
| token 禁落盘与 CLI 内部存储混淆 | 区分 Agent 交接与 CLI 自管存储 | 不暴露 token，不删除 CLI 审批记录 |
| 巡逻回执与通知状态无法被自动化可靠判断 | patrol 原生返回 run/cursor/counts/path；公开 patrol-card 校验同轮分析；send-feishu 返回 sent_unverified | 不重跑已提交窗口，不把发送提交误报为完成 |

主要修改位于 [入口](../../../skill/SKILL.md)、[日报](../../../skill/references/daily.md)、
[分析交接](../../../skill/references/artifact-contracts.md)、[巡逻](../../../skill/references/patrol.md)、
[草稿](../../../skill/references/send-and-reply.md)、[模板](../../../skill/references/mail-templates.md)
及 [授权](../../../skill/references/security-and-authorization.md)；可直接用于调度器的提示词见
[Codex 自动化提示词](../codex-automation-prompts.md)。

## 已解决的产品接口缺口

1. **巡逻结构化交接已补齐。** `mail-patrol --agent-json` 现在原生返回 `PATROL_BRIEFING_READY` 或
   `PATROL_SKIPPED_OUTSIDE_WINDOW`，包含守卫结果、`run_id`、游标、计数、绝对路径和 `path_refs`；
   通过 `bin/zy-mail.js` 时不会再被通用包装成空 `legacy_result`。恢复已提交 briefing 也复用同一回执。
2. **巡逻分析→卡片入口已公开。** 新增 `zy-mail patrol-card`，只读同一 briefing 并校验
   `agent-analysis-v1` 的 `run_id`、邮件身份、级别和计数，默认只写本地 `feishu-envelope-v2`；空窗口不建卡。
3. **通知结果已可编排。** `send-feishu --agent-json` 在提交成功时返回 `FEISHU_SENT_UNVERIFIED`，
   携带 `VERIFY_FEISHU_DELIVERY` 下一步；未配置、参数错误或发送失败分别返回可区分的结构化状态。
   证据：[mail-patrol.js](../../../scripts/pipeline/mail-patrol.js)、[patrol-card 构建器](../../../scripts/pipeline/build-patrol-card.js)、
   [命令目录](../../../src/cli/command-catalog.js)、[send-feishu.js](../../../scripts/pipeline/send-feishu.js)。

## 仍需产品接口改善的缺口

以下问题仍在 Skill 中限定行为，未在本次变更中修改产品实现。

1. **已有 Markdown 会使 deploy 跳过自动构建。** 修改 analysis 后不能仅靠重跑 deploy 确保重新生成；
   verify 也依赖已构建产物。建议把重建与部署分开，明确内容摘要和运行绑定；Skill 当前遇不一致停止。
   证据：[run-all.js](../../../scripts/pipeline/run-all.js)、[daily-verification.js](../../../src/services/daily-verification.js)。
2. **契约和渲染存在额外约束。** counts 使用 JSON.stringify 比较，键顺序会影响兼容；仅 P0/P1 可生成 actions；
   Markdown 的 P2 表格不展示 interpretation，connections 未被主要构建流程呈现。Skill 保留对象顺序并前置关键风险。
   证据：[契约校验](../../../src/contracts/validate.js)、[产物渲染](../../../src/artifacts/builders.js)。

上述接口改进应保持现有命令兼容，并用隔离输入覆盖部分部署、旧产物和不确定发送；不通过重试真实发送验证。

## 验证证据与局限

- 完整阅读原 skill 的 17 份文件，新增模板引用后为 18 份；相对链接检查无断链。
- 代码图谱项目为 Users-hrygo-Documents-Zy-Mail，generation 2026-09-09T05:46:08Z。
  相关代码路径覆盖检查无记录缺口；修改后文档图谱过期，以直接读取和差异核对为准。图谱不保证穷尽性。
- quick_validate 与项目 validateSkillBundle 通过；已有 skill-routing、daily-analysis-pack、daily-verification 合计 8 项通过。
- behavior:eval 的 10 项确定性检查通过；其自动模型路由评估显示 not_run，不能称为真实 Agent 路由成功率。
- 额外 5 项合成断言：空骨架拒绝；非空解释的 unknown 可接受；原骨架保留；P2 全覆盖接受；P2 actions 拒绝。
- 独立评审 Agent 前后各推演四个场景：非空日报、deploy 超时恢复、只起草回复、巡逻通知。
  初轮发现交接断点；复测明确下一步与产品缺口，并指出三处措辞冲突，已修正。
  此为文档行为推演，不是工具环境下的端到端 Agent 基准。
- 新增 5 项隔离 CLI 回归测试：巡逻回执与恢复、窗口守卫、同轮 patrol-card envelope（含 run_id 拒绝）、
  空窗口不建卡、Feishu `sent_unverified` 状态；五项均通过。
- 未访问真实邮箱、推进真实游标、部署、发送、同步安装副本或修改自动化；未评测真实耗时及平台差异。

## 后续效果衡量

固定模型、同一合成/脱敏输入、相同宿主与权限，交错运行修改前后流程。比较首次业务命令前读取量、
重复正文读取、无效命令、契约修复轮次、总时长，以及身份覆盖、关键期限和不确定状态正确率。
样本不足时只报告原始结果，不宣称 p95 或百分比提升。安装与自动化仍引用旧副本时，本次源文件变更不会自动生效。
