# Zy-Mail 发布与用户旅程 Goldfish 复核

2026-11-25 核验。审查对象为 [Zy-Mail 版本发布、安装与更新用户旅程](../../specs/release-install-user-journeys.md)，源码基线 `1d67cf43`。五阶段采用独立 Goldfish 会话，覆盖两条发布旅程、两条首装旅程、两条更新旅程及对应实现契约。

## 主要修正

| 优先级 | 原卡点 | 已写入规格的处理 |
| --- | --- | --- |
| 阻断 | 晋级前验收依赖尚未切换的正式标签 | 保存精确版本并由隔离验收环境复核原授权、脚本、签名和包。实际用户使用正式标签，写后再次用真实命令验证。 |
| 阻断 | Folib 只有企业发布权限时，离线路径仍可能要求用户在线入口 | 建立独立离线前置检查。企业发布者认证精确回读并签发离线清单，IT 验签、预置停用策略、交给当前用户安装。 |
| 阻断 | 用 `write_intent` 判断是否开始切换会漏掉已变化的活动库 | 从最早切换意图开始走本机恢复。区分尚未切换、已切换且业务写关闭、已开放业务写三个状态。 |
| 重要 | 新脚本无分发阶段、首次写后失败无旧标签、双渠道错峰影响项目锚点 | 脚本有独立静态交付和摘要回读。晋级对账可补回执、续跑或冻结。首次失败撤标。每个渠道保留自身交付区间，项目锚点只有一位负责人。 |
| 重要 | 已部署但邮箱页关闭，企业脚本组策略可能中止后续步骤 | 本机部署回执保存原作业和继续入口。Windows 按有效策略验收全执行链、普通账户以及计划任务重新启动。 |
| 重要 | 撤回、重签、切换离线或错用其他渠道入口会丢失原授权边界 | 正式候选切换前重新确认授权。目标变化重新确认。IT 按设备切换策略，已切换的作业先本机恢复。 |

## 最佳实践核对

| 依据 | 方案中的用法 |
| --- | --- |
| npm 包发布和可变 `dist-tag` | 精确版本与字节不可改写，按目标仓库验收原 tarball。把用户发现指针与制品分离，先验收再在单一写入边界操作。 [npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/) · [npm dist-tag](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/) |
| npm 路径限定凭据及 HTTP Basic 边界 | Folib 既有认证 HTTP 写入限企业发布身份和仓库路径。普通用户 HTTP 读取保持匿名。认证读取使用受保护的 HTTPS 或企业离线交付。 [npm 凭据作用域](https://docs.npmjs.com/cli/v11/configuring-npm/npmrc/#auth-related-configuration) · [RFC 7617](https://www.rfc-editor.org/rfc/rfc7617.html#section-4) |
| 更新信任独立于制品传输 | 从企业可信渠道取得初始信任，HTTP 清单绑定精确索引、序号、短期有效期和最低版本。借鉴 TUF 的信任、时效和回退模型，公开记录被缓存的有效旧指针以及紧急撤销边界。 [The Update Framework](https://theupdateframework.github.io/specification/latest/) |
| Windows 组策略与应用控制 | 仅在企业实际生效策略允许的设备开放对应入口。以当前普通用户身份，验证从引导到应用、浏览器组件和计划任务的完整链。 [PowerShell 执行策略](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1) · [Windows 应用控制](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/app-control-for-business/design/script-enforcement) |

## 追溯

| 报告与发现 | 处理位置 |
| --- | --- |
| [初始高层审查](zoom_out_report.md) Z1–Z7，I1–I4 | 规格第 2、3、4、5、6 节，分别覆盖两种交付、不可变脚本、发布基准、信任、登录及先行预检 |
| [理解测试](comprehension_report.md) C1–C6 | 规格第 2、3、4、5 节，覆盖入口、单次授权、归档、故障分类和登录接力 |
| [旅程设计审查](critic_report.md) D1–D5，S1–S5，W1–W2 | 规格索引和第 1、2、3、5 节，覆盖真实交付状态、健康检查、固定候选和旧版接入 |
| [中期复核](intermediate_zoom_out_report.md) M1–M4 | 规格第 2、4、5、6 节，覆盖撤回、重确认、在线转离线、本机恢复和链接 |
| [实施就绪审查](implementation_readiness_report.md) R1–R4，B1–B4，T1–T2 | 规格第 3、4、5、6 节，覆盖隔离验收、离线签发、保护策略、物理切换、恢复状态和角色 |

## 真实开放门禁

当前证据为文档审查、现有源码和既有 MegaCube 开发通道记录。公网正式发布、Folib 企业读写和 Windows 冷机验收须在真实目标环境分别取证。Folib 受管 HTTP 在线的准入需要匿名只读、可信引导、可达冷机运行时及实际普通用户回执。只有认证 HTTP 时，可按独立门禁开放软件中心交付。同样的六条旅程须在计划开放的平台出具证据。 [项目验收清单](../../specs/release-install-user-journeys.md#6-实施清单和验收)
