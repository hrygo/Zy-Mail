# 双包敏感策略分发实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task with verification checkpoints.

**Goal:** 将组织固定收件保护策略和其他可识别运行 profile 从公共源码边界移出，同时保持发送保护行为、跨平台安装和发布流程可验证。

**Architecture:** 公共运行包由 Git 和 GitHub Actions 管理，只产生公共代码和公共发布物。私有包是仓库外的数据归档，由受控工作站人工打包、签名和分发；用户安装目录可以将两个包并列放置，但 GitHub Release 不承载私有包。

**Tech Stack:** Node.js ESM、Node.js 22.16.0+、node:test、现有 fflate ZIP 能力、JSON Schema、GitHub Actions、现有 release manifest 和跨平台安装器。

**Spec:** docs/specs/2026-08-29-private-policy-package-design.md

## Global Constraints

- GitHub Actions 只 checkout、测试、扫描、构建和发布公共包及其公共安装制品。
- GitHub Actions 不读取、缓存、上传或打印私有包、私有源目录、组织 deny patterns 或签名私钥。
- 私有包是数据归档，不含 JavaScript、shell、npm lifecycle 或其他可执行内容。
- 私有源目录和私有包输出路径必须位于 Git 工作树之外。
- 正常内部交付由公共制品和私有包组成的仓库外配套目录完成；安装器自动发现，不新增 onboarding 问答。
- 安装状态必须区分 core_ready、policy_ready 和 send_ready；不能把私有包缺失误报成凭据或 2FA 失败。
- 老用户升级优先复用当前策略，并提供一次性旧安装包迁移；不能要求重新输入名单、密码、2FA 或增强配置。
- 策略缺失、损坏、过期、不兼容或验签失败时发送 fail-closed；--force 不能绕过。
- 不把密码、Cookie、SID、Token、Session、邮件正文、附件或签名私钥放入任何包。
- 真实邮箱、姓名、邮件标识和业务样例只能迁移到仓库外的私有运行数据；Git 树和公共制品使用合成数据。
- 不自动重写 Git 历史；历史清理是独立审批事项。

**状态：** Draft，待设计评审后执行  
**日期：** 2026-08-29

> 本计划只描述实施顺序。当前阶段不修改业务代码、不生成私有包、不迁移真实名单、不重写 Git 历史。

## 总体架构

公共包继续承载 Node.js 程序和所有可公开的协议；私有包是仓库外的数据归档。程序负责私有包的打包、安装、更新、状态检查和回滚。发送流程只消费经过校验的不可变策略快照。

公共包：

- src/policy/ 策略协议、归档、验签、存储和运行时；
- contracts/ JSON schema；
- CLI 子命令和发布扫描器；
- 合成 fixture；
- 脱敏文档。

私有包：

- manifest.json；
- recipient-policy.json；
- 可选 product-profile.json；
- 可选 signature.ed25519；
- 无 JavaScript、shell、npm lifecycle、密码、Session、邮件正文或附件。

发布拓扑：

- GitHub Actions：只生成和发布公共制品；
- 受控工作站：读取仓库外私有源，生成并签名私有包；
- 内部交付目录：在仓库外将公共制品和私有包并列放置，供安装器自动发现；
- 用户主机：将私有策略安装到 ~/.zymail/policies/，不把私有源或私有包复制回仓库。

## 任务 0：冻结边界并建立审计基线

**目的：** 在任何删除前确认当前实现、发布输入和工作树边界。

**读取/检查：**

- src/constants.js
- src/security/approval-token.js
- scripts/pipeline/send-mail.js
- src/product-profile.js
- src/paths.js
- bin/zy-mail.js
- package.json
- scripts/build-release.js
- scripts/validate-skill.js
- .gitignore
- docs/、issues/、test/、skill/

**动作：**

