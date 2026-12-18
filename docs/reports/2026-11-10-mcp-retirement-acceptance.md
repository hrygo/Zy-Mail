# MCP 退役与 CLI 单入口验收

**时间：** 2026-11-10（Asia/Shanghai）
**范围：** `main` 工作树；删除 MCP 运行时、第二份 Skill 分发树与相关脚本，重放一次真实只读任务，核对文档与门禁。
**已执行：** 全量 Node 门禁、打包核对、安装入口探针、真实只读邮件重放（6 次调用）、文档门禁。
**未执行：** 真实发送、真实附件解析（PDF/OLE 均未在本地解析）、曾启用 MCP 的机器上的升级实测（本机为源码工作树，非安装态）。

## 环境与版本

| 项 | 值 |
| --- | --- |
| CLI | `1.18.12` |
| Node | `v26.12.1`（mise 安装路径直调） |
| 数据库 | 本地 `~/.zymail/data/mail.db`，1818 封 / 1424 线程 |
| 基线 tag | `pre-mcp-deletion` → `611c1e7a` |

## 一、退役内容

| 资产 | 处置 |
| --- | --- |
| `bin/zy-mail-mcp.js`、`src/mcp/`、`src/platform/mcp/` | 删除 |
| `skill-mcp/`、`skill-src/` | 删除；`skill/` 成为唯一树，同时是维护源与发行物 |
| `scripts/build-skill-profiles.js`、`build:skill-profiles`、`check:skill-profiles` | 删除；不再有生成步骤 |
| `docs/MCP.md` | 删除；文档站点同步去掉 `mcp.html` |
| 7 个 `test/mcp-*.test.js`、6 个 MCP 专属探针 | 删除 |

`npm pack --dry-run` 输出中只剩 `bin/zy-mail.js`，无 `skill-mcp`、`skill-src`、`bin/zy-mail-mcp.js`、`docs/MCP.md`。

## 二、6 步只读重放（ISS-070）

任务取自真实邮件 7871（同业案例征集通知）。全程只读，未创建草稿、未发送、未注册附件资源。

| # | 调用 | 回执 | 字节 | 耗时 |
| --- | --- | --- | --- | --- |
| 1 | `mail context --email 7871 --include-attachments` | `MAIL_CONTEXT_READY`；正文 2451 字符；附件 2194、2195 | 6693 | 0.16s |
| 2 | `attachment text --id 2194` | `ATTACHMENT_TEXT_UNAVAILABLE` / `binary_payload:pdf`；`text_state: raw_only` | 1230 | 0.10s |
| 3 | `attachment text --id 2195` | `ATTACHMENT_TEXT_UNAVAILABLE` / `binary_payload:ole`；`text_state: raw_only` | 1226 | 0.10s |
| 4 | `query search --keyword 同业案例 --limit 5` | `QUERY_READY`；5 条命中，含 7871 本身与 4 条历史先例 | 3400 | 0.13s |
| 5 | `query actions` | `QUERY_READY`；4 条待办，含 `action_id 322`（`pending`，`deadline 2026-11-19`） | 2358 | 0.12s |
| 6 | `mail context --email 6870` | `MAIL_CONTEXT_READY`；历史征集通知，正文 625 字符 | 3419 | 0.11s |

**结论：** 6 次调用完成「定位邮件 → 读正文 → 摸附件 → 找历史先例 → 取待办 → 读先例上下文」的完整只读链路，总计约 0.7 秒、18.3 KB 回执。每步都有内容，没有一次空回执。

**两处缺口（都不是本次退役引入）：**

1. **附件正文不可只读读取。** 2194（PDF，632 124 B）与 2195（OLE `.doc`，27 136 B）都返回 `raw_only`，`text_state: raw_only`、`total_chars: 0`。申报表是这封邮件唯一的可填材料，而只读链路拿不到它的字段清单——要读正文只能走 `extract`（写文件）或 WebUI。回执本身是诚实的，没有伪造 `%PDF` 或字段清单。**这不是退役造成的**：`git diff pre-mcp-deletion HEAD -- src/services/agent-attachment-read.js` 为空，旧 MCP 的 `zymail_get_attachment` 调的是同一个函数，同样返回 `raw_only`；另外拿一份**已下载且有 `parsed_path`** 的 PDF（附件 2276）复测，结果仍是 `raw_only`，说明读取路径本身不解包，与缓存状态无关。登记为 ISS-071。
2. **搜索结果的行标示为 `id`，而 `mail context`/`query actions` 用 `email_id`。** 同一份数据在两条命令里两个名字，Agent 按 `email_id` 取会拿到 `undefined`。

## 三、调用预算

重放期间另有一次被拒的参数尝试（`query search --query`，实际旗标是 `--keyword`）：`INVALID_ARGUMENT`，`allowed` 列出全部合法旗标，`side_effects.local_read: true` 但无实际读取。它没有消耗读取预算，但说明「搜索用什么旗标」需要一次试错才能确定——Skill 的 `command-reference.md` 已列 `--keyword`，属于文档可避免的成本。

## 四、门禁

| 门禁 | 结果 |
| --- | --- |
| `npm test`（Node 全量） | 全部通过；唯一 EPERM 为本机 `~/.zymail/data/thread-maintenance.lock` 的环境限制，单独重跑为绿 |
| `npm run validate:skill` | 通过；`skill/` 20 个 markdown 文件、`SKILL.md` 19 800 字节预算内 |
| `test/docs-structure.test.js`、`test/docs-build.test.js`、`test/install-docs.test.js` | 23/23 通过 |
| `node scripts/probes/probe-install-entry.mjs` | 9/9 通过 |
| `npm pack --dry-run` | 无退役资产残留 |

## 五、遗留

- 曾启用 MCP 的机器升级后可能残留宿主配置；升级说明给出清理动作，`doctor` 报残留而不静默改写宿主文件。
- 无 shell 的宿主不再受支持：不注册工具就没有调用路径，文档已写明。
- 标识符统一（`id` / `email_id` / `attachment_id`）与附件只读解析是独立收敛项，不在本次退役范围内。
