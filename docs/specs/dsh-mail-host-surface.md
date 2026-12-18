---
title: dsh-mail 宿主界面边界：不注册斜杠命令
date: 2026-11-10
status: implemented
---

# dsh-mail 宿主界面边界

`dsh-mail` 把本机 Zy-Mail 接进 DeepSeek Harness，但它只是宿主适配层：不接收凭据、不代理正文、不内嵌 WebUI，也不维护第二套状态。

插件默认启用，优先使用显式 `nodePath`，否则从 DSH managed runtime 解析 Node。导入离线包后，用户在邮件面板填写身份，在本机浏览器完成登录和 2FA，再从面板启动工作台。支持 ShellEnv 的宿主向 Agent 提供插件选定的 Node 与 CLI。

组织离线包携带首配所需的运行时和组织配置。若已存在同版本公版运行时，面板的浏览器登录可选用包内同版本 CLI 初始化组织配置，正常状态、Agent 和服务仍使用已装运行时。普通 npm 包依赖匹配版本的 `zymail`，组织配置由组织安装包或私有策略包提供。面板首配只写缺失的身份，版本不一致或存在无法辨别来源的旧数据时，使用 Zy-Mail 标准安装升级流程。

**包名与插件 ID 约定**：该集成包在 npm 与插件市场中的包名及前端模块注册 ID（`client.js` 的 `window.__ModuleLoader__.load({ id })`）固定为 **`dsh-coremail`**；宿主插件实例 ID（`cordis.patch.yml` 的 `id`）、Cordis 插件名（`src/index.mjs`）、bundle 目录（`packages/dsh-mail/`）、Slot ID（`dsh-mail` / `dsh-mail-setup`）与 Host HTTP 路由前缀（`/api/dsh-mail/*`、`/dsh-mail/install-guide`）固定为 **`dsh-mail`**。两者有意解耦且受静态门禁保护，互不混用。

## 一、边界：四类入口，零个命令

| 入口 | 注册位置 | 作用 |
| --- | --- | --- |
| 分体胶囊 | `conversation.input.left`（id `dsh-mail`，order 25） | 左侧主热区开面板；右侧外链热区直达 WebUI；runtime 不可用时打开安装说明 |
| 设置面板 | `shell.overlay`（id `dsh-mail-setup`） | 分项状态、身份配置、浏览器登录、准备并启动、快捷指令 |
| 工具 `zymail_status` | `tools` | 给 Agent 的分项状态与下一步 |
| 运行时 Skill | 注册产品自带的 `skill/`（CLI profile） | Agent 的邮件操作说明 |

宿主**不注册任何斜杠命令**，`inject` 也不再把 `commands` 服务列为依赖。

面板快捷指令把所选范围、邮件定位和任务填入会话输入框。Agent 按产品 `zy-mail` Skill 的任务路由处理查询、知识检索和草稿交接。

同名 Skill 由 DSH 按当前 Agent 与工作目录解析。用当前会话调用 `zymail_status`。`skill.effective` 表示获胜定义使用 CLI profile，`skill.in_sync` 核对该定义的入口与实际资源根中的参考、资产和 Agent 元数据是否与发行包一致。可观测的缺失或差异为 `false`，资源根不可观测为 `null`。安装器保留无归属回执的同名目录、内容已变的旧副本及符号链接。只有对照旧安装回执且哈希一致的目录才可迁到安装器备份区。已禁用的插件在升级和重装后保持禁用。

面板的已批准草稿计数来自工作台汇总。用户从草稿箱核对状态后，回到发起原草稿预览的会话继续投递。原会话的用户确认和工作台批准均适用。

在线和软件中心升级若暂存了目标版本，面板显示原迁移交接文件。再次打开面板时，Host 从持久记录核对原作业、来源和目标制品。用户可把交接文件提供给 Agent，由其使用文件中记录的目标运行时核验备份和迁移计划。原作业无法核实时，面板指引回到原升级入口。

## 二、为什么不做命令面

- **覆盖面与面板重叠**：命令只可能覆盖状态、打开、登录、服务首配四类，其中状态、打开、登录交接、首配在面板都已有等价入口。
- **交互动作由实际界面承接。** 身份表单在邮件面板，登录与 2FA 在本机浏览器。终端入口保留完整诊断和服务管理。
- **解释成本高于收益**：历史实现的语法提示用嵌套方括号列出视图（`open [today|inbox|…]`），被读成十一个平级动词；用户输入 `/zymail inbox` 只会拿到一段用法文本。两条路径（命令与面板）各写一份语法，还要各自测试与同步文档。

## 三、能力去向

