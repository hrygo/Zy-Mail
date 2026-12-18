# Coremail 单一安装与数据源落地方案

> 实施者使用 `executing-plans` 按任务推进，每项独立验证后再进入依赖任务。

**目标**  同一台设备、同一 OS 用户、同一个已配置邮箱只维护一份 Coremail 配置、会话和业务数据。独立 CLI、WebUI 和 Forge 都使用这份数据。

**架构**  Coremail 安装器认领唯一数据根，Coremail 服务负责邮箱会话、后台任务和版本切换。Forge 通过 `dsh-mail` 和版本化本机接口申请会话级访问。已注册的独立服务保有原有启停权，Forge 首装也由同一个 Coremail 安装器建立标准安装。

**技术基线**  `node:sqlite`、既有回环 WebUI、`command-result-v1` 和签名发行闭包。#84 候选复验使用锁定的 `v1.22.3`、DSH `0.2.2-rc.5`、Node `24.21.0` 与 SQLite `3.53.4`。对用户启用共享接入的制品必须实际提供新接口。

**依据**  Coremail #84、草稿 PR #114 的 `00b39a12`、Forge #565，以及现有安装、会话与升级契约。 受管交接（历史证据已归档） · [现有架构](../ARCHITECTURE.md) · [升级与恢复](../UPGRADE.md)

Coremail #84 由原安装管理独立服务。锁定候选的 v1 受管路径以 `install_id` 派生邮箱数据目录。v2 增加 Coremail 接受连接的能力，通过本机安装定位记录绑定同一个持久数据根。已有数据原地接入、Forge 首装接续和跨入口升级是共享接口启用的产品验收条件。

```mermaid
flowchart LR
    Standalone["独立 CLI / WebUI"] -->|现有本机入口| Coremail["Coremail 服务与操作层"]
    Forge["Forge 中的 Coremail 入口"] --> DSH["当前 DSH profile 的 dsh-mail"]
    DSH -->|探测 · 本机批准 · 短期授予| Coremail
    Coremail --> Workspace["同一配置、登录会话、邮件库和附件"]
    Installer["Coremail 安装与升级协调器"] -->|认领数据根 · 切换活动版本| Coremail
    Prepared["签名离线候选"] -->|用户确认使用候选| Installer
```

## 实施边界

- 已有安装原地保留其已核验的 `ZYMAIL_HOME`，包括自定义根。新用户使用标准路径。持久数据目录与 `DSH_HOME`、profile、`install_id` 和发行版本解耦。版本化程序、离线制品、签名回执和备份可以分别保存。
- Coremail 持有用户设置、生效企业 profile 与策略、登录会话、SQLite、附件、草稿、待办、投递与对账记录、自动化配置和游标。Forge 持有自己的界面偏好、连接引用和宿主会话状态。Coremail 在本机保存授权范围和有效期。
- 独立 CLI 保持原命令、退出码和结果信封，复用既有操作层及写入闸门，允许现有离线维护路径。同一数据根同时只允许一个长期 Coremail 服务持有后台同步、会话保活和索引调度。已有外部巡逻、日报计划继续由唯一配置记录引用。
- `prepare` 只校验和暂存离线资产、生成回执。匿名 `probe` 只判断批准目标的可达性。浏览器打开、首次登录、二次验证和连接授权由用户主动触发。已有授权且通过探测后，Forge 可以自动恢复接入。Forge 首版提供状态和搜索，投递与批准沿用 Coremail 的现有入口。
- Coremail 负责活动程序与数据根。Forge 可以提供签名离线候选，经现有安装器决策与切换。已有独立后台服务的启用状态由该安装控制。Forge 按需启动模式遵守 #84 的开机自启和独立更新约束。
- 新接口采用显式版本协商。独立旧受管环境中的 `coremail-managed-v1` 保留原有行为。已登记标准安装的用户使用 `coremail-managed-v2`，旧版激活请求返回 `MANAGED_UPDATE_REQUIRED`。接入既有独立安装的规则由 Coremail #84 和 Forge #565 对齐后成为交付依据。目标是 macOS arm64、Windows x64、Linux x64 和 arm64。Windows ARM64 员工 Web 单独收原生证据和做启用决策。
- 备料只引用受控环境注入的 `COREMAIL_FORGE_REPOSITORY_URL` 和 `COREMAIL_FORGE_PROBE_URL`。测试只使用隔离目录、合成邮箱和回环服务。正式发布、签发和真实邮箱联验各有独立授权。

## 用户流程

用户只需要管理一个 Coremail 邮箱。连接、登录、断开和更新各自沿用同一个本机产品流程。程序可由 Coremail 常驻启动，也可由 Forge 按需唤起，用户无需选择数据目录或服务模式。

