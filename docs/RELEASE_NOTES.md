# 小原 Mail 版本更新说明（V2.6.0 → V2.7.0）

发布日期：2027-01-02

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.7.0 统一收发件、今日与草稿箱的双栏 40px 顶部工具栏、28px 分段控件与无框列表行，完成知识页面与全站按钮规范收口及桌面接入状态全量中文化、通俗化，并新增云端回复目标已删除时自动无损回退为新邮件草稿修订与强制重新确认能力。

## 本次优化与改进

- **双栏顶部工具栏与无框列表行统一（#205）**：统一收发件、今日与草稿箱的 40px 顶部工具栏与 28px 分段控件，简化详情页头与单行联系人栏，切换为发件人优先的无框列表行并默认隐藏空闲复选框与常规标签；同步补齐搜索栏批量选择防发件箱误选、窄屏与触控端自适应换行、高对比度激活项聚焦轮廓及剪贴板异步状态守卫。
- **知识页面与全站按钮规范收口（#204）**：统一知识库、详情、编辑器、历史与引用来源抽屉及跨视图操作、关闭与筛选按钮至 `.btn` 体系，修正筛选态误用主按钮与死类名问题，精简 650+ 行冗余样式并补齐契约守卫测试。
- **桌面接入与宿主集成状态通俗化（#204）**：抽离共享文案映射模块 `desktopIntegrationCopy.ts`，消除 `unchanged`、`hostActivation: unverified` 等内部状态码与工程术语直出，统一「设置 → AI 与宿主集成」与桌面状态横幅的中文说明与宿主列表展示。
- **回复目标云端已删除自动无损回退为新邮件（#206）**：当线程回复在发信前置校验阶段因云端原邮件已删除触发 `DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE` 且本地缓存命中原邮件、确认尚未向远端发信时，自动生成无损的 `mode: "new"` 新草稿修订（保留收件人、单次签名正文、附件与 `Re:` 主题，清理失效线程头），重置审批句柄并要求重新预览与人工确认（受保护收件人策略强制重验）；同步增强 WebUI 处理记录、CLI `PREVIEW_DRAFT` 引导与 OpenAPI 投影，严格排除瞬时网络/服务故障与已发起投递场景，避免重复发送。
- **升级窗口**：2.7.0 支持从 2.6.0 同线升级（清理超出窗口的 2.5.x 目录条目）。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.7.0` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.7.0` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.7.0.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
