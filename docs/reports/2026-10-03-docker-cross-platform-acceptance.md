# Docker 跨平台验收收口（2026-10-03）

核验时间：`2026-10-03T09:51:00.535249+00:00`。冻结源码：`482d3ea69695508a345593c5fd9f6c72fe4170c3`。
Linux 两架构、两个 Node 版本的四组验收已完成；整体接手目标仍未全部完成。
逐组回执、镜像摘要、日志 SHA256、恢复证明与制品校验见
[机器可读记录](2026-10-03-docker-cross-platform-acceptance.json)。

## 实测范围

| 实际平台 | Node | 验收范围 | Node 结果（共 2276） | 主阶段耗时 |
|---|---|---|---|---|
| linux/arm64 | v24.21.0 | 完整门禁 13/13；WebUI 573/573 | 2275 通过 / 1 平台跳过 | 181.81s |
| linux/arm64 | v22.16.0 | Node 全量 | 2275 通过 / 1 平台跳过 | 158.95s |
| linux/x64 | v24.21.0 | 完整门禁 13/13；WebUI 573/573 | 2275 通过 / 1 平台跳过 | 1296.43s |
| linux/x64 | v22.16.0 | Node 全量 | 2275 通过 / 1 平台跳过 | 1013.91s |

各组失败和取消均为 0。唯一允许跳过的用例是
`macOS keepalive install waits for launchd bootout to finish`：它明确仅在 Darwin 运行，
本轮没有伪造平台或删除该测试。此前 macOS 证据继续保留，不能把它改写为本提交的全量验收。
amd64 在 Apple silicon 的独立 Colima VM 中通过 Rosetta 模拟，耗时不用于原生 Intel 性能判断。

引擎为 Docker `29.5.2`，context 为 `colima-zymail-acceptance`。
测试容器使用 UID 1000、断网、无主机挂载、全部 capability 禁用和 no-new-privileges。
未复制个人配置、凭据或邮件数据；每组使用独立应用目录及合成数据库。

## 独立制品核对

两架构共享 `build_id=sha256:993a5c51737c5900473f83ab7066c742`、源码 revision 与
`schema_max=031-cli-ui-approval`，schema 指纹一致。
每架构均实际核对了三处内嵌身份与 manifest、五条 SHA256SUMS，以及源码包 976 个
文件与该 Git 提交的逐字节一致性。Unix 启动脚本权限为 `0755`。
npm、Unix/Windows 用户包排除 `scripts/agent-eval/**` 和 `scripts/run-agent-trace-eval.js`，
源码包保留；各用户包内嵌的 npm tarball 与其独立 npm 制品字节一致。
跨架构的整个归档文件并未宣称逐字节相同，各自校验值分别保留。

这些是无个人内部配置的验收制品，保存在原始证据目录中；主仓已有 `dist/` 未覆盖，
未执行打标、推送或正式发布，也未前进正式发布状态。

## 发现与修复

| 本地提交 | 问题与结果 |
|---|---|
| `961a72b` | Linux 下 `/proc` 不可写夹具使递归建目录挂起；改为临时目录中的普通文件阻断父目录，继续验证失败容忍和原文件保留。 |
| `f0cb6ac` | 测试依赖本机 codex、混用凭据平台及依赖 bsdtar 宽容匹配；外部 CLI 边界使用替身并保留失败拒绝，凭据后端一致，归档读取唯一真实 header。 |
| `ed2be6a` | 新建空 npm cache 的验收依赖网络，无法在断网容器完成；增加显式公开缓存种子，将 `_cacache` 复制到隔离目录并强制 offline，默认安装契约保留。 |
| `482d3ea` | 旧静态断言强制 npm 始终联网；改由执行隔离上下文的测试校验在线默认与显式离线选项。 |

早期失败、定向回归和中断记录均独立保存。冻结 `482d3ea` 后的首轮 amd64 全量验收触及 20 分钟时限，
未完成，因此不计作通过；只调整验收脚本为 45 分钟有限时限后重跑 amd64 两组，
已通过的 arm64 结果保留。本次时限调整前后，产品源码均固定为 `482d3ea`。

当前用户安装包没有生产 node_modules，正常新机器安装依照 `docs/INSTALL.md` 需要联网。
本轮镜像构建时联网准备公开 npm 依赖和 Chromium，随后容器断网，安装校验使用预备缓存。
这证明依赖与浏览器已预备条件下的离线验收，不能称作全新机器完全离线安装。
缺失或不完整缓存不会自动退回联网。Release SOP 已对齐该有效契约。

相对 macOS 已验基线 `19551f7`，`bin/src/skill/skill-mcp/contracts/webui` 的 Git 树一致；
`scripts` 因验收器变化而不同。树哈希核对记录已随原始证据保存，历史 macOS 证据与
本轮 Linux 冻结身份分别标注。

## 恢复与本机保护

四组均验证了真实 SQLite WAL 安全备份、030→031、升级前后恢复与批准/投递历史保留。
恢复后的相同请求维持 unknown，新请求不能复用 consumed 批准；会话工厂与远端发送调用均为 0。
旧 `3ec76ef` 实际源码 CLI 返回 UNKNOWN_MIGRATION，数据库哈希不变。
旧 CLI 使用当前依赖锁文件，不是已发布旧安装器二进制的验收。

本轮未挂载本机邮件库。此前 3172 个文件及 102 张表恢复一致的结论继续引用
[本机数据恢复记录](2026-10-03-local-data-restoration-acceptance.md)，不将合成库恢复替代实库恢复。
未永久升级本机运行版，未清理四条旧 pending 测试记录，未真实发信或启动付费模型批次。
此前本机恢复报告记录的旧运行版问题仍单独成项，本轮没有重新验收后台服务健康状态。

## 证据、清理与后续

原始日志、失败历史、公开缓存、制品与复现材料保存在：
`~/.local/state/zy-mail/docker-acceptance/20261003T082429Z`（目录 `0700`、文件 `0600`）。
索引包含 1669 个文件，`evidence-index.json` 的 SHA256 为
`b8cbe6f894b2f006a48e1f0cfef26a39da091a2be2879f8f6a9ad13be909b114`。
专用 Colima profile 已停止，默认 Docker context 仍为 `desktop-linux`；镜像、容器与数据保留，
未执行全局清理，未注册测试 VM 自动启动。

下一验收顺序为 Windows 原生 Node22/24 与 PowerShell 安装、系统服务及 Credential Manager；
随后在真人在场时完成受保护 UI 批准及已明确指定邮件的 Coremail 回读。
Linux 原生 systemd/Secret Service 集成亦未由本次容器覆盖。
永久运行版升级、模型实验预算和实际记录处理继续独立成项；R1 职责拆分及 R2 知识域排期保持原计划。

> 🧠 **From Hindsight memory (Zy-Mail UI 人工批准闭环与内部评测工具分发边界)** — 历史页面将 Linux/Windows 验收列为未执行。当前 Linux 范围以本报告实测更新；Windows、真人 UI 与真实投递仍无本轮通过证据。