| 场景 | 用户操作和结果 |
| --- | --- |
| 已有独立 Coremail，登录仍可用 | 在 Forge 打开「连接 Coremail」。Coremail 确认这次连接后，Forge 可用同一份邮件缓存。 |
| 先从 Forge 使用 | 在「连接 Coremail」流程中确认并完成 Coremail 登录。之后打开 CLI 或 WebUI，看到同一份设置和邮件数据。 |
| 登录已过期 | 两边读取同一登录状态。从任一入口打开同一个 Coremail 登录流程，成功后两边可用。原账号、组织策略和连接批准均有效时，只需重新登录。 |
| 退出 Forge 或点击「断开此处」 | Forge 会话结束释放本次持有权，异常终止由租期回收。「断开此处」还撤回该 Forge 入口的连接批准。同一邮箱继续可供其他已授权入口和已启用的独立服务使用。 |
| 日常更新 | Coremail 更新当前安装，沿用原配置、邮件、草稿和附件。原生常驻服务恢复原状态。按需使用的 Forge 入口根据原批准恢复连接。该按需更新链路是试点启用的前置交付。 |
| 版本或身份冲突 | 旧版提示「更新 Coremail 后连接」。邮箱、策略或安装归属冲突时提示查明现有安装，原邮箱继续可用。 |

## 文件与接口

| 责任 | 主要落点 |
| --- | --- |
| 发现现有安装、首次认领、兼容校验 | 新增 `src/install/store-location.js` 与 `src/install/shared-installation.js`。复用 `src/install/paths.js`、`src/install/engine.js`、`src/install/runtime.js` 与 `src/install/service-identity.js`。`src/paths.js` 使用前者统一解析数据根。 |
| 服务持有与会话授权 | 新增 `src/managed/shared-service.js` 和 `src/managed/shared-authorization.js`，复用 `src/managed/lease.js`、`src/managed/local-store.js` 的幂等请求、撤回与进程锁能力。 |
| 受保护的本机入口 | 新增 `src/webui/routes/coremail-connections.js`，由 `src/webui/server.js` 注册。浏览器批准走已有 LocalSession 和同源约束，主机操作走本机进程凭据与短期授予。 |
| 受管 CLI 与 DSH 适配 | 扩展 `scripts/coremail-managed.js`、`src/managed/protocol.js`、`src/managed/controller.js` 以及 `src/managed/dsh-{host,transport,granted-cli,client}.js`。新增 `contracts/coremail-managed-request-v2.schema.json` 与 `contracts/coremail-managed-result-v2.schema.json`。 |
| 升级协调与失败恢复 | `src/install/shared-release-install.js` 将已签名候选交给 `src/install/upgrade-coordinator.js`。复用 `src/install/upgrade-service-recovery.js` 和现有 SQLite 写入闸门。Coremail 发布闭包复用 #114 已有的验签与目标材料检查。 |

### 安装身份

每个 OS 用户在平台默认安装根 `installPaths({ home, localAppData, platform }).appRoot` 下使用一份安装定位记录 `coremail-installation-v1.json`。Coremail 从已核验的 OS 用户环境取得这组参数。定位记录由 Coremail 安装器原子写入，其目录和文件仅允许本机账户按规定访问。它记录稳定的随机 `store_id`、已认领的实际程序根与规范数据根。实际程序与数据可处于用户原先的自定义位置。活动版本和制品摘要从已验证的 `current` 与发行回执读取。Forge 提供的环境变量、路径、PID 和端口只能作为线索。诊断接口可返回不透明的 `store_id`，路径只在本机安装器内使用。

按顺序解析已有定位记录、已验证的标准安装或用户主动打开的旧安装。缺少记录且识别到旧安装时，走显式绑定或标准升级。只有在受支持的安装位置确认无冲突且用户确认首次安装后，才创建新根。默认路径有数据、检测到多个候选或归属不明时返回 `MANAGED_INSTALLATION_CONFLICT`。无法自动发现的手动安装可通过「使用已有 Coremail」从原安装发起认领。

CLI、手动和常驻 WebUI、登录和后台调度都在加载配置与数据库前读取同一定位记录。用户已有自定义根时，从没有设置 `ZYMAIL_HOME` 的普通 shell 启动也能找到它。普通入口收到指向另一根的环境覆盖时返回冲突。迁移工具和测试照现有隔离契约使用专用进程及明确的维护路径。认领使用安装作业回执记下初始 `store_id`，崩溃后从同一作业恢复。

### 受管协议

`coremail-managed-v2` 继续使用 `--stdin-json --agent-json` 和 `command-result-v1`。请求保留 `request_id`、`activation_request_id`、`proof`、`lease_ms` 和 `timeout_ms`，将经过 Host 校验的 `host_installation_id` 加入 `owner`。v2 明确区分 `candidate_install` 与 `active_install`。两者都用 `{ version, install_id }` 引用，前者标识签名暂存候选，后者绑定 Coremail 已核验的活动程序和生效策略。受信 `status` 可回读活动安装健康和这些身份，公开状态只包含脱敏字段。

候选可与活动安装同时存在。完成本机签名登记的独立安装直接使用其 `active_install` 和同一可信闭包内的 `dsh-mail`，候选移走后仍可连接。初次登记要求同版同摘要的完整候选、同一生效策略和经过闭包批准的 Node／SQLite。运行中的本机服务先通过受保护通道核对该 Node 组合。Forge 首装以候选开启设置流程，由 Coremail 完成认领。完成后以新回读的 `active_install` 重新探测并激活，保证探测证明、授予和实际提供操作的运行时一致。

