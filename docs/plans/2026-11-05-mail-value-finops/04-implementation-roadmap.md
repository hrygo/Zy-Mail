# 邮件任务与知识转化顺序实施总纲

> **For agentic workers:** 按任务复选框顺序实施；本轮仅编制方案。实际实施使用已安装的 `executing-plans` Skill，只有明确委派时才采用子代理执行。

**Goal:** 减少没有责任依据或重复的正式待办，恢复可靠的知识捕获，并提供可关闭的 Hindsight 增强。

**Architecture:** 本地快照、一次有界上下文准备、同一次语义分析、确定性校验和既有部署链路。Knowledge V2保留正式知识权威；Hindsight在配置就绪时提供召回与异步增量同步。

**Tech Stack:** 现有 Node.js ESM、`node:sqlite`、Ajv、Fastify、React/TypeScript；Hindsight使用有界HTTP适配，不新增LLM transport、模型网关或常驻模型链。

**Spec:** [优化方案](03-optimized-proposal.md)。依据见[调研](02-research.md)。日期2026-11-05；C1–B5、H1–H3 源码实施完成；H4 另行选配，安装态未更新。

## Global Constraints

- 用户授权按本顺序实施源码；真实数据、配置、自动化与安装态保持独立，未执行安装或真实投递。
- FinOps是设计因素；不要求严格基准测量和最终性能测试，不执行付费模型实验或专门评测矩阵。
- 保留单用户loopback、已有LocalSession/同源保护、固定宿主profile、邮件发送人工批准。
- daily/init/deploy串行；每日独立，只继承已提交daily cursor，旧失败和memory不是启动前置。
- 所有邮件含P2按原顺序覆盖；actions仅来自P0/P1；P2风险/期限仍进入摘要。
- 默认日报不读Coremail、不取远端附件，不借Hindsight追取历史邮件；背景不计入邮件窗口。
- 知识失败不阻断日报；知识结果只记审计，不进入日报卡片、通知或待办。
- 自动daily知识create/实质revise按账户跨scope、实际提交日Asia/Shanghai合计最多3次。
- 既有待办首期只供关联与进展说明；不自动合并、完成、删除或覆盖期限。
- 旧run按其原schema显式恢复；不将旧快照改标为v2，不把构建成功当运行态已更新。
- 测试用合成fixture、临时对象存储和假服务；禁止真实邮箱、凭据、Hindsight bank、飞书及外部模型调用。
- 保留未提交改动；本专题文件单一写入者，提交时只暂存该任务精确文件，不使用`git add .`。

## Review Focus

| 最易误判的输入/故障 | 对应测试任务 |
|---|---|
| 过滤掉不可见知识后出现空页，有后续结果却没有可前进cursor | C1：过滤、空页、多页和跨入口签名测试 |
| 相同api_mid出现在不同账户，或source_ref来自另一个run | C2：账户/run/内容hash绑定拒绝测试 |
| 同事项有两个交付成果，后来仅说明其中一个已提交 | B1/B2：保留不同动作，进展不自动完成 |
| 知识写入在午夜、跨scope并发或回执丢失后重放 | B4：事务配额、同键和提交日测试 |
| Hindsight超时、旧版本、撤权或写入结果未知 | H2/H3：本地降级、来源过滤和原operation核对 |

## 1. 唯一执行顺序

```mermaid
flowchart LR
 C1[C1 搜索] --> C2[C2 来源] --> C3[C3 证据输入] --> C4[C4 本地背景]
 C4 --> B1[B1 分析v2] --> B2[B2 动作投影] --> B3[B3 知识资格] --> B4[B4 配额] --> B5[B5 界面与Skill闭环]
 B5 --> L[本地方案可交付]
 L --> H1[H1 配置与适配] --> H2[H2 可选召回] --> H3[H3 异步知识同步]
 H3 --> H4[H4 可选证据记忆]
```