| 能力 | 入口 |
| --- | --- |
| 组件状态（运行时/会话/WebUI/Skill） | 胶囊每 10 秒轮询、面板分项、`zymail_status` |
| 打开 WebUI | 胶囊右侧外链热区；视图切换用面板快捷键 `O`（今日）、`C`（写信）、`D`（草稿）、`A`（待办）、`K`（知识台） |
| 首次配置与启动 | 面板「准备并启动」（`ensureWebui`，显式确认后才执行 payload） |
| 登录 | 面板调用 `zy-mail login --browser-only`，Playwright 启动独立认证浏览器接收凭据并完成 2FA，不占用用户日常浏览器 |
| 逐项深查（16 项） | 终端 `zy-mail doctor --agent-json` |
| 停止常驻服务 | 终端 `zy-mail webui stop`（不卸载、不删数据） |
| 邮件查询、草稿、撤回 | `zy-mail` CLI，按产品 Skill 的编排。DSH ShellEnv 提供 `DSH_ZYMAIL_NODE` 和 `DSH_ZYMAIL_CLI` |

## 四、守卫

| 门禁 | 断言 |
| --- | --- |
| `packages/dsh-mail/test/index.test.mjs` | `apply` 注册的斜杠命令数为 **0** |
| `packages/dsh-mail/test/guide-route.test.mjs` | 安装指南不得出现 `/zymail`，且必须写明 `zy-mail doctor --agent-json` 与 `zy-mail webui stop` |
| `packages/dsh-mail/test/package.test.mjs` | README 必须写明同样两条终端命令 |

变异实验确认过守卫有效：在模块里重新插入一次 `ctx.commands.register` 会让 `index.test` 两项断言失败。

**恢复命令面前先改本规格**：说明为什么面板与终端路径不够、这个命令覆盖哪类不得不在会话内完成的动作，以及它如何避免上面的三种问题。只加回一次 `register` 调用不算完成，会让界面重新出现一条没有对应能力边界的入口。

## 五、Coremail 受管挂载

Forge 在获准 profile 的 DSH scope 导入 `activate` 回执的 `dsh_mail.entry`，使用 `await apply(ctx, config, { signal, isActive })` 挂载。`config` 沿用受管安装与授予字段。第三个参数由 Forge 在进程内提供，整个参数及其两个成员均可省略。`apply(ctx, config)` 继续使用原有的 DSH owner 和 worker 授予校验。

| 成员 | Forge 调用契约 |
| --- | --- |
| `signal` | 每次挂载使用一份 `AbortSignal`。会话切换、证明到期、当前授予撤回或宿主退出时立即触发，以结束挂载等待、取消在途请求并注销该挂载的资源。 |
| `isActive` | 同步且无副作用的 `() => boolean`。仅当本次挂载绑定的 profile、会话、授予代次及证明仍有效时返回 `true`。适配器在登记 Host、HTTP、工具及 Skill 资源前，在执行请求和返回结果时复核。返回其他值或抛出异常均撤回该挂载。 |

`isActive` 按上述时点读取，等待中的挂载和请求由 `signal` 主动唤醒。调用开始时已经撤回会返回 `MANAGED_GRANT_REQUIRED`。挂载期间退出会拒绝原 `apply`，错误码为 `MANAGED_DSH_MOUNT_FAILED`。成功返回的 `dispose()` 可以重复调用。撤回后，保存的工具引用拒绝执行，保留的 HTTP 处理器对有效 DSH Connection 返回 `403`。已注销的路由由 DSH 处理。客户端和工具结果只在授予有效时交付。

Forge 在切换时先取消旧授予的挂载，再为新授予重新创建生命周期。每次挂载只注销自己的 DSH 资源。worker 持有权继续通过受管 CLI `deactivate` 协议归还。

受管宿主与标准 `dsh-mail` 路由使用同一准入契约：优先 `connection.admit()`（DSH 0.3），并回退旧版 `connection.requestRejection()`；连接句柄从声明了 `connection.authentication` 的作用域读取。任一契约缺失、异步结果或读取异常都按 `503 MAIL_CONNECTION_UNAVAILABLE` fail-closed。

Forge 融合态（`dsh-work`）与独立原生桌面端（`coremail-standalone`，Tauri 2 外壳位于 `desktop/src-tauri/`）共享同一上游无 Playwright 运行时载荷，并通过单一权威数据目录（默认 `~/.coremail-local`，支持 `COREMAIL_LOCAL_DIR` 覆盖）上的 `instance-lock.json` v2 + `POST /control/attach-info` 单实例附着互斥，杜绝同机双写 SQLite。WebUI 通过只读端点 `GET /api/runtime/surface` 权威区分 `standalone-desktop`、`embed-dsh` 与 `browser-cli`，在 `embed-dsh` 下完全隐藏独立桌面托盘与自启开关，并继续保持 0 斜杠命令守卫不变。

## 六、相关

- 宿主实现：`packages/dsh-mail/src/index.mjs`
- 早期宿主设计：[../plans/2026-11-04-dsh-mail-integration/README.md](../plans/2026-11-04-dsh-mail-integration/README.md)
- 界面优化方案（其命令扩充条目已作废）：[../plans/2026-11-09-dsh-mail-pm-ux-optimization.md](../plans/2026-11-09-dsh-mail-pm-ux-optimization.md)