| 动作 | v2 语义 |
| --- | --- |
| `prepare` | 校验并暂存该批签名候选。记录 `install_id`、版本、摘要、平台与能力。候选未激活时业务根零写入。 |
| `probe` | 根据签名企业 profile 执行匿名探测。请求提供 `active_install` 或 `candidate_install` 之一，证明绑定实际目标身份、当前 Host 会话、策略与有效期。 |
| `begin_setup`（CLI 为 `begin-setup`） | 在用户主动连接时进入 Coremail 的设置入口。使用当前目标的有效证明和幂等请求键。只有候选时执行标准认领，已有安装停机时启动有期限的设置会话。只开放 Coremail 登录和批准页面。用户取消或到期时释放设置持有权。 |
| `upgrade` | 用户确认更新后，提交 `active_install`、`candidate_install`、`owner` 和候选 `proof`。Coremail 按原数据根和服务模式切换已签名的较新版本。成功回读 `active_install`、`store_id`、`service_mode`、`job_id` 和 `reused`。已有常驻服务的安装由 Coremail 标准升级入口处理。 |
| `activate` | 接收 `active_install`，核对证明、安装归属、兼容性与连接批准。幂等获取会话 `grant` 和持有权。健康确认后返回 `store_id`、实例代次、邮箱状态、有效期、同版插件描述及 `service_mode`（`standalone` 或 `on_demand`）。 |
| `status` | 只读返回待设置、等待授权、等待登录、已连接、升级阻塞或健康状态。可按原请求键对账超时、取消及迟到结果。 |
| `deactivate` | 按 `activation_request_id` 释放本次授予，或按 `setup_request_id` 释放对应设置持有权。明确点击「断开此处」时随活动安装和激活请求键传 `disconnect: true`，Coremail 核对该激活请求拥有的批准，再撤回该 Forge 安装与 profile 的批准及授予。已释放的请求可按原键重试并对账。回报 `stop_state` 为 `not_owned`、`still_in_use`、`stopping` 或 `stopped`。只有按需实例已无其他持有方且观察到实际退出时返回 `stopped`。 |

连接批准绑定 `store_id`、已核验的 Forge 安装、profile 和生效组织策略。每次运行的授予还绑定实际 Agent／Host 会话、会话代次与 Coremail 实例代次。每次调用和回送结果前都复核当前授予。重试按同一数据根、已核验的调用方与请求键找回原结果。同一请求键的接入参数发生变化时返回冲突。关闭窗口释放该会话的持有权。「断开此处」在 Coremail 撤回当前 Forge 安装与 profile 的持久批准及活跃授予。退出邮箱由 Coremail 执行，两个入口同步反映邮箱状态。

设置会话和邮箱授予有各自的期限与权限。设置持有权从确认开始计时 5 分钟。引导入口只携带一用的设置请求引用，打开由 Coremail 验证的本机登录和批准页。`activate` 根据保存的连接批准签发操作授予。续租保留进行中的登录流程。续登成功或取消后，入口按原请求键释放设置持有权。账号凭据和会话令牌由 Coremail 登录链处理，只有设置持有权时后台同步保持暂停。`begin_setup` 与 `activate` 的单次等待默认 30 秒，上限 120 秒。调用超时后可查回该请求，协调器只为仍有有效需求的调用方保留启动作业。

首版只接受双方核对过签名与兼容性的 Coremail 运行时、协议版本和同版 `dsh-mail` 组合。兼容校验使用已核验的发行身份与制品摘要。缺少新入口返回 `MANAGED_UPDATE_REQUIRED`，账号或签名策略不匹配返回 `MANAGED_PROFILE_CONFLICT`。同一数据根的升级进行中返回 `MANAGED_MAINTENANCE`。待用户连接和待登录分别回报 `consent_required` 和 `login_required`。搜索同时要求有效邮箱会话与当代操作授予。

## 优先回归

| 失败输入或场景 | 可执行验收 |
| --- | --- |
| 只有自定义旧根，或 Forge 与独立安装同时首装 | 任务 1 验证原地认领、无覆盖的普通 CLI 和单次创建。 |
| 未知进程占候选端口、另一个 OS 用户的回执、旧会话来源无法确认 | 任务 2 和 3 验证拒绝，且零凭据泄露。 |
| 两个 DSH home 同时授权，撤回期间仍有在途响应 | 任务 2 和 3 验证共用服务、旧引用失效与独立服务继续在线。 |
| 升级放写前后崩溃，或旧版残留后台子任务 | 任务 5 验证持久闸门、恢复与子任务实退。 |
| 两份旧库均含草稿、对账或本地读状态 | 任务 5 验证冲突路径保全两份原始数据。 |

## 任务 0　固定契约与验收基线

- [x] 在基于 `00b39a12` 的隔离实施分支回读 #84 和 Forge #565。用旧版回执固定 `v1.22.3` 的制品和证据，登记新版连接语义、双方实施责任与 v1 的兼容边界。
- [x] 新增 `test/coremail-shared-contract.test.js`。先写并运行 `v2_rejects_unknown_fields`、`v2_requires_host_installation_id`、`v2_distinguishes_release_outcomes` 和 `v2_binds_activation_to_active_install`。
- [x] 新增 v2 请求与结果 Schema，提供协议选择与有效版本报错。校验 `v1` 与 `v2` 各自的请求示例；v2 响应 Schema 能区分停止结果及等待用户操作。
- [x] 运行 `node --test test/coremail-shared-contract.test.js test/coremail-managed-lease.test.js`。两种协议的边界用例分别通过。记录 #114 原生复跑曾出现的启动失败，候选复验保留独立的签名损坏错误断言。

## 任务 1　认领原有数据根

