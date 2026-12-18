# 知识模块 V2 执行基线

核验时间：2026-10-04 CST

## 源码身份

| 项目 | 执行值 |
|---|---|
| 工作树 | `~/Documents/Zy-Mail-worktrees/knowledge-v2` |
| 分支 | `codex/knowledge-v2` |
| 基线提交 | `34a2d9fb9b6e42157f1b25f73fb3996c65c051b7` |
| 产品版本 | `1.17.14` |
| 远端 | 当前仓库未配置 remote，不声明远端校验 |

实施包原始审计基线是 1.17.12、提交
`c6a31c1b972a277af53c6abd3456f5478c70e5ba`。当前执行基线在其后 21 个提交。
知识核心路径没有出现与 R01—R07 直接相关的实现变更；MCP 工具注册、CLI schema、
草稿服务和只读边界有后续改动，实施时必须按当前源码重新验证，不能直接套用
1.17.12 的行号或调用关系。

仓库根不存在 `build-info.json`。当前构建身份由 `src/release/build-info.js`
从版本、源码提交和 schema 指纹计算。T00 不创建伪造的根级文件，也不把包内声明的
revision 当作已由远端验证。

## Node 与 CI

本机实测 Node `v26.9.0`、npm `12.1.0`。产品运行最低版本仍为
`>=22.16.0`；现有 CI 已覆盖 Ubuntu/macOS/Windows 的 22.16.0、24.x，并在
Windows 覆盖 26.x。T00 不修改运行最低版本或现有多 OS 门禁。

## 测试隔离

`npm run test:knowledge-v2` 和 `scripts/knowledge-v2/test.js` 每次创建临时
`ZYMAIL_HOME`，清除嵌套 `node:test` 上下文标记，并拒绝真实 `~/.zymail`。
缺少任务测试、全部 skip、任一失败或依赖启动错误均返回非零。

`benchmark:knowledge-v2` 与 `validate:knowledge-v2` 在对应任务实现前必须非零退出，
不能以占位成功进入后续验收。

## T00 裁决

- 当前 1.17.14 Git 基线取代 1.17.12 源码包作为实施基准；方案约束不变，受影响路径按当前代码复核。
- 构建身份使用现有 `src/release/build-info.js`，不新增根级 `build-info.json`。
- 任务证据写入 `docs/reports/evidence/2026-10-03-knowledge-v2/Txx/`：结构化回执 `result.json` 随每个任务的原子提交保存；
  原始 `test.log` 每次测试都会重新生成，只保留在本机，不入库。
