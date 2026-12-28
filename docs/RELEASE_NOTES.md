# 小原 Mail 版本更新说明（V2.2.0 → V2.2.2）

发布日期：2026-12-28

> **原生安装包状态**：本仓库未配置 Apple 签名与公证凭据，本次 macOS DMG 为未签名构建；Windows NSIS 安装包按既有约定未签名。在 Gatekeeper 或 SmartScreen 受管设备上首次运行可能需要显式放行。

小原 Mail 2.2.2 修复了交互式登录与后台静默续期的竞争问题，统一了全应用 UI/UX 布局一致性、弹层层级令牌与模态框焦点陷阱，并继续打磨顶栏、今日工作台、草稿箱、发件箱与同步活动列表。

## 本次优化与改进

- **认证与同步稳定性**：交互式登录时抢占正在进行的静默续期任务，避免登录过程被后台续期干扰；会话过期时自动暂停定时同步，减少无效请求与报错。
- **顶栏与全局样式统一**：移除冗余的顶栏搜索按钮并优化会话 / 邮件分段切换；统一各模块顶栏字体与胶囊样式，顶栏、今日与节奏页面改用设计令牌；修复 macOS 独立桌面模式下顶栏帮助 / 指南按钮点击无响应的问题。
- **今日工作台重构**：升级为两级驾驶舱布局，空状态更简洁，晨报入口胶囊不再被裁切。
- **草稿箱收件人折叠**：收件人 / 抄送 / 密送默认折叠，支持无障碍展开与收起。
- **发件箱筛选**：发件箱视图隐藏未读 / 分诊状态筛选并从发件查询中移除，避免不适用的筛选条件造成干扰。
- **同步活动**：最近同步活动默认展示 10 条，按需展开或收起。
- **统一布局原语**：在全部 10 个 WebUI 视图中引入 `PageHeaderPortal`、`SubToolbar`、`FilterPopover`、`SideDrawer` 与 `UnifiedBannerSlot`（支持 `+N` 排队提示），锁定 52px 原生工具栏高度。
- **弹层层级与焦点陷阱**：将 `z-index` 统一收敛到语义化 `--layer-*` 令牌，修复桌面 Zen 模式顶部 52px 留白；所有自定义 `aria-modal` 对话框与抽屉统一接入焦点陷阱与安全回焦。
- **小屏与安全区适配**：新增短窗口（`max-height: 700px`）紧凑令牌、macOS 非全屏 78px 红绿灯安全区及统一的容器查询断点。
- **升级窗口**：2.2.2 支持从 2.1.0 至 2.2.1 同线升级。

## 安装和升级

- **已安装用户**：在「软件更新」面板或终端 `zy-mail update check` 查看可用更新，按结果前往 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.2.2` 对应平台安装包，覆盖安装后重新打开 App；CLI wrapper、Skills 与 DSH 绑定会随 App 启动自动同步，完整重启 DSH / Agent 后加载新版本。
- **首次安装**：从 [GitHub Releases](https://github.com/hrygo/Zy-Mail/releases) 下载 `v2.2.2` 对应平台的原生安装包——macOS 选 `Zy-Mail-aarch64.dmg`（Apple Silicon）或 `Zy-Mail-x64.dmg`（Intel）；Windows 选 `Zy-Mail-x64-setup.exe`（纯无外网用 `Zy-Mail-x64-offline-setup.exe`）。下载后按同页 `SHA256SUMS` 或 `latest.json` 核对摘要。Linux 使用 `zymail-2.2.2.tgz`。

已有安装不需卸载，也不要删除 `~/.zymail`。该版本是 v2.x 同线升级，可以一步完成；详见 [升级指南](UPGRADE.md)。
