---
title: "日报执行性能优化与运行规约"
date: 2026-09-07
status: implemented-pending-observation
---

# 日报执行性能优化与运行规约

## 定位

本文件记录 2026-09-07 工作日日报的耗时证据、经验教训和后续优化边界，作为日报 Agent 交接与自动化运行规约。它不改变邮件内容、WebUI、模板或部署语义。

证据口径：本次实测运行使用已安装的 `zy-mail v1.12.0`，时间为 Asia/Shanghai 2026-09-07；运行结果为本地流水线完成、飞书发送 `sent_unverified`，不是已读回执确认的“发送成功”。本文件记录的 A-D 核心优化已在 2026-09-08 落地并通过隔离测试；真实性能收益仍待相近输入的工作日样本验证。

## 一、已验证基线

### 1.1 阶段耗时

| 环节 | 实测耗时 | 证据与判断 |
|---|---:|---|
| `zy-mail daily --agent-json` | 约 0.9 秒 | CLI 生成本次 briefing，cursor `7354 → 7383`，共 28 封入站邮件 |
| 确定性 artifact 构建 | 约 0.1 秒 | 由 briefing 和 Agent 分析生成 Markdown、Feishu envelope、action items |
| deploy 命令 | 约 6.3 秒 | 本地归档、状态更新和外部发送均在此阶段完成 |
| deploy 已命名子步骤 | 约 5.445 秒 | Feishu task sync 与发送合计约 4.629 秒，是秒级固定成本，不是 11 分钟瓶颈 |
| `pipeline_runs.created_at → completed_at` | 11 分 05.437 秒 | 数据库记录为 `completed`，`error = null`；扣除已知命令和部署耗时后，约 10 分 58 秒属于 Agent 分析、证据交接及人工操作残差的估算，不是原生分段计时 |
| 心跳触发到部署结束 | 约 12 分 40.6 秒 | 与界面显示“约 15 分钟”存在调度、模型响应和 UI 展示开销差异 |

### 1.2 输入规模与结果状态

- 本次输入 28 封：P0 2 封、P1 11 封、P2 15 封；覆盖 2 个线程、4 个工作日日期。
- 24 封邮件含附件，共 45 个附件文件；6 封正文被截断，1 封正文为空。附件和正文质量会增加分析判断成本，但当前没有逐附件耗时，不能把全部残差归因于附件解析。
- 日报回执为 `ready`，部署回执为 `sent_unverified`；本地 28 封邮件已归档，未进行飞书重发。`sent_unverified` 表示缺少发送后的读回验证，不能改写为 `sent` 或“已确认送达”。
- 在人工交接时曾手工补全邮件身份字段，发现 14 处 `api_mid` 不一致，随后已修正；最终 briefing/analysis 契约校验通过且 `api_mid_mismatches = []`。这不是数据回归，但说明邮件身份不能靠人工复制。

## 二、根因判断与经验教训

### 2.1 主要瓶颈

已知 CLI、artifact 构建和 deploy 都是秒级；最长部分只能定位到 Agent 分析/交接和缺少阶段计时的运行残差。当前证据足以说明“慢不在数据库或 Feishu 单次调用”，但不足以进一步区分模型生成、附件读取、人工等待或调度等待。后续源码优化必须先补齐分段计时，不能凭一次总时长猜测具体函数。

### 2.2 本次暴露的问题

1. 旧自动化提示词只要求“完成日报”，没有明确 `--agent-json`、briefing 路径交接、一次性构建/部署、附件取舍和验证边界，容易让 Agent 重复探索、扫描当前目录或进行多轮人工拼装。
2. 分析输入规模较大时，如果所有附件都逐个打开，成本会随附件数量线性放大；但 P2 邮件和不影响结论的附件不应获得与 P0/P1 同等的处理预算。
3. 人工复制 `api_mid` 等非必要字段会引入身份错配。日报契约的主身份应来自 briefing 中的 `message_id` 和 `mail_index`；额外字段应从同一份 briefing 派生，而不是手填。
4. 只有总耗时，没有 `analysis_started`、附件解析和外部 API 分段耗时，导致无法在一次失败或变慢后快速判定责任边界。

## 三、本次已落地的运行优化

### 3.1 自动化提示词

`zymail` 自动化已改为以下执行规约：