- [x] 新增 `test/coremail-shared-installation.test.js`。在落地前运行测试，确认新增用例能复现行为差距。`discover_custom_home_keeps_original_store` 比较规范化真实路径和数据库标识。`race_creates_one_store` 要求两入口只认领一次。`ambiguous_root_preserves_both` 要求原目录摘要保持一致。
- [x] 在 `src/install/store-location.js` 实现同步、只读的 `readStoreLocation({ userContext })`，接入 `src/paths.js`。已有自定义根在清空 `ZYMAIL_HOME` 后仍可由普通 CLI 和 WebUI 读取。调度从服务共用的路径解析加载。
- [x] 在 `src/install/shared-installation.js` 实现 `inspectInstallation({ userContext })` 与 `claimInstallation({ userContext, verifiedInstallation, signal })`。前者返回 `absent`、`matched`、`update_required` 或 `conflict`。后者返回稳定 `store_id` 和内部数据根。在业务库打开前核对 OS 所有者、规范路径和安装身份。
- [x] 从 Coremail 安装器接入认领。首装先取 OS 用户的安装定位锁，再取安装锁。已有标准安装在原数据根认领，S0 暂存回执按标准规则解析。安装模式或版本变化保持原 `store_id`。首次 `begin-setup` 写完作业记录即中断，重试沿用原作业记录和 `store_id`。
- [x] 运行 `node --test test/coremail-shared-installation.test.js test/install-engine.test.js test/install-lock.test.js`。默认根、自定义根、跨进程竞争、所有者错误、同版异摘要和已存在数据的冲突均有确定回执。

`test/coremail-shared-installation.test.js` 验证标准安装器认领中断后 Forge 复用原定位记录。`test/coremail-shared-first-run.test.js` 从签名材料调用产品首装入口，验证在作业落盘后中断时服务仍停用，重试使用同一个安装作业。

## 任务 2　共用 Coremail 服务并管理启停

- [x] 新增 `test/coremail-shared-service.test.js`。断言独立服务与两个 DSH home 的同身份请求获得同一实例，且只启动一套同步任务。撤回所有 Forge 会话后，独立服务持续健康。只由 Forge 按需启动时，最后一次释放后观察旧进程和监听退出。用隔离假时钟断言同请求只产生一份持有，并区分超时、取消、迟到成功、完整性错误和停止未确认。
- [x] 在 `src/managed/shared-service.js` 实现获取、释放和查询同一服务实例。按同一 `store_id` 串行登记设置持有、Forge 会话、独立持续持有和维护状态。进入 `stopping` 后新持有等待旧代退出。服务停止后台任务、等待子任务关闭并关闭数据库后，释放数据根的进程锁。
- [x] 在现有回环服务添加受保护的 Host 接缝。复用已验证安装回执与由运行中 Coremail 产生的本机私有控制记录。记录的实例凭据由启动方和可信 Host 适配器在同一 OS 用户保护边界内使用。核对活动安装身份，将随机挑战与当前实例和已认证连接绑定。挑战失败或端口复用时拒绝，确认连接与实例归属后才传送授予。仅受信 Host 能接触控制通道，浏览器和 Agent 使用已注册的受限操作。
- [x] 为 Forge 按需运行选择 Coremail 自己的启动模式。批准与同账户会话控制后台同步和保活，兼容性校验、签名校验和健康等待受启动预算约束。一端超时仅撤回该端请求。
- [x] 在隔离环境复验关闭最后一个持有方、共享启动竞争、篡改制品拒绝和错误端口拒绝。原生服务管理器专项回执见任务 6。

任务 2 的实际隔离 WebUI 进程已验证同一代次共享、无关回环监听只收到挑战、授权后只启动一套调度，以及最后一端释放后进程退出。锁定 `v1.22.3` 的实际 DSH 双 profile 复验使用已审阅 v1 伴随提交。

## 任务 3　让已有独立用户原地连接 Forge

- [x] 新增 `test/coremail-shared-authorization.test.js`。由独立端准备合成会话和一封邮件，断言授权前拒绝搜索，批准后两端读取相同业务邮件，浏览器与 Agent 取得的受管结果只含允许字段。逐项断言跨会话、跨 profile、旧授予、在途撤回和邮箱退出后的访问结果。验证已有兼容安装无暂存候选，以及活动安装和待升级候选版本不同时的插件归属。
- [x] Coremail 的本机界面写连接批准。已知且有效的现有邮箱会话直接由原 Coremail 服务处理。无法确认会话账户和来源时进入该服务的登录流程。Forge 接收授权与状态，原会话和凭据由 Coremail 留存在本机。
- [x] Coremail 侧接入新版 CLI 和同版 `dsh-mail`。Host 从 DSH 的实际执行上下文取得调用身份，受管浏览器、工具、Skill 和 CLI 都走同一策略。只接受前景交互打开本机 Coremail 设置页。
- [x] 隔离验证已有独立用户从原数据根查到合成邮件。旧引用和未获授权的调用均被拒绝，释放 Forge 持有后原独立 WebUI 仍在线。
- [ ] Forge 用户入口接通「连接 Coremail」「断开此处」及待登录、待升级和归属冲突提示。Forge 仓库的 Host 装配由 Forge #565 对应会话负责。

