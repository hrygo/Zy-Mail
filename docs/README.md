# Zy-Mail 文档目录规范

`docs/` 下的文档按两个问题归属：**谁读**（最终用户 / 开发者 / Agent / 内部）、**是否发布**（进哪个安装包）。本文件是文档归属的唯一规范入口；新增或移动文档前先在此确认落点。

所有文档一律入库，不存在「本机留存不入库」的过程产物目录。历史上散落在 `docs/superpowers/` 的计划、设计、验收报告已按本规范归入 `plans/`、`specs/`、`reports/`。

## 一、目录归属

| 路径 | 归属类别 | 说明 |
|------|----------|------|
| `docs/` 根的发布集 | 最终用户与开发者文档 | **路径冻结**，逐个清单见下节 |
| `docs/product_guide.html`、`docs/quick-start.svg`、`docs/quick-start-4k.png` | 发布集附属媒体 | 与产品说明书、快速上手图配套，同样路径冻结 |
| `docs/RELEASE_NOTES.md` | 本次分发的版本说明 | 随包文档、文档站和签名索引的共同来源 |
| `docs/specs/` | 功能规格 | 「这项功能是什么、边界在哪」，带 frontmatter，是**当前事实**；由 `specs/INDEX.md` 索引 |
| `docs/specs/design/` | 历史设计记录 | 早期专项的设计方案，保留追溯「当初为什么这么设计」；**不是当前事实**，实施状态看 `specs/` 与 `reports/` |
| `docs/plans/` | 执行方案 | 记录某项改动「怎么做、按什么顺序、怎么验收」；单文件用 `YYYY-MM-DD-<主题>.md`，多文件协同交付用 `<YYYY-MM-DD>-<主题>/`；由 `plans/INDEX.md` 索引 |
| `docs/reports/` | 验收、审计、评测报告 | 记录某一时刻的实测结论，含配套 `.json`；由 `reports/INDEX.md` 索引 |
| `docs/reports/evidence/` | 报告证据 | benchmark JSON、UI 验证截图、可复现脚本，按 `YYYY-MM-DD-<主题>/` 分组 |
| `docs/dist/` | 文档站点产物 | **不入库**，`npm run docs:build` 生成，`.gitignore` 的 `dist/` 排除 |
| `docs/images/` | 本机截图 | **不入库**，含真实邮箱内容，`.gitignore` 排除 |
| `docs/*.pdf` | 说明书 PDF | **不入库**，本机导出，`.gitignore` 的 `*.pdf` 排除 |

发布集固定在 `docs/` 根，新增规格、计划和验收资料按归属进入子目录。

### 发布集清单

| 文件 | 主要读者 | 说明 |
|------|----------|------|
| [`QUICK_START.md`](QUICK_START.md) | 最终用户 | 单页极速上手与分发说明；进 npm 包与用户包 |
| [`USER_GUIDE.md`](USER_GUIDE.md) | 最终用户 | 安装升级、配置选项、CLI 命令表与常见问答；**版本载体** |
| [`PRODUCT_GUIDE.md`](PRODUCT_GUIDE.md) | 最终用户 | 产品功能说明；**版本载体** |
| [`INSTALL.md`](INSTALL.md) | 最终用户 / Agent | 安装与执行契约：JSON schema、状态机、退出码、暂停恢复；进 npm 包与用户包 |
| [`UPGRADE.md`](UPGRADE.md) | 最终用户 | 升级路径与回退；进用户包 |
| [`RELEASE_NOTES.md`](RELEASE_NOTES.md) | 最终用户 | 本次分发的功能变化和修复，随包交付 |
| `product_guide.html` | 最终用户 | 产品说明书单页 HTML（`generate-pdf.js` 的 PDF 来源）；**版本载体** |
| `quick-start.svg`、`quick-start-4k.png` | 最终用户 | 快速上手配图；SVG 进用户包，4K PNG 按哈希在 `scan-sensitive.js` 校验 |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 开发者 | 三层会话模型、数据流、安全规范与数据库 Schema |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | 开发者 | 开发依赖、测试、构建与隔离发行验收 |
| [`MAIL_ACTION_LIFECYCLE.md`](MAIL_ACTION_LIFECYCLE.md) | 产品 / 开发者 | 邮件—待办闭环的产品语义、演进路线图与长期主入口 |

## 二、发布集：路径冻结

下列文件留在 `docs/` 根，**不得移动到子目录**。它们的路径是发布契约的一部分，同时被以下位置硬编码引用：

- `package.json` 的 `files`（npm 包只带 `INSTALL.md` / `QUICK_START.md`）
- `scripts/build-release.js` 的用户包清单（含 `INSTALL.md` / `UPGRADE.md` / `QUICK_START.md` / `quick-start.svg` 与 `RELEASE_NOTES.md`）
- 门禁测试：`test/release-version-consistency.test.js`、`test/install-docs.test.js`、`test/release-package.test.js`、`test/make-services.test.js`、`test/local-pipeline-docs.test.js`
- 生成脚本：`scripts/build-docs.js`（文档站点）、`scripts/generate-pdf.js`、`scripts/screenshot-page.js`、`scripts/export-svg.js`、`scripts/scan-sensitive.js`（`quick-start-4k.png` 与 `reports/evidence/` 截图按哈希校验）
- 项目外契约：`AGENTS.md` 版本载体表、仓库根 `README.md`、`config/user.example.toml`、`src/cli/command-catalog.js`，以及发布 SOP skill（`~/.agents/skills/zymail-release`）中的载体清单

发布集内部还有两条硬规则，由 `test/release-version-consistency.test.js` 门禁：

