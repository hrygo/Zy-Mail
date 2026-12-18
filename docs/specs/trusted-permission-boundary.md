---
title: 可信权限边界审计
date: 2026-10-01
status: reference
---

# 可信权限边界审计

> 核验日期：2026-10-01，代码基线 `feat/agent-entry-profiles`（含 `63d4d6d`）。范围：Agent 可达路径上的 shell、数据库、凭据、批准写入与本地文件导入。
> 一句话：**shell、数据库、凭据、批准写入四面均无 Agent 可达的提权路径；唯一实质暴露是本地附件导入无范围限制，已补上 CLI 侧缺失的闸门，默认值是否收紧留给你决定。**

本文为静态审计，未执行测试。行号对应该提交，读者请以代码为准。

## 1. 结论表

| 面 | 结论 | 证据 |
|---|---|---|
| shell | 无 Agent 可达的进程派生 | `src/services/`、`src/mcp/` 内无 `spawn` / `execFile` / `child_process` |
| 数据库 | 无注入面 | 全部参数走 `?` 绑定；拼接的片段都是模块常量（`${where}`、`${LEVEL_SUBQUERY}`、`${DRAFT_COLUMNS}`） |
| 凭据 | 工具面不可达 | MCP 工具与 runtime 不触碰 keychain / 凭据存储 |
| 批准写入 | 写入点收敛且不可被工具触达 | 原子 temp+rename、`0600`、带锁、路径不来自请求 |
| 本地导入 | **曾无范围限制；闸门已补，默认待定** | 见 §2 |

## 2. 唯一实质暴露：本地附件导入（已缓解，剩一个决策）

Agent 自己指定附件路径。`local-attachment-resource.js` 的 `resolveImportPath` 只在 `roots.length > 0` 时做包含性校验，所以**没有配置任何根 = 不限制**。空值与"未配置"在代码里是同一件事，无法区分。

后果：Agent 可以把本机任意可读文件（`~/.ssh/id_rsa`、`~/.npmrc`、浏览器 cookie 等）导入成草稿。配合批准审计的发现——CLI 上"预览→发送"没有代码级的人机闸门——这在 CLI 入口是一条完整的读文件并外发路径。

MCP 侧风险小但不为零：它支持 `--import-root`，**默认也是空**；只是默认 `read-only` profile 不注册导入工具，所以暴露面比 CLI 小。

已做的（`63d4d6d`）：

- CLI 现在读 `config.toml` 的 `[attachments] import_roots`，与 MCP 的 `--import-root` 同一份列表、同一处强制。导入策略是部署策略，不该藏在请求里，更不该由调用方选择是否提供。
- 每张导入回执带 `import_root_scoped`。未受限时它为 `false`，于是"这次导入没有被目录约束"这件事同时出现在选择路径的 Agent 和审阅预览的人眼前，而不是只留在配置里。

实测（真实服务，非模拟）：根内文件放行且自报 scoped；根外文件以 `IMPORT_SCOPE_REQUIRED` 拒绝；无根时行为不变、自报 unscoped。

**已决定（2026-10-01）：收紧（fail-closed）。** 未配置导入根时直接拒绝导入。

理由不是"限制本地读取"——调用方本来就握着 shell，`cat` 拦不住。真正被保护的是**外发的那封邮件**：Agent 读一个文件会出现在它自己的轨迹里，Agent 把文件当附件发出去不会。提示注入不关心调用方有没有 shell，所以根列表由默认强制，而不是"配了才生效"。

落地形态：

- 服务层 `importLocalAttachment` 的 `requireImportRoots` 默认为 `true`。`importRoots` 缺席与空数组走同一条分支——早先的写法在缺席时提前返回，把必检分支漏给了恰恰要拦的那个调用方。
- CLI 从 `config.toml` 的 `attachments.require_import_roots` 读该策略，缺省为 `true`；写 `false` 是显式退出。`attachment import` 此前完全不传 `importRoots`，即使配了根也能被这条路径绕过，现已与 `draft prepare` 读同一份部署策略。
- MCP 的 `requireImportRoots` 默认为 `true`，`--allow-unrestricted-import` 是显式退出。
- 拒绝消息写明补救方式（`attachments.import_roots` / `--import-root` / 显式退出）；拒绝发生在任何持久化写入之前，回执里的 `import_root_scoped` 继续区分"被目录约束"与"没被约束"。

