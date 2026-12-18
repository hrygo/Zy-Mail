---
title: 版本发布域整洁架构整理设计
date: 2026-09-01
status: reference
---

# 版本发布域整洁架构整理设计

**日期：** 2026-09-01  
**状态：** Proposed

## 1. 背景

当前版本发布已经采用单一 `dist/` 根目录输出六项制品，并从本机被 Git 排除的 YAML 生成内部 profile 与 recipient policy。此前“双包/公共包”方案遗留了 `public-*` 命名、`dist/public` 兼容路径以及分散的制品名称和清单规则。

本次只整理版本发布域，不改变邮件收发、策略运行时、升级回滚或凭据存储行为。

## 2. 目标

- 发布目录、制品名称、清单和校验和规则只有一个权威来源。
- 移除发布域中的 `public`/`private` 历史语义和重复规则。
- 保持六项制品结构、`make dist`、CLI 安装和 Windows 安装体验不变。
- 保留安装器读取旧版本制品和旧策略的必要兼容能力，避免把运行时迁移逻辑误删。
- 让 CI、本机发布、Unix/Windows 校验使用同一套 release contract。

## 3. 方案

### 3.1 中性发布契约

将 `src/release/public-artifacts.js` 更名为中性的 release artifact 模块，并统一导出：

- 六项制品名称生成；
- 受控制品名称判断；
- 发布目录边界校验；
- 校验和与 manifest 的一致性校验。

`build-release.js` 不再维护自己的制品正则；`verify-release.js`、CI 和测试均调用同一契约。`scripts/public-release.js` 更名为中性的发布校验入口。

### 3.2 目录与兼容边界

- 当前输出固定为 `dist/` 根目录。
- 构建过程只清理当前项目已知的旧版本制品；不递归删除其他文件。
- 构建过程清理旧 `dist/public/` 中同名生成制品，并在目录为空时删除该目录。
- 发布边界校验拒绝未知文件，防止私有内容随宽泛 CI artifact 上传。
- 安装器不再探测 `dist/public`；已知用户版本均低于 1.7.x，当前发布流程只接受 `dist/` 根目录制品。

### 3.3 语义清理

只清理发布域内已确认过时的命名和注释：

- `publicRelease*`、`PUBLIC_DIST_DIR`、`public-release` 等仅在发布边界语境中使用的名称改为 `release*`；
- 文档与 CI 统一描述为 release artifacts，不再暗示存在可交付的公共/私有制品分叉；
- `src/policy/discovery.js`、策略迁移和安装回滚代码保留，因为它们属于运行时兼容边界，而不是发布目录实现。

历史设计文档不删除、不改写；新文档通过本设计说明当前决策已变化。

## 4. 不采用的方案

### 继续保留重复的 public 命名

改动最小，但会继续误导维护者认为当前存在独立公共包目录。

### 一次性删除所有私有策略代码

会破坏已有用户的策略发现、升级和回滚，不符合本次仅整理发布域的范围。

### 彻底清空 `dist/` 后再构建

可能删除用户放置的其他文件，超过本次发布整理的必要范围。

## 5. 验收标准

- `rg` 在当前发布代码、Makefile、CI 和开发文档中不再发现 `dist/public` 或 `PUBLIC_DIST_DIR`；历史设计文档可保留。
- 构建器、校验器和 CI 使用同一发布契约，不存在重复制品名称正则。
- `dist/` 只含六项受控制品，旧 `dist/public` 生成目录不再残留。
- `npm test`、发布域定向测试、`make check`、`make dist` 和 `node scripts/verify-release.js` 全部通过。
- macOS/Linux 与 Windows 用户包继续包含本机 YAML 生成的 profile/policy；npm 包和源码包不包含敏感配置源。
- Git diff 不包含版本号、远端发布或运行时策略行为的非必要变更。

## 6. 回退

本次变更按模块重命名、引用更新和测试更新拆分提交。若兼容性验证失败，可回退整理提交，保留已发布的 `v1.9.8` 标签和现有制品；不重写 Git 历史。
