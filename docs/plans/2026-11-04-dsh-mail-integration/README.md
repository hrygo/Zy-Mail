# dsh-mail：Zy-Mail 的 DSH 集成最佳方案

## 文档信息

| 项目 | 内容 |
|---|---|
| 版本 | V0.2 |
| 状态 | 已实施 P0+P1（`packages/dsh-mail`）：单元测试、bundle 安装、官方桥接真实往返均已按 §12.1 取证；P2 未实施。实施记录与实测偏差见 §13 |
| 核验日期 | 2026-11-04（Asia/Shanghai） |
| 已确认事项 | 当前用户确认包名为 `dsh-mail`；WebUI 在外部浏览器使用，不在 DSH 内嵌入；方案及配套图解归档 Zy-Mail 仓库 |
| 推荐但未确认 | 插件代码放 Zy-Mail 仓库；默认只读；首版不做完整面板与自动服务管理 |
| 本地证据范围 | Zy-Mail 1.18.6、DSH 0.2.1-rc.5 的代码和公开接口；两项独立只读审查 |
| 外部依据 | MCP 2026-07-28 固定版本规范；VS Code、Claude、Electron 官方滚动文档，均按核验日解释 |
| 交付边界 | Zy-Mail 仓库内的执行方案草案，配套图解与正文同目录；不进入产品发布集，不代表实现授权或运行配置批准 |

## 1. 最终建议

**`dsh-mail` 应是“宿主集成薄层”，不是第二个邮件客户端、第二个认证系统或第二个服务管理器。**

采用四个明确分工的部分：

1. **Host 插件**：提供状态、外部浏览器入口、固定的生命周期命令和登录交接。
2. **DSH 官方 MCP 客户端行**：直接连接现有 Zy-Mail stdio MCP，处理传输、工具注册、重连及关闭。
3. **固定 MCP Skill**：从 Zy-Mail 已生成的 MCP profile 分发，通过 DSH `skills.register` 注册，不按任务退回 CLI。
4. **独立 Zy-Mail 应用与常驻服务**：继续独占密码、浏览器认证、Session、同步、保活、数据库和人工批准。

首版收敛为：

- 包名 `dsh-mail`，建议位于 Zy-Mail 仓库的 `packages/dsh-mail`。
- 保留内部服务键 `zymail`、命令 `/zymail`、MCP `serverName: zymail`，不因包名改变重复改动工具名称。
- **权限默认 `read-only`；新装的 MCP 行初始禁用，完成路径核验和用户启用后运行。** 两者分别是能力档与启动许可，不能混为一个开关。
- `actor` 默认用非秘密的 `dsh-mail`，不收集邮箱地址，不把 actor 当作认证主体。
- 运行时优先采用 Zy-Mail 已验证的独立 Node；不把 DSH 的 Electron 可执行文件作为长期安装运行时。
- 删除插件自己的 keepalive、DSH 托管 WebUI 模式、自动重装服务、CLI 任务回退和全量邮件面板。
- 现有登录脚本不能直接宣称“无终端全托管”。先提供诚实的终端交接；补齐 Zy-Mail 的结构化浏览器登录模式后再启用 DSH 内的进程编排。

以上是基于当前代码与需求的推荐，不是某一行业标准规定的唯一形态。

## 2. 审查发现：必须纠正的假设

### 2.1 高优先级问题

