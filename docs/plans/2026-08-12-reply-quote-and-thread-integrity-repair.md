# Coremail 回复原文与线程完整性修复方案

> 状态：调研完成，待实施  
> 日期：2026-08-12  
> 范围：Zy-Mail 回复正文、服务器线程同步、本地线程归一、存量迁移、发送后验证  
> 原则：修复真实发送与存储模型，不在 WebUI 做展示层特判；邮件正文和附件始终视为不可信数据

> 脱敏说明：本文中的姓名、邮箱、邮件主题、Message-ID、Coremail `api_mid` 和本地 ID 均为合成 fixture，不对应真实邮件。

## 1. 目标

修复以下两个相互独立、在同一次回复中同时暴露的问题：

1. 通过 `zy-mail send --reply-to` 发送的回复只有新正文，没有 Coremail 原生回复中的签名与原邮件引用。
2. Coremail 服务器已经将原件和回复归入同一线程，但本地 SQLite/WebUI 将多级回复拆成多个单封线程。

完成后必须满足：

- 回复邮件默认包含经 Coremail 初始化得到的原文引用，结构与原生 Webmail 一致。
- `In-Reply-To`、`References`、服务器线程、本地 `thread_id` 四个层面相互一致。
- 发送结果只有在完成回读验证后才报告 `OK`；投递成功但暂未验证时明确报告 `SENT_UNVERIFIED`，且绝不自动重发。
- 历史线程数据通过可审计、可回滚、幂等的迁移修复，不做目标邮件 ID 的一次性特判。
- WebUI 继续只消费 `emails.thread_id`，不承担线程推断或修复。

## 2. 事故定位与已验证事实

### 2.1 目标邮件

- 原邮件本地数据库 ID：`fixture-original`
- 原邮件 Message-ID：`<fixture-original@example.invalid>`
- 原邮件 Coremail `api_mid`：`fixture-api-mid-original`
- 主题：`【重要阅办】关于数据共享与应用情况调研的通知`
- 已发送回复本地数据库 ID：`fixture-reply`
- 已发送回复 Message-ID：`<fixture-reply@example.invalid>`
- 已发送回复 Coremail `api_mid`：`fixture-api-mid-reply`

### 2.2 回复正文事实

已发送回复 fixture-reply 的 `html_body` 只有 172 字节，只包含新回复正文，不含 `blockquote.ReferenceQuote`，确认不是本地渲染遗漏，而是服务器保存的实际发件正文没有原文引用。

本地发件库只读统计：

- 带 `In-Reply-To` 的发件：87 封。
- 含 `ReferenceQuote` 的回复：79 封。
- 不含 `ReferenceQuote`：8 封；其中多数旧邮件仍存在其他纯文本引用迹象，fixture-reply 是近期明确的结构化引用缺失异常之一。

### 2.3 RFC 与服务器线程事实

回复 fixture-reply 的邮件头正确：

- `In-Reply-To` 精确指向原邮件 Message-ID。
- `References` 包含上游 Message-ID 和原邮件 Message-ID。

线上只读调用 `mbox:getThreadMessageInfos`，以原邮件 `api_mid` 展开线程，返回原件和回复两条成员：

- 根成员：`fixture-api-mid-original`，`hmid` 为原邮件 Message-ID。
- 回复成员：`fixture-api-mid-reply`，`hmid` 为回复 Message-ID。

原邮件同时带有 `flags.replied=true`、`threadMessageCount=2`。因此服务器回复关系成立；“没有按线程回复”的可复现部分位于本地线程存储和展示链路。

### 2.4 本地数据影响面

对 `~/.zymail/data/mail.db` 的只读统计：

| 指标 | 数量 |
|---|---:|
| 邮件总数 | 1100 |
| 带 `In-Reply-To` | 209 |
| 带 `References` | 210 |
| 本地能找到直接父件 | 105 |
| 子件线程键未继承父线程根 | 50 |
| 已存在三级以上回复链 | 25 |
| 最长本地父子链 | 6 |
| 自引用 | 0 |

目标记录的错误形态：

