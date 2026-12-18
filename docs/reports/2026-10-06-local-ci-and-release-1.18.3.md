# 主干发布、本机安装与本地 CI 优化验收（1.18.3）

核验日期：2026-10-06（Asia/Shanghai）。本报告记录本地构建、安装和测试结果。

用户要求先合并主干，再发布、安装和优化；保留最新 `1.17.x` 安装包，供 `1.16.x` 用户桥接升级；日常本地 CI 尽量控制在 3 分钟内。用户已批准将包含最新知识 UI 的候选发布为 `1.18.3`。

## 主干与发行身份

`feat/release-upgrade-window` 已快进合并至 `main`，合并前升级、恢复与身份保护的 94 项定向测试通过。发行提交为 `fde9e3a82c4774c326cbf3cf19cfcb62ba200745`，本地 annotated tag `v1.18.3` 指向该提交。

| 项目 | 实际结果 |
|------|----------|
| 用户包版本 | `1.18.3` |
| source_revision | `fde9e3a82c4774c326cbf3cf19cfcb62ba200745` |
| build_id | `sha256:46cc6ee7465facfd342007da505d9670` |
| npm 包 SHA256 | `aff0b33f5bbc3818aedb4cd8e41c560b7b6f195a89fdd9db4b885bf4e5a9878e` |
| macOS/Linux 用户包 SHA256 | `44ce4bf7b85d09e8406bc2c2838a18e85d44eecfbaaea5d4e8dcff17a2652917` |
| 后续验收工具修复 | `4eab9ed`，只修改内部验收脚本和回归测试 |

安装包保持原构建身份，后续验收修复没有重打包或移动标签。本次为本地发行；未推送或更新正式分发标记。

## 知识 UI 与本机安装

源码中的知识 UI 没有回滚。原本机运行的是较早构建的 `1.18.2`，source_revision 为 `2ceef128e71f1f0392f574fa6890b8af442fb243`，build_id 为 `sha256:bdc3af0add17701d8734a23552f3e4f5`。同版本不同包保护阻止覆盖该安装，因此按用户批准升级为 `1.18.3`。

已从真实 macOS/Linux 用户包执行 `./install.sh --agent --json --no-open`，退出码为 0，随后核对 CLI、运行时身份、HTTP 静态资源及在线 doctor：

- CLI 为 `zy-mail v1.18.3`，运行时 source_revision、build_id 与发行包一致。
- HTTP 返回 `/assets/index-DON2c_FJ.js` 和 `/assets/index-D0h2QpGE.css`，字节与已安装运行时一致；包中 WebUI 编译文件已与主干构建核对。
- 安装前后知识为 9 条、12 个修订，条目 ID 与当前修订 ID 的 SHA256 均为 `613b2853335d1459a55ef00d67881ca24173170e76264943fe3ce59221d47854`。这证明本次核对的知识数量与身份保持一致。
- 在线 doctor 确认 `core_ready`、`profile_ready`、`policy_ready`、`send_ready` 为 true；原生 launchd 服务与本机健康检查通过，Coremail Session 在线。
- 安装回执仍为 `status=needs_user_action`、`phase=enhancements`；doctor 的 `overall=needs_action`、`enhancements_ready=false`。classification、Obsidian、飞书已就绪，既有 automation 配置仍需补齐或重新验证计划。因此不能把整体安装终态写成 `ready`。

## 桥接版本保护与迁移范围

完整 `1.17.14` 六件套已保护在仓库外：

`~/.local/state/zy-mail/bridge-releases/1.17.14`

包含 npm 包、macOS/Linux 用户包、Windows 用户包、源码包、`release-manifest.json` 和 `SHA256SUMS`。全部制品通过 SHA256 校验，新版本构建后再次校验通过。发布 SOP 已要求保留最新 `1.17.x` 桥接包，当前打包清理不会触及该目录。

