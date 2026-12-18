# Patch Release 1.9.7 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 发布本地 `zy-mail` `1.9.7` patch 版本，并验证公共发行包与仓库外私有策略包的边界。

**Architecture:** 版本号以 `package.json` 为唯一来源，`package-lock.json` 与产品文档同步。公共发布只生成 `dist/public/` 的六项资产；私有 recipient policy/profile 仅通过发布脚本的合成 sidecar 验收，不进入公共包、源码包、校验清单或 GitHub Actions 上传列表。

**Tech Stack:** Node.js 22.16+、npm、Vite、Git、`make dist`、`scripts/verify-release.js`。

**Spec:** `docs/DEVELOPMENT.md` 的“构建发行物”“隔离发行验收”“Tag 发版与 GitHub Release”章节。

## Global Constraints

- 正式发版以 `package.json` 的版本号为唯一来源。
- patch 版本只允许兼容性修复、发布/打包修复或文档修复，不引入新的破坏性 API。
- `dist/public/` 只允许 `.tgz`、macOS/Linux 包、Windows ZIP、源码包、`release-manifest.json`、`SHA256SUMS` 六项资产。
- recipient policy、product profile、签名文件、真实邮箱端点和凭据 service 不进入 Git 或公共发行物。
- 先运行完整验证和隔离发行验收，再创建本地 `v1.9.7` tag；不自动推送远端。

### Task 1: 同步 patch 版本与变更记录

**Files:**
- Modify: `package.json:3`
- Modify: `package-lock.json:3,9`
- Modify: `CHANGELOG.md` 顶部版本区
- Modify: `docs/product_guide.html` 的封面版本标识（如仍显示旧版本）

- [x] 将应用版本从 `1.9.6` 更新为 `1.9.7`，同步 lockfile 根包版本。
- [x] 在 `CHANGELOG.md` 顶部增加 `v1.9.7` 条目，明确本次发布的公共/私有策略隔离、六项公共资产边界与验证结果定位。
- [x] 搜索仓库中面向用户的旧 `1.9.6` 显示并只更新确实代表当前产品版本的文档位置，不修改历史 changelog 条目或测试夹具版本。
- [x] 运行 `node scripts/check-release-tag.js v1.9.7`；在 tag 创建前预期因 tag 不存在或版本状态不完整而只做参数/版本格式检查，最终 tag 校验在创建后执行。

### Task 2: 公共发行构建与私有策略边界验收

**Files:**
- Inspect only: `scripts/build-release.js`
- Inspect only: `scripts/verify-release.js`
- Inspect only: `.github/workflows/release.yml`
- Output only: ignored `dist/` artifacts

- [x] 运行 `make dist`，完成完整验证、WebUI 构建、公共 npm/用户/Windows/源码包和校验清单生成。
- [x] 使用 `node scripts/public-release.js --dist dist/public --list` 核对恰好六项公共资产。
- [x] 使用 `npm run release:verify` 验证 checksum、CLI 版本、安装回滚、WebUI health 以及合成私有 policy/profile 的安装、更新和回滚；不得使用真实私有名单。
- [x] 检查公共包和源码包不含 `policies/`、真实 profile、签名材料、用户数据和额外发布目录。

### Task 3: 提交与本地 tag

**Files:**
- Git metadata only: release commit and annotated tag `v1.9.7`

- [x] 复核 `git diff --cached`、敏感扫描、完整测试和发行验收结果。
- [x] 创建提交 `chore: release v1.9.7`。
- [x] 创建本地 annotated tag `v1.9.7`，并运行 `node scripts/check-release-tag.js v1.9.7` 与 `git describe --tags --exact-match HEAD` 验证版本一致。
- [x] 最终确认工作树干净、公共资产存在、私有策略未进入 Git，且不执行 `git push`。