- fixture-original 的 `thread_id` 是上游上游联系人邮件 Message-ID。
- fixture-reply 的 `thread_id` 是 fixture-original 的 Message-ID。
- 两行拥有不同 `thread_id`，所以 `zy-mail query thread` 和 WebUI 都只能显示单封。

上述统计只是影响评估，最终迁移数量必须以新解析器的 dry-run 为准。

## 3. 根因分析

### 3.1 回复正文被覆盖

当前 `src/auth/api-session.js` 的回复路径：

1. 调用 Coremail `getInitCompose(ctype=reply)`。
2. 只保存返回对象的 `var.id`。
3. 投递时重新创建 `attrs = { to, subject, isHtml: true, content: html }`。

这会丢弃 `getInitCompose` 返回的完整回复状态，尤其是：

- `content` 中的签名和 `blockquote.ReferenceQuote`。
- Coremail 决定的 `isHtml`。
- 与原生编辑器初始化有关的回复正文结构。

线上 Coremail 前端静态代码已验证原生流程：

1. `getInitComposeInfo` 合并完整初始化响应。
2. 编辑器初始化执行 `w.content && jt(w.content)`。
3. 用户在该编辑器内容前部输入回复。
4. 投递提交整个编辑器内容。

所以“compose ID 自带线程上下文”只解释 RFC 头正确，不能保证原文引用存在。

### 3.2 本地线程键使用直接父件而非稳定根

当前 `readMessage()` 将 `In-Reply-To` 直接赋给 `threadId`。这在两封邮件时看似可用，但在链路 A → B → C 中会产生：

```text
B.thread_id = A.message_id
C.thread_id = B.message_id
```

因此三封及以上链路必然拆分。

`sync-threads --local` 重复了同一算法，无法修复该问题。

### 3.3 服务器线程同步与真实响应不匹配

当前 `getThreadMap()` 存在三项假设错误：

1. 只有 `thread.rootid` 非空才处理；实测线程入口 `rootid=""`，但 `threadMessageCount=2`。
2. 假设 `listThreads` 直接带 `messages`；实测需要调用 `mbox:getThreadMessageInfos` 展开成员。
3. 返回键是 Coremail `api_mid`，但同步脚本用它匹配本地 RFC `message_id`。

因此现有“服务器权威同步”对目标线程无法生效。

### 3.4 发送成功缺少闭环验证

当前 CLI 在 `compose.jsp` 返回 `S_OK` 后直接输出 `status: OK`，没有回读已发送邮件，也没有验证：

- 正文是否含新回复。
- 是否含原文引用。
- RFC 回复头是否正确。
- 是否进入服务器线程。
- 已发送邮件是否精确落库并取得规范本地线程根。

现有测试只断言 compose 路由、ID、收件人和主题，没有断言最终 `attrs.content`。

## 4. 设计决策

### 4.1 线程身份模型

定义三类身份，禁止混用：

| 字段 | 语义 | 用途 |
|---|---|---|
| `api_mid` | Coremail 文件夹内消息标识 | 读取、回复初始化、服务器线程展开 |
| `message_id` / `hmid` | RFC Message-ID | 跨文件夹稳定邮件身份、回复头验证 |
| `thread_id` | 规范线程根的 RFC Message-ID | 本地查询和 WebUI 分组 |

服务器线程成员通过 `api_mid` 匹配本地行，线程根最终转换为根成员的 `hmid` 后写入 `thread_id`。

### 4.2 权威顺序

线程根来源优先级：

1. Coremail `getThreadMessageInfos` 的服务器线程关系。
2. 本地已存在的精确 `In-Reply-To` 父子图。
3. 父件尚未入库时的临时父 Message-ID。
4. 受约束的 `References` 补充证据。

明确禁止：

- 仅凭 `Re:` / `Fw:` 或主题相同自动合并。
- 无约束地取 `References` 第一个 ID。
- WebUI 在查询时临时猜测线程。

### 4.3 回复正文来源

回复引用以 Coremail `getInitCompose` 返回的正文为准，不在本地重新伪造 Coremail 引用头、签名或附件结构。