实测：`local-attachment-resource` 9/9（探针 `probe-import-roots.mjs`），CLI 四种配置实跑——无根拒绝且退出码 1、根内放行且 `scoped=true`、显式退出放行且 `scoped=false`、根外拒绝。顺带修掉一个既有缺陷：`attachment-register` 顶层 `.catch()` 调用 `fail()` 会二次抛出 `ReportedFailure`，任何错误都会在正确的信封之外再喷一段堆栈。

## 撤回曾有一条无批准通路（已修）

`recall-mail.js` 的 `safeFlow` 只在出现 `--input`、`--approval-token` 或 `--preview` 时为真。`zy-mail recall --mid <mid>` 与 `--id <id>` 单独出现时走另一条分支，**直接开 `ApiSession` 调 `recallMessage`，没有预览也没有批准**。`docs/USER_GUIDE.md` 还把这个形式当作正常功能写着「直接撤回指定已发送邮件」。

这比"MCP 侧的批准边界较弱"更严重：它不在可选入口上，而在默认入口上，并且今天是可触发的。实测（临时 home）确认该分支确实走到远端，回执 `destructive_remote: true`，只因无凭据才在 `session.init()` 停下——在配置完整的机器上它会完成撤回。

撤回会移除一封**已经发出**的邮件，因此现在只有一条路径：`--preview` 签发一次性 token，再用同一个 selector 加 `--approval-token` 执行。不带 token 一律以 `APPROVAL_PREVIEW_REQUIRED` 拒绝，且拒绝发生在任何会话建立之前。`--mid` / `--id` 作为 selector 仍然直接可用（这是 `2026-09-29-mail-send-contract-hardening` 明确要求的，不要求先写 JSON 文件），只是不再能跳过批准。已删除的 `resolveTarget()` 是那条直通路径专用的。

实测：两个 selector 各 6 条断言共 12 条成立（退出码 10、`APPROVAL_PREVIEW_REQUIRED`、`remote_write` 与 `destructive_remote` 均为 false、输出无 `ApiSession`/`Coremail` 泄漏），且 `--preview` 仍能签发可用 token——否则这道闸门就只是墙，不是门。测试已写入 `test/recall-approval-cli.test.js`，其中 `--id` 一例必须先 seed 本地 outbound 行，否则会在目标解析处停下，测试会在没走到批准检查的情况下通过。

对 C24 的影响：MCP 侧若要提供撤回，同样不得复制这条直通路径。`mail_approval_requests` 表的 `draft_id` / `revision_id` 均为 `NOT NULL REFERENCES` 且 `purpose` 被 `CHECK` 限死为 `mcp_send`，撤回没有草稿，因此忠实实现需要新的持久化用途与 WebUI 批准入口——这属于投递面改动，且其验证需要一个真人在 WebUI 上点确认，测试暂停期间无法完成。

我的建议是收紧，理由是这条链上没有代码级的人机闸门（见批准审计 §3），提示 + 人工审阅是唯一剩余防线，而审阅者看到的是一个叫 `id_rsa` 的附件名，不一定把它和"任意本地读"联系起来。这是治本与短期方案成本差异显著的场景，按约定交给你决定。

## 3. 与批准审计的交叉结论

MCP 的批准由工具缺席强制（23 个工具里没有任何能签发批准的），CLI 的单次发送在 `--agent-json` 下被代码拒绝，但"预览→发送"没有等价闸门。完整分析见 [approval-and-send-boundary.md](approval-and-send-boundary.md) §3。

把两件事放在一起才看得到本项目的真实风险形状：**MCP 入口同时关掉了两个洞**（批准靠工具缺席、导入默认不注册工具），CLI 入口两个都开着。这也是"选哪个入口"不只是一个 token 取舍的原因。

## 4. 未覆盖

- 静态审计，未执行任何测试。WebUI 路由侧的批准交互、浏览器扩展与 systemd/launchd 服务安装路径不在本文件范围。
- 未做渗透测试或模糊测试；本审计的依据是代码结构与调用面，不是攻击尝试。
