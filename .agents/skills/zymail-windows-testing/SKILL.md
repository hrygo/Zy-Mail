---
name: zymail-windows-testing
description: 在原生 Windows 或 Parallels 虚拟机中执行 Zy-Mail 隔离回归与原生安装包冒烟验收。
---

# Zy-Mail Windows 回归测试

Windows 的正式安装来源是 GitHub Release 的原生安装包：`Zy-Mail-x64-setup.exe`（NSIS `currentUser`，落到 `%LOCALAPPDATA%\Zy-Mail`）与纯离线环境的 `Zy-Mail-x64-offline-setup.exe`（内含 WebView2）。首期未签名，按 SmartScreen「更多信息 → 仍要运行」放行。旧 `setup.ps1`、在线启动器、计划任务 WebUI 服务和升级矩阵脚本已退役。

## 准备与隔离

1. 固定待测对象：记录源码 revision、Windows 版本与架构、安装包 SHA-256 与版本。不要用工作树内容冒充发行包。
2. 在普通用户下运行；使用隔离的 `HOME`、`USERPROFILE`、`ZYMAIL_HOME`、`APPDATA`、`LOCALAPPDATA` 与 npm 缓存。不得读取或操作真实邮箱、用户数据库或凭据。
3. 测试目录放仓库外，使用短路径与合成数据。

## 日常快速回归

```powershell
node .agents/skills/zymail-windows-testing/scripts/run-focused.mjs
node .agents/skills/zymail-windows-testing/scripts/run-focused.mjs test/install-windows.test.js
```

检查退出码、逐文件结果和 `results.json`。测试发生在 Windows 才能记为 Windows 证据。

## 原生安装包冒烟

1. 下载 8 个资产，核对 `SHA256SUMS`（`Get-FileHash -Algorithm SHA256`）。
2. 运行 `Zy-Mail-x64-setup.exe`，确认首期未签名 → SmartScreen「更多信息 → 仍要运行」。
3. 首次启动欢迎表单填写 Webmail URL 与邮箱 → `policies/product-profile.json` → 原生 WebView2 窗口登录与二次验证。
4. App 菜单「安装 zy-mail 命令行工具…」→ 新开终端 `zy-mail doctor --online --json`；核对 `overall=ready`。
5. `zy-mail update check` 只读发现 latest；不应自动下载或安装。

验收后关闭 App、清理本次新建的隔离目录与临时文件；如用 Parallels 虚拟机且无其他并行任务，完成后执行 `prlctl stop "<VM>"`。

失败归因先看仓库 Issues 与本次原始日志；保留未修改发行包的标准结果。
