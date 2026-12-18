# Zy-Mail 发布与安装流程完善实施方案（`dsh-coremail` 双渠道同源发布、公网 `latest` 个人入口与全平台覆盖）

> **对应规格**：[Zy-Mail 版本发布、安装与更新用户旅程](../specs/release-install-user-journeys.md)
> **制定日期**：2026-11-26
> **适用范围**：公网（MegaCube）与企业内网（Folib）发布链路、Windows / macOS / Linux 全平台安装与更新、DeepSeek Harness（DSH）插件市场协同。

---

## 1. 背景与三大目标

结合项目级用户旅程规格，本方案细化三项演进的工程实施路径、代码改动边界、运维变更与验收门禁：

1. **公网与企业内网同源增发第 5 包 `dsh-coremail`**：在既有四包（`zymail`、`@zymail-release/install-unix`、`@zymail-release/install-windows`、`@zymail-release/index`）之外，向同一 npm registry（公网 MegaCube、企业内网 Folib）同步构建、暂存、回读和晋级 `packages/dsh-mail/` 产出的标准市场包 `dsh-coremail`，使用户可在 DSH 插件市场直接安装与更新，同时保留独立安装器自动挂载 `dsh-mail` 的双轨能力。
2. **公网面向个人用户切至 `latest`**：保留 `dev` 仅作发布前开发/个人自验缓冲层，面向公网个人用户的独立安装器、工作台在线更新与 DSH 插件市场统一跟踪 `latest` 指针，五包在用户验证通过后同步推进，消除工作台更新与插件市场版本割裂。
3. **全平台（Windows / macOS / Linux）同等覆盖**：将发布验证、启动脚本、受管设备策略、本机接续登录入口、原生常驻服务与离线交付从单一 Windows 试点扩展为三端统一基线。

### 明确非目标（硬边界）

