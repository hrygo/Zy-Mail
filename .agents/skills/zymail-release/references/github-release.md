# GitHub Release 与合入

## 固定源码和归档资产

- 核对发布配置中的 GitHub 仓库、可见性和资产受众。项目正式发布包含精确版本标签和 GitHub Release。单独补发 GitHub Release 时按指定版本执行。推送 `main`、清理远端分支和发送额外通知按对应授权执行。
- 从已验签索引或线下发布清单读取 `source_revision`。核对目标版本、`build_id`、受众和资产列表。GitHub 同步 MegaCube `latest` 时，从用户网络回读该版本及五包指针，再核对与归档输入一致。
- 使用已验签的五件 npm 制品和两份正式安装脚本原件，附对应的 `SHA256SUMS`。需要其他交付材料时按本次授权和仓库受众选择。说明使用同一源码提交里的 `docs/RELEASE_NOTES.md`，链接固定到版本标签，并说明实际安装入口及已知待验项。

新线 `v2.X.Y` 正式 Release 的唯一正式来源是 GitHub Release 标签，资产集固定为八项三件套：四件原生安装包（`Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg`、`Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe`）、CLI/Skills 包 `zymail-<version>.tgz`、DSH 标准插件包 `dsh-coremail-<version>.tgz`，以及校验与更新元数据 `SHA256SUMS`、`latest.json`。`Desktop Release (Zy-Mail Standalone)` 从同一标签构建全部六项载荷并生成两份元数据，不创建 `desktop-v*` 独立 Release，也不再要求旧 12 资产（两启动器、三份在线安装器包与签名索引）。`SHA256SUMS` 必须覆盖除自身与 `latest.json` 外的六项载荷；`latest.json`（schema `zymail-release-latest-v1`）逐项列出这六项摘要并携带 `SHA256SUMS` 摘要，`scripts/desktop-release-assets.mjs` 会拒绝缺失、超集或摘要不符的 Release。

标准标签的正常原生发布要求 Apple 签名、公证凭据齐全。只有经明确授权补发已发布版本时，才使用 `workflow_dispatch` 的 `allow_published_upload=true`；是否允许未签名 macOS 构建还必须单独显式选择 `allow_unsigned_macos=true`，不得作为默认发布路径。

版本标签 `vX.Y.Z` 指向已验签的 `source_revision`。先核对远端同名标签。已指向固定提交时复用，有其他目标时保留原标签并对账。需要把只存在于本机的发布提交送到 GitHub 时，精确推送一个版本标签。

```sh
git ls-remote "$github_remote" "refs/tags/$tag" "refs/tags/$tag^{}"
# 已确认远端无同名标签，且 github_remote 指向用户指定仓库
git push --porcelain "$github_remote" "$verified_source_revision:refs/tags/$tag"
git ls-remote "$github_remote" "refs/tags/$tag" "refs/tags/$tag^{}"
```

## 草稿、发布和回读

用已验证的标签创建草稿并上传资产。示例适用于五包和两脚本的 MegaCube GitHub 同步。

```sh
gh release create "$tag" --repo "$github_repo" --draft --verify-tag \
  --title "Zy-Mail $version" --notes-file "$release_notes" \
  "$assets_dir/Zy-Mail-install.sh" "$assets_dir/Zy-Mail-install.ps1" \
  "$assets_dir/zymail-$version.tgz" "$assets_dir/dsh-coremail-$version.tgz" \
  "$assets_dir/zymail-release-install-unix-$version.tgz" \
  "$assets_dir/zymail-release-install-windows-$version.tgz" \
  "$assets_dir/zymail-release-index-$version.tgz" "$assets_dir/SHA256SUMS"
```

读取现有草稿和已上传文件后再续跑。比对文件名、大小、`uploaded` 状态和 SHA-256，摘要字段不可用时下载比对字节。相同文件可复用，补传缺失文件。同名异字节时先对账。

正式渠道验收通过并核对草稿后，发布正式 GitHub Release。GitHub Latest 指向已发布、非预发布的产品标签 `vX.Y.Z` 中 SemVer 最高的版本，按 major、minor、patch 逐项比较。发布时间、草稿、预发布和带后缀的标签均不参与排序。

