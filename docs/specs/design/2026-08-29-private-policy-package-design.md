---
title: 双包敏感策略分发设计
date: 2026-08-29
status: reference
---

# 双包敏感策略分发设计

**日期：** 2026-08-29  
**状态：** Proposed

## 1. 摘要

将项目拆成两个独立发布边界：

1. 公共运行包：由 Git 管理，包含程序、通用 schema、策略加载器、策略包打包/安装/更新能力和合成测试数据。
2. 私有数据包：不进入 Git，不包含可执行代码，只包含组织策略和可选的组织运行 profile，由授权人员人工分发。

私有包的首个用途是承载统一的收件保护名单。为尽量降低仓库暴露面，同一机制也支持承载组织专属的 Coremail profile；密码、Cookie、SID、Token、邮箱正文和附件永远不放入任何包。

这是“保密与版本化分发”方案，不是不可绕过的访问控制。需要强制禁止发送时，仍应在 Coremail、邮件网关或组织审批系统增加服务端规则。

## 2. 背景与当前问题

截至 2026-08-29 的代码与发布盘点，主要风险有：

- src/constants.js 直接包含固定的内部收件地址集合，发送确认逻辑依赖该集合。
- 文档、issue、历史计划和批量测试脚本包含真实样式的邮箱、姓名、邮件标识和业务邮件样例。
- package.json 的 npm 文件清单包含 Agent 规则和较多内部文档。
- scripts/build-release.js 当前以整个工作树生成源码包，可能把被 .gitignore 忽略的运行数据、下载文件或临时文件带入发布物。
- scripts/validate-skill.js 主要校验 skill/，不能证明 npm 包、用户包和源码包均已脱敏。
- 删除当前文件不会删除历史 Git commit 中已经出现的内容；历史清理需要另行审批。

## 3. 目标与非目标

### 3.1 目标

- 公共 Git 树和公共发布物不含真实收件名单。
- 全仓库的真实邮箱、姓名、Message-ID、api_mid、正文、附件样例和凭据样式统一替换为合成数据。
- 程序能打包、安装、更新、查看状态并回滚私有策略。
- 策略包为数据包，不执行其中的 JavaScript、shell、npm lifecycle 或其他脚本。
- 私有策略缺失、损坏、过期、不兼容或验签失败时，发送流程 fail-closed。
- 保护行为继续通过现有 force_required 流程生效，不让策略改造破坏普通发送和线程回复规则。
- 发布门禁检查最终产物，而不是只检查工作树中的某个子目录。

### 3.2 非目标

- 不把密码、Cookie、SID、Token、密钥或 Session 放入私有包。
- 不把邮件数据库、缓存、附件或 Obsidian 输出纳入私有包。
- 不在本次方案中自动重写 Git 历史。
- 不把本地策略包装成带执行权限的私有 npm 依赖。
- 不把本地策略误认为服务端强制控制。

## 4. 方案选型

### 4.1 选定：公共运行包 + 私有数据归档包

公共包继续作为唯一代码来源；私有包使用跨平台 ZIP 归档，名称约定为：

    zymail-private-policy-<version>.zip

ZIP 内只允许出现以下数据文件：

    manifest.json
    recipient-policy.json
    product-profile.json       可选，外部可见公共包时启用
    signature.ed25519          生产包建议启用

私有源目录和输出归档必须位于 Git 工作树之外。打包命令默认拒绝以仓库目录作为输入或输出，避免误提交。

### 4.2 未选方案

| 方案 | 不选原因 |
|---|---|
| 继续把名单写在源码中 | 无法控制源码、npm 包和源码归档的扩散，更新需要改代码 |
| 写入普通用户配置 | 用户配置是个人偏好边界，统一策略的版本、校验和回滚能力不足 |
| 私有 npm 包 | 引入私有 registry、锁文件和 lifecycle 脚本风险，数据分发不需要执行代码 |
| 远程策略服务 | 能集中控制，但增加服务可用性、鉴权和运维依赖，超出当前人工分发目标 |
| 加密环境变量 | 适合秘密，不适合大多数用户共享的可版本化名单，更新和审计困难 |

## 5. 发布边界

### 5.1 公共运行包

公共包包含：

- CLI、WebUI、pipeline、schema 和策略解析/校验代码；
- policy pack/install/update/status/rollback 命令；
- 仅使用 example.test、example.invalid 和合成姓名的测试数据；
- 不含组织专属收件名单、真实邮件数据、私有策略归档和签名私钥。

如果公共包将暴露到组织外，src/product-profile.js 中的组织专属 Webmail/API endpoint、credential service 名称和自动化展示信息也迁移到私有包的 product-profile.json。公共包只保留通用 profile schema 和安全的占位默认值。公共包不能在没有私有 profile 时假装已经连接到真实邮箱环境。