| 顺序 | 计划与任务 | 可独立交付的结果 |
|---|---|---|
| 1 | [基础契约 C1–C4](05-foundation-plan.md) | 查重能续页、来源可信、附件可定位、本地背景有界 |
| 2 | [任务与知识 B1–B5](06-task-knowledge-plan.md) | 动作准入有效、知识分类资格/配额落在服务端、正常界面能跳过 |
| 3 | [Hindsight H1–H3](07-hindsight-plan.md) | 配置就绪自动增强，未配置/故障完整回到本地方案 |
| 4 | [Hindsight H4](07-hindsight-plan.md#h4-少量证据记忆另行选配) | 用户另外选择证据处理范围后，支持跨日积累；可长期不启用 |

C1–B5不依赖Hindsight，也不依赖宿主完整usage。H1–H3不以H4完成为前提。每项完成后再进入下一项，避免不同执行者同时修改`run-all.js`、`validate.js`或共享writer。

## 2. 文件责任与拟新增接口

以下为本分支实现接口；函数为内部接口，公开输入/回执由同步后的严格 schema 约束。

| 归属 | 文件 | 责任/接口 |
|---|---|---|
| C1 | `src/knowledge/runtime.js`（新增） | `createKnowledgeRuntime({db,resources,accountNamespace,clock})`，共享cursor、签名器及search/read/writer装配，惰性初始化 |
| C2 | `src/services/daily-source-context.js`（新增） | `issueDailySourceContext({briefing,accountNamespace,signer})`；`resolveDailySourceRef({sourceRef,runContext,principal,signer})`，返回可信locator |
| C3/C4 | `src/services/daily-analysis-pack.js`、`daily-analysis-context.js`（新增） | 前者做身份/证据投影；后者`prepareDailyAnalysisContext({briefing,principal,local,budget,memoryProvider})`，返回只读背景 |
| B1/B2 | `src/services/daily-analysis-submission.js`（新增）、`src/contracts/validate.js`、`src/artifacts/builders.js` | 提交/预检/发行受限上下文；v1/v2显式分派；v2只将`disposition=create`投影到既有action-items契约 |
| B3/B4 | `src/knowledge/daily-capture.js`（新增） | `evaluateDailyKnowledge({proposal,evidence,trustPolicy})`；`resolveDailyCaptureContext({run,analysis,principal})`，共享可信自动捕获上下文 |
| H1–H4 | `src/integrations/hindsight/`（新增） | 配置/HTTP适配、召回、事件派生同步作业；不拥有本地知识或邮件状态 |

主要既有入口：`scripts/pipeline/run-all.js`、`scripts/pipeline/knowledge.js`、`src/mcp/runtime.js`、`src/webui/server.js`。领域规则写在共享服务，适配层不复制规则。

## 3. 跨任务数据约定

| 对象 | 必须字段与语义 |
|---|---|
| `RunIdentity` | `pipeline,run_id,date,cursor,counts,analysis_contract`；内容hash绑定完整有序邮件身份，不用主题匹配 |
| `EvidenceRef` | `ref_id,message_id,source_ref,content_hash,availability,read_ranges`；附件另含受控`attachment_id`；位置用Unicode code point，与共享本地读取服务一致；补读范围由签名read_receipt证明 |
| `ContextItem` | `provider,object_id,version,scope_id,summary,source_refs,as_of`；任务包含`action_id/version/status`，不得只给标题 |
| `ContextCoverage` | 分别记录tasks/local_knowledge/hindsight的`state=complete|truncated|unavailable|disabled`、原因及续取引用；不是全库语义查重保证 |
| `ActionProposal` | `message_id,disposition,description,responsibility,outcome,evidence_refs,deadline,priority,existing_action,deadline_sources`；精确定义见B1 |
| `KnowledgeProposal` | `proposal_id,claim,type,scope,evidence_refs,validity,reuse_reason`；资格、实际查重和写入各自记录，不能合并成“知识成功” |
| `SyncOutcome` | `disabled|pending|accepted|verified|failed|unknown|needs_action`；accepted仅为服务已接受，不能代替完成核对 |

分析原文、正式知识正文、Hindsight辅助证据的权限和生命周期不同；共享EvidenceRef只统一定位，不合并它们的可信度。

## 4. FinOps落到各任务，而非单设测量项目

常规run一次语义分析，最多一次有依据的局部修复；超大输入的reduce占用这次额外额度。无新增LLM裁判、自动模型升级、全库背景注入或每封逐一recall。相关任务12条、知识合计6条、附加背景16KiB为可调工程默认，截断必须可见，不能借限额漏邮件。

已有usage就记，没有则unknown；保留输入字节/召回数/处理次数等便宜的metadata，不建账单采集器。Hindsight每非空run最多一次recall，正式知识增量异步retain，证据记忆默认关闭。所有数字是工作量限制，不是最优成本或货币硬限额承诺。

## 5. 每项任务的最小执行与验证方式

- [ ] 读取该任务列出的当前实现和测试；检查同一文件是否出现其他改动。
- [ ] 先为真实行为缺陷写一条最小失败用例，确认失败原因对应目标；只对该行为实施修改。
- [ ] 在隔离fixture中跑列出的相关测试，确认断言、原始日志和结果；无需启动基准矩阵。
- [ ] 同步该任务影响的schema、Skill或文档，记录兼容/回退；只提交本任务精确文件后更新复选框。

为复用仓库已有隔离机制且不新增测试CLI，可用以下原生Node命令运行任一任务的测试文件；把末行参数换成该任务清单。它调用已有`runTasks(...,{isolated:true})`，每文件隔离HOME/ZYMAIL_HOME/cache；测试自身另需mock网络和系统凭据。

```bash
node --input-type=module - test/daily-analysis-pack.test.js <<'JS'
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTasks } from './scripts/lib/task-runner.js';
const tasks = process.argv.slice(2).map(file => ({
  name: file, command: process.execPath, cwd: process.cwd(),
  args: ['--test', '--experimental-test-module-mocks', file],
}));
const output = mkdtempSync(join(tmpdir(), 'zymail-mail-value-'));
const results = await runTasks(tasks, { output, isolated: true, concurrency: 1 });
console.log(output);
process.exitCode = results.some(row => row.exit_code !== 0) ? 1 : 0;
JS
```

文档阶段仅运行文档结构/链接/空白检查。产品实施阶段按每项风险做功能验证；真正发版另循既有发行契约。本方案不预先执行这些未来步骤。

## 6. 兼容、回退与完成判断

C1–C3为既有契约修复，可以先交付。C4/B1–B5作为新run的协调切换交付：在v2与生成Skill联调成功前，不把新分析版本暴露为默认入口；完成后新run声明v2。旧run维持原schema，只按显式历史恢复指令处理。

Hindsight关闭时停止后续外部读写，保留待核对operation和本地知识；停用不清空bank。数据迁移只追加，真实执行前用已有WAL-safe备份/预检；回退不能让不识别新迁移的旧runtime直接打开用户库，优先关闭新功能或前向修复。

完成记录必须逐项区分“方案完成、源码实现、隔离功能通过、已安装、活体生效”；本轮只完成第一项。未授权生产安装、真实外部同步、日报恢复和付费模型调用都不在此阶段执行。

> 🧠 **From Hindsight memory (Zy-Mail 日报、巡逻与知识沉淀；Zy-Mail 知识模块 V2 重构实施)** — 历史约定要求run/cursor隔离、Agent语义分析与脚本部署分工、V2统一来源/修订/幂等及知识失败不阻断日报。本计划保留这些边界；当前文件定位另经2026-11-05源码核对，不能用历史“已完成”证明本方案已实现。

## 实施交付与裁决

C1–C4 → B1–B5 → H1–H3 已依次提交；H4 保持未实施/关闭。当前契约见 [功能规格](../../specs/mail-value-finops.md)，验证和剩余边界见 [实施报告](../../reports/2026-11-05-mail-value-finops-implementation.md)。

- quota 迁移登记在当前 epoch-2 的 `src/upgrade/v2.js`，保留基线和冻结 checksum，不修改遗留迁移。
- 既有 operation identity trigger 冻结 parent_operation_id。同步的 batch request.members 是成员权威；child response 只缓存关联，response 过期不丢失清理来源，不为此放宽迁移或触发器。
- 官方 Cloud OpenAPI 未提供 version 端点；就绪检查命名操作及所需字段和指定 bank profile，不以 health=200 或试写确认能力。
- 分片不引入新 Agent transport；宿主不具备独立上下文时停止大窗口分析，不宣称已完成。
- 严格基准、真实转化率、真实邮件/飞书/Hindsight、生产升级与活体生效均未执行；它们不构成本轮源码交付门槛。

### 最终审查修复

独立整分支审查复现的 5 个 P2 均在源码修复：共享背景允许同权限 CLI/MCP 消费，cursor/读取回执/grant 仍绑定消费主体；签名续页候选可 relate；引用比较采用规范化结构而非对象键序；completed run 分析冻结；完整动作/成果身份替代 v2 的截断描述去重。最后一项新增独立 `v2-002-action-admission-identity` 迁移，保留旧 ID/状态/期限/外部引用及遗留部分索引，不修改已冻结的 001。
