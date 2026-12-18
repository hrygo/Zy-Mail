---
title: "邮件线程聚合"
date: 2026-08-12
status: implemented
---

# P1-4: 邮件线程聚合

## 问题

DB 中 461 封邮件，59 封是回复/转发，但 `in_reply_to` / `references_hdr` 全部为空（Coremail 打包下载时丢失了这些头）。同一主题的来回回复在日报中散落展示，用户需要自己关联上下文。

当前效果：
```
🔴 关于企业2026年视频会议服务续采项目 — 联系人甲
🔴 Re: 关于企业2026年视频会议服务续采项目 — 联系人乙
```

期望效果：
```
🔴 关于企业视频会议续采 (2封，线程)
  ├ 关于企业2026年视频会议服务续采项目 — 联系人甲 (原始)
  └ Re: 关于企业2026年视频会议服务续采项目 — 联系人乙 (回复)
```

## 方案

以 Coremail 服务器线程展开和 RFC 线程头为身份来源；主题只用于展示标题和诊断，不能单独形成线程关系。历史版本曾使用标题匹配，本节后续规则已取代该做法。

### 步骤

1. **DB 层**：保存规范 `thread_id` 与 `thread_source` 审计字段，不以 `normalized_subject` 形成线程
2. **Briefing 层**：run-all.js 中将同线程邮件分组，标注线程关系
3. **Agent 层**：Agent 收到带线程信息的 briefing，在 .md 中折叠展示
4. **飞书卡片**：feishu-card.js 将线程邮件合并为一组展示

### 展示标题归一化

去掉前缀只用于展示，不写入线程身份：

去掉前缀后用于展示，不参与数据库匹配：
```js
function normalizeSubject(s) {
  return s
    .replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/gi, '')
    .replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/gi, '')  // 递归去多层
    .replace(/\s+/g, ' ')
    .trim();
}
```

### 线程识别规则

线程身份按以下优先级确定：

1. `sync-threads` 展开 Coremail 服务器线程，所有成员写入根成员的合法 RFC `hmid`。
2. 服务器未覆盖时，`src/services/thread-resolver.js` 用 `In-Reply-To` 建立父边，必要时以 `References` 补充，并递归继承根。
3. 父件暂未入库时使用 `provisional` 父 Message-ID，父件后续入库会重新计算整个连通分量。
4. 歧义、循环、自引用、重复 Message-ID 或缺少合法根 `hmid` 只进入诊断，不自动合并。

`thread_id` 始终是规范根 RFC `Message-ID`；`thread_source`、`thread_root_api_mid` 和 `thread_updated_at` 记录来源与审计信息。相同主题、日期接近或带 `Re:` 前缀都不足以建立线程。

### 回填

对已有邮件先运行 `zy-mail sync-threads --local --dry-run`（或默认服务器模式）生成审计 JSON，再在维护锁、WAL 安全备份和事务完整性校验下更新线程字段。正式迁移可用 `--rollback <audit.json>` 受保护回滚；重复 dry-run 应为 0 变更。

## 接口设计

### 展示层标题 helper

```js
export function displaySubject(subject) {
  let s = subject || "";
  // Recursively strip Re/Fw prefixes
  while (s !== (s = s.replace(/^(Re|回复|答复|Fw|转发|Fwd)\s*[:：]\s*/i, '')));
  return s.replace(/\s+/g, ' ').trim();
}
```

### scripts/pipeline/sync-threads.js

维护命令：
- 默认展开所有可见文件夹的服务器线程，按 `api_mid` 映射到根 `hmid`
- `--local` 使用共享 RFC 父子解析器，无网络
- `--dry-run` 只生成有界审计，不写线程字段
- 正式写入前使用 `VACUUM INTO` 备份，提交后执行 `PRAGMA quick_check`
- `backfill-threads.js` 仅保留为转发到 `sync-threads --local` 的兼容别名

### run-all.js 增强

在 buildBriefing 中：
- 对同日期内的邮件，检测同线程的邮件并标注 `thread_group`
- briefing.emails 中增加 `thread_size` 和 `thread_first` 字段

### Agent 指引

AGENTS.md 更新：
- 同线程邮件在 .md 中合并为一个条目
- 标题用去前缀后的主题
- 列出各封的日期、发件人、核心信息
- 飞书卡片中线程显示为「📧 主题 (N封)」

## 验收标准

1. sync-threads 正确识别服务器线程并回填规范根（缺少合法 hmid 时阻断该线程）
2. briefing 中同线程邮件有 thread_group 标注
3. Agent 产出的 .md 中线程邮件折叠展示
4. 飞书卡片中同线程邮件合并为一行（附封数标注）
5. 单封邮件的展示不受影响
6. 主题相同但没有 RFC/服务器关系的邮件不会被静默合并
