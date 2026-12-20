# GitHub Release 操作

正式 Release 由 `desktop-release.yml` 生成。该工作流由 `v*` tag 推送或 `workflow_dispatch` 触发，上传 8 个资产。

## 触发与查看

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
gh run list --workflow desktop-release.yml
```

## 回读资产清单

```bash
gh release view vX.Y.Z --json assets --jq '.assets[].name'
```

应恰好看到：`Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg`、`Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe`、`zymail-<version>.tgz`、`dsh-coremail-<version>.tgz`、`SHA256SUMS`、`latest.json`。

## 摘要与 latest

- `SHA256SUMS` 覆盖上面六个 payload，不含自身与 `latest.json`。
- `latest.json` 使用 schema `zymail-release-latest-v1`，记录六个 payload 的摘要与 `checksum_manifest`。
- `.github/workflows/release-latest.yml` 由 `scripts/reconcile-github-release-latest.mjs` 维护 latest。

## 发布前检查

- tag 与 `package.json` 版本一致，`docs/RELEASE_NOTES.md` 标题版本一致。
- `npm run ci` 通过；`npm run verify:upgrade-window`、`node scripts/validate-release-closure.js` 通过。
- 企业策略不进入公开仓库资产；公开构建只用 `sanitized` 模式。
- 新线从 `v2.0.0` 起，不发布 1.x tag。
