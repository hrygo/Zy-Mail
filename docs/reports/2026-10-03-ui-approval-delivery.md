# UI 人工批准与内部评测分发交付记录

日期：2026-10-03。分支 `feat/agent-entry-profiles`。
用户已授权核心修复及本地提交，并采纳 UI 批准与同仓内部模块边界。
本文保留 `a66ecf9` 的 UI 实现验收与实际数据库事件记录。
后续量具及运行时兼容修复的当前验收见
[补充审查与当前验收](2026-10-03-eval-closure-acceptance.md)；
历史 `cf0e25c` 或本文件的绿灯不用于证明后续变更通过。

## 产品与实现

CLI 保留为草稿内容及投递请求入口，批准只经已有受保护的 UI 审阅路由。
preview 不签发 token/handle，send 用已批准请求 ID 与稳定幂等键进入共享 grants/attempts/delivery。
旧 token/handle/approved/confirm/force 路径在任何输出模式均拒绝。
旧 send 从重复远端投递实现收敛为内容适配器，使用共享附件导入、主题继承与草稿保护。

agent-eval 保持同仓内部模块，安装包排除、源码包保留，职责拆分另排窗口。
不新增独立发布版本线、常驻批准服务或依赖。

## 本地提交

| 提交 | 内容 | 验证 |
|---|---|---|
| `3ec76ef` | 实际分发包排除内部评测模块及入口，源码包保留 | 制品测试2/2 |
| `5f77291` | 031扩展 cli_send；保留父子表历史、FK、索引和触发器 | 定向35/35，故障原子回滚 |
| `00c449f` | CLI共享投递、契约与文档 | 定向102/102、导入与类型检查通过 |
| `4e87f72` | 指南、模板、安全参考与隔离事件记录 | 文档相关19/19 |
| `56b9c10` | 行为门禁使用真实CLI与隔离库 | 行为测试4/4、合成评估通过 |
| `ea6e3be` | 目标探针与UI来源标签 | 目标28/28、argv7/7、组件52/52 |
| `a66ecf9` | 全量契约断言对齐UI批准、031水位与迁移checksum | 定向48/48、类型/Skill通过，完整验收见下 |

## 验收证据（历史 UI 基线）

- 真实 CLI 解析器与临时 SQLite 验证旧路径无远端写、pending不能建立投递attempt。
- 真实受保护 HTTP 路由与合成 session 验证无会话401、批准身份来自服务端会话、
  并发至多一次、过期批准不消费、unknown同键重放不发送。
- 2026-10-03 11:44:45–11:50:14（北京时间），临时`ZYMAIL_HOME`中执行
  `npm run verify`，退出码0、13/13通过，门禁耗时328.76秒（包装运行328.94秒）。
  Node2267/2267，WebUI57个文件、573/573，零失败、零跳过。
  环境为本机macOS、Node`v26.9.0`；不是Node22/24实机兼容验收。
- 首轮全量门禁在10条旧契约断言处失败，已经更新为UI批准、031水位与当前帮助预算；
  保留旧迁移硬编码checksum和撤回独立确认保护，没有删除失败测试。
- 模块导入、类型、Skill源与生成副本、契约、升级边界、发布闭包、行为门禁、
  19个入口探针、全量测试、WebUI/文档构建与实际发布包验证均通过。
- 安装验收回执`sqlite_runtime`、`chromium_launch`、`skill`均`ready`，
  内嵌策略`embedded-profile-policy-ready`；`agent_status=needs_user_action`，
  不把隔离安装探针宣称为用户实际安装完成。

### 固定源码与实际制品

构建源码提交：`a66ecf92a28ead8181305d1bffff45bb2b528b3e`。
后续验收报告提交仅记录结果，不能替代该构建提交。
2026-10-03 11:50:59（北京时间）直接读取实际制品并核对：

