# GitHub Free 验收与本地 Git 归档实施计划

**目标。** 每次同步以低成本验证源码，候选版本获得独立跨平台证据。本地继续验证完整升级来源和正式签名制品。归档完整 Git 后，从 `v1.8.0` 保留主线和发布提交的原有 SHA。

**范围。** 实施快测、手动候选、快照同步和可恢复的本地历史裁剪。以 [开发与发布约定](../DEVELOPMENT.md#9-内部发版与-github-actions) 和 [MegaCube 验收门禁](../../.agents/skills/zymail-megacube-release/SKILL.md#验收候选) 为准。正式发布、签名和渠道晋级由现有本地流程执行。

## 1. 快测与候选验证

- [x] 将 `.github/workflows/ci.yml` 改为 Ubuntu 24.04 单作业，响应 `main` 推送、PR 和手动触发，取消同一 ref 的过时任务。预算 8 分钟，用 Node 24.x 验证导入、类型、Skill、敏感内容、生产依赖、快照同步、CLI 和 WebUI。再用最低版本 Node 22.16.0 验证 SQLite 存储与 CLI 契约。
- [x] 新增 `.github/workflows/release-validation.yml`，在 `main` 手动触发。Ubuntu 24.04 用 `build-release.js --skip-verify --skip-internal-config` 构建一次，验算 `SHA256SUMS`。上传发版清单的六个文件，保存 1 天。Linux 在构建作业内验证同一批包。Windows 2025 x64、Windows 11 ARM64 和 macOS 26 ARM64 下载并验证同一批包，核对实际运行架构和清单 `source_revision`。复用现有 Unix 和 Windows 安装验收入口。
- [x] 保存格式精简的候选回执。回执记录快照、源码树、runner、OS 和架构、脱敏包 SHA-256 和验证结论。Linux 与 macOS 验证联网的 npm 安装，两个 Windows runner 验证内置载荷回退。共享一份 manifest，短期保存回执与作业摘要用于定位问题。
- [x] 更新工作流契约测试，检查自动、手动触发的边界、只读权限、固定 runner、制品复用和签名凭据边界。通过 `actionlint` 和针对性 Node 测试。

## 2. 快照同步与首次运行

- [x] 实现 `scripts/sync-github-snapshot.mjs`。同步源为干净的本地 `main`，远端名为 `github`。核对 GitHub 私有仓库和唯一的 push URL。扫描当前树，验证远端快照的 `Local-source` 对应同一 Git 树。使用 `git commit-tree` 在已核对的远端快照上创建一个后继，记录本地 SHA，并按单 ref 快进推送到 `refs/heads/main`。相同源码树直接返回成功。非快进、可见性变化、未知远端提交和不干净 worktree 均中止。
- [x] 先用临时 Git fixture 验证快照的父提交、树、重复运行、远端偏离和未提交改动，再提交计划与实现。保持 Actions 暂停完成首次同步，核对远端的快照、源码树和工作流。
- [x] 启用只读 Actions，跑快测和候选，核对原生架构、摘要、出包时间和失败证据。候选矩阵按每轮 Linux 15 分钟、macOS 15 分钟、两档 Windows 各 12 分钟估算，每轮约 $1.26。每月 60 次快测加 4 次候选约 $7.92。耗尽免费额度后等额度重置，正式候选继续走本地验证。

2026-11-21 核对账户为 GitHub Free，计算额度每月 $12，Actions 存储 0.5 GB，已有 $0 超额停用预算。快测按标准 Linux 费率 $0.006/分钟，候选 Windows 按 $0.010/分钟，macOS 按 $0.062/分钟计算。计算与存储额度在账号下共享，实际月用量以 [计费面板](https://github.com/settings/billing) 为准。 [免费额度](https://docs.github.com/en/billing/reference/product-usage-included) · [runner 费率](https://docs.github.com/en/billing/reference/actions-runner-pricing)

## 3. 归档、裁剪与恢复演练

- [x] 枚举 Zy-Mail 的 Git 备份，核对各自 Git refs、对象覆盖和工作区状态。将 GC 前的原始 `.git` 与冗余检出点的 HEAD、refs 清单放进同一个 `tar.xz`。归档位于工作区外，权限 `0600`，以 `xz -9e` 压缩。验算 SHA-256、测试压缩、解压、执行严格 `git fsck`，比对主库 refs 和辅助清单，验证旧提交及所有辅助检出点都能读取。
- [x] 在恢复副本预演浅历史边界。`v1.8.0` 是唯一浅边界，保留其提交和树原有 SHA。删掉 17 个旧发版标签，移走过期的 commit-graph，保留 reflog，再回收不可达对象。核对 `main` 的保留集合、全部 1.8.0 及以后标签、当前 39 个升级来源与旧转换器 SHA。 [Git 浅仓库](https://git-scm.com/docs/shallow)
- [x] 用裁剪后的干净副本运行 `npm run verify -- --skip-internal-config`，核对全门禁、实际制品和升级矩阵。通过后在没有其他 Git 写入的维护窗口对主库执行同样裁剪。再次比对 HEAD 树、状态、refs、远端、推送钩子与 `fsck`。对已验证可恢复的冗余 Git 检出使用废纸篓清理。
- [x] 记录恢复校验、实际边界和验收结果。用副本重建旧检出点或取回历史，保留当前主库与远端快照的独立性。

### 从档案读取旧历史

在本机新建空目录并解包。`archive` 使用归档文件的绝对路径。

```bash
restore="$(mktemp -d "${TMPDIR:-/tmp}/zymail-git-restore.XXXXXX")"
xz -t "$archive"
tar -xJf "$archive" -C "$restore"
git -C "$restore" fsck --full --strict --no-dangling
git -C "$restore" rev-parse 'v1.8.0^'
```

在解包目录中可用 `git show` 和 `git log` 查历史。归档内的 `checkout-refs.json` 记录辅助检出目录和对象 ID。需要工作树时，在该目录用 `git checkout-index --all` 写出归档索引记录的文件。

## 验收重点

- 远端快照由审计的源码树形成。快照父链独立于本地开发历史。
- 云端候选各原生平台消费同一批脱敏制品。本地晋级回执绑定正式签名候选。
- 裁剪只改变历史遍历边界和旧 refs。现行发布和升级依据引用原 SHA。
- 备份校验或升级门禁发生失败时保留当前 Git 和可恢复副本，先定位失败再继续。

## 常规执行

| 时点 | 执行入口 | 验收依据 |
| --- | --- | --- |
| 日常合入前 | 本地 `npm run ci`。审计并同步干净 `main`，由 GitHub 自动快测。 | 本地功能回归与快照对应的 `quick-check`。 |
| 发版候选固定后 | 本地 `npm run verify`。对同一源码树的 GitHub 快照手动触发 `Release candidate validation`。 | 实际包全来源升级矩阵、本地隔离验收、四份绑定同一 manifest 的原生回执。 |
| 正式渠道晋级前 | 从固定本地提交构建并签名，按 MegaCube 候选流程从目标网络匿名回读，使用一次性 Lima 和 Parallels 克隆验收适用的首装与升级。 | 签名与精确下载摘要、原生首装及升级回执、清理结果。涉及 macOS 专属集成时增加本机隔离验收。 |

## 2026-11-21 实施结果

- GitHub 已用源码快照 `dffc4eb8` 实跑自动快测，耗时 2 分 36 秒。该快照对应本地 `0c5e7f09`。
- 候选四端通过，制品归档约 36.1 MiB。Linux x64 1 分 50 秒，Windows x64 1 分 59 秒，Windows ARM64 4 分 11 秒，macOS ARM64 56 秒。回读六件文件，四份回执均匹配同一 manifest。两个 Windows 作业验证了内置载荷回退、Chromium 启动、任务计划注册与清理、凭据管理器读写与清理。Windows ARM64 使用原生 Node.js 与 Playwright 1.60.0 提供的 x64 Chromium。
- 裁剪副本在 `0c5e7f09` 通过本地 17 项门禁，真实发行包升级矩阵通过 39/39。主库以 `8b4b09d4`（`v1.8.0`）为浅边界，裁剪时 `main` 从 1,611 到 1,418 个提交，移除 193 个早期提交及 17 个旧标签。保留的 100 个发布标签、主线 SHA 和 565 条 reflog 记录均通过比对。
- 唯一主归档为 `~/Documents/Zy-Mail-备份/Zy-Mail-git-full-before-v1.8.0-cut-2026-11-21.tar.xz`，大小约 37.9 MiB。SHA-256 为 `be5afb93ecdf4a423ffb0ec2030b99e43cf967575cccb10054aaeca3628af7d9`。解包通过严格 `git fsck`，能读取旧父提交和冗余检出点的 91 个不同根对象。9 个冗余 Git 检出已移入废纸篓。