- 记录当前 isProtectedRecipient、force_required、CLI 路由和发布物的调用关系。
- 建立本地脱敏审计摘要；摘要不能包含原文名单。
- 确认私有源目录、私有包输出目录和签名私钥目录均位于 Git 工作树之外。
- 记录当前工作树状态，后续不覆盖用户已有改动。

**验收：**

- 审计能解释每一个真实数据来源、每一个发布入口和每一个发送保护调用点。
- 没有把真实地址复制到计划、fixture、日志或命令参数中。

## 任务 0.5：冻结 GitHub Actions 只发布公共包

**目的：** 把“公共代码可由 GitHub 自动发布、私有数据只能人工分发”固化为 CI/CD 不变量。

**读取/检查：**

- .github/workflows/ci.yml
- .github/workflows/release.yml
- scripts/build-release.js
- scripts/validate-skill.js
- package.json

**动作：**

- 定义公共发布清单：公共 npm 包、公共安装包、公共源码归档、公共 release manifest 和公共校验和。
- 定义 workflow 禁止项：私有包文件名、私有源目录、签名私钥、组织 deny patterns、运行数据和全量 dist 上传。
- 让 CI 可以使用临时目录中的合成策略 fixture 验证代码，但不读取组织真实策略。
- 为 GitHub Actions artifact 使用 public-release 固定名称；发布 job 只消费代码生成的公共文件清单。
- 取消 release workflow 中对 dist/ 的全量 find 和全量上传逻辑。
- 明确私有包 pack/sign/distribute 由受控工作站执行，GitHub Actions 不参与。

**验收：**

- 静态检查能证明 workflow 没有执行 policy pack、读取私有目录或上传未登记文件。
- 在临时 dist/ 中放置私有包哨兵文件时，公共 artifact 和 GitHub Release 清单仍不会包含它。
- GitHub Actions 的 token 权限只满足公共发布，不拥有私有存储或私钥读取权限。

## 任务 1：定义 schema、错误码和版本兼容规则

**新增：**

- contracts/recipient-policy.schema.json
- contracts/private-policy-manifest.schema.json
- contracts/product-profile.schema.json
- src/policy/errors.js
- src/policy/schema.js
- test/policy-schema.test.js

**实现：**

- 约束 kind、schema_version、policy_id、policy_version、min_app_version、有效期和文件清单。
- 只允许 exact_email 匹配；地址规范化、去重、格式校验在边界完成。
- 规定未知字段、未知归档文件、绝对路径、路径穿越和重复文件的处理。
- 定义稳定错误码：POLICY_UNAVAILABLE、POLICY_INVALID、POLICY_EXPIRED、POLICY_INCOMPATIBLE、POLICY_SIGNATURE_INVALID。
- 规定应用版本与策略版本的比较逻辑，拒绝静默降级和任意字符串比较。

**测试：**

- 合法最小包、缺字段、错误类型、过期、未来签发时间、版本不兼容、重复地址和非法地址。
- 合成域名全部使用 example.test 或 example.invalid。

**门禁：**

- schema 能独立校验，不依赖 Coremail、配置文件或浏览器。

## 任务 2：实现私有归档打包、验签和安全解包

**新增：**

- src/policy/archive.js
- src/policy/signature.js
- src/policy/pack.js
- scripts/policy-pack.js
- test/policy-archive.test.js

**修改：**

- package.json
- bin/zy-mail.js

**实现：**

- 使用已有跨平台 ZIP 能力；不在私有包中执行任何脚本。
- policy pack 只接受仓库外的私有源目录和输出路径。
- 生成 manifest、文件摘要和可选 Ed25519 签名。
- 解包前验证归档大小、条目数量、固定文件 allowlist、路径安全和重复条目。
- 拒绝符号链接、未知扩展、嵌套归档、脚本文件和超过上限的单文件。
- 签名私钥只从受控的本机密钥文件/密钥环读取，不出现在参数、日志或归档中；未签名只允许显式开发模式，生产安装默认要求签名。