| 字段 | 值 |
|---|---|
| version | `1.17.10` |
| build_id | `sha256:862ceab9ee484a83f5e19ebf2ee294b8` |
| schema_max | `031-cli-ui-approval` |
| schema_fingerprint | `sha256:7a9567ce4ddea885328f996f114bd422993ce1d0ff3340da30db9ca5013a2184` |

- Unix、Windows、源码包三处内嵌身份与manifest四方一致；安装包kind为`user`、源码为`source`。
- npm tarball不内嵌`build-info.json`，身份由清单承担。
- npm排除`scripts/agent-eval/**`及`scripts/run-agent-trace-eval.js`；
  Unix/Windows内嵌npm与外部npm逐字节一致，源码包保留上述路径。
- 源码包除生成的身份文件外，970个文件全部逐字节匹配固定提交的Git blob。
  `issues/`本在源码打包排除范围；他人未提交改动未混入验收制品。
- Unix一键入口权限0755；清单四个制品及其自身共5条SHA256校验全部匹配。
- 证据摘要见[验收JSON](2026-10-03-ui-approval-acceptance.json)。
  完整本机日志位于`/tmp/zymail-ui-full-verify-current.log`，摘要不代替保留的原始日志。
- 制品位于`dist/`，包含企业私有策略，未分发。准备过的固定提交验收工作树未改源码；
  归档工具因当前聊天的pin保护拒绝清理，工作树保持已附加状态。

## 测试隔离事件：实际数据库已受影响

旧 `test/send-mail-cli.test.js` 部分直接调用未设置隔离 ZYMAIL_HOME，
2026-10-03 10:43:43–10:43:47（北京时间）运行新适配器时，误用了实际数据目录。
实际 `schema_migrations` 显示031应用于 `2026-10-03T02:43:43.904Z`；
留下4个 pending cli_send批准请求及对应测试草稿。只读查询确认对应投递attempt为0。
没有执行真实发信，但「生产迁移未执行」的旧声明不再成立。

现已将这套测试每个用例强制隔离到临时目录，配置本地导入根并在结束清理；
后续 transport验证只用合成session。未修改实际数据库来掩盖事件。
2026-10-03 11:54:52（北京时间）以SQLite`mode=ro`和`query_only=ON`再次复核：
精确4条请求仍pending，对应请求及草稿的投递attempt为0，`quick_check=ok`、FK错误0。
此次仅只读核查，未撤销请求、未取消草稿、未改迁移记录。

精确目标（只读识别 actor=cli:send、purpose=cli_send与上述时间窗口）：

| 批准请求 | 草稿 | 核查状态 |
|---|---|---|
| `req_66afdd39105bf1356de72110cc02e8d0d5047e61` | `dr_thnnlo5xt6jfglcp4ojhawupg4` | pending |
| `req_8bdcd3de346850a7bb6fb07acb2946418b33934c` | `dr_kz25aw43ydd7ytdzzleizsldae` | pending |
| `req_f8fe8e722d8872e26294a48fbc4dc965cf84b831` | `dr_qjfuaaanpmemk6qymjubpzzvny` | pending |
| `req_b501abb9a5f119cfc20b889c63f2208415d106c3` | `dr_ht4qymfriluivqbu3bvycgp4yy` | pending |

建议清理方案待用户批准：先做WAL安全备份并核对4条记录及无attempt条件，
通过现有撤销批准服务和软取消草稿服务只处理上述目标，保留事件审计。
保留031迁移；不删除审批表、不覆盖原数据库、不以旧代码自动降级。
若用户要求schema恢复，另查停服务、备份和前向/恢复方案后评审。

## 限制与下一步

UI 与 Agent 共享本机浏览器/数据库权限时，产品路由不能提供独立真人身份证明；
调用方须遵守宿主权限隔离。测试证明受支持产品路径，未做真实用户UI点击及真实Coremail发送。
Linux/Windows实机、Node22/24实机与线上回读尚未验证。
无 push、打标、发布、模型实验或 last-formal-release状态前进。
实际数据清理/恢复须用户另行批准，不纳入核心代码授权。
