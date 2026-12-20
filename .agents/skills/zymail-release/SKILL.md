---
name: zymail-release
description: >-
  Zy-Mail 发布标准化作业程序。用于准备版本和更新说明、构建并通过 GitHub Release 交付原生桌面安装包、核对 latest.json 与 SHA256SUMS，或排查发布问题。
---

# Zy-Mail 发布 SOP（GitHub Release 原生线）

正式发行唯一来源是 GitHub Release，起点 `v2.0.0`。旧写安装脚本、在线启动器与 MegaCube 渠道已退役，不再作为发布或验收入口。发行与安装契约见 [安装契约](../../../docs/INSTALL.md) 与 [升级指南](../../../docs/UPGRADE.md)。

## 交付资产（8 个）

| 资产 | 说明 |
|---|---|
| `Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg` | macOS 签名公证原生安装包 |
| `Zy-Mail-x64-setup.exe` | Windows NSIS `currentUser`，落到 `%LOCALAPPDATA%\Zy-Mail` |
| `Zy-Mail-x64-offline-setup.exe` | 内含 WebView2 的离线安装包 |
| `zymail-<version>.tgz` | CLI 与 Skill 包；Linux 的唯一安装路径 |
| `dsh-coremail-<version>.tgz` | DeepSeek Harness 插件包 |
| `SHA256SUMS` | 覆盖上述六个 payload |
| `latest.json` | schema `zymail-release-latest-v1`；更新发现与摘要索引 |

`scripts/desktop-release-assets.mjs` 是资产集与摘要的单一来源。

## 工作流

1. **准备版本**：按 `test/release-version-consistency.test.js` 同步 `package.json` / `package-lock.json` / `packages/dsh-mail/package.json` 与版本载体；写 `CHANGELOG.md` 与 `docs/RELEASE_NOTES.md`（标题版本一致，区间锚定 `last-formal-release.json`）。
2. **验证**：

```bash
npm ci
npm run ci
node scripts/generate-upgrade-policy.js
npm run verify:upgrade-window
node scripts/validate-schema-boundary.js
node scripts/validate-release-closure.js
node scripts/generate-command-reference.js --check
npm run validate:skill
npm run docs:build
npm run desktop:check
```

3. **构建**：本地 `npm run desktop:build`，或进入 GitHub Actions 运行 `.github/workflows/desktop-release.yml`（`v*` tag 或 `workflow_dispatch`）。公开仓库只使用 `sanitized` 模式（合成 profile 与空名单）；企业策略候选只在私有维护仓库生成。
4. **打标**：`git tag vX.Y.Z` 并推送，触发 `desktop-release.yml`。新线拒绝 1.x tag；`desktop-release.yml` 由 tag 与 `workflow_dispatch` 触发。
5. **回读**：确认 Release 上 8 个资产齐全；`SHA256SUMS` 覆盖六个 payload、不含自身与 `latest.json`；`latest.json` 与 `SHA256SUMS` 摘要一致。`.github/workflows/release-latest.yml` 只调用 `scripts/reconcile-github-release-latest.mjs` 维护 latest。
6. **交付**：给用户 GitHub Release 链接与平台对照表（见 references/announcement-template.md）。macOS 拖入「应用程序」；Windows 首期未签名时按 SmartScreen「更多信息 → 仍要运行」放行；Linux 下载 `zymail-<version>.tgz`。
7. **登记**：正式分发完成后再把版本写入 `last-formal-release.json`；本地构建不算分发。

## 验收口径

- 新安装走首次启动向导：填写 Webmail URL 与邮箱 → `policies/product-profile.json` → 原生 WKWebView 登录与 2FA。
- 终端验收：`zy-mail doctor --online --json` 退出码 0 且 `overall=ready`；`zy-mail mail preflight --agent-json` 查看 `data.webui.deep_links`。
- 更新发现：`zy-mail update check` 或「软件更新」面板读取 `latest.json` 并用同版 `SHA256SUMS` 交叉校验；只读发现，不自动下载或安装。
- 升级窗口以 `src/db/migrations/supported-upgrade-sources.json` 与 `UPGRADE.md` 为准。

## 常见问题

- Windows 用户遇到 SmartScreen：核对 `SHA256SUMS` 后走「更多信息 → 仍要运行」。
- 缺组织 profile：让用户从 GitHub Releases 重新安装原生安装包并完成首次启动向导。
- 策略 ZIP：`zy-mail policy update <zip>`；不要用旧 `install.sh --replace-policy`。
- 更新只做发现；下载安装请回到 GitHub Releases，不要承诺工作台内自动安装。

参考：[GitHub Release 操作](references/github-release.md) · [交付文案模板](references/announcement-template.md) · [发布检查单](references/release-checklist.md)