1. **单一更新说明**写入 `docs/RELEASE_NOTES.md`。标题锚定正式分发区间，历史版本说明可从已发布制品或对应 Git 版本取回。
2. **版本载体强一致**要求 `docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`docs/product_guide.html` 首部版本与 `package.json` 相等。`docs/UPGRADE.md` 使用 `RELEASE_NOTES.md` 的稳定链接。

### 站点收录边界

`scripts/build-docs.js` 只收录 9 份面向最终用户与开发者的文档（`README.md`、`USER_GUIDE`、`ARCHITECTURE`、`INSTALL`、`UPGRADE`、`QUICK_START`、`DEVELOPMENT`、版本更新说明）。
`specs/`、`plans/`、`reports/` 是内部工作文档，**有意不进站点**——把 160 余份过程文档渲染成公开站点对最终用户没有价值，反而冲淡安装与操作路径。
新增内部文档不必、也不应修改 `build-docs.js` 的页面清单。

## 三、元数据规范

`docs/specs/` 与 `docs/specs/design/` 下的每个 `.md`（各自的 `INDEX.md` 除外）必须以 YAML frontmatter 开头：

```
---
title: 语义标题
date: YYYY-MM-DD
status: draft | approved | implemented | implemented-pending-observation | superseded | reference | tracking
---
```

- `date` 取文档最后确认日期，不是首次创建日期。
- `status` 按文档性质取值：

  | 取值 | 含义 | 典型文件 |
  |------|------|----------|
  | `draft` | 草案，未批准 | `daily-time-window.md`、`weekly-digest.md` |
  | `approved` | 已批准或已冻结的口径、基线，作为实施基准 | `agent-entry-capability-matrix.md`、`agent-entry-acceptance-contract.md` |
  | `implemented` | 已实施，功能规格的终态 | `thread-aggregation.md`、`archive-cleanup.md` |
  | `implemented-pending-observation` | 已实施，效果待观察 | `daily-execution-performance-optimization.md` |
  | `superseded` | 已被取代，仅留追溯，不再更新 | `agent-entry-handoff.md` |
  | `reference` | 无实施生命周期的记录：审计、实测、以及**历史设计文档** | `approval-and-send-boundary.md`、`2026-*-*-design.md` |
  | `tracking` | 滚动更新的状态或进度记录 | `takeover-status.md`、`agent-entry-optimization-list.md` |

- 可选 `issues: [ISS-XXX]`、`roadmap: P0 | P1 | P2 | P3`。
- 正文首个一级标题即文档标题；`title` 取其**主标题**，省略编号前缀（`P0-1:`）与括号补充说明。历史文件均如此，不要为凑一致改写既有 H1。
- `plans/` 与 `reports/` 下的文件不强制 frontmatter，但命名一律 `YYYY-MM-DD-<主题>`，便于按时间检索。

## 四、归属判断

| 文档描述 | 落点 |
|----------|------|
| 最终用户安装、配置、操作、升级时看的内容 | `docs/` 根发布集 |
| 单个功能的设计、状态与实施边界 | `docs/specs/` |
| 跨模块的多文件交付（编号方案、Runbook、契约、验收矩阵） | `docs/plans/<日期>-<主题>/` |
| 单个专项的实施计划 | `docs/plans/<日期>-<主题>.md` |
| 验收、审计、评测的实测结论与配套数据 | `docs/reports/` |
| benchmark JSON、UI 截图、可复现脚本 | `docs/reports/evidence/<日期>-<主题>/` |
| 本机截图、PDF、站点产物 | 不入库，由生成脚本重建 |

判断准则：**需要长期引用的事实入 `specs/`，需要交接的方案入 `plans/`，某一时刻的实测结论入 `reports/`，能重建的不入库。**

### 历史设计文档

早期专项的设计方案放在 `docs/specs/design/`，统一标 `status: reference`，**不在 frontmatter 里维护实施状态**。某功能是否落地、是否仍有效，以 `docs/specs/` 下的功能规格（`status: implemented`）和 `docs/reports/` 下的验收报告为准；被后续方案取代的文档在正文标注取代关系。`specs/INDEX.md` 为这批文档单列一节，只给标题与日期。

`docs/specs/` 顶层只放**当前事实**——读它的人应当假定内容仍然成立。历史材料一律进 `design/`、`plans/` 或 `reports/`，不要留在顶层。

## 五、引用规则

- 文档间用相对链接互引，链接目标必须真实存在。`test/docs-build.test.js` 会在生成的文档站点上校验无死链。
- 引用 `docs/` 下的**非 `.md` 资产**（HTML、SVG、PNG、JSON）时用行内代码而非链接：文档站点只生成 `.md` 页面，链过去必然是死链。需要指向仓库内 JSON 数据时，写清文件名与所在目录。
- 区分 `docs/reports/evidence/`（已入库的报告证据）与 `.superpowers/`（评测运行数据目录，如 `runs/`、基线 worktree，本机生成不入库）。两者无关。

## 六、新增文档流程

1. 先按上表确定落点，不要默认放 `docs/` 根——根目录只放发布集。
2. 写入 `specs/` 或 `specs/design/` 时同步补 frontmatter，并登记进 `specs/INDEX.md`；`plans/`、`reports/` 同理登记进各自的 `INDEX.md`。
3. 计划与报告按 `YYYY-MM-DD-<主题>` 命名；同一专项的多份产物收敛到 `<日期>-<主题>/` 目录。
4. 规范由 `test/docs-structure.test.js` 校验：发布集文件齐备、`docs/` 根无未登记文件、`specs/` frontmatter 完整、三个 `INDEX.md` 各自覆盖本目录全部文档、`docs/` 内无死链、`INDEX.md` 要点列不含代码块或纯元信息。