`test/coremail-shared-runtime.test.js` 从签名合成材料用标准离线安装入口构造原安装，先启动真实 Coremail 独立 WebUI 再就地登记。登记保留原自定义目录、配置和数据。移走 Forge 暂存候选后，两个 profile 通过同版 CLI 仍可查到同一封合成邮件。释放两端持有后，原独立 WebUI 继续在线。

## 任务 4　让 Forge 首装进入同一标准安装

- [x] 接通 Coremail 标准首装。签名 `prepare` 后业务根不存在且服务停用。用户确认后建立标准安装，设置会话只开放批准与登录。完成合成登录后，独立 CLI 自动读到同一份配置，实际 DSH 的两个 profile 读到同一封合成邮件。
- [x] 接通 Coremail 按需实例到独立服务的接手闸门。新独立实例等待旧进程与后台任务退出后启动。在隔离服务回归中，验证新的持有权切换及旧实例退出。
- [x] macOS arm64 和 Linux arm64 使用本地签名 `development` 包中的标准安装器原地接手。独立安装器复用同版同摘要运行时和原数据根，原生服务注册后保留原配置、会话、邮件、草稿和附件。正式候选的平台复验见任务 6。

首次安装记录应用 SHA-256、构建标识、源码提交和升级策略摘要。同一构建的独立安装器核验原运行时及数据库后，直接通过共用写入闸门启动原生服务，无须创建数据库迁移作业。注册失败时原数据可由按需服务重新打开。

## 任务 5　统一升级、恢复与旧数据保全

- [x] `test/coremail-shared-upgrade.test.js` 覆盖升级闸门、旧进程和后台子任务实退。安装协调器及恢复用例覆盖原作业、数据库和指针核验。写入意图持久化后的故障保留新版数据库和原作业。
- [x] Forge 按需升级与独立安装器使用同一协调器。候选并行暂存。切换前暂停新激活、关闭旧任务、完成 WAL 安全备份和迁移。放写前核对受限健康，放写后按原服务模式恢复。
- [x] 在当前已核验的 DSH home 内只读检查历史受管数据。仅有准备回执时复用已验证的原根。发现业务文件或归属无法核实，报告冲突并保留原件。发现真实旧根后才启动独立的备份、对账和经确认的迁移。
- [x] 在实际 DSH 宿主和回环环境验证 `v1.22.3` 到测试候选 `v1.22.4`。两个已批准的 profile 在新代次读取同一库，原配置、会话、草稿、附件随安装保留，旧授予失效。执行 `node scripts/generate-upgrade-policy.js` 重算校验摘要和升级策略。
- [x] 在 macOS arm64 和 Linux arm64 的 `development` 实包上并发执行最后一端释放和原生接手。macOS 模拟 `launchd` 拒绝注册后，两端能重连按需实例，并可重试独立安装。正式候选的平台复验见任务 6。

Coremail 先核对签名候选与原有策略，再用安装锁、现有升级作业和同一个写入闸门切换活动版本。按需实例的受限健康检查在候选进程内以只读 SQLite 加载 `/api/health`。`upgrade` 完成后按需服务处于停止状态，原获批入口用新 `active_install`、新探测和新请求键重新连接。旧实例的授予失效。原有常驻端继续从 Coremail 标准升级入口恢复服务。

升级响应丢失时，Forge 用 `status` 对账活动版本与维护状态。需要恢复时，以同一旧活动引用、同一签名候选和有效候选证明重试 `upgrade`。成功回执的 `job_id` 保持一致，`reused: true` 表示切换已完成。`MANAGED_UPGRADE_RECOVERY_REQUIRED` 要求按原作业处理。写入意图已经持久化或证据冲突时保留新版数据与作业记录，交由 Coremail 恢复。

## 任务 6　Forge 联验与发版门槛

- [x] Coremail 本地交付版本化 Schema、受控闭包回执、自动恢复规则和固定复跑命令。签名闭包以 `runtime.managed.shared.protocol` 声明 v2，绑定协议 Schema 和受管入口的摘要。
- [ ] Forge 校验签名和目标后协商 v2，完成实际产品入口和 DSH Host 的双 profile 联验、Client 装配与卸载。各自 PR 引用同一份脱敏回执。
- [ ] 四个正式目标均从已签名的真实平台候选启动。验收记录绑定目标、版本、制品摘要、信任锚、同版插件、Node／SQLite、浏览器、原生依赖、许可证和再分发条件。Windows ARM64 员工 Web 单列候选，单独判断是否启用。
- [x] 在一次性目录用合成邮箱重演两种安装顺序。记录同一数据根、一个后台服务实例、一份同步调度、本地会话复用、旧授权拒绝、最后一端释放及升级后的原草稿和附件。企业网络证据随正式候选收集。
- [x] 在 macOS arm64 和两个 Linux 架构复用实际 DSH 与锁定 Chromium，隔离复跑首装、授权检查、逐端撤回及最后一端退出。
- [ ] 取得正式候选的同批签名与企业环境回执。下列命令复跑隔离验收，测试自行创建和清理隔离目录。

```sh
COREMAIL_DSH_EXECUTABLE=/absolute/dsh \
PLAYWRIGHT_BROWSERS_PATH=/absolute/playwright-cache \
node --test --test-concurrency=1 \
  test/coremail-shared-first-run.test.js \
  test/coremail-shared-runtime.test.js \
  test/coremail-shared-authorization.test.js \
  test/coremail-managed-runtime.test.js
```

