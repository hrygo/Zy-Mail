# Stage 7: Critic Review Report (`egm-design` + `egm-structural` + `egm-style`)

**Target**: `docs/plans/2026-12-27-ui-ux-layout-consistency-plan.md` (Sections 1–5)  
**Reviewers**: `egm-design`, `egm-structural`, `egm-style`

## 一、`egm-design`

- **`design-1` | 🔴 Blocker | L14, L67**：全高侧栏收起宽 `60px` 小于 macOS `78px` 交通灯安全区（缺口 `18px`），与前置基线冲突，必然造成交通灯压住主列顶栏或按钮。
- **`design-2` | 🔴 Blocker | L73–L76**：`960px` Windows 窗口顶栏水平预算爆仓：`960 - 60 - 138 - 260(search) - 76(sync+?) ≈ 426px`，无法同时容纳 `mail-drafts` 的 `草稿箱 + 5 分段标签`（`leadingSlot`）与 `新建草稿 + 批准并发送 + 退回`（`trailingSlot`），缺少强制降级策略（如 5 标签下沉至 `SubToolbar` 或下拉分段）。
- **`design-3` | 🟡 Major | Section 5 `mail`**：将单封邮件详情动作（回复/转发/归档/删除/标星）上提到跨双栏的全局 `52px` 顶栏 `trailingSlot`，违反工具栏与内容归属一致性（Apple HIG & Fitts's Law），且导致 `MailDetail` 在 `mail`、`today`、`search` 三种上下文下动作位置割裂。
- **`design-4` | 🟡 Major | L43–L59, L85–L88**：Type A（`780px`）与 Type B（`1040px`）存在 `260px` 无解释断层，且未声明容器查询 vs 视口查询基准。
- **`design-5` | 🟡 Major | L77–L79**：`UnifiedBannerSlot` 遗漏 `App.tsx` 既有的 `suggestions` 可操作建议条，且缺少多条阻塞告警并发时的队列与关闭回填机制。

## 二、`egm-structural`

- **`struct-1` | 🔴 Blocker | L6, L16, L23, Section 5**：视图计数自相矛盾（11 vs 10），必须给出唯一权威路由/枚举清单。
- **`struct-2` | 🟡 Major | L85–L88**：未归类 `MailRecallApprovalView`、`OnboardingModal`、`SoftwareUpdateModal`、`ImageLightbox`，缺少全局 `z-index` 层级栈与拖拽区/焦点管理约束。
- **`struct-3` | 🟡 Major | L43–L59, L85–L88**：`SideDrawer` `width="wide"` 无 Token，`FilterPopover` 与 `CommandPalette` 缺少完整 props、定位溢出翻转与快捷键契约。
- **`struct-4` | 🟡 Major | Section 5 `actions`**：`actions` 内嵌 `MailDetail` 预览缺少数据获取、加载/报错/已删邮件墓碑态以及写操作权限（只读 vs 可归档/删除及列表联动）规范。

## 三、`egm-style`

- **`style-1` | 🟡 Major | Sections 1–5**：存在“紧凑进度胶囊”“精简”“友好控制”“柔和底色”“按需”等不可测试措辞，需替换为精确 Token、尺寸区间或布尔条件。
- **`style-2` | 🟢 Nit | L6, L16, L23, Section 5**：中英文视图标识混用，需统一为“中文名（`route-id`）”并明确列出已迁移/未迁移视图清单。