如果最终确认公共 Git 仅限组织内部访问，组织 profile 可以暂时保留在代码中，但必须成为发布扫描器的显式 allowlist，并且不能与个人邮箱、名单或邮件内容混在一起。

### 5.2 私有数据包

私有包包含：

- 组织固定的收件保护策略；
- 可选的组织运行 profile；
- 版本、兼容性、有效期、文件摘要和签名；
- 不包含脚本、依赖、凭据和邮件内容。

私有包的来源文件、构建目录、签名私钥和生成归档均放在仓库之外的受控目录。分发使用组织批准的文件共享或制品渠道，不通过 Git commit、issue、聊天正文或命令行直接传递地址内容。

### 5.3 GitHub Actions 发布边界

GitHub Actions 只处理公共代码和公共发布物：

- checkout Git 中可见的公共源码；
- 运行公共测试、依赖审计、脱敏扫描和跨平台构建；
- 上传公共 CI artifact；
- 创建 GitHub Release 时只上传显式登记的公共文件。

GitHub Actions 严禁：

- 读取私有源目录、私有策略包、组织专属 deny patterns 或签名私钥；
- 执行 policy pack；
- 将私有包放入 Actions artifact、cache、GitHub Release、workflow 日志或构建产物目录；
- 使用 find dist 等全量收集方式发布文件。

公共发布清单应由代码生成并由 workflow 显式消费，例如公共 npm 包、公共安装包、公共源码归档、公共 release manifest 和公共校验和。私有包由受控工作站人工打包、签名和分发，不能以 GitHub Actions artifact 或 GitHub Release asset 的形式出现。

内部用户的“配套安装目录”由发布人员在 GitHub 公共制品下载完成后，在仓库外将公共安装包与私有包并列放置。安装器自动发现私有包；这个内部配套目录不是 GitHub 发布物。

### 5.4 用户体验原则

双包只在工程和安全边界上分离，在用户体验上尽量表现为一次安装：

- 私有包与公共安装包位于同一仓库外交付目录时，安装器按固定文件名自动发现并安装，不新增地址输入和 onboarding 问题；
- 私有包缺失时，核心安装、登录、收件和阅读不被错误描述为失败；doctor 清楚区分 core、policy 和 send 状态，发送在策略可用前阻断；
- 老用户升级时优先复用已安装策略；过渡版本可从旧安装包静默迁移一次，避免重新输入名单或重新配置密码、2FA、Obsidian；
- 私有策略更新与公共程序更新解耦，名单未变化时不要求用户重复更新；
- 策略临近过期时提前告警，过期后才按安全规则停止发送。

## 6. 数据契约

### 6.1 manifest.json

manifest 只描述包本身，不重复列出收件地址：

~~~json
{
  "kind": "zymail-private-policy",
  "schema_version": 1,
  "policy_id": "org-default",
  "policy_version": "1.0.0",
  "min_app_version": "1.8.2",
  "issued_at": "2026-08-29T00:00:00Z",
  "expires_at": "2027-08-29T00:00:00Z",
  "files": [
    {"path": "recipient-policy.json", "sha256": "<sha256>"}
  ],
  "signature": {
    "algorithm": "ed25519",
    "key_id": "org-policy-release",
    "path": "signature.ed25519"
  }
}
~~~

约束：

- kind、schema_version、policy_id、policy_version 必填；
- 版本必须可比较，不能用任意字符串覆盖当前版本；
- min_app_version 防止旧程序读取新字段；
- expires_at 用于阻止长期使用过期名单；
- 文件路径必须是归档根目录下的固定 allowlist，拒绝 ..、绝对路径、符号链接和重复路径；
- SHA-256 用于发现传输损坏，生产分发再用 Ed25519 验证发布者身份；
- 签名公钥随公共包发布，签名私钥不进仓库、不进归档、不进命令参数。

### 6.2 recipient-policy.json

~~~json
{
  "kind": "zymail-recipient-policy",
  "schema_version": 1,
  "match_mode": "exact_email",
  "protected_recipients": [
    "user-a@example.invalid",
    "user-b@example.invalid"
  ]
}
~~~

约束：

- 读取后统一 trim、lowercase、去重；
- 默认只做完整邮箱精确匹配，不按显示名、主题、模糊前缀或整个域名扩展；
- 输入必须是合法邮箱地址；不接受注释、通配符、正则表达式或脚本；
- 地址内容只存在于内存和私有本地文件中，状态、异常、日志和 Agent 输出只显示策略状态，不显示地址；
- 改名单必须增加 policy_version，禁止静默覆盖。

### 6.3 product-profile.json