- [x] 在可追溯的干净候选提交执行源码、构建、制品与升级矩阵门禁。可用下列命令复跑，分段执行结果见本地验收回执。

```sh
npm run verify:upgrade-window
node scripts/validate-schema-boundary.js
node scripts/validate-release-closure.js
npm run ci
npm run verify -- --skip-internal-config
```

### Forge 接入约定

| 状态或动作 | Forge 入口行为 |
| --- | --- |
| 已发现已获批准的活动安装 | 以 `active_install` 执行 `probe` 和 `activate`。用活动回执中的同版 `dsh_mail`、`store_id` 和当前 Host 会话装配 Client 与 Agent。 |
| 已有可兼容的独立程序，等待签名物料 | 用户发起连接时使用同版同摘要的 `candidate_install` 调用 `begin-setup`。Coremail 核对现有离线完整程序及原策略，在原安装就地登记签名证据。 |
| 只有可用离线候选 | 用户确认后调用 `begin-setup` 进入标准首装，随后使用回读的 `active_install` 重新探测。 |
| 已有按需安装和较新签名候选 | 在签名请求 Schema 包含 `upgrade` 时，先探测候选，经用户确认后提交新旧安装引用。成功后按新活动身份探测和激活，并挂载本次回读的同版 `dsh-mail`。 |
| 等待登录或批准 | 由当前 profile 的前景交互打开一次性设置页。连接失败使用原请求键对账，释放时等待 `stop_state` 回执。 |
| `MANAGED_MAINTENANCE` 或代次变化 | 暂停挂载。维护完成后读取活动版本，用新探测和新请求键恢复获批连接。会话令牌由 Coremail 的本机登录流程保存。 |
| `MANAGED_INSTALLATION_CONFLICT` | 提示查看现有 Coremail 安装。若检测到包含业务文件的历史受管根，交由原安装处理并保全两处原始状态。 |

**启用判据**  已有独立用户在一次 Coremail 连接流程内查到原邮箱。两种安装顺序都只有一个活动 `ZYMAIL_HOME` 和一个后台写入服务。策略冲突、超时、撤回和升级失败均保住这份数据。未达到判据的平台以隔离候选验收，不作为企业默认共享路径。

**试点回撤**  从 Forge 停用连接入口并撤回该批受管批准与持有权。Coremail 保留已有安装、当前位置和活动数据。后续只按升级作业回执恢复或重新启用共享入口。

### Coremail 侧本地验收回执

2026-12-02 在 macOS arm64 用 Node `24.21.0`、SQLite `3.53.4`、DSH `0.2.2-rc.5` 和 Chromium `148.0.7778.96` 复验。实际产品进程和浏览器在隔离目录运行，使用合成邮箱和回环探测。

