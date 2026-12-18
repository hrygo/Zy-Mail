---
name: zymail-windows-testing
description: 在原生 Windows 或 Parallels 虚拟机中执行 Zy-Mail 隔离回归、安装包冒烟、升级矩阵和公网受管冷缓存升级验收。
---

# Zy-Mail Windows 回归测试

按用户要求选择范围：日常改动先跑受影响的测试；安装器、服务或升级变更需增加相应真实包冒烟；完整发行仍遵循同仓库的 `zymail-release`，不能用本技能的抽样替代完整来源矩阵或其他平台门禁。查阅 `docs/DEVELOPMENT.md`、当前测试脚本及相关 issue，版本与平台能力以本次实测为准。

## 准备与隔离

1. 固定待测对象：日常测试记录源码 revision 与未提交状态；发行验收使用同一构建的 Windows ZIP、npm `.tgz`、`release-manifest.json`、`SHA256SUMS` 及匹配的源码/历史 Git 对象。核对每个实际使用制品的 SHA-256、版本、`build_id` 和 `source_revision`；不要用工作树内容冒充发行包。
2. 在 Windows 当前登录的普通用户下运行，记录 Windows 版本、架构、Node/npm、Git 和 PowerShell 版本。核对目标项目当前的 Node 要求；首次安装依赖需要可用的 npm registry 和 Chromium 来源，优先使用基线快照 `Windows11-zymail-release-baseline` 中预置的可信缓存（`C:\ZyMailTestCache\node-v24.22.3-win-arm64` 与 `%LOCALAPPDATA%\ms-playwright`）。不要修改全局 Git、执行策略或用户配置来配合测试。
3. 在仓库外创建独立测试目录，使用合成数据；隔离 `HOME`、`USERPROFILE`、`ZYMAIL_HOME`、`APPDATA`、`LOCALAPPDATA` 和 npm 缓存，明确传递给子进程。不得读取或操作真实邮箱、用户数据库或真实凭据；真实登录和投递须另有明确授权。
   Windows 的 `TEMP` / `TMP` 使用用户临时目录下名称较短的独立目录；历史迁移备份文件名较长，过深的测试路径可能触发路径长度限制并掩盖真实升级结果。
4. 发行冒烟脚本会临时修改当前用户 PATH，并使用当前用户 SID 对应的计划任务与脚本配置的端口。执行前检查任务、监听端口及并行测试；有既存任务、端口占用或其他会话同时改 PATH 时停止，换独立账户/环境或先解决冲突，不能覆盖或删除用户任务。

Parallels 场景按需读取 [references/parallels.md](references/parallels.md)。

## 日常快速回归

在具有项目依赖的 Windows 源码副本中，默认运行 Windows 安装路径和服务定义测试。脚本调用项目的 `runTasks(..., { isolated: true })`，逐文件隔离并保留原始日志；也可传入明确的 `test/*.test.js` 文件以覆盖本次改动。先确认所选测试不会触及真实数据、网络或用户服务。

```powershell
node .agents/skills/zymail-windows-testing/scripts/run-focused.mjs
node .agents/skills/zymail-windows-testing/scripts/run-focused.mjs test/install-windows.test.js test/install-service.test.js
```

检查退出码、逐文件结果及输出目录的 `results.json` 和 `output.log`。测试发生在 Windows 才能记为 Windows 证据；这些受控测试不证明真实安装、计划任务或密钥环。更多选择参见 `docs/DEVELOPMENT.md`，不要为快速回归调用会重建共享发行目录的测试。

## 真实发行包与升级冒烟

使用隔离 Windows 环境运行匹配版本的发行脚本。先将 `$SourceRoot`、`$RunRoot`、`$BundlePath`、`$ChecksumPath` 设为本次源码、独立测试目录、Windows ZIP 和 `SHA256SUMS` 的绝对路径，然后在独立 PowerShell 进程中执行：

```powershell
$env:RUNNER_TEMP = $RunRoot
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $SourceRoot 'scripts/verify-windows-release.ps1') -BundlePath $BundlePath -ChecksumPath $ChecksumPath
$LASTEXITCODE
```

该脚本测试真实安装、重复安装、Credential Manager 合成凭据与 Task Scheduler；记录退出码、完整输出、安装回执，以及服务 registered/enabled/active/healthy 状态。`needs_user_action` 不等于整体 `ready`；不登录真实邮箱时明确说明未验收范围。

