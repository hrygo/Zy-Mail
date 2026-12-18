# Agent 入口改造：实施前证据冻结

冻结时间：2026-10-01（Asia/Shanghai）。

用途：为 `2026-09-30-agent-entry-architecture-luna-guide.md` 的 U0–U8 提供可复核的起点。本文件只记录当前状态，不把历史数据、计划标签或安装副本当作能力验收。

## 源码与分支

| 项目 | 冻结值 |
| --- | --- |
| 仓库 | `~/Documents/Zy-Mail` |
| 实施分支 | `feat/agent-entry-profiles` |
| 改造基线 | `ed45df6ba32eead8b08d242bff1c4b56563137cf` |
| 决策登记提交 | `a43979c2ae83a8936f0af3d6f229cad573262e0b` |
| 冻结时工作树 | 干净；仅包含本任务已提交的方案文件 |
| 主机 | macOS 27.0，arm64 |
| Node.js | v26.9.0 |
| npm | 12.1.0 |
| Codex CLI | 0.159.2 |

旧评测 manifest 记录的 Codex CLI 是 0.156.1；后续效率验收必须记录实际 resolved 版本，不能沿用该值。

## 当前产品入口面

`src/cli/command-catalog.js` 当前公开 49 个命令。Agent 相关主要分组：

- 查询：`query`、`mail context`、`context pack`、`topic`、`situation`、`knowledge`、`contacts`、`template`。
- 草稿与发送：`draft`、`send`、`attachment`、`recall`、`query delivery`。
- 业务产物：`daily`、`patrol`、`patrol-card`、`digest`、`fetch`、`fetch-sent`、`sync-*`、`backfill-*`。
- 人类维护边界：`login`、`onboard`、`configure`、`policy`、`doctor`、`migrate`、`webui`、`setup`、`schema`、`help`。

`src/mcp/tools.js` 当前声明 16 个操作：

```text
zymail_capabilities
zymail_search_mail
zymail_get_mail
zymail_get_thread
zymail_resolve_contacts
zymail_find_knowledge
zymail_get_attachment
zymail_get_draft
zymail_get_delivery
zymail_create_draft
zymail_revise_draft
zymail_preview_draft
zymail_cancel_draft
zymail_import_attachment
zymail_send_draft
zymail_reconcile_delivery
```

这是当前注册面，不是完整能力证明。知识写入、绑定管理、daily/patrol、撤回、模板、topic/situation 写入和维护操作等仍需按能力矩阵逐项判定。

## 已安装 Skill

三个宿主目录都存在完整的 19 文件 bundle，内容哈希一致：

| 位置 | bundle tree SHA-256 | `SKILL.md` SHA-256 |
| --- | --- | --- |
| `~/.agents/skills/zy-mail` | `6373509686fa82a3213830bcd1e93834aed65891117d8405793008ffb43a0140` | `8b84da387b8ee57ecdb3dee3146a141bd79c5ee0e28a8f1eeed699b176ff5320` |
| `~/.codex/skills/zy-mail` | 同上 | 同上 |
| `~/.claude/skills/zy-mail` | 同上 | 同上 |

仓库候选 `skill/` 当前为 21 文件：

- bundle tree SHA-256：`74bec0be319217fa87300621ebd65b3667f72cde0cd7d0049de24349098b4546`
- `SKILL.md` SHA-256：`ac3825dcbf8fabea3d50e4e99d39c93b5a7e93caebd6841c978bda46a7bbe725`

因此“仓库已修改”不等于“宿主已安装”。后续 profile 安装必须以目标路径 tree hash 和激活探针为准。

Codex 配置中 `~/.codex/skills/zy-mail/SKILL.md` 被显式禁用，保留 `~/.agents` canonical 副本。当前 `~/.codex/config.toml` 未发现 zy-mail MCP 注册项。未读取或记录无关配置值、凭据或环境变量。

## 旧评测数据

目录：`/tmp/zymail-screen-full`

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `manifest.json` | 2056 | `87eb3a4641cd0becd58353bd0e9fdac85f581eecae42bf8d0e25fd655067d071` |
| `plan.json` | 52901 | `0f4d6f825098323ee0eeb5517d8320f4c06b919b0b3079707cd8d6291026d5be` |
| `runs.json` | 54692 | `a5a1b4a897dcd5c5278333229e4c9847b2e9ed277f6b215b9585079de49ad8f8` |

manifest 声明：

- comparison：`skill_ab`
- model：`opencode-go-space-bunny-free`
- reasoning effort：`high`
- condition：`hot_run`
- mode：`screening`
- planned runs：128

当前文件状态：

- `plan.json` 总计 128 条：42 `completed`、1 陈旧 `running`、85 `pending`。
- `runs.json` 只有 42 条 completed rows，全部标 `hot_run`；覆盖 5 个完整 case 和 1 个 case 的部分轮次。
- 进程核验未发现 `run-paired-matrix`、`run-behavior-eval`、`codex-exec-runner` 或 `/tmp/zymail-screen-full` 相关活进程。

结论：旧评测已停止，原始数据保持不动。`plan.json` 的 `in_progress` 和陈旧 `running` 行不是活任务证据，也不能用于验收。它只有 `skill_ab` 标签，没有证明真实冷启动、热复用或故障恢复。

## 证据等级

| 等级 | 含义 | 当前示例 |
| --- | --- | --- |
| 已核实 | 当前文件、配置或进程状态直接支持 | 49 个 CLI 命令、16 个 MCP 操作、三个宿主 Skill hash |
| 历史记录 | 当时产生，可能过期 | 42 条旧评测、旧 Skill hash |
| 推断 | 尚未由实验支持 | 固定入口会降低 Agent 决策成本 |
| 未验证 | 缺少授权或缺可靠证据 | 生产 MCP 完整性、端到端 token/time 不退化 |

## 保护边界

- 测试继续暂停；本冻结未运行产品、集成或模型测试。
- 不修改旧评测目录，不把 `running` 行改写为失败或完成。
- 不修改已安装 Skill 或宿主 MCP 配置；profile 安装属于后续实施步骤。
- 不读取无关私人配置，不记录凭据、完整配置内容或真实邮箱数据。
- 不重写 Git 历史。
