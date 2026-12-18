# 发布升级窗口验收报告（1.18.2）

- 日期：2026-10-06；源提交：`2ceef128e71f3f8e932e068f208731a0f09cb56e`（分支 `feat/release-upgrade-window`，领先 main 约 50 commits，main 同期仅 WebUI 改动）。
- 目标版本：`1.18.2`（`v1.18.1` tag 已占用，选下一未用补丁；`last-formal-release.json` 仍为 `1.17.6`，本轮不更新正式分发状态）。
- 制品：`dist/zymail-1.18.2.tgz`、`zymail-1.18.2-macos-linux.tar.gz`、`zymail-1.18.2-windows.zip`、`zymail-1.18.2-source.tar.gz`、`release-manifest.json`、`SHA256SUMS`。
- build 身份：`build_id sha256:bdc3af0add17701d8734a23552f3e4f5`，`source_revision 2ceef128e71f`（与源提交一致），`schema_target epoch-2-knowledge-v2`，upgrade 段 `policy_hash/migration_bundle_hash/catalog_hash` 与生成策略一致。

## 来源覆盖（expected == observed, 缺失/失败 = 0）

分母：catalog 17 版本 → 32 变体（`1.17.0–1.17.14 × legacy+migrated`，`1.18.0/1.18.1 × fresh`）。

| 路线 | 数量 |
|---|---:|
| legacy-to-v2 | 15 |
| v2-forward | 16 |
| fresh | 1 |

- sources 矩阵：`32/32` 通过（实际目标包逐源安装 + post-write 探针 + same-build 重装幂等 `no_op`，每行含 revision / profile / artifact hash / check / `side_effects=0`）。
- `1.17.0` 原库与已迁移库均通过；`1.16` 无 fixture 具名 `SOURCE_FIXTURE_MISSING` 拒绝；较新 runtime / 更高 epoch / 同版不同包在写数据前具名拒绝。
- 报告保存在仓库外（verify 内嵌跑与独立跑各一份，互为印证），不进 git。

## 小型平台回归

- 本机 `darwin / Node v24.21.0`：native-smoke `4/4` 通过（最早 V1、最近 V2、同身份重装、切换后 readonly 服务失败 fail-closed：gate 保留、未开写）。
- ubuntu / windows 与 Node `22.16.0` 兼容 job 由 CI 矩阵执行；缺项不称正式发布就绪，不模拟填通过。

## 恢复边界

- `write_intent` 之前失败配套恢复原库；之后失败保留活动数据进入 `recovery_required`，不恢复旧投递记录后自动重发。切换后服务失败用例已验证 fail-closed。

## 性能口径

- 无性能相关实现变化（分支唯一相关变化是持久写门禁，仅持久业务连接生效），复用已通过的 10k 历史证据；常规发布不设 10k 前置门禁，本次不重跑、不新增 10k 路线、不做 100k。

## 门禁

- `npm run verify` 17/17 全绿（含窗口静态门禁、实际包 sources 矩阵、发布包校验 epoch-2 七表 + 五十一表）。
- spec 状态：`docs/specs/release-upgrade-window.md` 已标 `implemented`（U00–U10 全部完成，含本报告“正式交付执行”节）。implemented 指窗口设计已落地，不等于正式发布就绪（ubuntu/windows smoke 待 CI、`v1.18.2` 未推送、步骤 8 未执行）。

## 补充核验（2026-10-06 后续，不改变上述结论）

- 独立干净 checkout（分支 `u10-clean-84bbf7a` @ `84bbf7a`，已清理）：`npm ci --ignore-scripts` 通过、`npm run verify` 17/17 全绿（约 825s）、`native-smoke` 4/4 通过（darwin / Node v26.9.0，build `sha256:27a72ebe…`，报告在仓库外）。
- 已验构建对应源码为 `2ceef12`（其后三个提交只改 `docs/plans`、`docs/reports`、`INDEX`，无 `src/scripts/test/package` 改动）；`2ceef12` 存在、`v1.18.2` tag 空闲，`last-formal-release.json` 仍为 `1.17.6`。
- `dist/` 1.18.2 四件套哈希与 `release-manifest.json` / `SHA256SUMS` 记录一致（git 忽略，未入库）。
- 现网（只读探查）：在用 CLI `v1.18.1`（`current → versions/1.18.1`，`previous → versions/1.17.14`），现网库 `schema_migrations` 尾部为 `epoch-2-knowledge-v2`，属待升级验证的已迁移 epoch-2 库（v2-forward 路线）。
- 轻量门禁复核全绿：窗口静态门禁 32 变体分母、`generate-upgrade-policy.js --check`（`>=1.17.0 <1.18.2`，目标 1.18.2）、`upgrade-policy` / `upgrade-matrix` / `release-version-consistency` / `install-docs` 共 38 项。