只有外部可见公共包需要组织 profile 时才提供：

~~~json
{
  "kind": "zymail-product-profile",
  "schema_version": 1,
  "profile_id": "org-coremail",
  "webmail_url": "https://mail.example.invalid/",
  "coremail_api_base": "https://mail.example.invalid/coremail",
  "credential_service": "product-mail",
  "automation": {
    "timezone": "Asia/Shanghai"
  }
}
~~~

profile 只承载非秘密的连接和产品元数据。密码仍使用系统密钥环、环境变量或开发专用文件后端；Session 仍写入现有本地受保护存储。

## 7. 公共 CLI 与运行时接口

### 7.1 命令

~~~text
zy-mail policy pack --input <仓库外私有源目录> --output <仓库外归档>
zy-mail policy install <归档路径>
zy-mail policy update <归档路径>
zy-mail policy status
zy-mail policy rollback <policy-version>
~~~

- pack 面向受授权的策略维护者；输入目录不能位于 Git 工作树内。
- install 用于首次安装；update 只接受更高且兼容的版本。
- status 只输出 installed/active/version/expires/signature/profile 等状态，不输出名单和原始路径。
- rollback 只切换到本机已验签的历史版本，不从任意目录直接覆盖当前版本。
- 私有包路径可以出现在本机命令历史，但包内容和名单不能作为命令行参数。

### 7.2 代码接口

新增策略模块，建议职责分离：

- src/policy/schema.js：纯结构校验和版本比较；
- src/policy/archive.js：ZIP 读取、归档路径安全和大小上限；
- src/policy/signature.js：摘要和 Ed25519 验签；
- src/policy/store.js：本地版本目录、原子指针、权限和回滚；
- src/policy/recipient-policy.js：不可变运行时快照和精确匹配；
- src/policy/cli.js：CLI 子命令编排。

src/constants.js 对外继续提供 isProtectedRecipient 语义，但不再导出源码内的固定地址集合。发送确认流程仍由 src/security/approval-token.js 生成 force_required；策略不可用时抛出明确的 POLICY_UNAVAILABLE，不能返回 false。

## 8. 本地存储与原子更新

目录约定：

    ~/.zymail/policies/
    ├── versions/
    │   ├── <version>/manifest.json
    │   ├── <version>/recipient-policy.json
    │   └── <version>/product-profile.json
    ├── current.json
    └── install.lock

流程：

1. 对归档做文件大小、条目数量、路径、JSON schema、版本、兼容性、摘要、签名和有效期校验。
2. 解压到同一文件系统的临时目录，不覆盖当前版本。
3. 以 Unix 0700/0600 权限保存；Windows 使用仅当前用户可读写的 ACL。
4. 完整校验通过后，将版本目录原子移动到 versions/。
5. 原子替换 current.json，保留至少一个上一版本。
6. 任一步失败都保留旧版本和旧指针，不改变当前运行策略。
7. WebUI 常驻进程按发送请求获取不可变快照；安装更新不与正在进行的发送共享可变 Set。

配置文件不增加可由普通 onboarding 或 Agent 随意写入的地址字段。策略路径由 src/paths.js 推导，组织策略不属于个人 config。

## 9. 发送语义与故障策略

| 状态 | 读取结果 | 发送行为 |
|---|---|---|
| active、未过期、验签通过 | 正常快照 | 命中地址时沿用 force_required |
| 未安装 | POLICY_UNAVAILABLE | 停止发送和预览确认 |
| 摘要/签名失败 | POLICY_INVALID | 停止发送 |
| 已过期 | POLICY_EXPIRED | 停止发送 |
| 版本不兼容 | POLICY_INCOMPATIBLE | 停止发送 |
| 普通地址且策略正常 | 正常快照 | 沿用普通发送流程 |

--force 只表示用户明确确认受保护收件人，不得绕过策略不存在、失效、过期或篡改。发送错误不能输出完整名单，也不能建议用户把名单复制到命令行或聊天中。

## 10. 全仓库脱敏规则

### 10.1 必须移除或替换

- 真实内部邮箱和显示姓名；
- 真实样式的收件人列表；
- RFC Message-ID、In-Reply-To、References 和服务端 api_mid；
- 真实主题、正文、附件名和业务流程样例；
- Cookie、SID、Token、Authorization、密码和密钥样式；
- 真实数据库记录 ID 与可以回溯到真实邮件的组合字段；
- 如果公共包对外发布，组织域名、内部服务名、launchd label 和其他可识别 profile。

### 10.2 替换规则

