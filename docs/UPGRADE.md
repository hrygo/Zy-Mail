# Zy-Mail 升级方案（交给 Agent 执行）

> **读者**：把升级交给 Agent 做的同事。**基线**：核验日期 2026-11-24。
> **原则**：能直接迁移就直接升级；无法由目标运行时安全转换时，旧版本继续运行，由 Agent 使用确定性迁移工具在隔离副本完成迁移。升级不卸载旧版本、不删除 `~/.zymail`、不手工改数据库。
本次用户可见变更见 [版本更新说明](RELEASE_NOTES.md)。完整安装状态机见 [安装契约](INSTALL.md)。

设备接入受管渠道后可以使用下面的在线升级流程。持有新版用户包的同事从「一、先确认走哪条路」开始，安装器会随新版自动接入。 [安装契约](INSTALL.md)

---

## 未接入受管渠道：v2.x GitHub Release 更新提示

未配置受管更新渠道时（`zy-mail update status` 为 `not_configured`），「软件更新」面板与 `zy-mail update check` 会读取 GitHub Release 的 `latest.json`，并用同版本 `SHA256SUMS` 交叉校验资产摘要后给出结果（强制 HTTPS、8 秒超时、响应体大小上限；成功结果缓存 15 分钟，手动「检查更新」绕过缓存）。发现新版时面板展示当前/目标版本、对应平台安装包与 Release 页面链接及 SHA-256 校验信息；按页面提示下载并安装即可完成升级。该路径只提供只读发现与安装引导，不写入受管渠道缓存，也不会自动下载或代替用户安装。


## 受管设备的在线升级

公网个人设备跟踪 MegaCube `latest`。已绑定同源、同公钥公网 `dev` 的用户可重跑一次正式 `latest` 命令接入该渠道，保留原数据和会话。设备管理员策略优先。企业在线设备沿 IT 绑定的 Folib 渠道更新，离线设备从软件中心领取已验签新版。DSH 市场用户更新 `dsh-coremail` 后按面板提示重载插件，再确认激活同一市场版本。激活沿用设备的签名更新事务。版本仍不一致时，先重启 DSH，再使用标准升级入口。

Zy-Mail 常驻运行时在后台检查受管渠道。发现新版后，左上角版本号短暂高亮，并保留上箭头。点击版本号打开「软件更新」面板，可查看目标版本或立即检查。选择「稍后处理」后，仍可从版本号查看同一候选版本。

- **确认安装。** 面板显示当前版本、目标版本、按当前安装版本动态裁剪的变更摘要和重启影响：相邻版本升级仅展示目标版本说明；跨版本升级自动汇总所跨越中间版本的摘要供展开查阅（签名索引仍沿用 `schema_version: 1` 的 `release_summary` 字段，向后兼容旧版客户端）。选择「开始更新」后，依次下载并校验制品、安装并重启服务、核验新版。
- **等待核验。** 工作台在服务重启时自动重连。等待时间较长时，可选择「立即重连」。新版服务通过核验后，选择「刷新工作台」加载新版界面。写信时可选择「稍后刷新」，完成邮件后点击左上角版本号返回软件更新面板。
- **恢复检查。** 更新服务暂时不可达时，当前版本可继续使用。面板保留上次成功时间和已确认的说明。网络恢复或发布目标变化时，使用「重试检查」获取新结果。
- **继续原作业。** 更新需要登录时，选择「查看登录步骤」，完成本机登录和二次验证，再选择「已完成登录，继续更新」。更新中断且保留了作业时，选择「继续更新」恢复。

- **终端 CLI 入口（可选）**：终端或自动化场景也可使用 `zy-mail update check`、`zy-mail update status --agent-json` 与 `zy-mail update apply --candidate <candidate_id>`。

```bash
zy-mail update check
zy-mail update status --agent-json
zy-mail update apply --candidate <candidate_id>
```