| 产品场景 | 已观察的结果 | 制品与环境 |
| --- | --- | --- |
| 锁定 `v1.22.3` 的受管连接 | 两个实际 DSH profile 使用同一个 Coremail worker。浏览器和 CLI 逐次校验授予，按端撤回，旧授予被拒绝，最后释放后进程退出。 | `v1.22.3` 固定源码与同版已审阅伴随实现。 |
| 已有独立 Coremail 的用户连接 Forge | 原地登记并继续使用原自定义数据根。两个 profile 查到同一合成邮件，独立 CLI 也能读取。释放两个 Forge 持有后，原 WebUI 仍在线。 | 本地签名合成 v2 材料，标准离线解包与真实 Coremail WebUI／CLI。 |
| 用户先从 Forge 连接 | 离线准备后无业务根和服务。确认后建立标准安装，实际 DSH 两个 profile 的浏览器、工具和 CLI 查询同一邮箱数据。断开当前 profile 后旧授予失效，另一端可继续查询。最后释放时按需服务退出，配置和数据保留。 | 本地签名合成 v2 材料，实际 DSH Host、Chromium 和 Coremail。 |
| 原生接手与升级维护 | 新接手方等待旧进程退出。维护期间拒绝新激活，后台子进程退出后才结束排空。发现含业务文件的旧根时保留原件。 | 隔离进程与服务状态回归。 |
| Forge 首装后安装独立 Coremail | `install.sh` 退出 0、`status=ready`、`completion.overall=ready`，返回 `existing_runtime` 和 `reinstall`。最后一端释放与接手并发时旧 PID 退出。两个 DSH profile 在同一原生 PID 查询原邮件，旧授予被拒绝。原数据库文件、配置、会话、草稿和附件保持一致。原生注册受阻时，两端重新连接按需服务后可重试。 | macOS arm64 包内 `install.sh --agent --json --no-open --chromium=offline`，实际 `launchd`、DSH 和 Chromium。隔离服务使用合成浏览器登录状态、信任锚和回环邮箱。原生注册后释放两端保留原生服务，验收后注销。 |
| macOS arm64 完整离线制品 | 断网 `prepare` 无网络读写、活动服务或业务根。实际 DSH 双 profile 共用数据、会话和进程。逐端撤回、最后释放、独立 CLI 查询以及篡改、超时和取消返回码均通过。 | 本地 `development` 构建 `f4eeb6a5`，内置 v2、同版 `dsh-mail`、锁定 Node 和 Chromium。 锁定制品与实测时延（历史证据已归档） |
| Forge 员工包双 profile | 实际 `web` 和 `desktop` 经 Forge 连接入口共用 Coremail `v1.22.3` 进程及数据仓。从 Coremail 撤回 `web` 后旧授予失效，另一端继续查询。最后一个 Forge 宿主退出后按需进程退出。 | macOS arm64 本地 `development` 员工 ZIP、打包准备器、实际 DSH `0.2.2-rc.5` 和隔离回环邮箱。 双 profile 回执（历史证据已归档） |
| Linux arm64 原生接手 | 两个实际 DSH profile 在接手前读取同一个按需进程。包内 `install.sh` 在两份持有权有效时返回 `ready`，原进程退出。两端重新连接到同一个 `systemd` 主进程，原数据库文件、配置、登录会话、草稿和附件保留。最后释放后常驻服务继续运行。 | Ubuntu 26.04.1 LTS 一次性 Lima 克隆，本地 `development` 批次 `8405`，Node `24.21.0`、SQLite `3.53.4`、DSH `0.2.2-rc.5` 和同修订 Chromium。合成凭据与服务已清理，验收来宾已销毁。 原生接手回执（历史证据已归档） |
| Linux x64 受管首装 | 离线准备期间无探测且未创建应用根或业务根。受管设置建立标准安装，两个 profile 共用同一数据仓和进程。第一端撤回后旧授予被拒绝，第二端继续查询。最后释放后进程退出，随后独立 CLI 仍可从同一数据仓查询原邮件。 | arm64 宿主上的隔离 Debian 12 amd64 容器，Node `24.22.3`、SQLite `3.54.1`、实际 Chromium `148.0.7778.96`。容器只允许回环，签名和邮箱均使用合成材料。 |
| Linux x64 原生接手 | 包内 `install.sh` 返回 `ready`，合成邮箱在线检查通过，旧按需进程退出。两个 profile 回连同一个 `systemd` 主进程与原数据仓。撤回一端后另一端仍可查询，最后释放后常驻服务继续运行。独立 CLI 从同一数据仓读回邮件和草稿，配置、会话、附件均核对通过。 | arm64 宿主上的一次性 Debian 12 x64 QEMU 客机。Node `24.21.0`、SQLite `3.53.4`、锁定 Chromium 和 Secret Service 实测通过。Linux 使用同版 `dsh-mail` 传输入口。 Linux x64 隔离验收（历史证据已归档） |
| Linux x64 和 arm64 实际 DSH | 两个 profile 同时连接同一个数据仓和 worker。拒绝跨 owner、旧版本及失效授予，并发重试幂等。Chromium 在撤回前、已撤回端和仍授权端依次返回 `200`、`403`、`200`。最后释放后按需 worker 退出，独立 CLI 仍可查询原邮件。 | 两种 Debian 12 容器均使用本地签名 `development` 批次 `8405`、Coremail 和 `dsh-mail` `1.22.3`、DSH `0.2.2-rc.5`、Node `24.21.0`、SQLite `3.53.4` 和锁定的 Chromium 修订 `1223`。 Linux DSH 联验（历史证据已归档） |
| Windows x64 物料预检 | 同一批次的签名索引、完整 Windows 应用、v2 入口、同版插件及锁定的 x64 浏览器归档通过静态校验。 | 本地 `development` 批次 `8405`。实装联验等待现成隔离 Windows x64 宿主的连接入口。 物料回执（历史证据已归档） |
| Windows ARM64 员工 Web 候选 | 离线准备期间探测请求为零，应用和业务数据根均未创建。两个受管 profile 用同一 PID 和数据仓查到同一封合成邮件。撤回第一端后旧授予被拒绝，另一端继续查询。最后一端释放后按需 PID 退出。 | Windows 11 ARM64 断网 Parallels 克隆和独立普通账户。Node `24.22.3` 原生 ARM64、SQLite `3.54.1`，实际启动锁定的 Chromium `148.0.7778.96` x64。客户端通过同版受管传输入口，员工 Web 与 DSH Host 的完整联验另行收取。 |
| Windows ARM64 原生接手与同版重装 | 包内 `setup.ps1` 识别原安装。接手与重装均退出 0，`status`、`completion.overall`、`completion.mailbox` 均为 `ready`，Task Scheduler 注册、启用、运行和健康均通过。重装事务发现没有 Agent 宿主，安装器补齐通用 Skill。重装前后 `store_id`、数据根、配置和会话保持一致，独立 CLI 仍可查到原邮件。 | `setup.ps1 -Agent -Json -NoOpen -Chromium offline` 在 Windows 11 ARM64 的断网克隆和独立普通账户执行，使用合成凭据及回环邮箱。合成凭据已删除，克隆已销毁，底座保持停机。 |
| 双 profile 的后台调度 | 按需阶段由共享 PID 触发一次计划抓取。原生进程接手后在同一库触发一次计划抓取，此时旧 PID 已退出。用 `webui_jobs.owner_pid` 对账两阶段的首个抓取任务。 | macOS arm64 本地 `development` 构建 `e533645a`，启用后台同步，两个进程均使用临时测试 CA 访问回环合成邮箱。 |
| 按需安装原地升级 | `store_id`、配置、已验证会话、邮件、草稿与附件保持一致。切换结束后旧进程已退出，按需服务等待新请求。双 profile 复用原有连接批准，连接到同一个新版实例。旧授予失效，最后释放时新版 PID 退出。 | `development` 测试通道，两份本地签名合成闭包。基础版本为 `v1.22.3`，升级目标为测试用 `v1.22.4`。 |

