---
name: zymail-megacube-release
description: 暂存和验签 Zy-Mail 的 MegaCube 在线制品，晋级 dev 并交给用户自验，核对 DSH 市场包龄和三端证据后切换 latest，按需续发、回退或验收旧版迁移。
---

# MegaCube 开发与正式发布

发布和验收使用 MegaCube 的 `development` 通道。执行范围以本次获准的版本和操作为准，以公网直连 HTTPS 核对 `@zymail-release/index` 的 `dev`。入口地址由受保护环境中的 `ZYMAIL_MEGACUBE_REGISTRY_URL` 提供，不写入源码。

公网个人正式发行使用 `development/latest`。按统一发布作业开放入口；三端原生验收回执属可选环节，由发布负责人按当次发布决定是否执行，跳过时不得宣称已验证。个人正式启动器使用显式 `latest` 配置和不可变修订。旧版固定 URL 沿用已发布修订。 `dsh-coremail` ACL 与用户侧五包可达性以目标网络回读为准。 [统一发布作业](../../../docs/DEVELOPMENT.md#公网与企业发布作业)

## 发布准备

构建前从目标网络运行五包匿名预检。只需候选版本和 MegaCube CA 的绝对路径。

```bash
node .agents/skills/zymail-megacube-release/scripts/publish.mjs \
  --preflight-registry --version "$candidate_version" --ca-file "$megacube_ca"
```

返回 `status=preflight_passed` 时，逐包记录 `readable` 或 `absent`（HTTP 404）。若返回 `MEGACUBE_ANONYMOUS_READ_REQUIRED`，按回执中的包名核对目标入口读权限。上传后的精确版本回读仍核对制品字节与签名。

1. 从隔离的开发工作树构建，使用仓库外受保护环境文件 `$ZYMAIL_RELEASE_ENV_FILE`（由 Actions Secrets 或发布机注入，绝不提交），企业 `.env` 保留占位。执行 `npm run verify -- --skip-internal-config` 验收合成制品，再从同一提交构建签名制品。固定标准包、Unix 安装包、Windows 安装包、签名索引与标准市场包，记录构建提交、包哈希和长度，将五个 tgz 放在仓库外的同一目录。开发签名使用 `.agents/skills/zymail-megacube-release/scripts/env-signer.mjs`（默认从仓库外 `~/.config/zymail/megacube-release.env` 读取 `ZYMAIL_MEGACUBE_SIGNING_SEED_B64`，无需调用 macOS Keychain），使用与包内配置一致的公钥及 CA 回读验收。 [Zy-Mail 发布流程](../zymail-release/SKILL.md) · [在线制品构建规约](../../../docs/plans/2026-11-19-online-install-update/README.md#构建与离线验签)
   在线构建默认将当前版本的 `docs/RELEASE_NOTES.md` 转成签名索引中的纯文本说明。审阅这份说明在面向用户的工作台里可直接阅读，并在回读索引中核对同一份说明。
2. 使用 `--read-dev` 从目标网络预检匿名读取。若返回 `MEGACUBE_ANONYMOUS_READ_REQUIRED`，由分发方确认并安排目标入口的读 ACL。`terminal-release.sh` 在 `stage` 与 `promote` 时默认从仓库外 `~/.config/zymail/megacube-release.env`（`0600`）自动读取 `ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD` 并注入发布进程；凭据仅在作业进程内传递，禁止写入命令参数、日志、仓库或启动器。 [在线安装交付](../../../docs/plans/2026-11-19-online-install-update/README.md)
3. 在同一发布环境串行执行 `dev` 写入。执行环境提供 Node.js ≥ 22.16、npm 和 tar，将实际读回的当前版本传给 `--expected-dev`。仅在确认标签尚不存在时使用 `absent`。
4. 暂存前至少执行一次最小单文件环境首跑。参数预检必须在完整安装引擎、知识 Schema 和迁移模块缺席时也能返回确定的结构化结果；首跑失败后修复运行时代码时，重新执行门禁并从最终提交重建签名候选。

## 从构建到用户交付

签名构建默认输出五件 npm 制品（签名四包与标准市场包 `dsh-coremail`），内置公网应用更新标签为 `latest`。自验启动器显式绑定 `dev`，设备在签名候选切换时保留该选择。`artifact_dir` **必须是仓库外且尚未创建的目录路径**（由脚本内部新建，预先创建会导致 `EEXIST`）。保存构建回执和五件制品的原字节。明确需要同时生成两份启动器时，为签名构建加 `--with-launchers`。

```bash
node scripts/build-online-release.js --output "$artifact_dir" --channel development \
  --key-id "$release_key_id" --signer "$release_signer" --public-key "$release_public_key" \
  --env-file "$ZYMAIL_RELEASE_ENV_FILE" --internal-config "$release_internal_config"
```

构建新启动器修订（涉及 `src/skill/`、`skill/`、`src/update/`、`scripts/online-launcher-inputs.js` 或渠道配置变化时必须重建；`dev` 与 `latest` 分别构建并部署）后，使用 `deploy-launchers.mjs` 将原件发布至 MegaCube 静态入口并做独立 HTTPS 回读落地：

```bash
node scripts/build-online-bootstrap.js \
  --output "$launcher_build_dir/bootstrap-online.mjs" \
  --launchers "$launcher_originals" --env-file "$ZYMAIL_RELEASE_ENV_FILE" --channel development \
  > "$release_root/launcher-build-receipt.json"

node .agents/skills/zymail-megacube-release/scripts/deploy-launchers.mjs \
  --build-receipt "$release_root/launcher-build-receipt.json" \
  --launcher-directory "$launcher_originals" \
  --readback-directory "$managed_readback_dir" \
  --ca-file "$megacube_ca"
```

首次分发或更换脚本时，在无 `updates.json` 的隔离环境验收脚本内置入口。空白安装核对 Node.js 固定归档的下载进度与摘要。复用路径核对 Node.js、npm、SQLite 和随包 Playwright 绑定的 Chromium 的实际探针及终端提示。使用 Dev 工具链镜像时，在受保护的发布环境文件中配置同源 HTTPS `NODE_MIRROR_URL`，确认目标用户网络可匿名下载官方原始归档。 [镜像目录与配置](../../../docs/DEVELOPMENT.md#9-内部发版与-github-actions)

开发构建从 `--internal-config`（缺省为 Git 排除的 `config/internal-release.yaml`）读取获准的组织 profile。签名平台包的离线载荷携带 profile 和 `protected_recipients: []` 的默认策略。`--skip-internal-config` 生成的 CI 制品使用合成 profile，供验证使用。

每个平台的安装命令从已验收的不可变入口下载单文件脚本并核对 SHA-256，再按设备执行策略启动。脚本自动准备 Node/npm，匿名取包并验签，安装器应用随包的组织配置与收件人策略。通过环境文件固定脚本的渠道。 [单文件安装契约](../../../docs/INSTALL.md#独立在线引导与设备策略)

按渠道在 `dist/` 外保留两平台脚本原件、分发服务导出或从目标设备取得的独立回读件、构建与发布回执。两份脚本保留原文件名和原字节，Windows 文本编码和换行也参与校验。`launchers.revision` 是由两文件名称、字节长度和各自 SHA-256 计算的独立 SHA-256 标识。记录分发批次并用该修订关联候选回执。`dist/launchers/` 供维护者领取已验收的交付件。 [交付目录](../zymail-release/SKILL.md#步骤-3-构建单文件安装入口)

- 常规受管发布以 `--launcher-directory "$launcher_originals"` 和 `--launcher-readback-directory "$managed_readback_dir"` 复用归档的原件与独立回读件。
- 正式安装说明指向 `/zymail-install/development/<launcher_revision>/`。新修订按修订号发布到不可变目录。使用 `build-online-bootstrap.js` 回执，从公网回读该修订并核对两个脚本的长度和 SHA-256。日常发版复用已验收修订，历史安装地址保留原字节。

服务器端由主机管理员安装发布账户专用的发布服务。客户端提交两个启动器原件，服务校验修订摘要后创建不可变目录。发布客户端随后从目标入口独立回读。

## 执行发布

在 macOS 从仓库根目录运行。Swift 启动器持有本机发布锁。`--read-dev` 匿名返回当前 `dev`，仅需 CA。读到 `dev=null` 时按 `absent` 填写暂存参数。

终端发布助手使用同一个 `release_root`。目录包含 `candidate/`、`launcher-originals/`、`launcher-readback/`、`trust/ca.pem` 和 `trust/signing-public.pem`。助手保存 `staged.json`，验收工具把回执写到 `native-proofs/`。暂存与晋级通过发布作业注入凭据，也可在交互终端隐藏输入。

```bash
terminal=.agents/skills/zymail-megacube-release/scripts/terminal-release.sh
sh "$terminal" --mode status --release-root "$release_root"
```

暂存后，`status` 匿名回读当前 `dev`，核对制品内的升级来源，并列出已通过的 `acceptance.runs` 和 `acceptance.pending` 中缺失或无效的回执。`next_action` 指示下一步。

| 值 | 操作 |
| --- | --- |
| `run_acceptance` | 按缺失的平台和场景执行验收 |
| `fix_upgrade_source` | 按 `upgrade_source.source_version` 修正来源目录和升级策略，再构建签名制品。已上传的候选使用新版本 |
| `promote` | 使用同一目录运行 `--mode promote` |
| `verify` | 当前 `dev` 已是目标版本，使用 `--mode verify` 回读验签 |
| `resolve_dev_change` | 当前 `dev` 与暂存记录不符，核对并行发布 |

### 暂存候选

`stage_receipt` 是仓库外用于保存本次暂存 JSON 回执的绝对路径。

```bash
sh "$terminal" \
  --mode stage --release-root "$release_root" --version "$release_version" --expected-dev "$current_dev"
```

```bash
launcher=.agents/skills/zymail-megacube-release/scripts/macos-release.swift
swift "$launcher" --read-dev --ca-file "$megacube_ca"
swift "$launcher" \
  --directory "$artifact_dir" --version "$release_version" \
  --expected-dev "$current_dev" --key-id "$release_key_id" \
  --public-key "$release_public_key" --ca-file "$megacube_ca" \
  --launcher-directory "$launcher_originals" \
  --launcher-readback-directory "$managed_readback_dir" \
  --stage-only > "$stage_receipt"
```

使用已授权的 MegaCube HTTPS 文件入口时，把 `--launcher-readback-directory` 及其目录参数替换为 `--launcher-https`，按脚本修订选取已部署的地址。审计其他已部署的旧目录时传 `--launcher-version <旧目录版本>`，在暂存、晋级和验签中沿用同一领取位置。Linux 受管 runner 使用同样的参数，入口为 `flock --exclusive --nonblock "$release_lock" node .agents/skills/zymail-megacube-release/scripts/publish.mjs`。锁路径与凭据由 runner 提供。

发布器在上传前核对候选应用包的来源目录与升级策略包含所测旧版本，确保该结构的直接迁移和辅助迁移都有可复现来源证据。缺条目时返回 `MEGACUBE_UPGRADE_SOURCE_MISSING` 和 `source_version`。

发布者以 `candidate` 上传缺失制品，已有版本逐件核对字节。发布器从公网匿名按精确版本回读五件制品，验长度、SHA-256、签名和两平台还原目录，并独立回读两份脚本。晋级前的暂存通过须同时满足退出码 0、`status=staged`、`before` 和 `after` 均为预期原标签值、`index_sha256` 与签名索引正文的 SHA-256 一致、`launchers.revision` 和 `launchers.artifacts` 与归档的脚本原件和回读件一致。标签原本缺失时 `before` 和 `after` 为 `null`。

### 验收候选

原生三端验收是可选环节，由发布负责人在当次发布中决定是否执行。跳过时不得把回执写成 `accepted`：保持 `pending`，或由发布器记为 `skipped` 并附原因。最低证据仍是构建门禁（`npm run verify`）、签名制品匿名回读和启动器修订核对；跳过三端时，建议至少在本机 PD 或 Lima 虚机上完成一次真实首装或升级，并把结果写进当次发布说明。

先对待验平台检查基线。预检只查询实例状态，Windows 另核对快照。使用专用停机基线，Windows 可通过 `--vm` 选择实例。

```bash
harness=.agents/skills/zymail-megacube-release/harness
node "$harness/linux-lima-acceptance.mjs" --preflight --lima-home "$lima_home" --base-instance "$lima_baseline"
node "$harness/windows-pd-acceptance.mjs" --preflight --vm "$pd_baseline" --snapshot "$pd_snapshot"
```

两端运行分发端独立回读的启动脚本。工具从暂存回执读取版本和升级窗口，通过隔离 HTTPS 源提供原样签名制品，由来宾的管理员 `updates.json` 指向该源。Lima 从停机的基线克隆，并禁用宿主机挂载。Parallels 从停机基线的 `Windows11-zymail-release-poweroff-baseline` 快照按 UUID 创建链接克隆，并关闭文件夹和用户目录共享；`windows-pd-acceptance.mjs` 会为 `fresh` 与 `upgrade` 各自启动独立的清洁链接克隆，并在两端均可与 `linux-lima-acceptance.mjs` 并行执行。工具收集证据后停止并移除当次克隆。 [管理员设备策略位置](../../../docs/INSTALL.md#独立在线引导与设备策略)

```bash
stage_receipt="$release_root/staged.json"
acceptance_dir="$release_root/native-proofs"
node "$harness/linux-lima-acceptance.mjs" --lima-home "$lima_home" --base-instance "$lima_baseline" \
  --staged-release "$stage_receipt" --launcher "$managed_readback_dir/Zy-Mail-install.sh" \
  --new-dir "$artifact_dir" --old-dir "$source_artifact_dir" --old-version "$source_version" --output-dir "$acceptance_dir" &
node "$harness/windows-pd-acceptance.mjs" --vm "$pd_baseline" --snapshot "Windows11-zymail-release-poweroff-baseline" --host-ip "$pd_host_ip" \
  --staged-release "$stage_receipt" --launcher "$managed_readback_dir/Zy-Mail-install.ps1" \
  --new-dir "$artifact_dir" --old-dir "$source_artifact_dir" --old-version "$source_version" --output-dir "$acceptance_dir" &
wait
```

上例使用 `dev` 候选与 `dev` 启动器。正式升级验收从暂存时匿名回读的线上 `latest` 开始，取该版本的签名制品。用同一份验签后的正式启动器先安装线上版本，再切换隔离源并升级候选。可用以下参数运行 Linux，Windows 使用对应的 `.ps1`。

```bash
--launcher "$latest_readback/Zy-Mail-install.sh" --launcher-build "$latest_build_receipt" \
--old-dir "$online_source_artifact_dir" --old-version "$latest_before"
```

- **首次运行**。`macos-linux-first-run.json` 和 `windows-first-run.json` 绑定同一候选、脚本摘要及首次原生回执。用户数据和运行时目录执行前为空。执行后必须有合法的组织 profile 和空名单默认策略，回执为 `ready` 或提供 `zy-mail onboard` 的 `CONFIG_REQUIRED`。策略交接导致验收失败。
- **首装续跑**。首次运行到达 `CONFIG_REQUIRED` 后，保留首轮证据。在克隆内配置合成身份，将 profile 的邮箱地址指向 HTTPS fixture，再从原脚本续跑。保留自动生成的收件人策略。两端分别保存 `macos-linux-fresh.json` 和 `windows-fresh.json`。首次运行直接 `ready` 时，复用该证明。
- **存量升级**。`dev` 优先使用暂存前且在窗口内的 `dev` 版本。`latest` 使用正式分发记录中的上一版，重验同一正式版本时取 `previous_version`。运行器在克隆前核对候选包的来源目录与 `--old-version`。来宾先核验旧启动器摘要、旧版就绪回执和实际 WebUI 健康，再切换隔离候选标签。正式直升还使用合成邮件进行迁移验证，升级回执记录旧版证据、新版健康、SQLite 完整性和样本保留结果。来源早于直升窗口时，`--scenario all` 执行首装，归档旧版走独立的 Agent 迁移旅程。

两个平台可以独立执行。首次运行或首装续跑缺失时，对该平台执行 `--scenario fresh`。只缺升级时执行 `--scenario upgrade`。每条轨道复用同一个输出目录和同一候选，已通过的其他回执可以继续用于晋级。安装器失败时，同名 `.stderr` 提供脱敏后的安装器错误码和退出码。运行器验证实际 WebUI 健康与版本后归档就绪回执。

基线提供 Node、npm 和 Playwright Chromium。工具链固定版本变化或缓存探针失败时，按需重建基线。Windows fixture 默认由宿主机分配端口，必要时用 `--host-port` 固定。

常规候选验收使用签名离线依赖载荷并记录 `install_method`。发布时从目标网络匿名回读。首次分发或更换启动器时，按 SOP 从无设备策略的环境验收内置入口。Node 镜像、依赖拓扑或缓存行为发生相关变更时，按需验收公网取包和冷缓存 npm 安装。macOS 本机隔离验收用于 `launchd`、钥匙串等平台专属变更或明确指定的场景。 [正式发布验证](../zymail-release/SKILL.md#步骤-3-构建单文件安装入口)

没有干净物理机时，新机首装就在本地 PD 或 Lima 虚机上做：从停机基线克隆一次性实例，克隆不复用到其它验收，结束后删除；首装与升级不要在同一未回滚的克隆里串行。

#### 验收环境与隔离

- 单文件安装器只在参数预检通过后加载完整安装引擎。测试须覆盖安装引擎依赖的知识 Schema 和迁移模块不在安装器启动闭包内，避免发布包在首装前因缺文件失败。
- Windows 计划任务名由当前用户 SID 决定，同一登录用户下的首装和升级会共享 `ZyMail-WebUI-<SID>`。在同一基线验收多个场景时，每个场景组之间须停机并回滚快照，不能仅更换 `LOCALAPPDATA`、`HOME` 或 `ZYMAIL_HOME` 后串行执行。
- 首次运行和首装续跑可作为同一场景组；存量升级必须从干净快照或独立 QA clone 开始。只缺某一组时使用 `--scenario fresh` 或 `--scenario upgrade`，不要把失败组的清理动作混入已通过组的回执。
- Parallels 的运行态快照不能创建 linked clone。获准直接使用唯一基线时，结束前必须停止 VM、执行 `snapshot-switch` 回到指定快照并核对当前快照，再确认没有残留 QA clone。
- 封装 `prlctl exec` 时，`input` 与 `stdio` 必须透传到子进程，否则 SYSTEM 侧写入脚本会丢失 stdin。较长的 Windows 脚本先由 SYSTEM 以 Base64 写入受限临时文件，再由当前用户通过短 `-File` 参数执行，避免命令行长度和会话切换问题。
- 验收结束核对 Windows VM 已停止且回到基线快照、Lima 基线已停止、QA clone 不存在，并删除本次宿主机临时目录与快照；候选、公网回读和晋级回执按发布审计周期保留。

### 晋级 dev

```bash
sh "$terminal" --mode promote --release-root "$release_root"
```

助手从 `staged.json` 取目标版本和原 `dev`，先检查公网标签和验收回执，再取得写入凭据。直接调用发布器时，复用暂存参数，将 `--stage-only` 替换为 `--acceptance-directory "$acceptance_dir"`。发布器复核五件制品的精确字节、签名、脚本修订、验收回执和原 `dev`，完成标签写入与匿名回读。标签已指向目标时，复核同一组证据后返回 `already_current`。

晋级成功要求退出码 0，`promotion.json` 的 `status` 为 `promoted` 或 `already_current`，`after` 为目标版本，索引和脚本修订与暂存回执一致，且 `acceptance.status=accepted`。助手在 `$release_root/terminal-promotion.*/` 保留晋级回执与独立的公网标签回读 `public-readback.json`，核对其中的 `dev` 为目标版本。stdout 返回晋级回执。

完整验签使用 `sh "$terminal" --mode verify --release-root "$release_root"`。直接使用 `--verify-only` 时提供目标版本、公钥、CA 和本地五件制品。审计带启动器的发行时，加上同一组启动器回读参数，并核对 `launchers.artifacts` 和 `launchers.revision`。维护者审计仍受限的历史发行时，由作业注入 `ZYMAIL_MEGACUBE_READER_PASSWORD`，对 `--read-dev` 或历史回读使用 `--verify-only --historical-four-pack --authenticated-read`。审计通过的回执为 `status=verified`，`after` 为目标版本，`index_sha256` 与签名输入一致。候选兼容性以原生验收回执为准。

### dev 发布后的用户验证与 latest

`--mode promote` 切换开发渠道。收到 `promoted|already_current`、匿名 `dev` 回读和 `--mode verify` 的验签结果后，一次交给用户目标版本、与 `dev` 不可变修订绑定的对应平台安装命令及验收回执。

计划晋级 `latest` 的候选完成暂存和公网验签后，在 `dev` 阶段用同批制品开展正式启动器的三端和隔离 DSH 市场验收。与用户自验及包龄检查并行，按包龄与预计晋级时间安排候选授权。用 `verify --evidence` 将三端回执收录为 `status=verified`。 [正式启动器验收](references/formal-release.md#dev-阶段验收正式启动器)

生成命令时，从验签回执取 `version`、`channel` 和 `tag`（作为 `index_tag`）。从独立公网脚本回执取 `launchers.revision`（作为 `launcher_revision`）和含 `url` 的 `launchers.artifacts`（作为 `launchers`）。确认修订及两个脚本的名称、大小、摘要与本次验签一致，保存为 `$dev_launcher_receipt`。

```sh
node scripts/print-install-command.js --env-file "$ZYMAIL_RELEASE_ENV_FILE" \
  --launcher-receipt "$dev_launcher_receipt"
```

用户在隔离环境运行命令，按首装回执完成配置和登录，需要续跑时重执行同一命令。工作台版本与目标一致、`zy-mail doctor --online --json` 的 `completion.overall=ready`，并通过本版改动的核验步骤。DSH 普通市场跟随 `latest`，候选市场由发行作业单独验证。失败时索取提示或错误码，以同一场景定位。

用户同时回复同一版本的验收通过与晋级 `latest` 时，已有两项授权。仅有验收结论时先确认是否写 `latest`。用已收录且有效的正式回执晋级。切换后回读五个标签，冒烟实际安装命令和默认 DSH 市场。 [正式发布作业](references/formal-release.md#复用回执晋级-latest)

用户报告开发自验失败时保留原 `latest`。需要回退 `dev` 时，由获授权的运维入口核对当前值和先前签名版本后执行。

### 发布终态

- 晋级结果以 `promotion.json` 的 `status=promoted|already_current`、`before`、`after` 和独立公网标签回读为准。`status` 命令在晋级后仍可能提示 `verify`，不能用该提示替代验签回执。
- 五个 `latest` 指针同版以匿名回读为准。MegaCube 渠道交付以 `release-job.json` 的 `delivery_evidence` 和 `status=delivered` 为准。直接切换的独立回执保留尚待补齐的验收。
- 项目正式发行还须取得同版 GitHub Release 的发布和资产回读证据。发布收尾核对脚本修订、实际交付、正式分发基准和清理状态。 [Zy-Mail 发布 SOP](../zymail-release/SKILL.md) · [GitHub Release 与合入](../zymail-release/references/github-release.md)

## 续发与失败定位

- 制品与标签读请求遇到暂态网络错误或超时会重试一次。失败回执记录阶段、失败制品、启动器或验收项，以及可用的 HTTP 状态。晋级结果不明时，使用同一个目录运行 `--mode status`，从 `next_action` 继续。暂存回执尚未生成时，用 `--read-dev` 核对原 `dev` 后重跑暂存。同版字节冲突须准备新版本。
- 发布凭据缺失时报 `MEGACUBE_CREDENTIALS_NOT_PROVISIONED`。检查发布作业是否注入对应变量。Linux 受管 runner 也可使用预置的 `CREDENTIALS_DIRECTORY`。用户侧读请求收到 401 或 403 时，检查分发入口的 ACL。
- 正式 `latest` 以统一作业的失败回执和 `promotion.observed` 核对五包实际值。`RELEASE_TARGET_TAG_READBACK_PENDING` 按同一作业复核。`RELEASE_TAGS_CHANGED` 由发布负责人对账。`MEGACUBE_LATEST_USE_PRIVATE_RELEASE` 表示应改用统一作业，旧 `--set-latest` 仅能核对已生效的版本。
- 启动器交付故障可在获得授权后恢复仍兼容的上一组脚本，已领取故障文件的用户需重新领取。应用升级故障优先验收修复版。必须回退标签时，由获授权的运维入口核对当前 `dev` 和先前签名版本后执行。此发布器拒绝降级。标签回退影响后续发现，已安装的运行时、数据库和未完成事务按各自恢复契约处理。 [安装与恢复](../../../docs/INSTALL.md#独立在线引导与设备策略)

## 公网镜像与 Windows 验收

- 依赖镜像验收沿用现有公网入口。用匿名请求验证普通包及 scoped 包的元数据和 tarball，同一 HTTPS 地址及路径的取包摘要须正确。镜像部署验收包括重启后的缓存和公网取包复查。
- 当前任务明确要求 Parallels Desktop（PD）冷启动首装时，从无 Zy-Mail、无 Node/npm、无 npm 凭据的隔离 Windows 普通用户开始。确认 `dev` 能匿名读回目标版，再从交付端回读脚本并核对摘要，使用内置渠道启动。记录工具链、安装回执、版本、原生服务和工作台。按回执完成获准的交接并从原入口续跑。设备策略覆盖场景使用相应隔离配置。 [Windows 验收隔离](../zymail-windows-testing/SKILL.md#准备与隔离)
- 请求 PD 冷缓存升级时，从指定存量版本开始，确认目标 `dev` 和镜像均可达，核对实际 `install_method=npm` 回执及工作台。设备策略按所测版本与入口配置，用户只需确认升级。 [Windows 公网受管升级](../zymail-windows-testing/SKILL.md#公网受管升级验收)

自动化验收在同一条安装命令加 `--json` 或 `-Json` 获取回执。

## 可读旧版的辅助迁移

目标运行时不能直接转换旧库时沿用受管设备策略和同一启动器。安装器生成的 `migration_handoff` 包含停机快照，但继续保留旧运行时、旧数据库和旧服务。Agent 从就绪回执取得提示词，再用目标版本的 `zy-mail migration` 在隔离副本准备、演练和受控切换。隔离验收按当次任务要求执行，常规发布沿用原有门禁。 [运行步骤与可复制的 Agent 提示词](references/legacy-archive-agent-migration.md)