```text
运行 `zy-mail daily --agent-json`，遵循已加载的 zy-mail Skill 完成工作日邮件日报分析与部署。

【硬性读取边界】正常日报永远不得读取项目源码目录、项目 AGENTS.md、项目 Skill 源文件/参考文件、当前工作目录、历史运行记录或其他无关文件；不要为了理解日报、处理附件或验证结果扫描源码。只有用户在当前任务明确要求排查日报、CLI 或契约问题时，才按最小范围读取与问题直接相关的项目文件；自动化自行失败、契约错误或结果矛盾不构成源码读取授权。

运行默认使用本地 daily cursor，不加 `--fetch`；只消费本次回执声明的 `data.paths.analysis_input`、`data.paths.analysis_scaffold` 和 `data.paths.briefing`，跨用户或跨机器交接使用对应 `data.path_refs` 相对目标运行时根目录解析。

对全部邮件完成一次分析：P0/P1 逐封说明事实、影响和下一步，P2 做简明归纳。仅在 P0/P1、直接收件或正文存在明确期限且附件内容可能改变结论时读取附件；其他附件标记为“未解析/未验证”，不要反复重试。

获得 `run_id` 后立即记录一次 `analysis_started`，再读取分析输入；使用 briefing 中的 `message_id` 和 `mail_index`，不要手工改写或猜测邮件身份。使用同一 `run_id` 只写并校验 `agent-analysis-v1`，在部署前记录 `analysis_completed`；未显式提供耗时时由 `pipeline phase` 从相邻阶段事件自动推导。让 `zy-mail deploy` 通过确定性流程和 artifact manifest 生成 Markdown、Feishu envelope 和 action items，然后只部署一次，不手工拼装三类产物。

部署后执行一次 `zy-mail pipeline verify --run-id <run_id> --require-deploy --agent-json` 有界只读校验，核对 `run_id`、cursor、计数、message_id、归档状态和 deploy 状态。`sent_unverified` 只报告为未验证，不自动重发。

结束后汇报运行结果；若执行失败或结果无法验证，明确说明原因、已完成步骤和建议的下一步，不要将未验证结果报告为成功。
```

这段提示词只依赖 `zy-mail` 的可移植命令和 Skill 约定，不包含本机绝对路径、账号、令牌或私有邮件内容。

### 3.2 固定执行顺序

1. 执行一次 `zy-mail daily --agent-json`；默认不使用 `--fetch`。
2. 仅从回执声明的 briefing 得到 `run_id` 和身份，立即记录 `analysis_started`，再消费 `data.paths.analysis_input`、`data.paths.analysis_scaffold`；跨机器交接使用 `data.path_refs`，不读取源码或当前工作目录。
3. 一次完成分析并在部署前记录 `analysis_completed` 元数据事件：P0/P1 保留逐封事实和行动项，P2 只做必要摘要；不因附件未解析而虚构结论。未显式提供耗时时，阶段命令自动推导相邻事件的 `duration_ms`。
4. 由同一 `run_id` 生成 artifact manifest 和确定性产物，并只调用一次 deploy。
5. 执行一次 `zy-mail pipeline verify --run-id <run_id> --require-deploy --agent-json` 有界只读验证；对 `sent_unverified` 停止在“未验证”状态，不重发。

## 四、源码级优化落地与后续候选

以下 4 项已按最小影响原则落地；附件缓存、并行部署和模型路由仍保持候选状态，须先有分段证据再实施。

### 4.1 增加阶段级观测

在现有 `command-result-v1` / `pipeline_runs` 证据链上补充了 metadata-only 阶段观测，至少包括：

```text
daily_started
briefing_ready
analysis_started
analysis_completed
artifacts_built
deploy_started
deploy_completed
```

每个阶段记录时间戳、可选 `duration_ms`、输入邮件数、附件数和 warning 数；完成事件未显式提供耗时时，按同一 run 的前置阶段时间戳自动推导；不得记录正文、收件人或令牌。`zy-mail pipeline timeline` 可读取同一 run 的事件，从而把下一次“15 分钟”拆成可行动的责任段。

### 4.2 附件解析按价值分级并可恢复

保留全部邮件分析，不删除 P2；仅把附件读取预算集中到可能改变 P0/P1 结论、直接收件或有明确期限的邮件。对失败、截断或不支持的附件返回明确的“未解析/未验证”状态，设置单次超时和有限重试；如增加缓存，缓存键必须绑定邮件身份和附件内容版本，避免旧附件污染新日报。

### 4.3 减少 Agent 交接中的人工拼装

为 `agent-analysis-v1` 提供了确定性的精简输入、最小骨架和前置 schema/briefing 校验，让 Agent 只补充事实、影响、下一步和 action items。邮件身份从 briefing 派生，禁止手工复制 `api_mid`；覆盖缺失、重复、计数或 run 不一致时阻止构建和 deploy，并报告可定位错误。

### 4.4 部署阶段只优化可证明的独立步骤

已增加同 run artifact manifest、重建时的同 run 旧 Markdown 清理和 manifest 绑定部署；并保留旧无 manifest 路径兼容。暂不并行化 Obsidian、action items、Feishu task、card、send，继续保留顺序、幂等性和 `sent_unverified` 语义。

## 五、回归边界与验收

任何后续源码优化都必须满足：

- `zy-mail daily`、`daily --agent-json`、deploy 的既有命令和回执契约保持兼容。
- briefing 的邮件集合、P0/P1/P2 数量、`run_id`、cursor、`message_id` 与归档状态可核对；分析失败或验证缺失时 fail-closed。
- 不修改 WebUI 路由、实时刷新、后台同步、模板目录、模板变量、模板渲染和既有邮件发送/撤回语义；涉及这些区域时增加专项回归。
- 不因性能优化丢弃 P2、截断正文、附件未解析或外部发送未读回而制造“已完成”结论。
- 在相近输入规模下至少观察 3 次工作日运行，分别比较总时长、Agent 分析残差、附件解析耗时、外部 API 耗时和验证结果；只有速度与正确性同时达标才保留变更。

现有结果封装、路径交接和 fail-closed 设计见 `2026-08-27-daily-pipeline-agent-result-observability-design.md`；本文件补充的是运行耗时诊断和自动化规约，不替代既有设计。