完整离线试装对应的代码候选 `f4eeb6a5` 在 Node `26.12.1` 下通过 `npm run verify -- --skip-internal-config` 的全部 17 项门禁，包含完整 Node 和 WebUI 回归、脱敏制品构建、安装制品核验和实际包升级矩阵。此前候选 `ac9c0947` 也通过同一门禁。安装、通用 Skill、就绪检查和 `mail preflight` 定向回归通过 68 项。`zy-mail mail preflight --agent-json` 通过标准安装定位器检查已认领自定义数据根上的原生服务。候选 `2285479d` 的定向合同、安装、写闸门和恢复回归通过 101 项，实际 DSH 与 Chromium 联验通过 7 项。跨版本场景验证并发重复升级返回同一作业 ID，活动版本切换一次。浏览器复验逐端撤回和最后释放。

原生接手使用本地 `development` 构建 `7906777fe643aa4b3bdf392a8debb4ce9b9283d3`，版本 `v1.22.3`，构建标识 `sha256:625faa3e8244ed570219b80d8f23e830`。签名闭包与独立安装器引用同一个应用包，SHA-256 为 `bd898d267a2f782d4865fa1d79bf16d364df2756336789fedd6294b5c4a31d88`。独立安装归档 SHA-256 为 `24740830259a0e62b1ece1f701cd235a7f6d65bef78cd6ed36d4faceefaa86b5`。安装器和 DSH Client 使用预备的匹配 Chromium。邮箱通过合成回环端点验证，后台同步在本次夹具中停用。定向复跑覆盖首装作业中断、同版接手和升级协调器。

Linux arm64 使用本地 `development` 构建 `1d578eaea34da55d5cc6190758e3ea8f95329c04`。构建标识为 `sha256:c96ee914eda53aeeb86c26d7da330fbd`，同版应用包摘要与 macOS 实测一致。Unix 安装归档 SHA-256 为 `fdf843ad5fa1f20f0fddfb1123498e526a6082d6aa6d7d22b31a01ce48c603bb`。底座实例 `x` 验收后仍处于 `Stopped`。

Linux x64 容器使用本地 `development` 构建 `c9216af94e30770822a7cb8392e3b929e4ea6384`，构建标识 `sha256:97c387d791a0d64a0f2b65a1ec640bbf`。应用包和同版 `dsh-mail` 的 SHA-256 与 Windows ARM64 最终复验一致。Unix 离线安装归档 SHA-256 为 `fc0e0592358eeeb87ae81463e844f29ae2a29608c856e158874536dd0071ecf6`。Node 通过 SQLite 内存读写。产品通过 Playwright 实际启动锁定的 x64 Chromium，其原始归档 SHA-256 为 `e58a0612f6156ad287ff392c681f6e1154d0c938feccf631d0c5d7abf3bbf81a`。Chromium 的直接动态依赖均可解析。容器、临时依赖镜像和沙箱均已清理。

Linux x64 系统服务验收锁定本地 `development` 批次 `8405`，源码 `a3b0129875225ce698ffaff47188c9a7cdcf1269`。完整冷缓存离线准备、复用、双 profile 撤回和最后一端退出均通过。仿真中的首次设置在 120 秒请求预算下返回 `MANAGED_CANCELED`，同一标准安装已登记。刷新合成 TLS 后从该安装继续，保留同一个 `store_id`。本地闭包保留 78 个 Debian 原生依赖的原始版本及许可声明定位。候选源码在 Node `26.12.1` 下通过全部 17 项 `npm run verify -- --skip-internal-config` 门禁，包含实际包升级矩阵。发布校验提交 `ecfb0e23` 要求原生闭包有依赖明细，定向回归通过 22 项，并通过同一组 17 项门禁。

Windows ARM64 最终复验使用本地 `development` 源码 `2ec4000e07e4adb81cb0c6984785e2253e6dbfa6`，构建标识 `sha256:a7601908b17450e0751e49798b64c9c9`。应用包 SHA-256 为 `e9f2070fcd4d9d48e9cbb21e51f2bbbfbea6daa35a3a6f2cc9d0537445f3209b`，Windows 安装归档为 `895aca40ad093c3670898394a1eb67533050309574c13c9287b0a4d49f6ad369`。受管闭包使用合成信任锚，浏览器启动使用匹配的实际 x64 Chromium `148.0.7778.96`，Chrome for Testing 归档 SHA-256 为 `6cd8c5f6eeff7b6515dbcd35d050f696da3f7eac4b4a209c06e3d4354c2704a6`。

标准安装器先接手同版按需安装。原生服务运行后，将测试账户唯一的临时 Skill 注册移出检测位置，再执行标准重装。重装创建新事务，`skill.json` 记录 `SKILL_HOST_NOT_FOUND`。安装器按标准规则注册通用 Skill，最终 `skill.registration=ready`。重装前后独立 CLI 都查到同一邮件，WebUI 健康接口报告同版同构建，配置和会话文件摘要一致。另一次 `78aff538` 隔离复验覆盖原生服务上的受管复连、旧授予拒绝和释放后常驻服务在线。

锁定的 `v1.22.3` 正式 Release 使用通过验签的 `development` 索引，用于受控测试。正式试点需要后续承载 v2 的完整发行、Forge 原入口接线和正式签名平台联验。 固定版发行验收（历史证据已归档）