```sh
gh api --paginate "repos/$github_repo/releases?per_page=100" \
  --jq '.[] | select(.draft == false and .prerelease == false) | .tag_name | select(test("^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$"))'
```

用完整列表核对待发版本高于所有已发布稳定版本后，发布并设置 Latest。

发布草稿前，等待 `Desktop Release (Zy-Mail Standalone)` 的 `Publish Three-Set Release Assets & Verify 8-Asset Completeness` 作业成功，或对已授权的已发布补发执行并等待同一门禁。它核对八项三件套资产、`SHA256SUMS` 与 `latest.json`；工作流在标签尚无 Release 时创建草稿（不修改已有 Release 的发布状态），并在发布态变更时需要显式 `allow_published_upload=true`。

```sh
gh workflow run desktop-release.yml --ref main \
  -f release_tag=vX.Y.Z \
  -f allow_published_upload=false \
  -f allow_unsigned_macos=false
gh run list --workflow desktop-release.yml --limit 5
```

仅在补发已发布版本且获得明确授权时，将 `allow_published_upload=true`；若该次授权还明确允许未签名 macOS 包，才同时传 `allow_unsigned_macos=true`。

```sh
gh release edit "$tag" --repo "$github_repo" --draft=false --prerelease=false --latest
```

补发低于已发布最高版本的历史版本时，保留最高版本的 Latest 资格。

```sh
gh release edit "$tag" --repo "$github_repo" --draft=false --prerelease=false --latest=false
```

按标签校验实际发布状态，下载八项三件套资产并逐一核对 `SHA256SUMS` 与 `latest.json`。

```sh
gh api "repos/$github_repo/releases/tags/$tag" --jq '{id, tag_name, draft, prerelease, published_at, html_url}'
gh release download "$tag" --repo "$github_repo" --dir "$readback_dir" --pattern '*'
(cd "$readback_dir" && shasum -a 256 -c SHA256SUMS)
```

比对下载的 `SHA256SUMS` 与上传前清单，并核对远端标签指向的源码提交。正式发布回执要求 `draft=false`、`prerelease=false`、`published_at` 有值。保存 URL、Release ID、源码提交及资产摘要。

## Latest 校正与恢复

`Reconcile GitHub Release Latest` 工作流在 Release 生命周期事件、`main` 上工作流或校正脚本的变更以及每日补偿检查时运行。工作流从 `main` 执行，串行重新枚举所有 Release，仅在已有合格版本且 Latest 指针有偏差时更新，再通过 GitHub API 回读确认。

```sh
gh api "repos/$github_repo/releases/latest" --jq '.tag_name'
```

发布后回读并比对最高稳定版本。使用 Actions 的 `GITHUB_TOKEN` 发布时，后续 Release 工作流不会由该事件触发。Release 事件使用版本标签处的工作流，旧标签可能缺少工作流。遇到这两种情况、自动运行失败或回读有偏差时，从 `main` 主动派发校正，在 Actions 中确认本次运行成功后再次回读。GitHub Latest 和 MegaCube `latest` 使用各自的接口验收。 [GitHub 工作流运行规则](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflows) · [令牌触发规则](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)

```sh
gh workflow run release-latest.yml --ref main --repo "$github_repo"
```

## 合入 main 与分支清理

1. 用户授权合入并推送后，确认发布标签、发布分支和实际远端 `main`。从已抓取的远端 `main` 建立独立的干净工作树，保留原工作区的暂存、未暂存和未跟踪内容。祖先关系允许时快进到签名制品的源码提交。分支已分叉时，按实际差异合入并核对生成文件。
2. 在合入结果上运行隔离的 `npm run ci`，固定通过的提交。用 `git push --porcelain "$github_remote" "$verified_main_revision:refs/heads/main"` 推送。回读 GitHub `main`，验证发布提交在其历史中。远端同期变化时，先重新获取并核对。
3. 核对远端包含发布提交后清理本次发布分支和工作树。使用安全删除，远端分支存在时对照目标提交和删除授权。保存版本标签、原制品及验收回执。