- 邮箱统一使用 example.test 或 example.invalid；
- 姓名使用 User A、示例用户等合成值；
- 邮件标识使用 message-id@example.invalid 形式；
- 凭据测试使用 TEST_PASSWORD_VALUE、TEST_COOKIE_VALUE 等哨兵值；
- 业务正文只保留能验证逻辑的最小合成文本；
- 不为了“看起来真实”而拼接组织域名、中文姓名和实际业务术语。

### 10.3 范围

扫描和整改范围包括 src/、bin/、scripts/、test/、docs/、issues/、templates/、skill/、README、CHANGELOG、构建配置和生成文档。dist/、下载目录、运行数据和本地缓存不能成为发布输入；若它们已被纳入 Git 历史，另行评估历史清理。

## 11. 发布门禁

新增独立的敏感信息扫描器，至少检查：

1. 邮箱、手机号、身份证和密钥样式；
2. RFC 邮件标识和 Coremail 标识样式；
3. Cookie、SID、Token、密码和 Authorization 样式；
4. 私有包文件名、私有 profile 和运行数据目录；
5. 组织专属 deny patterns，由受控的发布环境提供，不写入公共源码；
6. 最终 npm 包、macOS/Linux 包、Windows ZIP、源码归档、release manifest 以及 GitHub Actions artifact。

扫描器应输出文件路径和规则编号，不输出命中的整段内容；正式失败信息不包含原始敏感值。允许的例外只能是 example.test、example.invalid 和经评审登记的产品固定值。

源码包改为显式 allowlist 或基于已跟踪文件生成，不能继续把整个工作树传给 tar。发布前确认私有包源目录、归档、签名私钥和本地运行目录均在发布根之外。

## 12. 迁移与发布顺序

### 阶段 A：盘点与保全

1. 在当前工作树生成脱敏前的本地审计摘要，不把名单写入新文档、终端输出或 Git。
2. 将现有保护名单迁移为仓库外的私有源目录和首个私有包。
3. 用独立校验程序确认私有包可读、版本正确、签名/摘要正确、精确匹配行为与旧逻辑一致。

### 阶段 B：先接入策略，再删除源码名单

1. 先实现 schema、存储、加载、状态和 fail-closed。
2. 安装并验证私有包。
3. 将发送确认流程切换到策略快照。
4. 删除源码固定集合和所有真实样例。
5. 用合成 fixture 覆盖旧名单对应的匹配、显示名、大小写和普通地址场景。

### 阶段 C：发布门禁与文档

1. 修正 npm 文件清单和源码包 allowlist。
2. 扩展最终产物扫描。
3. 修改 GitHub Actions，使其只上传和发布公共文件。
4. 在受控工作站生成私有包，再放入仓库外的内部配套安装目录。
5. 更新安装、更新、失效和回滚文档。
6. 构建公共发布物并在隔离目录复验；私有包单独验证，不进入 GitHub 流程。

### 阶段 D：历史风险

当前树清理完成后，先暂停公开发布，评估历史 commit 是否已被外部克隆或缓存。若需要从 Git 历史删除，必须单独批准强制推送/标签重建，并通知所有克隆者；如果存在任何真正的凭据，还要按凭据轮换流程处理。历史重写不作为本方案的隐式副作用。

## 13. 安全模型与残余风险

- 私有包签名证明“包来自受信任发布者”，不证明本地二进制不可修改。
- 能控制用户主机、Node 运行时或源码的用户仍可绕过本地保护；绝对禁发必须由服务端执行。
- 文件权限和本地锁防止普通误读、并发覆盖和低级泄露，不替代操作系统管理员边界。
- 错误、诊断、支持包、飞书通知和 Agent 上下文均视为潜在外泄面，禁止携带名单原文。
- 包更新应可回滚；发现名单错误时优先发布新版本或回滚已验证旧版本，不手工编辑当前 JSON。

## 14. 验收标准

方案实施完成后必须同时满足：

1. Git 当前树和四类发布物扫描不到真实收件名单、真实样例和凭据样式。
2. 公共包不含私有策略归档、签名私钥、运行数据和不必要的内部文档。
3. 私有包可由程序 pack、install、update、status 和 rollback。
4. 私有包不是可执行代码，归档穿越、重复文件、超大文件和未知文件均被拒绝。
5. 正常策略下，受保护收件人仍触发 force_required。
6. 策略缺失、失效、过期、篡改和不兼容时发送 fail-closed，--force 不能绕过。
7. 更新失败不改变当前版本；回滚后行为可验证。
8. WebUI 常驻服务、CLI 预览、普通发送和线程回复测试均通过。
9. 安装文档明确说明公共包、私有包、保存位置、人工分发、更新和故障处理。
10. GitHub Actions 的 workflow、artifact 和 GitHub Release 均只包含公共文件。
11. 历史 Git 清理作为独立决策记录，未获批准前不自动执行。
