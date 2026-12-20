# Zy-Mail 最终用户发布检查单（Release Checklist）

| 序号 | 检查项 | 确认标准 | 状态 |
| :---: | :--- | :--- | :---: |
| 1 | **版本号一致性** | `test/release-version-consistency.test.js` 通过；`docs/RELEASE_NOTES.md` 区间锚定 `last-formal-release.json` 且不含 `TODO` | [ ] |
| 2 | **用户更新说明** | 文档站与发布公告使用同一份 `docs/RELEASE_NOTES.md` | [ ] |
| 3 | **安装步骤** | 文案指向 GitHub Release 对应平台安装包，不出现旧安装脚本 | [ ] |
| 4 | **交付文案** | 写清 macOS 拖入「应用程序」、Windows SmartScreen 放行、Linux 使用 CLI 包 | [ ] |
| 5 | **自动化门禁** | `npm run ci`、`npm run verify:upgrade-window`、`node scripts/validate-release-closure.js`、`npm run docs:build` 全绿 | [ ] |
| 6 | **企业策略** | 公开仓库只使用 `sanitized` 模式（合成 profile 与空名单）；企业材料不进入公开资产 | [ ] |
| 7 | **资产完整性** | Release 恰好 8 个资产；`SHA256SUMS` 覆盖六个 payload；`latest.json` 与摘要一致 | [ ] |
| 8 | **打标** | `git tag vX.Y.Z`（`v2.0.0` 起）触发 `desktop-release.yml`；tag 与 `package.json` 一致 | [ ] |
| 9 | **回读** | `release-latest.yml` / `scripts/reconcile-github-release-latest.mjs` 已维护 latest；回读 8 个资产 | [ ] |
| 10 | **正式分发基准** | 实际用户交付完成后更新 `last-formal-release.json`；本地构建不算分发 | [ ] |
| 11 | **升级窗口证据** | 以 `supported-upgrade-sources.json` 为准，发布证据含完整来源分母 | [ ] |
| 12 | **验收入口** | `zy-mail doctor --online --json` 退出码 0 且 `overall=ready`；App 首次启动向导可用 | [ ] |