标准 HTML 回复的最终正文顺序：

```text
用户已确认的新回复 HTML
受控分隔
Coremail 初始化正文（签名 + ReferenceQuote）
```

不得把原邮件附件自动转成新回复附件；标准回复继续使用 `ctype=reply`，不使用 `ratt`。

## 5. 实施方案

### 5.1 阶段 A：先建立失败特征测试

在改业务代码前新增测试并确认能复现失败：

1. `getInitCompose` 返回 `{ id, content, isHtml }`。
2. `content` 包含签名和 `blockquote.ReferenceQuote`。
3. 断言当前投递 payload 丢失该内容。
4. 构造 A → B → C，断言当前本地算法产生两个线程键。
5. 构造真实 `listThreads` 入口结构：`rootid=""`、`threadMessageCount>1`、无 `messages`，断言当前服务器同步返回空映射。

建议新增：

- `test/reply-content.test.js`
- `test/thread-resolver.test.js`
- `test/thread-sync.test.js`

现有 `test/api-session-send.test.js` 保留请求路由和认证重试职责。

### 5.2 阶段 B：修复回复正文组装

在 `ApiSession.sendMail()` 内：

1. 保存完整 `replyData.var`，校验其为对象且包含非空 `id`。
2. 对回复模式要求服务器初始化正文可用；缺失或类型错误时失败关闭，不静默发送无引用回复。
3. 新增纯函数 `composeReplyContent(userHtml, initializedCompose)`：
   - 校验 `userHtml` 非空。
   - 保留初始化正文原样，不执行其中内容。
   - 在用户正文与初始化正文之间插入确定性 HTML 分隔。
   - 检测用户正文是否已经包含同一 `ReferenceQuote`，避免重复拼接。
   - 输出与初始化 `isHtml` 一致的最终正文。
4. 投递仍只传经过白名单构造的 attrs，不把服务器返回对象整体透传。
5. 显式传入的收件人和主题继续作为用户确认值；初始化响应只用于回复正文与必要格式状态。
6. 普通新邮件路径保持字节级行为兼容。

失败策略：

- 缺少 compose ID：不投递。
- 回复初始化缺少可用引用正文：不投递，并报告 `reply_init_content_missing`。
- HTML/纯文本模式无法安全合并：不投递，并报告明确错误。
- 认证失败：沿用现有最多一次会话恢复，禁止重试风暴。

### 5.3 阶段 C：抽取共享线程解析器

新增 `src/services/thread-resolver.js`，供以下调用方共用：

- `readMessage` 后的持久化流程。
- `fetch-unread`、`fetch-sent`、patrol、WebUI background sync。
- `sync-threads --local`。
- 发送后精确落库。

本地解析算法：

1. 规范化 `message_id`、`in_reply_to`、`references_hdr` 中的 Message-ID token。
2. 以 `In-Reply-To` 建立有向父边。
3. 若父行存在：继承父行的规范线程根；若父行本身仍是临时根，递归向上解析。
4. 若父行不存在：以父 Message-ID 作为 `provisional` 根，等待后续收敛。
5. 父件后入库时重新计算整个受影响连通分量，不能只更新新行。
6. 设置最大深度和 visited 集，循环、自引用、重复 Message-ID 进入诊断结果，不自动写入可疑合并。
7. `References` 只在无 `In-Reply-To` 时作为补充；存在多个可能父件或跨转发链歧义时保持单封/临时状态。
8. 主题只能用于诊断提示，不能单独形成线程关系。

建议扩展 `emails`：

- `thread_source TEXT`：`server | header | provisional`。
- `thread_root_api_mid TEXT`：服务器根标识，便于重新展开。
- `thread_updated_at TEXT`：审计时间。

`thread_id` 继续是 WebUI 唯一分组依据。

### 5.4 阶段 D：重写服务器线程同步

扩展 `ApiSession`：

```text
listThreads(fid, start, limit)
  -> 对 threadMessageCount > 1 的入口取 thread.id
  -> getThreadMessageInfos(thread.id, mboxa)
  -> 返回完整成员 { id: api_mid, hmid, rootid, fid, ... }
```

