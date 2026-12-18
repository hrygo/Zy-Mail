# 邮件任务、知识与可选 Hindsight 实施报告

核验日期：2026-11-05（Asia/Shanghai）。分支 `codex/mail-value-finops`，隔离工作树 `zymail-mail-value-finops`，源码基线 `030ef5f`，功能源码提交至 `a6272d9`。本报告记录源码及合成 fixture 的实测，不代表用户安装态已更新或真实投递已完成。

## 交付结果

按 C1–C4 → B1–B5 → H1–H3 顺序实现。当前接口与边界见 [功能规格](../specs/mail-value-finops.md)，分步任务和裁决见 [方案包](../plans/2026-11-05-mail-value-finops/README.md)。

| 范围 | 已交付 |
| --- | --- |
| 基础契约 | 完整有界分页、共享运行时、账户/run/内容绑定来源、本地附件和补读回执、确定性分片、签名固定背景 |
| 待办 | v2 责任/成果准入，只有 create 落正式任务；relate 不改旧任务，建议/证据不足保留解释；正常列表可跳过/重开，版本冲突刷新 |
| 知识 | 全邮件评估与最多 3 候选；可信原件渠道、四条件、完整查重、读写来源闭环；事务配额与单命令维护 grant |
| 部署 | 新 run v2 显式提交；分析/背景/证据/产物身份与 hash 校验；completed 冻结；Markdown 按开关；知识失败不阻断部署 |
| Hindsight | 缺配置/off 零外部请求；一次有界召回；当前本地来源核对；事件增量、固定批次/UUID、原 operation 对账、版本串行和撤销清理 |

H4 原始证据记忆未实施且保持关闭。邮件专用 bank 不自动创建，未配置增强时本地方案完整可用。

## 必要功能验证

机读记录为 `docs/reports/evidence/2026-11-05-mail-value-finops/functional-summary.json`，列出逐文件用例计数。功能集通过隔离 HOME / ZYMAIL_HOME、临时数据库、对象存储与 HTTP 桩执行；每文件独立进程，未把未知回执计为通过。

- 41 个相关 Node 功能测试文件、255 个用例全部通过，覆盖搜索完整性、来源与附件、v2 提交/动作投影、资格/配额/授权、完整本地流程、MCP 发现/契约及 Hindsight 降级/幂等/清理。
- 3 个相关 UI 测试文件、13 个用例全部通过；包含跳过、冲突刷新及可信来源设置。测试环境存在既有 React act 提示，未发生失败。
- `npm run typecheck`、`npm run check:imports`、`npm run check:skill-profiles`、`npm run validate:skill` 通过。Skill 仅重建源码分发包，没有安装到宿主副本。
- 文档结构、站点链接及安装文档 3 个检查文件通过；结果记录在机读证据中。

小型公开 CLI 流程实测包含：一次 v2 分析、知识成功/知识拒绝两条分支、一次 deploy 与原 run verify；只有 create 入库，原关联任务保持版本/状态，P2 期限进入卡片，知识结果不混入日报，digest 关闭时无 Markdown。长描述不同成果各自保留，重复 deploy 返回 already_done 且不增加任务。

Hindsight 仅用桩服务和本地 fixture：接受未核实、超时未知、原 UUID 追踪、旧版本阻塞新版本、checkpoint 写入中断、response 过期、归档/超长版本清理、每日 10 文档、确定无效果失败最多 3 次原批次尝试及服务关闭取消。

## 独立审查

整分支只读审查复现 5 个 P2，修复后同一审查者复核无新增 P1/P2：

| 问题 | 修复与证据 |
| --- | --- |
| CLI 背景封印阻断 MCP | 同权限入口可共享 run 快照；cursor/读取回执/grant 仍绑定消费主体。MCP 首次无 cursor 取得自己的续页引用 |
| 续页任务不能 relate | seal 核验后的私有固定候选统一供提交/构建/验收验证；第 13–15 条可关联，未声明 ID 仍拒绝 |
| 描述前 100 字相同吞掉不同成果 | 独立迁移 002 与完整 admission_key；实际 CLI 保存完整长描述及不同成果，旧 upsert 的 partial target 同步适配 |
| completed 分析可改写 | 不同 hash 拒绝；相同 hash 只读重放，无新 grant、无文件字节/mtime 改变；原 verify 仍通过 |
| reader 引用键序导致 revise 拒绝 | canonical 结构比较保留 selector；实际 read → 实质 revise 通过 |

迁移验证保留旧 task id、done/status、version、deadline、Feishu ID，以及 51 张基线表；001 已冻结 checksum 未修改。002 增加 nullable admission_key/outcome 和部分唯一索引，不清理或合并用户任务。

## FinOps 与验证边界

成本控制落在确定性预算和调用路径：一次主分析、最多一个额外语义 pass；有界分片/固定候选；合格才检索；知识创建/实质修订合计每日 ≤3；Hindsight recall 每 run ≤1、3000 ms/1500 tokens/3 项，异步同步每 tick 一批、每日 ≤10 文档，每文档 ≤8000 码点，原 operation 查询每 tick ≤2。不新增模型 SDK/transport，不调用 Reflect，也不调整用户 bank 的下游策略。

这些是已实现并有功能用例的预算，不是实际费用节省或知识转化率结论。未做严格基准、付费模型实验、真实用户效果对照或全发行门禁。async usage 缺失明确为 unknown。

代码图谱覆盖检查返回全部 97 个相关源码/测试路径；图谱 generation 为 2026-10-01，存在缺失/陈旧记录。实现判断以工作树源码及隔离测试为准，未重建索引。

## 真实副作用与剩余操作

已产生的副作用是隔离工作树源码/文档、Git 提交、临时 fixture、生成 Skill 分发包，以及项目记忆中的本次 initiative 记录。未读取或修改真实 Coremail 邮件/附件，未向飞书或真实邮件 Hindsight bank 发送内容，未更改用户生产配置、数据库、自动化计划、已安装 Skill、副本或常驻服务。

安装态仍需正常版本发布/升级、用户确认可信渠道及可选 Hindsight 数据范围，随后才能观察待办数量与知识复用的实际改善；本报告不把源码完成或测试通过写成部署生效。