## 正式交付执行（2026-10-06，用户已授权执行，不推送）

- 本机升级：已验包 `dist/zymail-1.18.2-macos-linux.tar.gz`（build `sha256:bdc3af0a…`、source `2ceef12`）解压到 `/tmp/zymail-u10-install`，执行 `./install.sh --agent --json --no-open`。迁移 `1.18.1 → 1.18.2`（route `v2-forward`，job `up_d9392079-1aa7-4109-b8b7-4c7d92f9232a`，`ok:true`、`external_writes:0`，verification 在 `~/.zymail/data/upgrade/jobs/up_d9392079-…/verification.json`）。升级前现网库已备份到仓库外（sha `201d5855…e0d646b`）。升级后现网知识 `9` 条目 / `12` 修订，schema 尾部仍为 `epoch-2-knowledge-v2`。
- 知识全页读取：`knowledge search`（scope `personal`、browse、limit 50）返回 `9/9`（coverage complete）；`knowledge read`（document 视图，一次请求 9 条）`9/9` 正文块非空。read 请求必须带 `scope_id`，缺失返回 `INVALID_ARGUMENT`（本次实测确认，非缺陷）。
- 只读业务核验与 doctor：`zy-mail doctor --online --json` 显示 `core_ready:true`、`overall:needs_action`，唯一待办为既有外部自动化 `HANDOFF_AUTOMATION_TO_AGENT`（与本次升级无关，已按计划如实区分，不重设计划）。CLI 现为 `v1.18.2`。
- 本地 tag：`git tag v1.18.2 2ceef12` 已创建，指向已验收生产源码（非报告 HEAD），未推送；`last-formal-release.json` 仍为 `1.17.6`，未因本地安装更新。`v1.18.2` 推送与步骤 8 对外正式发布须另行授权。

## 变基后重验（2026-10-06，rebase 到 main `83f3791` 之后）

- 变基带入 main 日报隔离改动（`60bf08b`：`run-all.js`、`pipeline-artifacts.js`、`briefing-recovery.js` 及其测试），正好落在迁移 bundle 字节闭包内，`npm run verify` 第 5 步按设计拒绝（committed policy 与重算不一致）。按分支既有“同步策略字节身份”惯例执行 `node scripts/generate-upgrade-policy.js` 重算并提交（`5cb0599`，只改 `supported-upgrade-sources.json` 两处 hash + 发布来源测试清理重试），日报改动本身未触升级/安装/知识/发布路径。
- 变基后 `npm run verify` 17/17 全绿（约 960s）：窗口静态门禁、实际包 sources 矩阵 32/32、发布包校验（epoch-2 七表 + 五十一表）。发布来源测试曾因 git 后台 housekeeping 导致 teardown `rmSync ENOTEMPTY` 抖动，单文件 6 次连绿后全量仍偶发，已给该用例 teardown 加 10s 重试（耗尽仍如实抛错，非吞错）；`release-package.test.js` 在未提交态按设计拒绝构建（`RELEASE_SOURCE_DIRTY`），提交后通过。
- 新构建身份：source `5cb0599`、build `sha256:ef57ae9f…`、policy `sha256:29e198d4…`、bundle `sha256:d8e92bb0…`（`dist/` git 忽略，未入库；旧 build `sha256:bdc3af0a…` 已过期）。native-smoke 用正确姿势（带 `--user-bundle`，与 verify wrapper 一致）4/4 通过（darwin / Node v26.9.0，报告在 `/tmp/zymail-u10-resmoke2/native-smoke.json`，仓库外）；此前一次不带 `--user-bundle` 的裸跑 0/4 失败系调用姿势错误（release-manifest 校验无 bundle 根），非产品问题。
- 本地 tag 已重打：`git tag v1.18.2 5cb0599`，指向本次已验收 HEAD，未推送；`last-formal-release.json` 仍为 `1.17.6`。`v1.18.2` 推送与步骤 8 对外正式发布仍待授权。