`1.18.3` 的直接升级窗口为 `>=1.17.0 <1.18.3`；`1.16.x` 用户通过保留的 `1.17.14` 桥接。实际包来源矩阵覆盖 18 个来源版本、33 个来源变体，结果为 **33/33 通过**。创建当前版本标签后，独立来源分母检查及升级策略生成检查仍通过，当前目标标签不计入旧版本来源。

## 本地 CI 优化

新增 `npm run ci`，15 个任务并行调度。Node 测试默认使用 6 个进程，每个文件独立 HOME、ZYMAIL_HOME、npm 配置和缓存；子进程采用环境白名单，不继承邮箱密码或 API key。每项保留完整日志、退出码和耗时。

| 最新主干验收 | 结果 |
|--------------|------|
| 日常 CI 总耗时 | **137.34 秒（约 2 分 17 秒）** |
| CI 任务 | 15/15 通过 |
| Node 功能测试 | 294 个文件，2476/2476 通过，零跳过 |
| 知识 V2 功能验收 | 512/512 通过，零跳过 |
| WebUI 测试 | 59 个文件，600/600 通过 |

此前通过轮次为 133.04 秒；最新验收工具修复后的轮次为 137.34 秒，两轮均达到本机 180 秒目标。此为当前机器实测，其他机器耗时可能不同。需要降低资源占用时可运行 `ZYMAIL_TEST_WORKERS=2 npm run ci`。

日常 CI 包含业务测试、知识功能、UI、Agent 探针、静态门禁及 UI/文档构建。完整 `npm run verify` 继续保留发布包测试、实际来源矩阵和安装包验收；`release-package.test.js` 在完整流程中单独串行运行。没有缓存测试结果或忽略失败来缩短耗时。

已通过的 10k 容量专项不作为常规 CI 或发布前置，本次未重跑；不要求 100k 验收。

## 发布门禁闭环与证据边界

首次完整 `npm run verify` 的前 16 步通过，包括真实安装包来源矩阵 33/33；第 17 步退出失败，原始日志与退出码 1 已保留。

原因是验收脚本显式传入 `--policy-package`，却要求安装回执来源为 `side-by-side`，实际正确来源为 `explicit`。提交 `4eab9ed` 修复验收断言，继续严格检查策略版本、profile_ready 与 policy_ready；定向回归 21/21 通过。对同一发行包重跑最后安装包门禁，退出码 0，耗时 11.61 秒。不能将这些结果表述为“单次完整 verify 17/17 全绿”。

macOS 小型冒烟为 4/4 通过、54.13 秒，使用受控服务 adapter；来源矩阵也使用受控依赖、服务、浏览器和 onboarding adapter 及合成数据库。这些结果不证明三平台原生系统服务均已验收。本机真实生产安装及在线 doctor 独立证明了本次 Mac 的 launchd 与运行状态；本轮未实测 Ubuntu/Windows 原生服务。

## 原始证据

稳定证据根目录：

`~/.local/state/zy-mail/releases/1.18.3-20261006`

- `artifacts/`、`user-bundle/`：完整制品与实际安装入口。
- `ci-final.log`、`ci-final-result.json`、`acceptance-summary.json`：最新日常 CI 耗时与汇总。
- `ci-final-evidence/`、`ci-final-ci-results.json`、`ci-final-node-results.json`：已复制到稳定目录的完整任务日志与索引。
- `verify.log`、`checks.json`：首次完整门禁的真实失败结果。
- `source-matrix.json`：33/33 实际包来源矩阵与构建身份。
- `release-verify-retry.stdout`、`release-verify-retry.stderr`、`final-steps.json`：最后门禁复验、冒烟与安装结果。
- `darwin-smoke/native-smoke.json`：小型冒烟及 adapter 范围。
- `install.stdout`、`install.stderr`、`doctor.json`：实际安装回执及在线状态。
- `before-install.json`、`after-install.json`：运行时、HTTP 资源与知识身份前后对照。`after-install.json` 中 `doctor_exit_code=null` 为未采集字段，不用于判断 doctor 的 shell 退出码。

制品、数据库与完整测试日志保留在仓库外；Git 仅保存实现、测试及本报告。
