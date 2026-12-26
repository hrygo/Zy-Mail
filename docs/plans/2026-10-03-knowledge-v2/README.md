# Zy-Mail 知识模块 V2 实施包

**面向人类与 Agent 的同一知识内核；知识及受控工作区 38 → 7 张普通表，减少 81.58%。**

> **本包已于 2026-10-04 完成实施**（T00–T31 全部 `passed`），成果经 `8bb229e` 合入 `main`。
> 下列方案正文按实施前的原始状态保留，不再更新。实施结论以
> [`implementation-report.md`](../../reports/2026-10-03-knowledge-v2/implementation-report.md) 与
> `docs/reports/evidence/2026-10-03-knowledge-v2/acceptance.json` 为准；本包 `AGENT_START_HERE.md` 仅作追溯入口。

这是基于用户上传 `zymail-1.17.12-source.tar.gz` 的源码审计、产品/架构设计与可执行参考资产。不是已经完成的产品补丁，也不是可以直接对生产运行的数据迁移器。

## 阅读入口

| 文件 | 作用 |
|---|---|
| `AGENT_START_HERE.md` | 执行 Agent 的唯一启动入口、固定边界和恢复规则 |
| `01-总体方案与用户旅程.md` | 现状证据、六个人类旅程、四个 Agent 工具、目标架构 |
| `02-数据模型与迁移映射.md` | 七表字段与约束、38 张旧表逐表映射、跨模块外键 |
| `03-Agent逐任务执行手册.md` | T00–T31，读写路径、实现步骤、命令、证据与停机条件 |
| `04-离线迁移与切换Runbook.md` | 备份、离线转换、对账、切换、故障恢复和回滚边界 |
| `05-测试与发布验收矩阵.md` | 80 个必须场景、11 个发布门禁 |
| `06-接口与关键算法实施细则.md` | 输入输出、授权、CAS/幂等、索引预算、旧作业精确映射 |
| `tasks.json` / `scenarios.json` / `acceptance.json` | 可机器读取的执行状态；初始均未开始/未验收 |
| `contracts/` | 19 份 JSON Schema、四工具清单、业务不变量、合成示例 |
| `sql/` | 7 表知识 DDL + 44 表保留核心基线；合计 51 张 |
| `tests/` / `tools/` | 可现在执行的参考验证、只读结构检查、基线生成与契约校验 |
| `evidence/` | 原始 schema、代码摘录、七项问题复现及迁移映射；运行输出仅保留本地 |

## 基准及计算口径

版本 1.17.12；包内声明 revision 为 `c6a31c1b972a277af53c6abd3456f5478c70e5ba`，不是远端校验结果。

上传归档 SHA-256：`7899c2b17defbf0e335cc6fede803c4acb625834cf10db4e24228f6f1c1f2c85`。

31 个迁移实际建库后：82 张应用基础表，其中知识及完整受控工作区域 38 张、其他业务 44 张。V2 是 **38→7，81.58%**；整库是 **82→51，37.80%**。不把整库说成减少 80%，不把表数说成文件体积降幅。邮件自己的 FTS 单独计数，知识 V2 不使用 FTS/shadow table。

## Git 保存范围

Git 保留方案、契约、参考 SQL、测试与工具，以及验证工具依赖的静态基线证据。
`evidence/*.log`、`evidence/*-results.json` 和 `evidence/kit-validation.json`
属于本地运行输出，不纳入版本管理。已有输出不能替代当前代码的重新验证。
`MANIFEST.sha256` 校验 Git 中保留的文件，不再包含上述运行输出。

干净检出时先运行 `node tests/schema-smoke.mjs`，生成
`evidence/schema-smoke-results.json`，再运行 `python tools/validate-kit.py`；
后者会读取前者的结果，并生成本地 `evidence/kit-validation.json`。

## 现在能够运行的验证

下面只使用参考脚本和隔离数据库，不对用户实际数据库进行迁移。`SOURCE_ROOT` 指向解开的源码目录；所有命令从本实施包根目录运行。其中 `evidence/reproduce-baseline.mjs` 面向实施前上传的 1.17.12 源码快照运行；脚本与任务清单中的 `src/services/knowledge-entries.js` 等实现期路径已在后续代码清理中退役，不适用于当前仓库 HEAD。Node 当前验证环境为 22.16.0，SQLite 3.49.1。

```bash
node tests/schema-smoke.mjs
node tests/source-compatibility.mjs "$SOURCE_ROOT"
node evidence/reproduce-baseline.mjs "$SOURCE_ROOT"
python tools/validate-kit.py
```

前三项只依赖 Node 内置模块。Python 校验需要 `jsonschema` 与 `referencing`；缺依赖时在隔离环境安装，不能把安装失败当作测试通过。参考脚本会更新本包 `evidence/` 中自己的结果文件，**不改变**产品任务/场景/验收状态。

如已有完成实现后构建的 V2 隔离数据库，可只读检查：

```bash
node tools/check-schema.mjs /absolute/path/to/staging.sqlite
```

该检查不触发 lazy 初始化；完整产品验收必须先实际运行 CLI/HTTP/MCP、worker、搜索、附件与投递入口，再检查是否复活旧表。

## 已验证与未完成

已完成：31 个旧迁移建库；7 项问题在原服务中隔离复现；27 项参考 SQL 测试；完整 51 表外键和完整性检查；旧初始化器拒绝 V2；当前 `backup()` API 与样例 rowid 顺序验证；19 份 Schema 引用/示例及 32 任务 DAG/80 场景完整性检查。

未完成：V2 业务代码、前端、三个适配层、完整产品测试、生产迁移、特定 Luna Agent 的执行评估。旧产品定向测试尝试为 32 通过、3 个测试文件因缺少 ajv 导入失败，依赖安装未完成，不能称原产品完整回归通过。

`sql/core-v2-baseline.sql` 的 `REFERENCE_ONLY_REPLACE_WITH_BUILD_SHA256` 和 `2.0.0-reference` 是明示的构建占位，T02 必须生成真实值；不能直接用于正式发行。Runbook 中的 `scripts/knowledge-v2/migrate.js` 等是 T21–T25 必须实现的命令合同，**本包不提供已完成的生产迁移工具**。

## 100% 完成的含义

32 项任务、80 个必需场景、11 个门禁在最终源码/构建上都有实际通过证据，并明确实际数据切换状态，才允许最终交付状态为通过。缺测试、全部 skip、只测 mock、依赖错误、用参考 DDL 成功替代产品链路成功，全部不能算完成。

本包为普通代码 Agent 提供固定决策、逐步实施与失败恢复路径；不声称对未知执行环境或指定模型存在未经测试的成功保证。