**测试：**

- 正常 pack/读取；
- 路径穿越、绝对路径、重复文件、伪造扩展名、超大归档、未知文件；
- 摘要不一致、签名错误、错误 key id；
- 输入或输出位于工作树时拒绝。

## 任务 3：实现本地版本存储、安装、更新和回滚

**新增：**

- src/policy/store.js
- src/policy/loader.js
- src/policy/recipient-policy.js
- test/policy-store.test.js

**修改：**

- src/paths.js
- 现有跨平台文件权限/锁工具（按实际调用点选择）
- bin/zy-mail.js

**实现：**

- 在 ~/.zymail/policies/versions/ 保存版本化目录。
- 使用临时目录、同文件系统原子 rename 和 current.json 指针。
- Unix 使用目录 0700、文件 0600；Windows 设置仅当前用户可读写的 ACL。
- 安装时先完整校验，再切换当前版本；更新失败保持原版本。
- 至少保留一个已验证历史版本，支持 policy rollback。
- 使用维护锁，防止 WebUI、CLI 和并发更新同时改指针。
- loader 返回不可变快照；不把可变 Set 暴露给发送调用方。
- 从公共安装包所在目录按固定文件名自动发现私有包；发现后静默安装并在最终状态中报告版本和验签结果。
- 没有私有包时不新增交互式地址录入；doctor 显示 policy_ready=false，send_ready=false，并给出唯一安装命令。

**测试：**

- 首次安装、重复安装、更新到更高版本、拒绝降级、回滚；
- 中途写入失败、磁盘临时文件残留、权限错误、锁竞争；
- 当前指针损坏时不自动选取未校验目录；
- 安装后重启和 WebUI 进程重新读取。

## 任务 4：接入发送保护并实现 fail-closed

**修改：**

- src/constants.js
- src/security/approval-token.js
- scripts/pipeline/send-mail.js
- 相关 CLI 预览/确认模块
- test/approval-token.test.js
- test/send-approval-cli.test.js
- test/recall-approval-cli.test.js（若共用审批边界）

**实现：**

- 删除源码内固定地址集合。
- 保留 isProtectedRecipient 的调用语义，内部改为读取当前策略快照。
- normalizeSendRequest 在策略不可用时抛稳定错误，不把异常转换成 false。
- 命中保护策略继续生成 force_required=true。
- 普通发送和 --force 的职责保持不变；--force 不能绕过策略错误。
- 日志、错误、预览和飞书通知只显示状态码和动作建议，不显示地址集合。
- 保持回复邮件必须传递原始 api_mid 的现有线程规则，不把策略改造混入回复逻辑。

**测试：**

- 合成地址的 bare/display-name/case-insensitive 精确匹配；
- To、Cc、多个收件人和重复收件人；
- 普通地址、命中地址、名单为空但策略有效；
- 缺失、过期、篡改、不兼容策略；
- --force 对命中地址有效，对策略不可用无效；
- CLI 预览和实际发送都使用同一策略快照。

## 任务 5：迁移组织 profile 和现有名单

**前置条件：** 任务 1–4 的测试通过；用户明确批准迁移本机私有数据。

**动作：**

1. 从当前源码版本读取现有保护名单，仅在本机仓库外生成私有源目录。
2. 生成首个私有包，完成摘要/签名校验和匹配行为对照。
3. 将公共安装包和私有包放入仓库外的内部配套目录，验证安装器自动发现。
4. 安装私有包并验证 policy status。
5. 将当前运行时切换到策略快照。
6. 为老用户保留一次性旧安装包迁移：已有 current policy 直接复用；仅在没有 current policy 时从旧安装包读取并立即写入版本化私有存储。
7. 删除源码中的固定集合、真实显示名和真实样例。
8. 如果公共包需完全通用化，将组织 profile 一并迁移到 product-profile.json；否则将保留项登记为发布扫描 allowlist。

**禁止：**