服务器映射构造规则：

1. 不要求入口 `rootid` 非空。
2. 根成员优先取展开列表第一条或与入口 `id` 相同的成员。
3. 根成员必须具有合法 `hmid`；缺失时记录失败并跳过该线程，禁止写入 `api_mid` 作为本地 `thread_id`。
4. 每个成员以 `id/api_mid` 匹配本地 `emails.api_mid`。
5. 所有成员统一写根 `hmid`。
6. 收件、发件及可见相关文件夹都要覆盖；分页直到耗尽。
7. 单线程展开失败不阻断其他线程，但命令终态要报告部分失败。

`sync-threads` 输出至少包括：

- 扫描文件夹数、线程入口数、展开成功/失败数。
- 服务器成员数、本地命中数、拟更新数。
- 缺少 hmid、缺少本地成员、冲突映射和循环数。
- 有界样例，不输出正文或敏感 session 信息。

### 5.5 阶段 E：发送后回读、验证与精确落库

发送 API 返回 `savedSent.mid` 后：

1. 规范化为可被 `readMessage` 接受的 Coremail `api_mid`。
2. 进行最多 3 次只读回读，使用短退避等待服务器索引可见。
3. 校验：
   - 新回复正文存在。
   - 回复要求带原文时，`ReferenceQuote` 存在且没有异常重复。
   - `In-Reply-To` 精确等于目标原邮件 Message-ID。
   - `References` 包含目标 Message-ID。
   - `getThreadMessageInfos` 同时返回原件与新回复。
4. 使用既有 `buildEmailRecord` 和 exact-once 持久化服务精确写入这一封发件。
5. 持久化前用服务器映射或共享本地解析器计算规范 `thread_id`。

需要同步修正 `prepareUpsertEmail()`：发生 `message_id` 冲突时，允许受控补齐：

- `in_reply_to`
- `references_hdr`
- `thread_id`
- 新增的线程来源审计字段

不得用空值覆盖已验证的非空字段；服务器权威结果可覆盖 `provisional/header`，本地低优先级结果不能覆盖 `server`。

结果语义：

| 状态 | 含义 | 是否自动重发 |
|---|---|---|
| `OK` | 已投递且正文、回复头、服务器线程、本地落库均验证通过 | 否 |
| `SENT_UNVERIFIED` | 服务器已确认投递，但有限时间内未完成全部回读验证 | 严禁 |
| `FAILED` | 投递前失败，或服务器明确拒绝投递 | 否，重新操作需再次确认 |

`SENT_UNVERIFIED` 应保持进程成功退出但在 JSON 和 stderr 中明显告警，避免通用调用方因非零退出码自动重试造成重复邮件。后续只能按返回的 sent mid 做只读复核。

### 5.6 阶段 F：改进发送预览

回复预览继续在实际投递前完成，不为了展示完整引用而提前创建 Coremail compose。

预览增加：

- 原邮件 `api_mid`。
- 已核对的原邮件主题、发件人和 Message-ID。
- `原邮件引用：将由 Coremail 回复初始化生成并随回复发送`。
- 用户实际输入的完整新回复正文。

若定位信息不一致或缺少可用 `api_mid`，在预览前停止。

发送内容变化后继续遵循重新确认和重新等待规则。

## 6. 存量迁移方案

### 6.1 维护窗口与备份

1. 暂停 WebUI 后台同步，或取得覆盖所有邮件写入者的维护锁。
2. 使用 SQLite 在线 backup API 或 `VACUUM INTO` 生成一致性备份。
3. 不能只复制 `mail.db`，因为数据库使用 WAL，直接复制主文件可能缺少尚未 checkpoint 的事务。
4. 记录备份路径、数据库 `quick_check` 结果、迁移前行数和时间。

### 6.2 Dry-run

`zy-mail sync-threads --dry-run` 和 `--local --dry-run` 必须共享同一规划器，仅来源不同。

Dry-run 输出每个拟修改项的：

