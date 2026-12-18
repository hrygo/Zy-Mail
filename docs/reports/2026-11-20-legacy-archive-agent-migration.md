# 窗口外旧版归档安装与 Agent 数据迁移验收

2026-11-20（北京时间）以 `1.17.14` 为来源、MegaCube `development/dev` 的 `1.19.7` 为目标。Ubuntu 隔离环境实测先归档再安装，本机 macOS 隔离区用该次归档实测 Agent 迁移。全程使用预置私服只读身份及合成邮箱，免输密码和手动配置。

## Ubuntu 24.04 ARM64 归档安装

- 签名索引的最低支持来源为 `1.18.0`。启动器识别实际 `1.17.14`，从 MegaCube 公网取 `1.19.7`，安装事务记录 `archive_old_data=true` 和 `install_method=npm`。旧版 systemd 用户单元的工作目录引号在隔离环境内修正，以便旧服务按原方式启动。
- 监测到验证通过的 SQLite backup API 快照时，活动 CLI 仍为 `1.17.14`。备份通过完整性检查，保留两封邮件和一个附件，包括 WAL 中已提交的记录。随后活动 CLI 切到 `1.19.7`，新版 SQLite 库为 epoch 2，邮件和附件均为 0。systemd 用户服务已启用并运行，工作台健康端点返回 `ok`。
- 外层启动器因合成邮箱 TLS 校验返回 `UPDATE_INSTALL_HANDOFF`、退出码 10。沿同一签名制品及作业用随包安装器续跑，仅对隔离子进程加测试 CA。最终退出码为 0，启动器回执为 `status=ready`、`data.completion=ready`，`zy-mail doctor --online --json` 返回 `overall=ready`。回执包含 `migration_handoff.status=pending`、数据库及清单路径和可复制的提示词。

| 验证对象 | SHA-256 |
| --- | --- |
| `1.19.7` 签名索引 | `6bbd6f4e20750745582c52b643953425a8e56f39eb211bb5d663b831948ef40f` |
| `1.19.7` 标准制品 | `f6cb8a8c2aadea68b0c1688ad96e7a9d1e184e6e984bc2222703e3d802e45c7b` |
| 归档数据库 | `ea4dd49f6430a427bfc08432f1bf5470fc405c2b6d23c37f2db3288689fdd1bc` |

## macOS ARM64 实际迁移

复用已验证的原生 `1.19.7` 测试运行时，先备份新版空库，再从同一份 Ubuntu 归档的副本试迁。随包工具完成归档副本的计划、备份、转换、暂存和对账，14 项核对及 10 个演练场景通过，外部写入为 0。随后按 `activate → accept → enable-writes` 启用通过核验的数据，最终状态为 `writes_enabled`。

| 邮件 | 迁移后实际库核对 | 纯文本正文 SHA-256 |
| --- | --- | --- |
| `Archive test old mail one` | 主题、纯文本及 HTML 正文、收发字段一致，仍关联 `legacy-evidence.txt` | `0ddaa38ed26a68b59785b08bebfd73d62a5a9c6b1e1fec485facc6c362fa5d8a` |
| `Archive test old mail two` | 主题、纯文本及 HTML 正文、收发字段一致，附件关联与旧库一致 | `0475bfc2e696af479a069c5b4a8366038e0c73274b96e7f740c1350b010c34b9` |

附件 `legacy-evidence.txt` 共 66 字节，以 `attachments.email_id` 关联原邮件身份。迁移后文件逐字节一致，SHA-256 为 `b2f3fcb9272c70521e31a38d8298afba7d0ab334da85e2df508a26d825c6b27d`。活动库完整性检查为 `ok`，外键违规为 0。

隔离 launchd 服务已注册、启用并健康运行。实际执行 `zy-mail doctor --online --json`，退出码为 0，`overall=ready`、`migration_state.status=current`，邮箱状态为 `ready` 且 `checked_online=true`。在线探测使用本机 HTTPS 合成邮箱。

验收结束后停止隔离服务和测试邮箱。原备份保留在原处，9 个文件的 SHA-256、大小、修改时间和 inode 均与迁移前一致，新版库的迁移前快照也保留。 [发布 Skill 与复制提示词](../../.agents/skills/zymail-megacube-release/references/legacy-archive-agent-migration.md#可复制的迁移提示词)