工作台更新与终端应用命令均基于同一套签名索引校验与升级事务状态机执行。版本号只用于回答“是否有更新”；目标安装器会读取本机 SQLite 数据库，判断能否直接迁移。跨多个 minor 不需要安装中间版本，也不需要桥接包。未接入渠道的旧版可运行受管用户包的安装器完成一次升级，之后由工作台自动检查。 [首装与旧版接入](INSTALL.md#受管在线安装)

如果已有保留的更新作业，按提示完成业务登录或管理员交接后，可在工作台点击 **「继续更新」**，或在终端用**原候选 ID** 重跑同一条应用命令。续跑会复用同一签名索引、制品身份和升级作业。到达 `write_intent` 后若返回 `recovery_required`，保留 `job_id`、目标版本和错误码，由维护者沿既有协调器的恢复契约处理，数据库与运行指针一并受协调器保护。 [安装恢复边界](INSTALL.md#交互接力与恢复)

`UPDATE_INSTALL_READY` 表示安装器结果及实际 CLI、Skill、服务身份和工作台资源均已通过验收。

## 一、目标运行时的实际判定

```bash
zy-mail --version
```

| 数据库实测结果 | 安装器动作 | 用户可用性 |
| --- | --- | --- |
| 目标运行时能读取并演进当前结构 | 在原安装内完成迁移，通过健康检查后切换 | 升级完成后直接使用新版 |
| 当前是旧结构或未登记的可读结构 | 只安装独立目标运行时，旧服务保持活动；生成迁移交接 | 旧版继续可用，Agent 完成准备后再切换 |
| 数据库版本高于目标、损坏或不可读 | 在写入前拒绝升级 | 旧版继续可用，保留现场供维护者处理 |

判定依据是数据库完整性、schema 方向、迁移账本和目标运行时实际能力，不是版本号距离。`minimum_source_version` 仍保留在签名发行策略中，用于表达产品的最低可识别范围；它不再被当作“必须寻找桥接版本”的规则。

两点前提：

- Node.js 不低于 `22.16.0`（`node -v` 检查，推荐当前 LTS；在线安装脚本在缺失时会自动准备独立的 Node.js 环境）；
- 联网环境优先探测最快可达的公网镜像或使用公司代理下载运行时依赖与 Chromium；网络受限时自动回退渠道私服与随包离线依赖载荷。

版本较旧本身不会触发拒绝。只有目标运行时不能安全处理的数据库才会在写入前被具名阻止，例如 `UPGRADE_SCHEMA_NEWER` 或 `UPGRADE_SOURCE_CONFLICT`。

---

## 二、通用准备

1. 把升级包解压到**本机磁盘**上的任意目录。Windows 不要放在网络驱动器、UNC 路径或 Parallels 共享目录。
2. **保持旧版本可用**。升级全程不需要你停用或卸载它——新版本会装进独立目录，验证通过后才切换。
3. 记住入口：macOS/Linux 是解压目录里的 `./install.sh`，Windows 是 `.\setup.ps1`。

---

## 三、直接升级

把下面这段话复制给 Agent，把 `<解压目录>` 换成实际路径：

> 请在 `<解压目录>` 运行 `./install.sh --agent --json --no-open`（Windows 用 `.\setup.ps1 -Agent -Json -NoOpen`）完成 Zy-Mail 升级。请按返回的 `phase` 和 `next_actions` 逐步推进；需要我本人完成的动作（本机登录、二次验证）请直接告诉我该做什么。全部完成后运行 `zy-mail doctor --online --json`。核对活动 CLI 已切换到目标版本，在线诊断退出码为 0 且 `overall=ready`，并把升级前后版本号、最终状态和遗留待办汇报给我。

Agent 会依次完成：

```
校验发行包清单
  → 写入独立版本目录并记录 runtime 身份
  → 读取真实数据库并确认目标运行时可以迁移
  → 在停写快照上执行候选迁移
  → 校验 CLI 与 Chromium
  → 切换 current 与 zy-mail wrapper
  → 刷新 Agent Skill
  → 重启后台同步服务并通过 health
  → 在线与增强项验收
```

配置、登录状态、邮件数据库、附件和自动化设置由安装器保留。新版本健康检查失败时，由协调器依据持久化作业状态处理。`write_intent` 之前可按回执恢复旧运行时及服务，达到写入边界后按原作业恢复，并核对数据库和活动运行时的身份。

新版通过健康检查且升级完成状态写入磁盘后，安装器清理本次及历史已完成作业的候选库和迁移暂存副本，保留作业回执及诊断报告。常规升级备份按完成顺序保留最近 3 份已核验可用的副本。备份缺失或校验失败时，安装器保留仍可用的旧副本，直到有足够的较新备份接替。中断作业、健康检查失败的作业和迁移交接保留恢复所需的文件。重跑同一已完成作业可继续未结束的清理。

---

## 四、Agent 辅助迁移

目标运行时不能直接转换当前数据时，安装器会进入 `phase=migration_handoff`。此时：

- `status=needs_user_action`，`completion.overall=needs_action`，退出码为 10。候选版本记录在 `installation.version`，`installation.status=staged`。活动版本记录在 `installation.active_version`，原 `current`、数据库和服务继续使用；
- 安装器短暂停写旧服务，生成 WAL 安全、带清单和 SHA-256 的只读快照，然后恢复旧服务；
- 回执的 `migration.migration_handoff` 提供交接文件 `handoff_path`、指南 `guide_path` 和提示词 `prompt`。在线更新命令的同一交接位于 `data.migration_handoff`。

把安装回执的 `migration.migration_handoff.prompt` 交给 Agent。确定性工具负责全部数据写入，Agent 负责读取报告、处理阻断项和协调用户确认，不应手工编辑 SQLite。

完成 `inspect`、`prepare` 与 `status` 后，Agent 展示版本、对账计数、quarantine 与服务切换影响，并等待用户明确确认本次切换。准备回执的 `acceptance_hash` 绑定本次演练，用户确认单独取得。若重新生成快照，以新交接重新演练并确认。

迁移期间活动 `zy-mail` 仍指向旧版本。以下命令中的 `$TARGET_CLI` 必须替换为交接 JSON 的 `target_cli`，不要用活动 `zy-mail` 执行迁移：

```bash
node "$TARGET_CLI" migration inspect --handoff <handoff.json>
node "$TARGET_CLI" migration prepare --handoff <handoff.json>
node "$TARGET_CLI" migration status --handoff <handoff.json>
node "$TARGET_CLI" migration refresh --handoff <handoff.json>
node "$TARGET_CLI" migration apply --handoff <handoff.json> \
  --state <migration-state.json> --confirm <acceptance_hash>
```

| 步骤 | 作用 | 数据边界 |
| --- | --- | --- |
| `inspect` | 核验交接、快照哈希、完整性、数据方向和关键计数 | 只读 |
| `prepare` | 在交接快照的隔离副本完成计划、备份、导出、转换、导入、索引、对账和演练 | 不修改活动旧库 |
| `refresh` | 旧版在交接后继续写入了数据时，重新停写并生成新快照 | 新交接取代旧交接 |
| `apply` | 停旧服务，复核活动源与演练源完全一致，切换数据库和运行时 | 通过只读验收后才开放写入 |

`apply` 的失败边界是数据安全的边界：

- 源指纹不一致时返回 `MIGRATION_SOURCE_CHANGED`，不替换活动旧库，并恢复旧服务；此时先执行 `refresh`，再重新 `prepare`。
- 在开放写入前发生目标运行时或只读健康检查失败时，恢复旧数据库、旧运行时和旧服务。
- 开放写入后若目标服务没有通过健康检查，保留迁移后的数据库和目标运行时，不自动覆盖可能已经产生的新写入；按 `migration status` 和回执检查服务。
- 快照、quarantine、恢复副本和迁移状态文件都不得删除。

迁移准备和演练通过后，`apply` 的 `--confirm` 必须是 `prepare` 返回的精确 `acceptance_hash`。该值不是可跳过的提示，也不是可由聊天内容替代的批准。

---

## 五、升级后自查（约 1 分钟）

```bash
zy-mail --version                 # 版本号应为最新版本
zy-mail doctor --online --json    # 关注 completion.overall=ready
zy-mail policy status             # 关注策略版本与有效期（不会显示名单）
zy-mail mail preflight --agent-json  # 查看 data.webui.state 与 deep_links
```

原生 Zy-Mail App 是默认界面；无头/Linux 环境可运行 `zy-mail webui` 前台启动一次性受保护审批页（`http://127.0.0.1:12345`）。完整验收以安装器 `ready` 和 `completion.overall=ready` 为准。

如果这次升级带来了新的命令或新的 Skill 内容，升级后**重新分发一次 Skill**，让宿主里的副本与刚装好的产品一致：源码工作区用 `make install-skill`，用户包里重跑同一安装入口。之后重启宿主 Agent，让它重新加载新的 Skill 与命令说明。命令契约随时可查：`zy-mail schema <command> <subcommand>`。

---

## 五之二、从旧版的 MCP 入口迁移

旧版本除了 `zy-mail` 还发布过一个 MCP 入口（`zy-mail-mcp`），并在宿主配置里注册过它。这个入口已经移除，产品只保留 `zy-mail` 命令加 Skill 一条路径。

升级不会去改宿主自己的配置文件——那是宿主的文件，安装器没有权限也不该代理它。如果旧版安装时注册过，宿主会继续尝试拉起一个已经不存在的程序，表现为启动报错或工具列表为空。清理方式是按宿主的文档删掉那条注册，例如：

| 宿主 | 旧注册残留 | 清理动作 |
| --- | --- | --- |
| Claude Code | `~/.claude.json`（或项目 `.mcp.json`）中的 `zy-mail` / `zy-mail-mcp` 条目 | 删掉该条目，保留 Skill |
| Codex | `~/.codex/config.toml` 的 `[mcp_servers.<name>]` | 删掉该段 |
| 其他 | 任何指向 `zy-mail-mcp` 的启动项 | 删掉启动项 |

清理后重启宿主。此后 Agent 通过 `zy-mail` 命令工作，Skill 提供命令说明与发送流程。

旧版曾用 `--profile`、`--import-root`、`ZYMAIL_MCP_ACTOR` 区分 MCP 入口的权限与导入范围；这些参数随入口一起消失，不再生效。命令级的限制仍然存在：只读子命令不写本地库，附件导入只接受 `config.toml` 里 `attachments.import_roots` 声明的目录。

### 调整自动化脚本

- 读取附件正文的旧命令 `zy-mail attachment read` 已移除。改用 `zy-mail attachment text --id <attachmentId> --agent-json`；需要绑定日报运行时再加 `--run-id <runId>`。以 `text_state` 判断正文是否可用，并按 `next_offset` 续读。
- `--agent-json` 回执不再包含 `data.legacy_result`。将读取路径调整为命令当前的 `data` 字段，例如查询结果读取 `data.results`；具体字段以对应命令的帮助和 Schema 为准。

---

## 六、受保护收件人策略

完整用户安装包自带首装策略。安装器逐字节保留已有收件人策略，并优先迁移旧版名单。包内 ZIP 即使版本更高或被显式选中，也只用于本机首次安装策略。

需要更新或修复已有策略时，使用分发方单独下发的 ZIP。ZIP 放在解压目录之外。

```bash
./install.sh --replace-policy --policy-package "/path/to/organization-policy.zip" --agent --json --no-open
```

```powershell
.\setup.ps1 -ReplacePolicy -PolicyPackage "C:\path\to\organization-policy.zip" -Agent -Json -NoOpen
```

已安装 CLI 也可用 `zy-mail policy update <zip>` 更新单独下发的策略。

空文件、损坏文件、过期策略和已有记录均保留。回执报告 `POLICY_INVALID` 或 `POLICY_EXPIRED` 与 `policy_ready: false`，发送在有效策略恢复之前保持阻断。

本机缺组织 profile 时，安装器可用随包策略 ZIP 补齐 `product-profile.json`，并返回 `profile_installed_from_package: true`。

---

## 七、出错怎么办

| 现象 | 处理 |
| --- | --- |
| 提示 Node.js 版本过低 | 升级到 `>= 22.16.0`，再重跑同一入口 |
| 认证中断、浏览器被提前关闭 | 先在本机终端 `zy-mail login` 完成登录与二次验证，再重跑同一安装入口 |
| 迁移停在未知 migration、checksum 不匹配或源数据已变化 | **不要手工改数据库**。先通过交接的 `target_cli` 运行 `migration status`；源数据变化时执行 `refresh` 后重新 `prepare`，未知结构交回维护者处理 |
| 后台服务 health 未通过 | 保留回执，按协调器报告的阶段检查服务与版本身份。到达 `write_intent` 后，沿原作业处理恢复 |
| 安装中途退出或断电 | 按回执重跑原入口。受管更新使用同一候选 ID，受管引导使用同一启动命令，协调器按原作业和实际运行状态恢复 |
| 提示 `needs_user_action` | 这是正常接力信号，不是失败。按 `next_actions` 做完那一步再重跑 |

**任何情况下都不要**：删除 `~/.zymail`、手工编辑数据库、手工改 `current` 版本链接、用 `--force` 之外的手段绕过预检。

---

## 八、给发布维护者的备注

- 受保护收件人名单变化时，必须递增 `config/internal-release.yaml` 中的 `policy.policy_version`，否则随包同发的策略包会被判为"已是最新"而跳过刷新。
- 用户包在 `packages/` 下同时携带运行包与私有策略包；`packages/SHA256SUMS` 记录校验值，可用于内网传输后的完整性核对。
- 历史用户包只用于来源矩阵和迁移兼容验证，不再作为必须安装的桥接版本。含私有 profile 与策略的历史用户包须保存在受限位置，仅向授权对象分发，不纳入公开制品。
- 正式分发完成后再更新 `.agents/skills/zymail-release/last-formal-release.json`；本地 `make dist` / `make setup` **不算**分发。详见该 Skill 的 SOP。
- 发行流程与门禁见 [DEVELOPMENT.md](DEVELOPMENT.md)。