- 本地邮件 ID。
- `api_mid`、`message_id`。
- 旧 `thread_id`、新 `thread_id`。
- 旧/新来源。
- 变更理由与证据。

同时生成受控审计 JSON，正文、附件和 session 不进入审计文件。

阻断条件：

- 同一 `api_mid` 映射到多个本地 Message-ID。
- 同一邮件被两个服务器根声明为成员。
- 线程根缺少合法 hmid。
- 出现循环、自引用或无法解释的线程合并。
- dry-run 影响范围异常高于预期且未完成人工抽样。

### 6.3 写入与收敛

1. 先写服务器权威映射。
2. 再处理服务器未覆盖的本地父子图。
3. 在单个事务中更新目标批次；任一完整性断言失败则回滚。
4. 提交后再次运行相同 dry-run，预期变更数为 0。
5. 执行 `PRAGMA quick_check`。
6. 恢复 WebUI 后台同步。

### 6.4 目标事故验收

迁移后必须满足：

- fixture-original 与 fixture-reply 的 `thread_id` 相同。
- 权威根为原邮件的 RFC Message-ID：`<fixture-original@example.invalid>`。
- `zy-mail query thread fixture-original` 返回 2 封。
- `zy-mail query thread fixture-reply` 返回同样 2 封。
- WebUI 收件和发件入口打开该线程时均展示相同的双向时间线。

现有 fixture-reply 不需要撤回或重发；只修复其本地线程归属。已发送正文缺失原文属于不可逆历史事实，不修改服务器已发送内容。

## 7. 测试矩阵

### 7.1 回复正文

- HTML 新回复 + HTML 初始化引用。
- 签名位于新回复之后、引用之前。
- `ReferenceQuote` 保留且不重复。
- 初始化 content 为空、缺失、非字符串。
- `isHtml=true/false` 边界。
- 多级嵌套引用。
- 初始化正文含 CID/内嵌图片引用。
- 用户正文含类似 `ReferenceQuote` 文本但不是引用节点。
- 普通回复不继承原附件。
- 新增附件只包含用户明确附加的文件。
- 普通新邮件投递 payload 不变。

### 7.2 线程解析

- 单封邮件。
- A → B 两封链。
- A → B → C 及 6 级链。
- 子件先入库、父件后入库。
- 父件永远缺失。
- `References` 多 ID 且无 `In-Reply-To`。
- 转发链包含早期无关祖先。
- 相同主题、不同发件人的独立邮件。
- 自引用、两节点循环、长循环。
- 重复 Message-ID、重复 api_mid。
- 服务器根覆盖 provisional/header 根。
- 低优先级本地结果不能覆盖服务器根。
- 重复运行幂等。

### 7.3 服务器同步

- `rootid=""`、`threadMessageCount>1` 的入口。
- 展开成员跨收件/发件文件夹。
- 入口无 `messages` 数组。
- 成员有 api_mid 与 hmid。
- 成员缺 hmid。
- 分页边界、空页、部分展开失败。
- API 认证失效后只恢复一次。

### 7.4 发送后验证

- 回读立即可见。
- 第二/第三次回读才可见。
- 投递成功但回读超时，返回 `SENT_UNVERIFIED` 且不重发。
- 回复头错误、引用缺失、线程未展开时不误报 `OK`。
- 精确发件落库幂等。
- 已存在部分行时补齐头和线程字段。

### 7.5 迁移

- dry-run 零写入。
- 事务异常完整回滚。
- 审计文件不含正文、附件、cookie、SID 或绝对敏感路径。
- 第二次执行 0 变更。
- 迁移前后邮件总数和 Message-ID 集合不变。
- WebUI 查询性能无显著退化。

## 8. 验证与发布门禁

实施完成后依次执行：

1. 回复与线程聚焦测试。
2. `npm test` 全量 Node 测试。
3. `npm run webui:test`。
4. `npm run webui:build`。
5. `make check`。
6. 构建发布 tarball，从 tarball 安装全局 CLI。
7. 比对源码与全局安装的关键文件/版本。
8. 验证 `zy-mail send` 普通预览、回复预览、严格参数拒绝，均不发送。
9. 审核最终 diff，确认未覆盖用户无关改动。