- **不修改 `release.json`（`schema_version: 1`）的 `artifacts` 键集合**：[online-index.js](../../src/release/online-index.js#L87-L89) 对 `artifacts` 做严格字段相等校验。扩展 v1 结构会导致全部存量客户端与既有启动器报 `UPDATE_INDEX_INVALID`；因此 `dsh-coremail` 作为同批次附加第 5 包由发布回执（`staged.json` / 渠道回执）记录与验签，不改动签名索引 v1 协议。
- **不更改宿主插件实例 ID 与目录名**：维持双名解耦定论——npm / 插件市场包名与前端模块 ID 为 `dsh-coremail`，宿主实例 ID、目录名、`bundles` 键与路由前缀保持 `dsh-mail`，`cordis.patch.yml` 入口保持 `./src/index.mjs`。
- **不引入独立插件市场 registry**：公网和企业内网均与 `zymail` 同源发布，避免 `dsh-coremail` 依赖 `zymail@<version>` 时跨源解析失败或版本漂移。

---

## 2. 核心架构设计与契约变更

### 2.1 五包同源制品拓扑

| 序号 | npm 包名 | 归属角色 | 进入 `release.json` v1 | `stage` 标签 | `promote` / `latest` 推进 |
| --- | --- | --- | --- | --- | --- |
| 1 | `zymail` | 核心应用与运行时 | 是（`application`） | `candidate` | `latest`（五包同步） |
| 2 | `@zymail-release/install-unix` | macOS / Linux 平台包 | 是（`macos_linux`） | `candidate` | `latest`（五包同步） |
| 3 | `@zymail-release/install-windows` | Windows 平台包 | 是（`windows`） | `candidate` | `latest`（五包同步） |
| 4 | `@zymail-release/index` | 签名发布索引 | 自身即索引 | `candidate` | `dev` / `pilot` / `stable` + `latest` |
| 5 | `dsh-coremail` | DSH 插件市场标准包 | 否（记录于发布回执） | `candidate` | `latest`（五包同步） |

> 企业软件中心离线交付时，除三端平台包与 `release-offline.json` 签名清单外，另附 `make dist-offline` 产出的 `dsh-coremail-<version>-offline.tgz`（内嵌 `bootstrap/` 与 `offline/zymail-<version>-offline.tgz`），与在线标准市场包（严禁含 `bootstrap/` 与 `offline/`）严格隔离。

### 2.2 双渠道标签状态机

| 渠道 | 环境配置 | 暂存 | 发布前验证 | 面向最终用户与插件市场 |
| --- | --- | --- | --- | --- |
| 公网开发自验 | 仓库外受保护环境文件（`channel=development`, `INDEX_TAG=dev`） | 五包 `candidate` | `@zymail-release/index@dev` | 不面向普通个人用户 |
| 公网个人正式 | `config/update/.env.megacube-latest`（`channel=development` 或 `production`, `INDEX_TAG=latest`） | 复用同提交五包 `candidate` | 先走 `dev` 自验并完成三端原生验收 | 五包同步推进 `latest`（工作台、安装器、DSH 市场统一读取） |
| 企业内网试点 | `config/update/.env.enterprise`（`channel=production`, `INDEX_TAG=pilot`） | 五包 `candidate` | `@zymail-release/index@pilot`（HTTP 为 `@zymail-release/channel@pilot`） | 试点设备 |
| 企业内网正式 | `config/update/.env.enterprise`（`channel=production`, `INDEX_TAG=stable`） | 五包 `candidate` | 内网三端与插件市场验收 | 推进 `stable` 并同步推进五包 `latest` |

### 2.3 全平台（Windows / macOS / Linux）统一对照

| 维度 | Windows | macOS | Linux |
| --- | --- | --- | --- |
| 在线单文件启动器 | `Zy-Mail-install.ps1`（PS 5.1 / 7） | `Zy-Mail-install.sh`（POSIX `sh`） | `Zy-Mail-install.sh`（POSIX `sh`） |
| 离线包安装入口 | `setup.ps1` | `install.sh` | `install.sh` |
| 管理员设备策略路径 | `%ProgramData%\Zy-Mail\updates.json` | `/Library/Application Support/Zy-Mail/updates.json` | `/etc/zy-mail/updates.json` |
| 原生常驻服务 | Task Scheduler（`ZyMail-WebUI-<SID>`） | `launchd` LaunchAgent（`com.zymail.webui.plist`） | `systemd --user`（含无 systemd 回退） |
| 本机登录接续入口 | 开始菜单快捷方式 + 本地接续页 | CLI 续跑入口 + 本地接续页 | CLI 续跑入口 + 本地接续页 |
| DSH 插件接入 | 自动挂载 junction + 市场 `dsh-coremail` | 自动挂载 symlink + 市场 `dsh-coremail` | 自动挂载 symlink + 市场 `dsh-coremail` |

---

## 3. 分阶段实施计划（Phase 1 – Phase 6）

### Phase 1：在线构建与本地校验扩展（产出第 5 包 `dsh-coremail`）

**目标**：在不修改 `release.json` v1 结构的前提下，让在线构建与本地验签稳定产出并校验标准市场包 `dsh-coremail-<version>.tgz`。

1. **扩展产物路径定义**：[scripts/verify-online-release.js](../../scripts/verify-online-release.js)
   - `onlineArtifactPaths(directory, version)` 新增可选/标准字段 `dshPluginPath: join(directory, \`dsh-coremail-${version}.tgz\`)`。
   - 新增 `verifyDshPluginPackage({ pluginPath, expectedVersion })`：
     - 解包读取 `package/package.json` 与 `package/cordis.patch.yml`，并列出归档条目；
     - 断言 `manifest.name === "dsh-coremail"`、`manifest.version === expectedVersion`、`manifest.dependencies?.zymail === expectedVersion`、`manifest.private !== true`、无 `publishConfig`；
     - 断言 `cordis.patch.yml` 包含 `./src/index.mjs` 与 `id: dsh-mail`；
     - 断言归档内**不包含** `package/bootstrap/`、`package/offline/`、`._*`、`.DS_Store` 及任何内部策略/凭据文件；
     - 返回 `{ name: "dsh-coremail", version: expectedVersion, bytes, sha256 }`。
   - `verifyOnlineArtifacts(...)` 在传入 `dshPluginPath` 时自动执行 `verifyDshPluginPackage`，保持未传入时的旧单测向后兼容。
2. **扩展在线构建脚本**：[scripts/build-online-release.js](../../scripts/build-online-release.js)
   - 新增 `packDshPluginArtifact({ sourceDir: join(ROOT, "packages/dsh-mail"), scratch, expectedVersion })`：使用干净隔离缓存执行 `npm pack --ignore-scripts --pack-destination <scratch>`（并设 `COPYFILE_DISABLE=1`），生成 `dsh-coremail-<version>.tgz`。
   - `buildOnlineArtifacts(...)` 在打包并验签四包后，生成并调用 `verifyDshPluginPackage` 校验第 5 包，最终一并复制到 `outputDir` 并在返回 JSON 中输出 `dshPluginPath` 与 `dshPlugin: { name, version, bytes, sha256 }`。
3. **单元测试**：
   - 在在线构建与验签测试中新增用例：正常五包构建与验签通过；篡改 `dsh-coremail` 的 `dependencies.zymail`、`private: true` 或混入 `offline/` 时构建/验签明确失败；`release.json` 仍严格保持 3 个 `artifacts` 键不变。

---

### Phase 2：公网 `latest` 个人渠道与存量 `dev` 平滑切换

**目标**：让公网个人用户默认使用 `latest` 渠道，保留 `dev` 用于发布前开发自验，且不破坏存量 `dev` 设备的升级能力。

1. **放行 `latest` 标签白名单**：[src/update/config.js](../../src/update/config.js)
   - 检查 `TAGS` 定义（当前为 `development -> ["dev"]`, `production -> ["pilot", "stable"]`）：
     - 在 `development` 增加 `"latest"`（用于 MegaCube 公网个人 `latest` 渠道，保持与现有公网开发签名密钥及 `channel: "development"` 的兼容，避免同一版本在公网需要签发两套索引）；
     - 同时评估 `production` 是否保留 `["pilot", "stable"]`（企业正式版通过 `stable` 更新、同步打 `latest` 供插件市场解析），确保渠道语义清晰、不发生 `development` 与 `production` 交叉。
   - 核对 `parseBundledUpdateProfile` 与 `readManagedUpdateConfig` 对 `INDEX_TAG=latest` 的全链路校验。
2. **扩展环境解析与双配置支持**：[scripts/release-update-profile.js](../../scripts/release-update-profile.js)
   - 支持显式指定 `--env-file <path>`（为 Phase 4 统一入口 `release-private.js` 做准备），保留有效 `.env.enterprise` 优先，公网构建默认回退至 `latest`。开发自验启动器显式选择仓库外的受保护开发环境文件。
   - 新增公网个人配置模板（如 `config/update/.env.megacube-latest`），复用 MegaCube 公网 HTTPS 入口、CA、公钥与镜像，仅将 `INDEX_TAG=latest`。
3. **启动器与交付命令适配**：[scripts/build-online-bootstrap.js](../../scripts/build-online-bootstrap.js)、[scripts/print-install-command.js](../../scripts/print-install-command.js)、[scripts/build-delivery.js](../../scripts/build-delivery.js)
   - 公网个人交付脚本路径按渠道与修订隔离（如 `/zymail-install/development/latest/` 继续作为公网个人启动器最新修订入口，构建启动器时内置 `INDEX_TAG=latest`）。
   - 交付文案 `Zy-Mail 安装步骤.md` 同时列出 Windows（PowerShell）、macOS / Linux（`sh`）一键命令及 DSH 插件市场安装指引（`dsh-coremail`）。
4. **存量 `dev` 个人设备迁移路径**：
   - 已绑定 `dev` 的个人设备继续可通过 `dev` 接收发版前自验版本；
   - 重跑一次新版公网个人启动器（内置 `INDEX_TAG=latest`）时，安装器在校验同源同公钥的前提下刷新活动运行时内置渠道为 `latest`，保留全部本地数据库、附件与邮箱会话。
5. **单元测试**：
   - 更新 `src/update/config.js` 与 `scripts/release-update-profile.js` 相关单测，覆盖 `INDEX_TAG=latest` 的校验、拒绝非法 tag、以及从 `dev` 切换到 `latest` 的配置优先级测试。

---

### Phase 3：MegaCube 私服 ACL 与五包发布流水线升级

**目标**：让公网 MegaCube 支持五包（含 `dsh-coremail`）的暂存、匿名回读、验签、`dev` 晋级与 `latest` 五包同步推进。

1. **MegaCube Verdaccio ACL 运维变更**（前置运维动作）：
   - 按维护者私有部署手册修改 MegaCube 受限基准配置与派生公网配置，在 `packages:` 顶部为 `dsh-coremail` 增加精确规则：
     - 派生公网配置：`access: $all`、`publish: $ZYMAIL_MEGACUBE_PUBLISHER_ACCOUNT`、`unpublish: ':deny:'`；
     - 受限基准配置：`access: $ZYMAIL_MEGACUBE_READER_ACCOUNT $ZYMAIL_MEGACUBE_PUBLISHER_ACCOUNT`、`publish: $ZYMAIL_MEGACUBE_PUBLISHER_ACCOUNT`、`unpublish: ':deny:'`。
   - 备份原配置后按维护者运维流程重新加载发布服务，从公网匿名验证未发布包查询不穿透上游 npmjs、已发布包可匿名下载。
2. **升级发布脚本为五包模型**：[.agents/skills/zymail-megacube-release/scripts/publish.mjs](../../.agents/skills/zymail-megacube-release/scripts/publish.mjs)
   - `packagePaths` 新增 `["dsh-coremail", "dshPluginPath"]`；
   - `latestPackages` 新增 `"dsh-coremail"`（4 包 → 5 包）；
   - `stageArtifacts` 校验并暂存五包；本地预检除 `verifyApplicationManifest` 与 `verifyOnlineArtifacts` 外，调用 `verifyDshPluginPackage` 校验第 5 包；
   - `publishCandidate` 在 `stage` 阶段对五包执行缺失上传（`--tag=candidate`）与公网匿名精确版本回读，并在 `verify` 阶段复核回读的 `dsh-coremail-<v>.tgz` 摘要与 manifest；
   - `promoteLatest` 对五包执行原值读回（禁止降级）、逐包存在性检查（404 报 `MEGACUBE_LATEST_VERSION_MISSING`）、交付物核验、标签漂移复检、顺序推进五包 `latest`（建议先推进 `zymail` 与双平台包，再推进 `dsh-coremail`，最后推进 `@zymail-release/index` 指针，最大限度避免客户端或插件市场在窗口期看到索引/插件而找不到 `zymail`）与五包独立回读；
   - 回执兼容：`staged.json` 的 `artifacts` 数组包含 5 条记录；`latest.json` 的 `before`/`after` 映射包含 5 个包名；历史四包回执在 `--verify-only` 审计旧版时仍可清晰识别并按参数控制。
3. **升级终端发布助手**：[.agents/skills/zymail-megacube-release/scripts/terminal-release.sh](../../.agents/skills/zymail-megacube-release/scripts/terminal-release.sh)
   - 适配五包 `staged.json` 与 `latest.json` 输出展示；在 `--mode latest` 完成后明确打印五包 `latest` 回读结果（含 `dsh-coremail`）。
4. **单元测试**：
   - 扩展 MegaCube 发布脚本单测：覆盖五包 `stage`、五包 `promoteLatest`（含推进顺序、缺包 404、任一包回读失败报 `MEGACUBE_LATEST_READBACK_FAILED`、降级拦截 `MEGACUBE_LATEST_DOWNGRADE`）。

---

### Phase 4：统一发布入口与企业内网 Folib 适配

**目标**：落地规格第 3.1/3.2 节定义的 `scripts/release-private.js`，打通企业内网 Folib 的五包发布、受管 HTTP 渠道清单与软件中心离线交付。

1. **实现统一发布编排入口**：`scripts/release-private.js`
   - 支持子命令 `preflight` / `stage` / `verify` / `promote` / `deliver` 与 `--mode online|offline`、`--env-file <path>`、`--release-root <dir>`。
   - 环境快照固化 `environment_fingerprint`，绑定 `PUBLISH_REGISTRY_URL`、`REGISTRY_URL`、`REGISTRY_TRANSPORT`、`INDEX_TAG`、`KEY_ID`、公钥、CA 与 `launcher_revision`。
2. **Folib HTTP 写入与认证回读适配器**：
   - 隔离临时 `.npmrc` 与缓存目录，`--registry` 定位 unscoped 的 `zymail` 与 `dsh-coremail`，scoped `@zymail-release` 与 Basic 凭据严格限定到目标仓库路径；
   - `preflight` 验证 unscoped（`zymail`、`dsh-coremail`）与 scoped（`@zymail-release/*`）读写权限、单包大小上限与 `dist-tag` 操作能力；
   - `stage` 暂存五包并执行发布机侧认证精确回读；HTTP 在线模式额外生成并暂存签名渠道清单包 `@zymail-release/channel`；
   - `promote` 推进 `pilot` 或 `stable` 标签；当推进企业正式 `stable` 时，同步推进五包 `latest`，确保企业内网 DSH 插件市场直接安装最新正式版。
3. **受管 HTTP 只读与签名渠道清单**：[src/update/config.js](../../src/update/config.js)、[src/update/registry.js](../../src/update/registry.js)、[src/update/service.js](../../src/update/service.js)
   - 支持 `REGISTRY_TRANSPORT=managed-http-readonly`（仅在设备策略显式授权时启用，默认保持 `https-only`）；
   - 严格限制同源、路径前缀、GET/HEAD、拒绝凭据与跨源跳转；
   - 实现 `@zymail-release/channel` 验签、7 天租期上限、`profile_id + trust_epoch` 最高序号持久化防重放，以及换键/撤销处理。
4. **企业软件中心离线清单**：
   - 生成版本化 `release-offline.json` 及分离签名，绑定三端平台包、`dsh-coremail-<v>-offline.tgz`、Node/npm 与 Chromium 归档长度和 SHA-256；
   - 配套停用在线检查的管理员设备策略模板（Windows / macOS / Linux 三端路径）。

---

### Phase 5：全平台（Windows / macOS / Linux）入口与 DSH 插件市场协同补齐

**目标**：消除“仅 Windows 试点”的平台差异，让三端用户与 DSH 插件市场拥有一致的零摩擦体验。

1. **三端启动器与设备策略对齐**：[scripts/online-launcher.sh](../../scripts/online-launcher.sh)、[scripts/online-launcher.ps1](../../scripts/online-launcher.ps1)
   - `online-launcher.sh` 补齐与 Windows 启动器对等的能力：联网前读取对应平台管理员设备策略（macOS `/Library/Application Support/Zy-Mail/updates.json`、Linux `/etc/zy-mail/updates.json`），核验属主/权限/无符号链接劫持，按策略处理 `node_path`/`npm_path` 或停用在线检查提示。
   - 核对 macOS（`arm64`/`x64`）与 Linux（`x64`/`arm64`）冷机 Node 归档校验与 `NODE_MIRROR_URL` 回退。
2. **三端部署、本机接续与原生服务门禁**：[src/install/engine.js](../../src/install/engine.js)、[src/install/service.js](../../src/install/service.js)、[src/doctor/index.js](../../src/doctor/index.js)
   - 将已验证部署与浏览器登录拆分为可接续阶段，三端均保存 `job_id`、活动版本与本机续跑入口；
   - 统一浏览器登录模式（`browserOnly`）下安装器、`onboard`、`doctor --online --json`、DSH 面板与工作台的就绪判定；
   - 验证 macOS `launchd`、Linux `systemd --user` 与 Windows Task Scheduler 在重新登录后的自启与健康状态。
3. **DSH 插件市场与独立安装器双轨协同**：[packages/dsh-mail/](../../packages/dsh-mail/DEVELOPMENT.md)
   - 验证在公网（MegaCube）与企业内网（Folib）配置同一 npm registry 后，通过 DSH 插件市场安装 `dsh-coremail@latest` 能正确拉取同版本 `zymail`、自动发现宿主 managed Node、完成面板首配与浏览器登录，并经 `zy-mail install --payload-only` 激活运行时；
   - 验证插件市场升级与独立安装器升级共享同一数据目录，触发 `VERSION_MISMATCH` 时按面板提示重载即可恢复。

---

### Phase 6：发布 SOP、文档同步与收口

1. **更新维护技能与交付文案**：
   - [.agents/skills/zymail-release/SKILL.md](../../.agents/skills/zymail-release/SKILL.md)：四包口径更新为五包（含 `dsh-coremail`），补齐公网 `latest` 个人交付与三端验收口径；
   - [.agents/skills/zymail-megacube-release/SKILL.md](../../.agents/skills/zymail-megacube-release/SKILL.md)：同步五包暂存、回读、`dev` 自验与 `latest` 五包推进流程；
   - [docs/INSTALL.md](../../docs/INSTALL.md) 与 [docs/UPGRADE.md](../../docs/UPGRADE.md)：补充公网 `latest` 个人安装与 DSH 插件市场安装/升级指引。
2. **全量门禁与原生验收**：执行 `npm run verify` 及下节验收矩阵。

---

## 4. 风险、兼容性与回退策略

| 风险点 | 影响 | 缓解与回退策略 |
| --- | --- | --- |
| 改动 `release.json` v1 结构 | 存量客户端/启动器报 `UPDATE_INDEX_INVALID` | 硬约束禁止改 v1 字段；`dsh-coremail` 仅进发布回执与 `staged.json` |
| MegaCube Verdaccio 未开放 `dsh-coremail` ACL | `stage` 阶段发第 5 包报 HTTP 403 | Phase 3 先改 Verdaccio 配置并做匿名读/写预检；回退时还原派生 `config.yaml` 备份并重建容器 |
| `latest` 五包推进中途失败 | 插件市场 `dsh-coremail@latest` 与 `zymail@latest` 版本错配 | 按 `zymail` → 平台包 → `dsh-coremail` → `@zymail-release/index` 顺序推进；失败即冻结并按 `latest.json` 原值恢复或幂等续跑 |
| 存量公网设备仍绑定 `dev` | 继续跟随 `dev` 而不是 `latest` | `dev` 渠道保持可用不中断；提供重跑新版公网启动器原地切至 `latest` 的无损迁移路径 |
| 离线插件包误发布到在线 registry | 市场包体积暴涨且夹带 `bootstrap/` 与 `offline/` | `verifyDshPluginPackage` 在构建与发布前双次断言排除 `bootstrap/`、`offline/` 及敏感策略文件 |

---

## 5. 验收矩阵与完成门禁

### 5.1 源码与制品门禁（每次代码阶段合入前必过）

- `npm run ci`（含 `test/docs-structure.test.js`、`test/release-version-consistency.test.js`、`packages/dsh-mail/test/*.test.mjs`）
- `npm run verify`（含全来源升级矩阵、发布闭包与 `src/` 变更后的 `node scripts/generate-upgrade-policy.js`、`npm run verify:upgrade-window`、`node scripts/validate-schema-boundary.js`）
- `node scripts/verify-online-release.js` 五包本地验签通过（含 `dsh-coremail-<v>.tgz` 专项断言）

### 5.2 目标网络与三端原生验收（开放各入口前必过）

| 验收项 | 目标平台 / 渠道 | 关键通过证据 |
| --- | --- | --- |
| 公网五包发布与 `latest` 放量 | MegaCube HTTPS | `staged.json` 含五包摘要；`dev` 自验通过；`latest.json` 五包（含 `dsh-coremail`）均为目标版本且公网匿名回读一致 |
| 企业内网五包发布 | Folib HTTP（在线 / 离线） | 冷缓存 Basic 写入五包并精确回读；正式版 `stable` 与五包 `latest` 同步；离线清单含三端平台包与 `dsh-coremail-<v>-offline.tgz` |
| 公网三端冷首装与更新 | Windows（PD 克隆）/ macOS（隔离沙箱）/ Linux（Lima 克隆） | 无预装 Node/npm/Chromium，一行命令绑定 `latest`；登录后原生服务与工作台健康；N → N+1 升级及存量 `dev` → `latest` 迁移通过 |
| 企业内网三端冷首装与更新 | Windows / macOS / Linux | 受管设备策略生效、零提权；HTTP 签名清单验签与防重放通过；离线软件中心首装/更新与切回在线通过 |
| DSH 插件市场双渠道闭环 | 公网 MegaCube + 企业 Folib | 在干净 DSH profile 从插件市场安装 `dsh-coremail@latest`，同源解析同版本 `zymail`，自发现宿主 Node，面板完成首配、浏览器登录与 `payload-only` 启动；跨版本升级与 `VERSION_MISMATCH` 恢复通过 |
| 环境清理收尾 | 三端虚拟机与临时目录 | Lima 克隆已 `limactl delete -f`、基线 `Stopped`；PD 克隆已删除、基线已回滚快照并关机；macOS 临时沙箱与临时 `launchd` 服务已彻底清理 |