- 不把私有源目录复制进仓库；
- 不把私有包加入 package.json.files；
- 不把地址放入 shell 历史、测试快照、commit message 或最终报告；
- 不把私有包作为 GitHub Release asset 或 Actions artifact 发布；
- 不在迁移失败时删除旧源码名单；先恢复并报告阻塞。

**验收：**

- 迁移前后对合成等价输入的分类和发送确认结果一致；
- 新用户配套目录安装不增加交互式地址录入；
- 老用户有策略或可迁移旧安装时不需要重新输入密码、2FA 或增强配置；
- 私有包可独立安装，源码不再包含固定名单。

## 任务 6：全仓库脱敏和历史样例清理

**范围：**

- src/、bin/、scripts/、test/
- docs/、issues/、templates/、skill/
- README.md、CHANGELOG.md、AGENTS.md、CLAUDE.md
- 生成的 HTML、SVG 和构建配置

**动作：**

- 真实邮箱、姓名、邮件标识、Coremail 标识、业务主题/正文、凭据样式替换为合成值。
- 批量测试改用 example.invalid 和稳定的测试用户标识。
- 凭据脱敏测试使用 TEST_* 哨兵值，并保留“必须遮蔽”的断言。
- 组织专属 host、service、label 按公共包发布范围决定是否迁移到 profile；不在代码和文档中散落复制。
- 为历史设计文档补充“已脱敏/已替代”的状态说明，避免新的文档继续复制旧样例。

**验收：**

- 扫描结果仅保留合成地址、保留的公共产品值和明确登记的测试规则。
- 文档示例可直接复制运行但不会指向真实收件人或真实邮箱。

## 任务 7：实现公共发布物清单和 GitHub Actions 隔离

**新增：**

- scripts/public-release.js
- test/release-workflow.test.js
- test/public-artifact-boundary.test.js

**修改：**

- .github/workflows/ci.yml
- .github/workflows/release.yml
- scripts/build-release.js
- scripts/validate-skill.js
- scripts/verify-release.js

**实现：**

- 在单一公共模块中生成和校验公共 artifact 清单，拒绝未知文件和私有包命名模式。
- build-release.js 只从公共 allowlist 生成用户包、源码包和校验文件；不从整个工作树收集。
- CI 的 release-dist 只包含公共文件，命名和路径固定。
- release.yml 的 publish job 只上传公共清单中的文件，不使用 find dist、通配全目录或未审核目录。
- workflow 不执行 policy pack，不设置私有签名密钥，不读取组织专属 deny patterns，不上传私有 Actions artifact。
- workflow 中的策略测试只使用临时合成数据，测试结束后删除。
- GitHub Release 的标题、说明、manifest 和校验和不出现私有包状态以外的私有信息；不宣传私有包下载地址。

**测试：**

- 解析 ci.yml 和 release.yml，确认存在公共清单检查，且不存在全量上传、私有包路径和 policy pack 调用。
- 在隔离 dist/ 中加入合成的私有包、密钥和运行数据，确认公共清单拒绝或排除。
- 确认 GitHub Release 预期只包含公共制品，公共 manifest 与实际上传清单一致。
- 运行 npm pack --dry-run，确认 npm 包同样不含私有包和运行数据。

## 任务 8：强化 npm、用户包、源码包和 Windows 包发布门禁

**新增：**

- scripts/scan-sensitive.js
- test/sensitive-scan.test.js
- test/release-sensitive.test.js

**修改：**

- package.json
- scripts/build-release.js
- scripts/validate-skill.js
- scripts/verify-release.js
- .gitignore
- Makefile（仅在需要增加公共检查入口时）

**实现：**