从匹配源码运行实际包的小型升级矩阵（`--output` 位于仓库外，四个输入路径由本次制品确定）：

```powershell
node scripts/verify-upgrade-matrix.js --artifact $ArtifactPath --manifest $ManifestPath --mode native-smoke --output $MatrixOutput --user-bundle $BundlePath
```

核对 `native-smoke.json` 的目标版本、包哈希、`build_id`、`source_revision`，并逐条确认四项通过。首条取窗口内最早的 V1 来源，全 V2 窗口取最早的 V2 来源。其余三项覆盖最新 V2 来源、同身份重装及切换后服务失败。服务使用受控适配器，须与真实 Task Scheduler 和 Credential Manager 的结果分开报告。缺历史 Git 对象或来源夹具即记失败，不降低分母。

完成后检查测试计划任务、测试进程、监听端口及用户 PATH 是否恢复。只处理能通过 PID、启动命令和测试目录确认归属的残留；未知进程、任务或用户数据不碰。清理当次新建的 Windows 临时测试目录与传输缓存，不在来宾 `%TEMP%` 堆积历史验证目录；若通过 Parallels Desktop 虚拟机执行验收且无其他并行任务正在使用该虚拟机，验收与清理完成后执行 `prlctl stop "<VM>"` 关闭虚拟机。保留原始日志，按风险记录系统/架构、工具链、制品身份、命令、退出码、各项结果、清理与关机状态及未验证项。

## 公网受管升级验收

1. 用实际发行包启动指定的旧版本，在隔离普通用户下核对版本、构建、计划任务、工作台和合成数据。验收受管场景时下发受保护的更新源、CA、验签公钥和匿名 HTTPS `dependency_registry_url`。当前发行以匿名请求核对签名索引、制品和依赖镜像。复测历史受限源时，使用隔离环境中预置的专用身份。 [受管在线安装](../../../docs/INSTALL.md#受管在线安装)
2. 让真实工作台自检发现目标版本，核对提醒中的版本、摘要和候选命令。需要缩短检查周期时，仅调整隔离测试缓存，并记录这个条件。用原生终端确认 `zy-mail update apply --candidate <candidate_id>`。自动化终端按候选及版本匹配提示，容许 ConPTY 渲染插入空行。
3. 确认安装器为本次升级新建空 npm 缓存，记录实际依赖源和服务端预热情况。以升级回执的 `install_method=npm` 确认安装方式，核对运行时锁文件中的依赖 URL 位于受管镜像。需要验证 npm 耗时或超时时，按隔离路径和 npm 命令匹配子进程，在其运行时取得 Windows 进程句柄，单独记录退出码和耗时。整次终端升级耗时另行记录。 [实测证据示例](../../../docs/reports/2026-11-19-megacube-windows-update.md#megacube-常驻公网镜像复验)
4. `install_method=offline` 记为兜底通过，npm 验收仍待完成。保留原回执，再用相同归档、受管配置和空缓存隔离诊断 npm 退出码、超时、TLS 或连接错误。修复后从原始旧版本另建隔离环境，复跑完整升级以取得实际 npm 回执。
5. 用 `ready` 回执、实际工作台健康与版本、计划任务、备份及合成数据摘要闭环，复查目标版本为 `up_to_date`。保留脱敏证据，恢复本次临时下发的配置和凭据，核对测试任务、端口、用户 PATH 和既有 `.npmrc`，彻底移除本次新建的隔离测试目录，并在 Parallels 虚拟机验收结束后执行 `prlctl stop "<VM>"` 关闭虚拟机。 [存量升级入口](../../../docs/UPGRADE.md)

## 失败归因

先查阅本仓库 Issues 中与 Windows 原生升级验收相关的条目和现有脚本。历史问题涉及 PowerShell 输出捕获、历史夹具的符号链接、Windows 文件 URL、Git 换行转换和服务移除后进程残留，具体状态以本次实测为准。保留原始失败，再区分环境、测试夹具和产品问题。原版门禁的结果以未修改发行包和有效断言的执行为准。如经授权使用隔离诊断副本，另报改动与范围，并在正式修复后重跑原版门禁。
