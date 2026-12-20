# Zy-Mail 发布公告模板

```markdown
## Zy-Mail vX.Y.Z

[下载 GitHub Release](https://github.com/hrygo/Zy-Mail/releases/tag/vX.Y.Z)

### 安装
- macOS（Apple Silicon）：下载 `Zy-Mail-aarch64.dmg`，拖入「应用程序」后双击启动。
- macOS（Intel）：下载 `Zy-Mail-x64.dmg`。
- Windows：下载 `Zy-Mail-x64-setup.exe`；纯离线环境用 `Zy-Mail-x64-offline-setup.exe`。
- Linux：下载 `zymail-<version>.tgz`，解压后运行 `zy-mail install --payload-only`。

首次启动按向导填写 Webmail URL 与邮箱，在原生窗口完成登录与二次验证。

### 升级
在 App 内查看更新提示，或运行 `zy-mail update check`（只读发现）。下载安装请在 GitHub Release 获取对应平台安装包。

### 校验
下载完整资产集合后核对 `SHA256SUMS`；`latest.json` 记录同一组摘要。
```
