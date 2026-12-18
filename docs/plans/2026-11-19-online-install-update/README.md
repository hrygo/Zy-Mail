# Zy-Mail 在线安装与更新实施方案

**目标** 由 npm 分发 Zy-Mail，首装与旧版接入由受管引导完成，已接入安装由 Zy-Mail 自检、提醒并在用户确认后更新。

**实施依据** [在线安装与更新草案](../../specs/online-install-update.md) · [升级窗口与恢复契约](../../specs/release-upgrade-window.md)

**方案日期** 2026-11-19。MegaCube 基线来自只读实测。部署、产品实现与正式私服接入的验收按下文执行。

## 1. 交付边界

| 场景 | 交付方式 | 用户动作 |
| --- | --- | --- |
| 开发与测试 | MegaCube 上的 Verdaccio，使用独立开发发布身份、验签公钥、获准的组织配置和空收件人策略 | 从受管开发入口安装，或在 Zy-Mail 确认更新 |
| 正式首装 | 企业软件分发入口准备 Node/npm、证书、代理、私服访问和引导程序，引导从现有企业 npm 私服安装 | 启动受管安装，按需完成 Coremail 登录、验证与业务配置 |
| 正式旧版接入 | 同一受管入口识别已有安装并升级至首个支持在线更新的版本 | 确认接入和应用目标版本 |
| 后续升级 | Zy-Mail 主动自检，工作台提醒，CLI 调用完整安装器 | 查看版本和切换影响，在终端确认一次 |

采用 macOS、Linux、Windows 现有安装入口和 versioned runtime。最低 Node.js 版本为 `22.16.0`，仍以 `node:sqlite` 实际探针和平台约束判断。Coremail 和工作台继续在终端运行。发布源只交付软件制品和发行元数据。企业部署负责环境准备，开通与故障处理由部署方承接。 [现有安装契约](../../INSTALL.md)