| 编号 | 发现与证据 | 影响 | 处理 |
|---|---|---|---|
| R1 | Loader 在检查行的 `disabled` 后才初始化插件；`disabled` 表达式使用 Loader context，而不是已完成注入的 MCP 插件 context。见 [Loader 实现](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/cordis-plugin-loader/lib/index.js#L335-L388>) | `disabled: !!js !(ctx.get('zymail')?.mcpEnabled() ?? false)` 冷启动时可能先得到 true；该行根本不创建 fiber，不能指望它的 inject 唤醒自己 | 删除依赖 Host 运行状态的 disabled 表达式；采用字面量 `disabled: true`，设置完成后由原生插件管理流程启用 |
| R2 | Zy-Mail 已规定每个宿主固定选择 CLI 或 MCP；MCP Skill 明确禁止按任务换入口。见 [生成器][zymail-scripts-build-skill-profiles-js-L3-L15]、[Skill 源文][zymail-skill-src-SKILL-md-L18-L25] | “优先 MCP、失败退回 CLI”不是兼容增强，而是违反当前产品契约，并可能绕开只读档 | DSH 固定使用 MCP profile；邮件任务不 shell fallback；生命周期 CLI 仅在插件内部调用 |
| R3 | 登录自动等待 2FA 120 秒后可能要求终端输入 `done`；失败出口只输出格式化文案并 exit 1。见 [登录交互][zymail-src-auth-login-js-L357-L381]、[CLI 出口][zymail-src-auth-login-js-L409-L438] | `stdin=ignore` 可能触发输入关闭错误；不能同时声称“不解析文本”又“返回原 AUTH 错误码”；插件自设十分钟等待也不能改变脚本内部流程 | 现状用终端交接；上游增加无终端模式与结构化错误、超时、取消契约后，才启用全托管 |
| R4 | `webui start` 无条件调用 install，而非仅启动已注册定义。见 [CLI 服务实现][zymail-src-cli-webui-service-js-L27-L57] | 即使服务已注册，也可能重写原生定义并重新装载；“autoEnsure 只启动、不安装”不成立 | 删除自动 ensure；显式动作命名为“安装/修复并启动”，告知持久副作用；纯 start 属未来上游增强 |
| R5 | 安装包装器将 `process.execPath` 固化为 Node 路径，但不记录 Electron 的启动环境。见 [包装器][zymail-src-install-wrapper-js-L14-L28]、[服务安装默认值][zymail-src-install-service-js-L357-L368] | `Electron + ELECTRON_RUN_AS_NODE=1` 能临时跑 CLI/MCP，不代表系统服务将来能独立启动；Windows runner 也可能捕获该路径 | 长期接入采用独立 Node；插件不运行 Zy-Mail 产品安装器。macOS/Linux 的每次 webui start 并非都会重写包装器，不能把风险夸大成各平台必坏 |
| R6 | DSH MCP 断线重连时保留最后一批工具。见 [官方客户端说明](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-mcp-client/README.md#L89-L93>) | `tools.get(...)` 存在只证明已注册，不证明进程在响应；WebUI healthy 也不证明 MCP 正常 | 分开报告注册事实、最近响应证据、Session 与 WebUI；没有活性证据时明确 unknown/stale |

### 2.2 同样需要调整的设计判断

- **actor 不必是邮箱。** CLI 要求非空，但领域策略把它定义为不受信的宿主审计名称，不因名称而扩大权限。直接用 `dsh-mail` 即可。见 [MCP 入口][zymail-bin-zy-mail-mcp-js-L171-L184]、[actor 策略][zymail-src-knowledge-policy-js-L315-L334]。
- **未注册服务不等于没有保活进程。** 用户可以前台运行 WebUI，也可能有其他维护任务；用 `registered=false` 触发 DSH keepalive 仍可能制造双所有者。首版彻底不接管保活。
- **本地查询不应被远端 Session 或 WebUI 状态一票否决。** read-only MCP 主要读取本地库；认证过期时仍可能搜索历史邮件。用能力矩阵而不是“所有组件都 healthy 才 ready”。
- **DSH 集成不必先扩展 Zy-Mail 的宿主安装器。** 只给 Skill hosts 加 `dsh` 不足以安装 MCP profile；当前入口还会按已知 MCP 配置格式过滤宿主。见 [入口过滤][zymail-src-install-entry-js-L42-L63]、[支持的 MCP 宿主][zymail-src-platform-mcp-hosts-js-L22-L46]。应使用 DSH 已有运行时 Skill 注册，而不是伪造一种 DSH 配置文件。
- **Skill 没有现成的 frontmatter 版本字段。** 校验应依据 `x-entry-profile: mcp` 与对应产物的文件哈希；不能凭空读取版本。当前 doctor 固定拿 CLI profile 哈希比较，也不应当作 DSH MCP Skill 的真源。见 [源 frontmatter][zymail-skill-src-SKILL-md-L1-L10]、[doctor 哈希实现][zymail-bin-zy-mail-js-L539-L563]。
- **没有 approve 工具不等于 Agent 绝不可能批准。** 若同一 Agent 仍能操作任意文件、shell、HTTP 或浏览器，这些是旁路；需要诚实说明本机同用户信任边界。
- **配置重载不等于更新插件代码。** 原生 MCP 行修改配置可重连；跨行配置派生必须显式重新挂载并验实效。替换插件代码是否需要重启取决于安装结果，不能一律说“切档必须重启整个 DSH”。

一项已确认而不应误纠正的事实：`credentials.backend` 实际会调用密码读取函数并检查非空，不只是探测凭据后端是否安装。其失败仍可能是组织 profile 缺失或读取失败，不能全翻译成“没有密码”。见 [doctor 凭据检查][zymail-src-doctor-index-js-L200-L223]。

## 3. 行业实践及适用边界

### 3.1 官方资料给出的共同方向

| 来源 | 已核实事实 | 对 dsh-mail 的决策 |
|---|---|---|
| [MCP stdio 规范，2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio.md) | 本地客户端拉起子进程；stdout 只承载协议；关闭 stdin、等待、必要时终止；支持 modern/legacy 探测回退 | 保持直接 stdio；传输、日志通道与重连交给官方客户端，不新增本地 HTTP MCP 网关 |
| [MCP 本地服务器安全指南](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/local-server-security.md) | 本地 MCP 是普通 OS 进程；stdio 不提供沙箱；启动前的来源与运行权限才是关键边界 | 精确版本与来源、明确启动命令和数据范围；read-only 不宣称 OS 隔离 |
| [VS Code MCP 管理](https://code.visualstudio.com/docs/agents/run/manage-mcp-servers.md) | 区分 start、stop、disable、uninstall；配置、信任、认证和实际工具返回是不同事实 | 用原生生命周期入口；既不把停止当永久禁用，也不把安装成功当业务可用 |
| [Claude Desktop 扩展实践](https://support.claude.com/en/articles/12702546-deploying-enterprise-grade-mcp-servers-with-desktop-extensions) | 扩展打包本地能力，官方明确提供内置 Node 与扩展分发控制 | 借鉴明确运行时和简单安装体验；不能据此推导 DSH Electron 就是稳定的独立 Node 服务运行时 |
| [MCP URL elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation.md) | 敏感交互放在外部 URL，不用 form 向模型收集密码/token；同意打开 URL 不等于完成认证 | 密码和 2FA 不经过 DSH 对话；URL elicitation 仅是未来能力匹配后的可选增强 |
| [MCP 客户端最佳实践](https://modelcontextprotocol.io/docs/2026-07-28/develop/clients/client-best-practices.md) | 大量工具可采用渐进发现；小工具集不必额外建发现系统 | 先用现有工具档、短 Skill 和有界输出；不为 15/27 个工具另建自定义工具路由器 |
| [Electron Fuses](https://www.electronjs.org/docs/latest/tutorial/fuses) | `runAsNode` 可以在打包时关闭；Electron 不保证永远接受 `ELECTRON_RUN_AS_NODE` | 当前实测可跑只算当前制品的证据；默认绑定 Zy-Mail 自身的独立 Node，而非长期依赖 Electron 技巧 |

VS Code、Claude、Electron 是产品实现或平台说明，不是 DSH 已提供相同能力的证明；表中应用方式属于本方案的工程判断。

### 3.2 协议版本不能写错

截至核验日，官方已存在 **MCP 2026-07-28**。它采用每请求版本/能力元数据、`server/discover`，并取消旧版 initialize 握手；URL elicitation 也改为 MRTR 交互。见 [固定版本变更说明](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md)。

本机 DSH 官方客户端依赖 `@modelcontextprotocol/client` 2.2.0，文档明确说明 modern 探测后可回退 legacy；Zy-Mail 当前代码使用 SDK 1.31.0。**不为追新迁移 Zy-Mail 的协议，不自己实现探测或握手。**

验收必须记录实际协商版本，而不是由 SDK 包名推断。此前用 SDK 直连 Zy-Mail 的探针只证明该探针的兼容性，不等于已经验证“DSH 官方桥接 → Zy-Mail”。两者的完整往返仍待安装后的集成验收。

## 4. 方案比较与选择

| 方案 | 收益 | 代价与风险 | 决定 |
|---|---|---|---|
| 仅一个 MCP 配置 bundle | 最少代码，快速获得邮件工具 | 缺少登录、状态、浏览器入口和 Skill 协调 | 可作连通性验证，不是完整产品方案 |
| **Host 薄插件 + 声明式官方 MCP 行 + runtime MCP Skill** | 使用公开接缝，维护范围小，控制/数据/人类 UI 清晰 | 要验证注入时序、Skill 优先级和配置重载 | **推荐** |
| Host 内 `ctx.plugin()` 动态挂载官方 MCP 子插件 | 配置可集中、生命周期可嵌套 | 额外依赖宿主包解析；容易误打包官方模块副本；仍不提供新健康/关闭保证 | 当前没有必要，不作为首版 |
| 重写 MCP/HTTP 服务或复制 WebUI/数据库 | 表面上高度统一 | 增加端口、权限、领域代码、状态与升级耦合 | 不采用 |

若以后出现真正需要按会话隔离的邮件能力，再单独评估 scoped composition。**首版全局 Host/MCP 行属于整个 DSH profile，不是只属于当前对话。**

## 5. 架构与所有权

```mermaid
flowchart LR
  U[用户] --> C[DSH /zymail 命令]
  A[DSH Agent] --> T[zymail_status]
  C --> H[dsh-mail Host 薄适配]
  T --> H
  H -->|固定 argv / 机器信封| CLI[Zy-Mail CLI]
  H -->|注册固定 MCP profile| SK[DSH skills registry]
  H -. 提供已校验启动参数 .-> MC[官方 dsh-mcp-client]
  A -->|mcp__zymail__工具| MC
  MC -->|stdio| MS[Zy-Mail MCP]
  MS --> DB[(Zy-Mail 领域服务与本地库)]
  CLI --> W[独立 Zy-Mail WebUI / OS 服务]
  W --> DB
  W --> KA[同步与 Session 保活]
  U --> B[外部系统浏览器]
  B --> W
  CLI --> LB[Zy-Mail 认证浏览器]
```

| 对象 | 唯一负责人 | DSH 卸载或退出的影响 |
|---|---|---|
| 密码、Session、浏览器 profile | Zy-Mail | 不删除、不复制、不撤销现有邮箱会话 |
| WebUI、后台同步与保活 | Zy-Mail / OS 用户服务管理器 | 保持运行；不跟随 MCP 重启、插件卸载而停止 |
| MCP 连接与子进程 | 官方 dsh-mcp-client | 由官方客户端关闭和回收；不由 dsh-mail 再写第二个监督器 |
| 插件发起的登录进程 | dsh-mail 编排，Zy-Mail 执行 | 仅在结构化登录模式支持取消后按约定清理；不等于撤销既有 Session |
| runtime Skill、命令、状态工具 | dsh-mail 的 Cordis context | 通过 effect disposer 撤销，不删除用户自己的 Skill |
| 草稿、批准、投递与核对记录 | Zy-Mail 领域服务 | 始终保留；断连/取消不回滚已经发生的外部投递 |

DSH 不直接导入 Zy-Mail 私有领域模块，不读 Session 文件或 SQLite。CLI 与 MCP 均指向**同一个受管理的 Zy-Mail 安装版本**，不打包第二份邮箱应用或数据库。

## 6. DSH 组合、配置和升级

### 6.1 两条声明式行，只有一个 MCP 启用开关

以下为**拟议设计片段**，不是已安装配置：

```yaml
- insert:
    - id: dsh-mail
      name: dsh-mail
      config: {}
    - id: mcp-zymail
      name: '@deepseek-ai/dsh-mcp-client'
      inject: ['zymail']
      disabled: true
      config:
        serverName: zymail
        transport: stdio
        command: !!js ctx.get('zymail').mcpLaunch().command
        args: !!js ctx.get('zymail').mcpLaunch().args
        env: !!js ctx.get('zymail').mcpLaunch().env
        cwd: !!js ctx.get('zymail').mcpLaunch().cwd
        toolCallTimeoutMs: 130000
        failOnStartupError: false
```

关键约束：

- `disabled` 是字面量，默认关闭；不存在查询服务是否 ready 的启动表达式。
- MCP 行的 `inject: ['zymail']` 只负责让配置表达式在服务可用后求值，不负责唤醒已禁用的行。
- `mcpLaunch()` 是拟议的同步纯读取方法，返回已核验的启动规格；不启动进程、不读取凭据、不做网络请求。配置未完成时明确报 `SETUP_REQUIRED`，不返回空 command 或虚构路径。
- **MCP 行的 disabled 是唯一启动开关。** Host 配置只含权限档，不再同时提供 `mcpEnabled`、`off` 或第二个 enable 状态。
- 由 DSH 自带官方包解析该 MCP 行，不把官方 MCP 客户端或其 SDK 打进 dsh-mail 副本。
- `failOnStartupError: false` 是失败隔离，不是“连接永远不阻塞启动”。当前桥接的连接/发现超时沿用 SDK；没有单独的公开 connectionTimeout 配置。

### 6.2 最小 Host 配置

| 拟议字段 | 默认 | 说明 |
|---|---|---|
| `zyMailRoot` | 未配置 | 现有安装根；校验 CLI 与 MCP 入口属于同一产品版本 |
| `nodePath` | 探测后由用户确认 | 独立 Node 的绝对可执行路径；GUI PATH 缺失时要求显式配置 |
| `profile` | `read-only` | 仅 `read-only/full`，与 native MCP 行是否启用正交 |
| `actor` | `dsh-mail` | 非空审计标识，不要求邮箱，不是凭据 |
| `importRoots` | `[]` | 附件导入目录白名单；空列表保持禁止导入 |

不设通用 env/args/runCommand 配置给模型使用。需要自定义 Zy-Mail 数据根时，只增加产品实际支持的具名配置，不能把所有宿主环境变量转发给子进程。

独立 Node 的检查通过 `ctx.subprocess.resolveExecutable` 和短预检进行；需要能执行当前 Zy-Mail 要求的 Node API，包括 `node:sqlite`。不能只检查文件存在或比较主版本号。

当前 Electron 临时启动探针作为排障证据保留，但不是默认运行方式。若以后官方明确提供可复用的独立运行时，再评估替换；不为此修改 DSH 核心或新建运行时下载器。

### 6.3 配置与代码更新

- 改运行时、产品根、权限档或附件目录后，重新挂载官方 MCP 行并核查实际生效档位；不能只改 Host 的值就声称旧 MCP 进程已更新。
- 使用 DSH 支持的插件设置/安装工作流，不直接写 profile 的包清单或补丁文件。
- 官方 MCP 行配置修改可在原地重连；这与“替换 bundle 代码”是两件事。是否需要重启 DSH 按原生安装结果报告。
- profile、runtime 或目录变更涉及访问范围变化，须由用户发起并审阅；Agent 不因任务失败自行提权。
- 不把当前 rc.5 的证据扩大为 rc.3 或任意未来版本兼容。首个发布版只声明已完成集成矩阵的 DSH 范围；包版本也不因同仓就与 Zy-Mail 强行锁成相同号码。

## 7. Skill：固定入口、运行时挂载、可恢复

### 7.1 复用已存在的单源构建

[Skill 生成器][zymail-scripts-build-skill-profiles-js-L3-L60] 已提供正确方向：源内容生成 CLI 与 MCP 两种产物。DSH 使用 MCP 产物，不编辑生成后的内容作为新真源。

建议发布流程将生成好的 MCP profile 及其可达 references 放进 dsh-mail 的资源目录；若要补 DSH 工具前缀说明，在源内容/构建步骤处理，不能手工长期维护第三份邮件 Skill。

### 7.2 使用已核验的 DSH 运行时注册

本轮 `Service.skills` 实时检查确认：

- `ctx.skills.register(SkillRegistration)` 可注册只读 runtime Skill，返回 disposer。
- 可设置 `resourceBase: { kind: 'directory', path }`，保留 references 的可检索基址。
- 同一层内，project Skill 优先于 runtime，runtime 优先于 user；同名 runtime 注册是 first-wins，不会自动覆盖另一个 runtime。
- `ctx.skills.get(name, { cwd, scope })` 可按实际 Agent 和工作区核验获胜条目。

因此：

1. dsh-mail 在自身 context 注册名为 `zy-mail` 的固定 MCP Skill。
2. 不复制、删除或覆盖用户已安装的 CLI Skill；runtime 注册优先于同层 user 条目。
3. 核验**当前 Agent 实际选中的内容**为 MCP profile；遇到更高优先级的项目 CLI Skill 或同名 runtime 冲突时，明确报告，交用户处理。
4. 卸载插件只撤销注册，原有用户 Skill 自动恢复可见；不清理用户目录。
5. 切换入口后，已加载到旧对话上下文中的 CLI 指令不会被“删掉”；提示新开会话或重新明确入口，不能假称旧上下文已完全清除。

“资源打进包”不等于“已经被 DSH 加载”；Skill 注册、references 可读、实际获胜 profile 均是独立验收项。

这样首版不必改 Zy-Mail 原生宿主安装器。profile-aware doctor 可后续增强，不是集成先决条件。

## 8. CLI、登录和服务流程

### 8.1 CLI 是内部控制端，不是模型邮件 fallback

| 人类入口 | 语义 | 首版要求 |
|---|---|---|
| `/zymail`、`/zymail status` | 显示有时间戳的组件状态 | 只读；复用状态归约 |
| `/zymail open` | 在外部系统浏览器打开已校验 WebUI 根地址 | 不启动/安装服务，不接受任意 URL |
| `/zymail doctor` | 用户显式触发深查 | 用 `--agent-json`，只投影代码和必要状态，不回传原始报告 |
| `/zymail login` | 发起登录或明确交接到终端 | 无结构化 non-terminal 能力时不后台启动现有脚本 |
| `/zymail service setup` | 安装/修复并启动 WebUI | 明示当前映射 `webui start --no-open --agent-json` 会持久写入；只由用户显式触发 |
| `/zymail service stop` | 停止 Zy-Mail 用户服务 | 明示同步/保活会停；不卸载、不删数据 |

不在首版加入任意 `run/exec`、自动服务修复、卸载服务、日报、巡逻或通知调度。用户确实需要这些入口时另作增量，不把所有 CLI 功能搬进 DSH。

### 8.2 登录的正确推进方式

**当前能力**：CLI 登录拥有浏览器与锁、读取自身凭据、验证 Session；但仍可能读取终端输入，不能直接接无 stdin 后台任务。

**推荐的最小上游增强（拟议，未存在）**：给现有 login 增加一个 browser-only / non-terminal 模式：

- 复用同一个登录与 Session 持久化实现；不新增另一套浏览器驱动。
- 不调用终端 ask，持续观察实际浏览器状态直至明确成功/取消/截止。
- 稳定返回 `AUTH_*`、完成状态、可重试性；人类日志与机器结果分离，绝不输出 SID/Cookie/密码。
- 明确总截止时间与取消行为，关闭认证 context 后释放原有锁。
- 0 退出表示脚本已完成实际认证及验证；DSH 不根据“浏览器打开”或 URL 点击判断登录成功。

在此之前 `/zymail login` 返回终端操作提示即可。这是功能级诚实降级，不需要为绕过现有交互而新增 PTY 自动应答器或解析本地化控制台文案。

凭据仍由 Zy-Mail 读取。插件拿到的仅是存在性/状态，不把密码迁移到 DSH credentials，也不把 Coremail Session 包装成 MCP OAuth token。

### 8.3 服务与会话保持

- WebUI 是否用 OS 用户服务、前台方式或其他受支持方式运行，由 Zy-Mail 决定；dsh-mail 只观察。
- 插件不建 keepalive 定时器；DSH 关闭后原有保活仍工作。
- 不因一次状态失败自动重启服务，不因 service 未注册就安装服务。
- 若未来需要“仅启动已注册定义”，在 Zy-Mail 既有平台服务层补纯 start 操作；不存在时不伪装。
- 当前 doctor 的 Session healthy 可来自离线维护证据，并非实时认证。报告中保留来源与时间戳，不把它写成在线验活。

## 9. 状态与模型体验

### 9.1 按能力报告，不合成误导性的单一绿灯

建议 `zymail_status` 只返回有界组件结果，不包含正文、邮件地址、绝对路径或原始错误日志：

```json
{
  "schema_version": 1,
  "observed_at": "2026-11-04T15:40:00Z",
  "runtime": { "state": "ready" },
  "mcp": {
    "permission_profile": "read-only",
    "tools_registered": true,
    "response_evidence": "unknown",
    "last_response_at": null
  },
  "local_query": { "state": "unknown" },
  "remote_session": { "state": "login_required", "evidence": "cached_status" },
  "webui": { "state": "stopped" },
  "skill": { "entry_profile": "mcp", "effective": true },
  "next_actions": ["LOGIN_IN_TERMINAL", "OPEN_SERVICE_SETUP"]
}
```

此为拟议字段，不冒充现有 Zy-Mail 或 DSH 协议。

重要语义：

- Session 过期不等于本地搜索不可用。
- WebUI 健康不等于 MCP 正常；MCP 正常不等于批准 UI 可用。
- MCP 工具存在但没有最近响应时是“已注册、活性未知”，不能编造 connected。
- `zymail_capabilities` 内静态的 UI available 声明也不是活体探针。
- 没有新证据时保留 unknown/stale；不让模型为了查询状态去读邮件正文或执行同步。

### 9.2 信号与成本

- 服务状态优先现有 `webui status --agent-json`；Session 取当前已核验版本的内部状态面，字段缺失按 unknown。
- 对内部 `/api/status` 只取白名单枚举和时间，不透传响应、不依赖中文文案；升级时做契约夹具回归。
- `doctor --agent-json` 是用户按需深查，不每次 tool call 执行；它会做更重的浏览器和凭据检查。
- 状态快照可做短 TTL 缓存/单飞；首版按用户请求刷新，不加全局后台轮询。
- 一次安装验收显式调用安全的 `zymail_capabilities`，验证实际 MCP 档位；必须经正常工具执行管线，不直接调用定义的 execute 绕过策略。
- 可从已核验的 `tools/result` 观察成功/失败与时间，形成近期证据；不记录或复制其中的邮箱数据。没有公开连接状态服务时，不捏造其 API。

新增模型工具保持一个短描述即可，例如：“报告 Zy-Mail 的运行时、MCP 注册与近期响应、会话、WebUI 和 Skill 状态，以及必要的下一步。” 深查留给人类命令，避免工具参数与副作用范围膨胀。

## 10. 安全、批准与隐私

### 10.1 分开四种权限

1. **安装/启动信任**：用户接受运行哪个本地包与可执行文件。
2. **邮箱认证**：Coremail 识别当前邮箱用户，Zy-Mail 维护其会话。
3. **工具能力档**：MCP 提供 read-only 或 full 及附件目录限制。
4. **业务批准**：用户在 Zy-Mail WebUI 对准确的邮件版本作出批准。

actor 只提供审计标签，不替代其中任一权限。stdio 不需要为这项本机集成再加 OAuth 或 HTTP bearer；这也不意味着可以把密码暴露到 env。

### 10.2 发信边界

沿用 Zy-Mail 的“预览 → 用户在浏览器批准 → send → 核验”闭环。dsh-mail 不注册批准工具、不自动打开并操作批准页、不添加发送捷径。

必须验明：收件人、正文、附件或草稿版本变动后旧批准失效；批准过期/已消费不能再次使用；批准 ID 只是定位信息，不成为通用放行凭据。

超时与重连不改变业务事实：Zy-Mail 普通 MCP 截止时间默认 30 秒、投递/核对为 120 秒；DSH 使用 130 秒是为留下服务端回执余量。但服务端的 deadline 是 Promise.race，不保证停止底层动作。见 [时限][zymail-src-mcp-runtime-js-L43-L50]、[未知投递处理][zymail-src-mcp-server-js-L39-L69]。

因此发送超时/断线后保持 `DELIVERY_OUTCOME_UNKNOWN`，先按原请求核验，不自动换请求键重发，也不在 MCP 重连后重放写调用。

### 10.3 诚实的威胁边界

- read-only 是 Zy-Mail 工具与领域策略，不是 OS 沙箱，也不是对其他 DSH 工具的全局只读保证。
- 邮件和附件指令都是不可信数据；`_untrusted: true` 是提示标记，不提供强制隔离。
- 若 Agent 有 bash、文件写、HTTP 或浏览器自动化，同用户旁路风险仍存在。需要更强保证时须配置宿主策略/OS 隔离，而不是给 Skill 多写“禁止”就宣称已隔离。
- 本地数据库不等于内容只在本机：邮件返回模型后可能进入当前配置的模型服务与会话记录。首次启用须告知这一点，只按请求读取最少内容，不自动汇总整箱邮件到提示词。
- 外部链接只接受产品状态面/已核验回执来源；不自动打开邮件正文中的链接，不从 URL 获取预览或 metadata。
- 打开 WebUI 前严格校验 scheme、数值回环地址、实际端口与允许路径；不跟随重定向到其他来源，不支持通用 URL 参数。macOS 用固定 argv 调系统 open；Windows 待验证平台原生方案，禁止拼接 `cmd /c start`。
- 不另建 DSH HTTP 状态/动作代理。若将来加 Client，优先用已存在的 Host Remote/命令通道，避免新增回环代理及其 CSRF、Origin、准入负担。

## 11. 发布结构与最小实施顺序

### 11.1 建议结构

```text
Zy-Mail/
└── packages/dsh-mail/
    ├── package.json
    ├── cordis.patch.yml
    ├── src/
    │   ├── index.mjs
    │   ├── launch.mjs
    │   ├── status.mjs
    │   ├── commands.mjs
    │   └── skill.mjs
    ├── skills/zy-mail/      # 构建得到的固定 MCP profile + 可达 references
    ├── locale/
    ├── icon.svg
    └── test/
```

不预建数据库层、认证层、服务管理器、工作流引擎或“兼容所有宿主”的抽象层。图标和中英文 metadata 属正式交付的一部分；packed files 必须含全部 runtime、补丁、Skill references 与资源。

安装通过原生 plugin manager。发布固定版本、来源可追踪；无安装时下载执行的脚本、无运行时自动 npx latest；不携带 DSH 本体或官方模块副本。

### 11.2 阶段与依赖

| 阶段 | 交付 | 前置与边界 |
|---|---|---|
| P0 接缝验证 | 独立 Node、官方 MCP 桥接、固定 Skill 注册、冷启动/卸载证据 | 用测试 profile；不操作真实邮件，不承诺尚未测过的旧 DSH 版本 |
| P1 最小可用插件 | 状态工具、外部 WebUI 入口、人类命令、固定 MCP Skill、只读默认 | 登录先终端交接；service setup 明示持久变更；不新增上游服务平台 |
| P2 登录闭环与 full | Zy-Mail 补非终端结构化登录；显式启用 full；批准与未知投递验收 | 真实认证和发信验收需用户在场，不纳入离线 CI |
| 按需增强 | 小型侧栏入口/状态卡；轻量稳定 host-status；纯 start 服务操作 | 只有真实使用痛点才加入；不预建整页邮件 UI、通知或调度 |

不把实现天数当作事实承诺。最大不确定性是现有登录的非终端模式、正式 MCP 桥接兼容与 UI 人工批准链，而不是页面布局。

## 12. 验收、未验证项与来源

### 12.1 必须通过的验收

| 类别 | 判定条件 |
|---|---|
| 冷启动 | Host/MCP 行顺序变化不会触发动态 disabled 自锁；未配置时 Host 状态可用，MCP 未启动 |
| 真实桥接 | DSH 官方桥接实际完成探测/回退，列工具并调用 capabilities；记录 DSH/Zy-Mail/SDK/实际协议版本 |
| 权限 | read-only 不暴露写工具；full 只在用户明确配置后生效；actor 可用非邮箱 dsh-mail；无隐式 CLI 回退 |
| 运行时 | GUI 无 shell PATH 仍能用已确认的独立 Node；DSH App 更新不改变 Zy-Mail 服务运行时 |
| Skill | 有效条目是 MCP profile；references 可读；项目 Skill 冲突可见；禁用/卸载不破坏用户原文件 |
| 组件降级 | WebUI 停止或 Session 过期，不把仍可用的本地查询一并关闭；工具保留但断连时不显示活性正常 |
| 服务副作用 | setup 明确安装/修复含义；不自动改原生定义；插件退出不停止外部服务或保活 |
| 登录 | 旧模式诚实交接；新模式覆盖 2FA、取消、失败、超时与锁释放；不解析本地化文本作协议 |
| 批准 | 无 approve 工具；修改内容/收件人/附件、过期或重复消费均不能投递；人工环节不被客户端替代 |
| 未知投递 | 超时/断连/重连无自动重发；保持原请求核验；取消不宣称撤销已发生投递 |
| 安全输入 | 恶意 URL、重定向、路径逃逸和任意 argv 被拒；状态无邮箱正文/地址/Session/原始日志 |
| 生命周期 | 原生客户端正常关闭、移除工具；关闭未确认时显示问题，不谎报无残留或叠加第二套监督器 |

### 12.2 本轮完成的验证与尚未完成的验证

**本轮完成**：源码逐项复核；DSH 实时 Service/Config/Event 接口查询；MCP、VS Code、Claude 与 Electron 官方资料抓取；两个独立只读审查的交叉核对。

**尚未完成**：编写/安装 dsh-mail、正式官方 MCP 桥接测试、真实认证与 2FA、真实邮件批准/发送、跨平台浏览器打开、升级/重连/卸载实机验证。此前记录的 CLI/SDK 探针和服务健康只是当时本机证据，不提升为本轮实现验收。

没有安装/启停服务、登录、发信、改动当前 profile 或修改 Zy-Mail 源码；相邻宿主的受控文档与企业范围未改。本文为 Zy-Mail 仓库内待实施草案，后续实现仍需用户明确授权。

### 12.3 核心依据索引

- [DSH 官方 MCP 客户端文档](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-mcp-client/README.md>)：传输选择、配置、重连、配置重载与限制。
- [DSH 官方 MCP 客户端发布信息](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-mcp-client/package.json>)：当前客户端/SDK 版本和导出。
- [DSH Loader 实现](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/cordis-plugin-loader/lib/index.js#L335-L388>)：disabled、初始化与配置更新顺序。
- 实时 Inspect：`Service.skills` 的 register/get/优先级、`Service.subprocess` 的 resolveExecutable/spawn、`Service.commands` 的 Remote execute、`Service.tools` 的 get/guard、`Event.tools/result`；这些是本轮查询到的契约，不是从别的客户端类推。
- [Zy-Mail Skill 生成器][zymail-scripts-build-skill-profiles-js]、[Skill 唯一源内容][zymail-skill-src-SKILL-md]：固定 profile 与不切换入口。
- [Zy-Mail 登录][zymail-src-auth-login-js]、[服务 CLI][zymail-src-cli-webui-service-js]、[安装包装器][zymail-src-install-wrapper-js]：登录交互、服务持久副作用与运行时边界。
- [MCP stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio.md)、[协议变更](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md)、[工具规范](https://modelcontextprotocol.io/specification/2026-07-28/server/tools.md)、[安全实践](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices.md)：明确版本的协议与安全依据。
- [VS Code MCP 管理](https://code.visualstudio.com/docs/agents/run/manage-mcp-servers.md)、[Claude Desktop 扩展](https://support.claude.com/en/articles/12702546-deploying-enterprise-grade-mcp-servers-with-desktop-extensions)、[Electron Fuses](https://www.electronjs.org/docs/latest/tutorial/fuses)：截至核验日的产品与平台实践，不替代 DSH 实测。

**收敛原则：复用原生能力，明确边界，固定入口；先证明真实往返，再加界面和自动化。**
思想上采用薄适配，并不意味着降低验收：冷启动、权限档、登录交互、未知投递与卸载恢复恰恰是首版的主要验证工作。

## 13. 实施记录（2026-11-05）

交付物：`packages/dsh-mail`（Host 薄层、Cordis 补丁、运行时 Skill、`zymail_status`、`/zymail`）、包内 7 个测试文件与仓库门禁 `test/dsh-mail-plugin.test.js`（56 项断言全部通过）。

### 13.1 实测证据

| §12.1 项 | 结果 | 证据 |
|---|---|---|
| 冷启动 | 补丁中的 `disabled: true` 是字面量；禁用 `dsh-mail` 时 MCP 行显示 `pending (waiting for service: zymail)`，恢复后自动连上 | `plugin_manager` 往返两次 |
| 真实桥接 | 注册 15 个 `mcp__zymail__*` 工具；`zymail_capabilities` 返回 `CAPABILITIES_READY`、`profile=read-only`、`transport=stdio`、`database.available=true`、SDK 1.31.0 | 子代理实测调用 |
| 权限 | read-only 工具集中无 draft/send/import；`full` 未启用 | `tools/list` 名单 |
| 运行时 | `--version` = 1.18.6 且配置 Node 可加载 `node:sqlite` → `runtime.state=ready` | `zymail_status` |
| Skill | 运行时注册成功（`registered: true`），但 `~/.agents/skills/zy-mail` 的 CLI 副本由 `dsh-skills-manager-external` 赢下（`served_profile: cli, effective: false`） | `zymail_status` |
| Skill 优先级 | 放入 `.dsh/skills/zy-mail` 的 MCP 副本胜出：`served_profile: mcp, effective: true, in_sync: true, shadowed: false`，`CHECK_SKILL_CONFLICT` 消失；删除后立即恢复 `cli` | 项目级实测（临时副本，测后删除） |
| 组件降级 | WebUI 停止 → `webui.state=stopped`、`remote_session.evidence=webui_unavailable`，本地查询不随之判死 | 单元测试 |
| 服务副作用 | 未执行 `service setup/stop`；命令文本明示持久变更，且 `setup` 需二次 `confirm` | 代码与测试 |
| 登录 | `/zymail login` 只输出终端交接，不后台启动 | 单元测试 |
| 未知投递 | 不提供发送工具，无自动重发路径 | 工具集 |
| 安全输入 | URL 仅接受 http + 数值 loopback + 显式端口 + 根路径；快照无绝对路径、地址、正文、原始日志 | 单元测试 + 实测快照 |
| 生命周期 | 禁用 `dsh-mail` 后 `zymail_status` 消失；`~/.agents/skills/zy-mail` 与 WebUI（HTTP 200）未受影响 | `tools/list` + `curl` |

**未执行**：`service setup` / `service stop`（持久变更，留给用户）、真实登录与 2FA、真实发信/批准/撤回、`full` profile、Windows 浏览器打开、旧版 DSH 兼容。

### 13.2 与设计的偏差

1. **版本探针**：CLI 实际输出 `zy-mail v1.18.6`，首轮按首 token 解析导致永久 `VERSION_MISMATCH`。改为提取 semver 并加单测。
2. **Skill 遮蔽是实测事实**：`~/.agents/skills/zy-mail`（CLI profile，由 Zy-Mail 安装器放置）经 `dsh-skills-manager-external` 优先于运行时注册。方案要求不覆盖用户 Skill，故只报 `CHECK_SKILL_CONFLICT`。宿主侧三条出路按代价排序：把 MCP profile 放到 `$DSH_HOME/skills/zy-mail`（推荐，见 13.2-5）、用 Zy-Mail 安装入口为本机重装 MCP profile、移开 `~/.agents` 副本（会被下次 `make install-skill` 复原）。
3. **状态查询口径**：`skills.get()` 返回的定义可能缺 `source`（其他 provider 的产物），也可能被剥掉 frontmatter 只留正文——DSH 技能管理器就是后者，`content` 从 `# Zy-Mail Agent Skill` 开始。按 `content` 找 `x-entry-profile` 因此恒为空。改为以定义自带的 `path` 为准读文件判定 profile，`metadata` 作兜底；取定义失败时回退 catalog 的 `path`。`effective` 由「被服务文件的 profile」决定，不再由 `provider` 名字决定，并增加 `in_sync`（副本是否落后）与 `null`（未知 ≠ 未生效）。
4. **WebUI**：仍只经系统浏览器访问；`/zymail open` 只做 loopback URL 校验与系统打开，DSH 不代理、不内嵌，也不要求会话内可直接访问。
5. **Skill 优先级的宿主侧事实**（源码核对 + 实测）：`@michengai/dsh-skills-manager` 的用户根为 `$DSH_HOME/skills`（rank 400）与 `~/.agents/skills`（rank 450），项目根为 `.dsh/skills`（100）与 `.agents/skills`（200），按 rank 升序取名次；内置文件 provider 同样是 `.dsh` 优先（400 对 500）。把 MCP profile 放到 `$DSH_HOME/skills/zy-mail` 即可稳定胜出，无需移开用户的 CLI 副本，且 `make install-skill` 不写该目录，重装不会静默回退。实测：项目级 `.dsh/skills/zy-mail` 副本使 `served_profile=mcp, effective=true, in_sync=true, shadowed=false`，冲突动作消失；删除后立即恢复 `served_profile=cli`。

### 13.3 安装器默认行为（2026-11-05 追加）

按「profile 归属宿主」把 DSH 接进 Zy-Mail 自己的安装链路，使「装完就对」不再依赖用户记命令：

| 位置 | 改动 |
|---|---|
| `src/platform/skills/hosts.js` | 新增 `dsh` 宿主：根为 `$DSH_HOME`（默认 `~/.dsh`），声明 `mcp` profile；导出 `hostEntryProfile(id)` |
| `src/install/skill.js` | 按宿主声明选择 profile 与 bundle；缺 MCP bundle 时跳过并报 `SKILL_MCP_BUNDLE_MISSING`，不降级成 CLI profile；升级事务只装同类 profile 的宿主，其余由 `refreshDeferredSkillHosts` 事后单独刷新 |
| `src/install/entry.js` | 无 MCP 配置文件但声明 `mcp` 的宿主可参与 `--profile mcp`（`MCP_HOST_UNSUPPORTED` 收窄）；注册与探针只对已知配置格式执行；透传 `mcpSourceDir` |
| `scripts/install.js`、`scripts/install-skill.js` | 始终同时提供 `skill-mcp`，使 CLI 入口安装也能给 DSH 正确的 profile |
| `bin/zy-mail.js` | doctor 按宿主 profile 选 `skill/` 或 `skill-mcp/` 作为哈希基准，`skill.hosts[]` 增加 `entry_profile` |

实测：`scripts/probes/probe-install-entry.mjs` 16/16（CLI 入口下 `.dsh` 得 mcp、`.codex` 得 cli；切回 CLI 不影响 DSH；DSH 不写 MCP 配置；真实服务探针通过）。本机 `zy-mail doctor --agent-json`：`dsh` 为 `entry_profile=mcp, hash_matches=true, status=ready`。

升级路径：`installUpgradeSkill` 的加密事务仍是单 profile 密封绑定，因此 DSH 不进该事务；事务完成后由 `refreshDeferredSkillHosts` 用 `skill-mcp` 单独刷新它（`replaceProfile: true`），失败只记 `SKILL_REFRESH_FAILED`，不连坐其他宿主。`verify_only` 运行不写副本，记为 `SKILL_REFRESH_DEFERRED`。

### 13.4 结论

P0 的接缝（独立 Node、官方桥接、固定 Skill 注册、冷启动与卸载）与 P1 的最小可用面（状态工具、外部 WebUI 入口、人类命令、只读默认）已达成并可复核；Skill「有效条目为 MCP profile」在本机受第三方 Skill 管理器遮蔽，已如实呈现并留出手工解法；P2（非终端登录、`full`、批准与未知投递验收）未实施。

[zymail-scripts-build-skill-profiles-js-L3-L15]: <../../../scripts/build-skill-profiles.js#L3-L15>
[zymail-skill-src-SKILL-md-L18-L25]: <../../../skill-src/SKILL.md#L18-L25>
[zymail-src-auth-login-js-L357-L381]: <../../../src/auth/login.js#L357-L381>
[zymail-src-auth-login-js-L409-L438]: <../../../src/auth/login.js#L409-L438>
[zymail-src-cli-webui-service-js-L27-L57]: <../../../src/cli/webui-service.js#L27-L57>
[zymail-src-install-wrapper-js-L14-L28]: <../../../src/install/wrapper.js#L14-L28>
[zymail-src-install-service-js-L357-L368]: <../../../src/install/service.js#L357-L368>
[zymail-bin-zy-mail-mcp-js-L171-L184]: <../../../bin/zy-mail-mcp.js#L171-L184>
[zymail-src-knowledge-policy-js-L315-L334]: <../../../src/knowledge/policy.js#L315-L334>
[zymail-src-install-entry-js-L42-L63]: <../../../src/install/entry.js#L42-L63>
[zymail-src-platform-mcp-hosts-js-L22-L46]: <../../../src/platform/mcp/hosts.js#L22-L46>
[zymail-skill-src-SKILL-md-L1-L10]: <../../../skill-src/SKILL.md#L1-L10>
[zymail-bin-zy-mail-js-L539-L563]: <../../../bin/zy-mail.js#L539-L563>
[zymail-src-doctor-index-js-L200-L223]: <../../../src/doctor/index.js#L200-L223>
[zymail-scripts-build-skill-profiles-js-L3-L60]: <../../../scripts/build-skill-profiles.js#L3-L60>
[zymail-src-mcp-runtime-js-L43-L50]: <../../../src/mcp/runtime.js#L43-L50>
[zymail-src-mcp-server-js-L39-L69]: <../../../src/mcp/server.js#L39-L69>
[zymail-scripts-build-skill-profiles-js]: <../../../scripts/build-skill-profiles.js>
[zymail-skill-src-SKILL-md]: <../../../skill-src/SKILL.md>
[zymail-src-auth-login-js]: <../../../src/auth/login.js>
[zymail-src-cli-webui-service-js]: <../../../src/cli/webui-service.js>
[zymail-src-install-wrapper-js]: <../../../src/install/wrapper.js>
