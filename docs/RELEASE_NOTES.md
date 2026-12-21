# Coremail 版本升级说明（V2.0.5 → V2.0.6）

发布日期：2026-12-21

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

Zy-Mail 2.0.6 将桌面 App 确立为产品、CLI、Skills 与 `dsh-mail` 的唯一真源。替换 App 并重新打开即可完成本机升级，启动任务会静默收敛本机接入；邮箱主流程不再依赖手工安装 Skill、CLI wrapper 或 DSH 插件。

## 本次优化与改进

- **替换 App 就是升级**：App 自带 bundle 统一提供产品、CLI、Skill 与 `dsh-mail`。启动时先校验 App、内嵌产品包和插件版本，再自动续期 app-owned `zy-mail` CLI wrapper、同步已识别宿主的 `zy-mail` Skill，并把每个已初始化 DSH profile 的 `dsh-mail` 链接、依赖和 `cordis.patch.yml` 指向当前 App bundle。未知 `zy-mail` 文件仍保留为冲突；用户明确禁用的插件继续保持禁用。
- **旧用户无手工迁移**：旧的 `mcp` Skill、独立 DSH 插件副本、指向 versioned runtime 的依赖和配置会自动收敛到当前 App bundle；旧 DSH Skill 副本安全移入备份区，空升级事务壳自动清理，历史备份 profile 不参与活动安装。
- **可见但不打断邮箱**：CLI、Skills、DSH 的收敛结果显示在 App 状态卡中，支持「重新检查」和导出脱敏诊断。DSH profile 正忙时不会抢锁或强杀宿主，稍后可安全重试；已打开的 DSH / Agent 需完整重启后加载新版本。
- **更完整的 shell 识别**：macOS Finder 启动、zsh、bash、fish 与 Windows 用户 PATH 均按现有环境自动识别并幂等写入受管配置块；CLI wrapper 继续可脱离全局 Node 执行。
- **依赖安全更新**：升级 `fastify`、`parse5` 及其受影响的传递依赖，修复当前生产依赖审计中的高危公告。
- **升级窗口**：2.0.6 支持从 2.0.0、2.0.1、2.0.2、2.0.3、2.0.4、2.0.5 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.6) 下载对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases/tag/v2.0.6) 下载对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.0.6.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