当前调研基线：

- Node 测试：349/349 通过。
- WebUI 生产构建通过。
- 调研结束时 Git 工作区干净。

### 8.1 受控线上验收

只有在用户再次明确批准收件人、主题、正文和附件后，才进行一次发送验收：

1. 优先回复发给用户本人的测试邮件，不向事故原收件人重复发送。
2. 完成发送确认后的等待要求。
3. 投递后验证正文、`ReferenceQuote`、RFC 回复头、服务器线程和本地线程。
4. 验收邮件的撤回、删除或其他清理必须另行取得明确授权。

## 9. 文档和 Skill 同步

实际修复时同步更新：

- `skill/SKILL.md`
- `skill/references/write-email.md`
- `AGENTS.md`
- `docs/USER_GUIDE.md`
- `docs/PRODUCT_GUIDE.md`
- `CHANGELOG.md`
- 原计划 `docs/plans/2026-08-11-thread-reply-send.md`，注明原设计只验证了回复头，未覆盖引用正文和发送后闭环

文档必须明确：

- `replyTo` 是原邮件 Coremail `api_mid`，不是本地 ID、`thread_id` 或 Message-ID。
- 线程回复默认包含原文引用。
- `OK` 代表经过发送后验证，不只是 compose API 返回成功。
- `SENT_UNVERIFIED` 已经投递，禁止自动重发。
- 查询和 WebUI 使用规范 `thread_id`，线程修复通过数据维护命令完成。

完成代码与文档后再运行 `make install-skill` 同步维护版 skill；计划阶段不安装、不覆盖当前 skill。

## 10. 回滚方案

### 10.1 代码回滚

- 回复正文、线程解析、服务器同步和发送后验证应拆分为可独立回滚的提交。
- 出现线上问题时先回滚全局 CLI 到上一发布包，不修改已发送邮件。
- 旧发送路径回滚后应临时禁用线程回复功能或显式报错，不能恢复为“回复头正确但无原文仍报告 OK”。

### 10.2 数据回滚

- 使用迁移前一致性备份恢复整个数据库，或依据审计 JSON 反向恢复受影响行。
- 恢复前再次暂停所有写入者。
- 恢复后执行 `quick_check`、邮件总数核对和目标线程抽样。
- 不通过主题算法尝试“修复回滚后的数据”。

### 10.3 发送失败边界

- 任何投递成功后的验证失败都不得触发自动重发。
- 已发送内容不能通过修改本地数据库补写到服务器。
- 是否撤回或补发必须作为新的邮件操作，经用户重新确认。

## 11. 建议任务拆分

按以下顺序实施，前一阶段通过门禁后再进入下一阶段：

1. **特征测试**：冻结现有失败行为和真实 API fixture。
2. **回复正文修复**：保留 Coremail 初始化内容，普通发送不变。
3. **共享线程解析器**：统一所有写入路径。
4. **服务器线程展开**：修正 api_mid/hmid 映射。
5. **发送后验证与精确落库**：建立不可重复发送的结果语义。
6. **迁移工具 dry-run**：先审计后写入。
7. **存量迁移**：备份、事务更新、幂等复核。
8. **文档、Skill、发布包**：跨引用一致更新。
9. **受控线上验收**：需要新的明确发送授权。

## 12. 完成定义

只有同时满足以下条件才可关闭本问题：

- 新回复在服务器已发送正文中包含新正文、签名和原文引用。
- RFC `In-Reply-To` / `References` 验证通过。
- Coremail 线程展开同时包含原件和回复。
- 本地原件与回复拥有同一规范 `thread_id`。
- 目标 fixture-original/fixture-reply 查询均返回两封线程。
- 存量迁移 dry-run 复跑为 0 变更，无歧义记录被静默合并。
- 全量测试、WebUI 测试、构建、静态检查和安装包验收通过。
- 文档与安装 skill 已同步。
- 没有因验证失败产生重复邮件。