当前 `install --payload-only` 在发现跨版本安装时返回 `PAYLOAD_UPGRADE_REQUIRED`。在线引导把完整平台发行目录交给经过核验的目标版本安装器，沿用候选运行时预检、数据库备份与迁移、Skill 更新和原生服务验收。发行目录缺少内层 manifest 会影响完整升级路径的选择。 [载荷入口](../../../src/install/payload.js#L374) · [完整安装引擎](../../../src/install/engine.js#L265)

## 2. 制品和发布协议

### 2.1 制品结构

同次构建输出以下四件 npm 制品。表中的 `V` 为通过发布门禁的目标版本。配套包、发行目录和索引均由发布工具生成。

| npm 制品 | 内容 |
| --- | --- |
| `zymail@V` | 当前构建生成的标准 `zymail-V.tgz` 原字节 |
| `@zymail-release/install-unix@V` | macOS/Linux 平台配套包 |
| `@zymail-release/install-windows@V` | Windows 平台配套包 |
| `@zymail-release/index@V` | 小型 npm 包，含原始 `release.json` 字节和分离的 Ed25519 签名 `release.sig` |

每个配套 npm 包用外壳 `package.json` 加单个 `release-payload.tgz`。内层归档从相应平台的已校验发行目录生成，保留目录结构、UTF-8 文件名、执行权限、平台 `release-manifest.json`、`build-info.json`、`packages/SHA256SUMS`、脚本、预检数据、Skill 和授权范围内的策略材料。内层只省略标准应用包 `packages/zymail-V.tgz`。候选取回标准包后按原名放回，完整校验复原目录。平台内层清单用于安装。发布根的汇总清单用于制品验收。在线制品在独立输出目录生成和验证，沿用现有 `dist/` 目录门禁。 [平台发行目录](../../../scripts/build-release.js#L463) · [发行文件校验](../../../src/release/manifest.js#L80) · [发布输出约束](../../../src/release/artifacts.js)

标准包以 npm 安装到独立版本目录。完整安装器也可使用验证通过的离线依赖载荷。发布构建把本次标准包显式传给 `buildOfflineBundle({ tarball })`。门禁逐项核对离线载荷内产品文件与标准包一致，并单独校验随包的组织配置和收件人策略。开发渠道在签名平台包的离线载荷内交付这两份文件，收件人名单为空。记录标准包摘要和实际采用的安装方式。 [离线载荷构建](../../../scripts/build-offline-bundle.mjs) · [运行时安装](../../../src/install/runtime.js#L97)

#### 构建与离线验签

在完成现有发行门禁的同一 Git 提交上构建。输出路径是仓库外的新绝对路径，父目录已存在。签名适配器从标准输入读取原始 JSON 字节，从标准输出返回 64 字节 Ed25519 签名。开发构建使用开发公钥和签名适配器，从 `--internal-config` 或默认的 `config/internal-release.yaml` 读取组织配置。正式构建将频道改为 `production`，并显式传入由发布方管理的 `--internal-config` 路径。

```bash
node scripts/build-online-release.js --output "$output_dir" --channel development \
  --key-id "$key_id" --summary-file "$release_summary" \
  --signer "$signing_adapter" --public-key "$public_key"
node scripts/verify-online-release.js --directory "$output_dir" --version "$version" \
  --channel development --key-id "$key_id" --public-key "$public_key"
```

离线验签重建两个平台的发行目录，核对清单和应用包字节，并核对离线依赖载荷里的 Zy-Mail 产品文件。发布回读沿用同一校验入口。 [在线制品构建](../../../scripts/build-online-release.js) · [在线制品验收](../../../scripts/verify-online-release.js)

### 2.2 签名和版本发现

新增 `contracts/update-release-index-v1.schema.json`。发行索引由发布侧签名，客户端先做大小与文件名检查，再验原始 JSON 的 Ed25519 签名并校验 schema。管理侧预置渠道对应的验签公钥与 `key_id`，签名私钥由发布方的密钥服务持有。按实际制品的原始压缩字节计算 SHA-256。

| 字段 | 契约 |
| --- | --- |
| `schema_version`、`key_id`、`channel`、`issued_at` | 契约版本为 1，渠道为 `development` 或 `production`，与本机受管配置一致 |
| `version`、`build_id`、`source_revision` | 稳定 SemVer 和当前发布系统的构建身份，三件运行/安装制品的版本与 `version` 一致 |
| `minimum_source_version`、`source_range` | 来自同一目标包的现有升级策略，自检用来提示直升或桥接，实际兼容性由完整安装器判定 |
| `artifacts.application`、`artifacts.macos_linux`、`artifacts.windows` | 每项包含固定包名、版本、压缩字节数和 SHA-256。平台项另含内层 `release-manifest.json` SHA-256 |
| `release_summary` | JSON 纯文本摘要，用于工作台显示，设长度上限并按文本渲染 |

开发用户读取索引的 `dev` 标签，企业试点读取 `pilot`，正式用户读取 `stable`。客户端从 npm 元数据解析标签，随后使用固定包名和版本。自检只取索引的版本和小型签名材料。应用前重新核对当前可用索引。若同一确认期间目标变化，返回 `UPDATE_TARGET_CHANGED` 并展示新候选。下载完成后切换前再次复核目标。恢复既有安装作业使用原来签名与制品身份。发布回读按固定包名和版本下载私服原始归档。 [npm 版本标签](https://docs.npmjs.com/adding-dist-tags-to-packages/) · [npm 精确取包](https://docs.npmjs.com/cli/v12/commands/npm-pack/)

### 2.3 发布与晋级

1. 固定干净的源提交，按现有发布 SOP 生成和验收标准包、平台包、升级策略及发行说明。工具从同次已验证发行目录生成在线配套包，再计算并签名索引。
2. 发布者只向受管目标源发布精确版本的已构建 tgz，显式使用暂存标签 `candidate`。相同 `name@version` 已存在时先按精确版本冷缓存回读。仅等字节可视为续传，字节冲突由新版本处理。配套包的访问权限由私服 ACL 管理。
3. 从目标 HTTPS 源按版本读回四件制品，核对签名、SHA-256、平台复原目录和实际安装。发布者最后移动单个索引标签。开发源使用开发签名和空收件人策略。正式版本通过正式发布门禁后复用验收过的标准包原字节，正式配套材料及正式签名进入企业受控区。
4. 开发试点用满足现有稳定 SemVer 策略的独立测试版本和合成数据库。正式渠道保留已验收的上一 minor 桥接包及其可读证据，存量超窗时提示受管桥接入口。每一段由其原有安装器核验，首期由用户逐段确认。

MegaCube 开发发布由 [项目发布 Skill](../../../.agents/skills/zymail-megacube-release/SKILL.md) 执行。受管 runner 使用预置的发布身份上传，从用户入口匿名回读验签并晋级 `dev`。

企业源使用批准的发布身份执行写入，并从用户所在网络匿名回读。以下命令作用于已验收产物，在批准发布窗口执行。

```bash
npm publish "$approved_tgz" --registry "$approved_registry" \
  --userconfig "$publisher_npmrc" --globalconfig "$empty_npmrc" \
  --tag candidate --ignore-scripts
npm pack "$expected_package@$version" --registry "$approved_registry" \
  --userconfig "$reader_npmrc" --globalconfig "$empty_npmrc" \
  --cache "$verification_cache" --pack-destination "$verification_dir" \
  --prefer-online --ignore-scripts --json
npm dist-tag add "@zymail-release/index@$version" "$approved_tag" \
  --registry "$approved_registry" --userconfig "$publisher_npmrc" \
  --globalconfig "$empty_npmrc"
```

## 3. 受管配置与首装

### 3.1 配置契约

发行构建读取开发和企业的 `.env`。企业占位时选 MegaCube `dev`，企业实值通过校验时选企业渠道，部分配置阻断打包。所选渠道随单文件启动器、标准 npm 包和离线载荷交付。受保护的 `updates.json` 具有优先级，由运行账号只读。 [构建输入](../../DEVELOPMENT.md#9-内部发版与-github-actions) · [管理员配置与调用命令](../../INSTALL.md#独立在线引导与设备策略)

发行渠道提供匿名只读。上传和标签写入使用发布方身份。管理员以设备策略接入受限源时，可显式引用 `zy-mail-update` 服务下的系统密钥环条目。 [平台凭据接口](../../../src/platform/credentials/index.js) · [服务环境](../../../src/install/service.js)

客户端直接读取 npm 私服的包元数据，解析指定标签的版本与 `dist.tarball`。对下载及每次重定向在发请求前核验批准的 HTTPS 主机和路径，按配置的 CA 验证 TLS，并对照签名或摘要核验制品。生产依赖安装使用匿名 HTTPS `dependency_registry_url`、独立工作目录和缓存、空白 `--userconfig` 和 `--globalconfig`，并关闭生命周期脚本、audit 和 fund。未配置依赖镜像时使用经验证的离线依赖载荷。Chromium 使用 `chromium_mirror_url`、已就绪的兼容浏览器或通过发行校验的离线包。 [npm 包元数据](https://github.com/npm/registry/blob/main/docs/responses/package-metadata.md) · [受管依赖与浏览器环境](../../../src/update/npm-context.js)

### 3.2 启动与旧版接入

签名构建从固定提交生成四件 npm 制品。两平台单文件启动器独立构建并按渠道归档，内嵌选定渠道和官方 Node.js 归档摘要。常规发版回读签名 npm 制品和归档的脚本原件，用同一原件试装候选，验收通过后切换 `dev`。分发新用户时仅交付其操作系统的脚本。 [独立引导构建](../../../scripts/build-online-bootstrap.js) · [MegaCube 发布 Skill](../../../.agents/skills/zymail-megacube-release/SKILL.md)

```bash
node scripts/build-online-bootstrap.js --output "$staging_dir/bootstrap-online.mjs" --launchers "$staging_dir/launchers"
```

新用户运行 `Zy-Mail-install.sh` 或 `Zy-Mail-install.ps1`，从启动器内置源匿名首装。启动器核验并准备 Node.js、npm 和 SQLite，辨识活动安装和保留的作业。企业制品随包提供产品配置和收件人策略。设备策略覆盖内置配置，已下发策略的窗口内旧版直接升级，已识别的更早版本执行备份、安装与迁移交接。 [平台调用示例](../../INSTALL.md#受管在线安装)

引导与 CLI 更新共享取包、验签、目录复原和回执验收。macOS/Linux 使用复原目录中的 `install.sh --agent --json --no-open --package <标准包绝对路径>`，Windows 使用 `setup.ps1 -Agent -Json -NoOpen -Package <标准包绝对路径>`。安装回执需要用户完成业务登录或管理员交接时，保留当次签名索引、目标制品和原作业，完成交接后重跑原入口。 [平台入口](../../../install.sh) · [Windows 路径预检](../../../scripts/setup.ps1)

### 3.3 超出升级窗口的旧版接入

一键安装入口识别出可确认且低于签名升级窗口的旧版时，依次备份旧数据、安装新版本、交接 Agent 迁移。来源无法识别、同版制品冲突和降级由现有检查阻止。工作台和日常在线升级继续报告 `UPDATE_BRIDGE_REQUIRED`，可按窗口使用桥接版本。

1. **备份旧数据。** 安装事务停止旧服务、锁定写入，使用 `captureBackup()` 生成包含已提交 WAL 写入的 SQLite 快照和附件清单，校验完整性和 SHA-256。备份验收失败时恢复旧服务。 [数据库备份](../../../src/migration-v2/backup.js) · [安装事务与恢复](../../specs/release-upgrade-window.md#5-安装事务与恢复)
2. **安装新版本。** 使用已验签的目标制品和独立的目标库，按目标版本的全新安装流程初始化，保全旧库及回滚所需状态。允许目标库业务写入前，失败时可恢复旧版服务和运行指针。允许写入后，按安装事务记录恢复并保全两套数据。安装验收核对活动 CLI、服务和工作台，续跑沿用同一目标与已验收备份。安装就绪后显示「新版本已安装，旧数据待迁移」。
3. **交接 Agent。** 回执附上已校验的备份路径及一条可复制的提示词。Agent 仅在本机处理备份，先核对来源结构并为目标库生成回滚快照，在隔离副本上试迁与对账。确认映射和数据完整性后，在维护锁保护下用已验证的迁移工具合入目标库，保留新版本安装以来的数据，记录迁移结果。遇到无法识别的旧结构时保全备份并报告缺少的迁移依据。

> 请将 Zy-Mail {源版本} 的只读备份「{备份绝对路径}」迁移到本机 {目标版本}，先核验备份并备份新库，在隔离副本试迁和对账，校验通过后合入新库并报告结果。

## 4. 自检、提醒与确认

### 4.1 入口

| 入口 | 契约 |
| --- | --- |
| `zy-mail update status --agent-json` | 读取缓存和当前安装身份，`READ_LOCAL` |
| `zy-mail update check --agent-json` | 查询已绑定源的索引，更新本机检查缓存，`READ_LOCAL`、`READ_REMOTE`、`WRITE_LOCAL` |
| `zy-mail update apply --candidate <id>` | 交互终端显示当前版本、签名目标和暂时停服的影响，确认后应用。非交互回执提示交接到终端 |
| `GET /api/update/status` | 读取共享缓存，经 loopback Host、同源和 LocalSession 校验，返回 `Cache-Control: no-store`。结果只含脱敏状态和提示 |

自动自检在常驻工作台成功监听后异步启动，每个安装实例每 24 小时最多发起一次。服务重启沿用共享缓存的上次尝试时间，手动检查与服务定时检查用进程间锁合并并发请求。读写缓存采用原子替换，按活动安装身份和渠道校验有效性，分别保存 `last_attempt_at` 与 `last_success_at`。迁移试启动、活动身份不一致或升级门禁关闭写入时暂停检查。关闭服务时取消定时器和网络请求。检查独立于邮件同步调度。

检查状态使用 `not_configured`、`up_to_date`、`available`、`bridge_required`、`check_failed`。认证或网络失败时显示上次成功时间与需维护的条件，历史候选只作历史展示。手动刷新或下次成功检查恢复可操作状态。工作台「系统状态」入口显示新版提醒，可稍后处理，同一候选合并提醒。详情显示当前/目标版本、更新摘要和精确 CLI 命令，前端沿用现有 LocalSession 续期。 [工作台与状态面板](../../../webui/src/App.tsx) · [现有 LocalSession 接入](../../../webui/src/main.tsx)

### 4.2 应用和恢复

1. 候选 ID 绑定已签索引摘要、渠道、活动版本与构建身份、目标版本、应用及对应平台包摘要。命令先核对候选及方向，再显示交互确认。
2. 确认后持独立更新事务锁并记录目标，从固定版本取回制品。以有界、安全的归档解析器暂存，验证签名、摘要、文件清单、权限和本机路径。目录穿越、链接、重复路径、Windows 路径碰撞、未声明条目及体积越界均视为准备失败。
3. 锁内重新核对安装状态，完整安装器独占既有 `install.lock`。外层协调器使用不同的事务锁。安装器在取得锁后核对确认所绑定的活动身份和已校验目标，再执行窗口预检。获取、验签、平台前置与候选准备均在停服前完成。
4. 升级归现有协调器。记录 `candidate_id`、目标 `build_id`、应用包 SHA-256、实际安装方式、升级 `job_id`、`phase`、`error.code` 和 `completion.overall`。安全续跑沿用受管引导原命令或同一 `zy-mail update apply --candidate <id>`，仍须由既有 journal 核验阶段和制品身份。到达 `write_intent` 后按原作业和既有协调器恢复契约保护活动数据库及运行指针，报告 `recovery_required` 并保全证据。
5. 用目标安装回执、活动 CLI、Skill 和实际 loopback 响应验收。health 从进程启动时的实际运行目录取得版本及 `build_id`，验收探针核对工作台响应引用的资源摘要。最终要求安装状态和 `completion.overall` 都为 `ready`，实际服务身份与候选一致。 [安装锁与流程](../../../scripts/install.js) · [升级恢复协调器](../../../src/install/upgrade-coordinator.js) · [服务 health](../../../src/webui/routes/health.js) · [安装验收探针](../../../src/update/verify-install.js)

## 5. 实施任务和门禁

各任务先用隔离 HOME、ZYMAIL_HOME、npm 缓存、独立运行时与合成库构造失败用例，再实现明确契约。代码、发布和运行状态各自提供验收证据。

| 任务 | 代码或运维落点 | 最小验收 |
| --- | --- | --- |
| 0. 开发私服 | 内部部署手册（不在公开仓库） | ARM64 导入与 loopback 监听、HTTPS、发布与读权限、同版不可覆盖、精确取包同摘要、备份恢复 |
| 1. 在线制品构建与门禁 | `scripts/build-release.js` 平台树交接，新增 `scripts/build-online-release.js`、`scripts/verify-online-release.js`、`src/release/online-index.js` 和索引 schema | 在仓库外的 staging 生成和验签，Ubuntu/macOS 和 Windows 装配后内层清单逐项一致。拒绝签名错、私有材料串台、包字节错、跨平台或路径错。保留发布根门禁 |
| 2. 取包、预检与受管引导 | 新增 `src/update/config.js`、`src/update/registry.js`、`src/update/bundle.js`、`scripts/bootstrap-online.js`。现有 `scripts/install.js`、`src/install/engine.js`、`src/install/runtime.js` 贯通 npm 专用参数 | 精确版本抓取、受管证书与凭据、缺包与越界重定向。无 Node/npm 测试机可从批准入口接入，旧版在原数据上升级，双平台发行目录恢复正确。覆盖有无离线载荷 |
| 一键启动器 | `Zy-Mail-install.sh`、`Zy-Mail-install.ps1` 与 `scripts/build-online-bootstrap.js` | 从同一构建导出两平台独立入口，校验所选 Node/npm 归档与内嵌引导。从目标用户网络匿名取包。隔离环境验证可重复执行、设备策略覆盖与坏摘要拒绝。 |
| 超窗旧版接入 | [备份后安装与迁移交接](#33-超出升级窗口的旧版接入待实施) | 用超窗旧版和含未 checkpoint 写入的合成 WAL 库验收。校验备份包含最后一次已提交写入、安装使用独立新库、回执提示词引用正确路径。覆盖备份失败、安装中断续跑与来源冲突。 |
| 3. 自检与提醒 | 新增 `src/update/check.js`、`src/webui/routes/update-status.js` 与 `src/update/scheduler.js`，接入 `src/webui/server.js`、`webui/src/App.tsx`、`webui/src/components/StatusModal.tsx` | 使用伪 registry 与可注入时钟，验证启动异步、24 小时限制、重启共享缓存、检查并发只打一轮、认证失效和桥接状态。匿名跨源读失败，正常 LocalSession 可读。工作台同版只一条提示 |
| 4. CLI 与恢复状态 | `bin/zy-mail.js`、`src/cli/command-catalog.js`、`src/cli/command-schemas.js`，新增 `src/update/apply.js`。现有 health 返回实际运行身份。同步 `skill/references/command-reference.md` | 未确认下载计数为 0，失败与取消时数据库、活动服务和指针一致。覆盖待更新期间 tag 变化、不同进程竞争、同版异包、旧进程 HTTP 200、前后 `write_intent` 故障注入。回执须跨进程匹配同一作业 |
| 5. 发布试点与用户文档 | `docs/INSTALL.md`、`docs/UPGRADE.md` 和发布 SOP，增加实际包在线验收入口 | 分别核对 MegaCube 和企业源的注册、受管领取、相同字节、首次安装、旧版接入、现网服务切换和恢复。升级说明与 `write_intent` 规则对齐。正式小批试点完成后推进 `stable` |

各任务按以下接口对接，网络和时间参数可在隔离测试中注入。

| 提供方 | 接口与输出 |
| --- | --- |
| 制品 | `verifyReleaseIndex({ json, signature, trustedKeys, channel })` 返回已核验的版本和制品身份 |
| 引导 | `prepareRelease({ candidate, config, stagingDir, signal })` 返回 `releaseRoot`、`packagePath` 和验证过的制品身份。准备失败时不生成可交给安装器的结果 |
| 自检 | `checkForUpdate({ paths, config, activeIdentity, trigger, signal })` 生成本机检查状态。CLI 和 WebUI 查询共用 `readUpdateStatus({ paths, activeIdentity, channel })` |
| 应用 | `applyUpdate({ candidateId, paths, config, confirm })` 在用户确认后返回结构化作业回执。测试替换 `confirm` 并观察网络请求与安装器调用 |

新建 `test/online-release.test.js`、`test/online-update.test.js`、`test/webui-update-status.test.js`，分别固定制品同字节与路径校验、缓存/确认/下载失败及 LocalSession 契约。完整安装与恢复用例扩充现有 `test/upgrade-install-coordinator.test.js`、`test/upgrade-write-gate.test.js` 和 `test/upgrade-resume.test.js`。CLI 走既有严格输入、兼容性、单一信封和副作用分级用例，前端用现有 StatusModal 测试入口补提醒。

```bash
node --test test/online-release.test.js test/online-update.test.js test/webui-update-status.test.js
node --test test/upgrade-install-coordinator.test.js test/upgrade-write-gate.test.js test/upgrade-resume.test.js
node --test test/cli-compatibility.test.js test/cli-strict-input.test.js test/cli-envelope-single-shape.test.js test/cli-side-effects.test.js
npm run test:webui
npm run check:imports
npm run typecheck
node scripts/generate-command-reference.js --check
npm run validate:skill
node scripts/generate-upgrade-policy.js
npm run verify:upgrade-window
node scripts/validate-schema-boundary.js
node scripts/validate-release-closure.js
npm run ci
```

提交发布输入后，从干净的固定工作树执行发布门禁和实际制品升级矩阵。开发制品使用 `npm run verify -- --skip-internal-config`。获准执行的原生验收使用相同签名制品，观测实际安装回执、原生服务、工作台响应与 Skill。 [升级矩阵入口](../../../scripts/verify-upgrade-matrix.js)

每次受管发布生成并校验独立启动器。PD 首装验收按明确指令执行。本次在 PD Windows 使用两个隔离环境，分别验证无 Node/npm 的空白机首装与超窗旧版保全数据的首装，保留私服回读、安装回执和原生服务探针。

## 6. 上线顺序、验收与回退

1. **开发私服就绪。** 主机管理员确认 HTTPS 入口归属和授权网段。按手册导入镜像和记录权限矩阵。项目仅从开发源发布固定版本测试制品。记录最大 tgz、实际上传请求、下载量、暂存峰值及安装耗时。
2. **开发端到端。** 本地伪 registry 与三原生平台隔离试点覆盖无工具链首装、缺更新命令的旧版接入、应用自检与提醒、包含备份的升级、失败后恢复和真正运行的目标 WebUI。测试数据为合成库和测试策略。
3. **企业正式试点。** 服务方确认现有企业仓库的发布权限、名称预留、分版本不可变、目标内网匿名读取、CA/代理、依赖和 Chromium 交付。在正式源发布候选，用配置为 `pilot` 的脚本向试点发放。企业源具体能力以端到端回执判断。
4. **正式放量。** 试点验收后移动 `stable`。按渠道及阶段汇总脱敏证据，分别核对版本发现、下载成功、安装就绪和恢复事件。活跃设备持有健康服务和正确构建身份才算升级完成。

出险时先将索引标签移到仍获准分发的版本，或撤下更新标签以暂停新作业。已确认但未安装的客户端重新核对候选，进行中的升级沿用本地事务与回执。目标已产生业务写入时按恢复契约保全数据，修复通过更高正式版本发布。私服故障时从校验过的源恢复服务和保留制品。