- npm files 使用明确清单，不再把 Agent 规则、内部文档和无关工作树文件带入公共包。
- 源码归档基于 Git 跟踪文件/明确 allowlist 构建，排除 .git、运行数据、下载目录、临时输出、私有包、私钥和本地 profile。
- 让 validatePublishedArtifact 扫描整个发布根，而不是只扫描 skill/。
- 四类最终产物都运行敏感信息扫描；扫描失败返回稳定文件级报告且不打印命中原文。
- 扫描器提供保留规则编号和受控 deny patterns 输入，避免把组织内部 denylist 反向写进公共源码。

**测试：**

- 把合成敏感值注入临时发布根，确认拒绝；
- 放入 example.test、example.invalid 和允许的公共值，确认通过；
- 在工作树的 data、downloads、私有包目录放置哨兵文件，确认不进入源码包；
- npm pack --dry-run、用户包、Windows ZIP 和源码归档逐一检查文件清单。

## 任务 9：更新安装、运维和 Agent 文档

**修改：**

- README.md
- docs/INSTALL.md
- docs/QUICK_START.md
- docs/DEVELOPMENT.md
- docs/USER_GUIDE.md
- skill/SKILL.md 及其相关 references
- AGENTS.md 中与发布边界有关的说明
- CHANGELOG.md

**文档必须说明：**

- 公共包和私有数据包的职责；
- 首次安装 policy install、更新 policy update 和状态检查；
- 私有包保存位置和目录权限；
- 私有包人工分发的审批边界；
- 策略缺失/过期/验签失败时为什么停止发送；
- 回滚流程；
- 密码、Session、Cookie、邮件数据不由策略包承载；
- 私有包不进入 Git，公共发布物不会自动携带它。

**测试：**

- 文档示例不含真实样例；
- 命令引用与 CLI 帮助一致；
- docs build、skill validator 和发布文档检查通过。

## 任务 10：验证、隔离构建和交付

**验证顺序：**

1. 策略 schema、归档和存储 focused tests；
2. 审批、发送、CLI 和 WebUI 相关 focused tests；
3. 全量 Node/WebUI tests；
4. npm run verify；
5. 敏感信息扫描；
6. npm pack --dry-run；
7. make dist 或等价 release build；
8. 在隔离目录运行 npm run release:verify；
9. 检查四类公共产物的文件清单、摘要和扫描报告；
10. 静态审查 ci.yml/release.yml 的公共清单和无私有输入约束；
11. 在受控工作站单独验证私有包 pack/install/update/rollback，不把结果上传 GitHub；
12. 检查 git diff --check、工作树变更和未跟踪文件。

**交付证据：**

- 测试命令、退出状态和关键结果；
- 公共包不含私有数据的文件清单；
- 私有包版本、摘要/签名状态和安装位置（不展示名单）；
- GitHub Actions 只发布公共包的验证结果和公共 artifact 清单；
- 迁移前后策略行为对照结果；
- 未执行的历史 Git 清理及其原因；
- 任何仍需用户手工完成的私有分发步骤。

## 回退方案

- 代码切换前：保留已验证的旧运行包和当前私有包。
- 策略更新失败：保持旧 current.json，不删除旧版本。
- 新策略行为异常：执行 policy rollback 到上一已验证版本。
- 公共发布失败：不发布产物，修复扫描/打包问题后重新构建。
- GitHub Actions 误收集未知文件：让公共清单门禁失败，不允许手工在 workflow 中放宽为全目录上传。
- 发现历史泄露：暂停公开发布，单独启动历史清理和凭据轮换评估。

## 完成定义

只有满足以下条件才可称为完成：

- 设计中的公共/私有边界已经落到代码、schema、CLI、文档和发布物；
- 真实敏感内容从当前 Git 树和公共发布物移除；
- 私有包在仓库外可安装、更新、回滚；
- GitHub Actions、Actions artifact 和 GitHub Release 均只包含公共制品；
- 发送保护在正常和故障状态均有测试证据；
- 发布构建不再打包整个工作树；
- 所有验证结果与结论范围一致；
- 历史 Git 清理若未获批准，明确标记为后续独立事项。
