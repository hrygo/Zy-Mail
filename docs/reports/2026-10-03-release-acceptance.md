# U9 发行验收报告

日期：2026-10-03。基线 `feat/agent-entry-profiles` @ `f1e2665`，版本 `1.17.10`。
执行环境 Node `v26.9.0`、darwin/arm64。作业程序：`.agents/skills/zymail-release/SKILL.md`。

**结论：13 步自动化门禁全绿（310.87s），本机可验证的发行项全部通过。**
**跨平台实机安装与真实用户交付不在本机能力范围内，明确列为未验证。**

## 1. 门禁

`npm run verify`（`scripts/verify.js`）**13/13 通过，退出码 0，总耗时 310.87 秒**：

| # | 步骤 | 结果 |
|---|---|---|
| 1 | Module imports check | ✔ |
| 2 | Type check (`tsc --noEmit`) | ✔ |
| 3 | Generated Skill command reference | ✔ |
| 4 | Skill and contract release gate | ✔ |
| 5 | Upgrade boundary freshness | ✔ |
| 6 | Release source closure | ✔ 212 个可达文件全部已跟踪或已登记 |
| 7 | Behavior safety evaluation | ✔ |
| 8 | Agent entry acceptance probes | ✔ **19/19**（32.9s） |
| 9 | Full test suite (Node + WebUI) | ✔ Node 2342/2342、WebUI 572/572 |
| 10 | WebUI production build | ✔ |
| 11 | Documentation static site build | ✔ 10 个页面 |
| 12 | Release package build | ✔ |
| 13 | Release package verification | ✔ `ok: true`，sqlite_runtime / chromium_launch / skill 均 ready |

首轮门禁在**第 8 步失败**，两个缺陷均已修复（提交 `6ac288b`）。经 git 证明**与本轮整改无关**：`git diff e509c2d..HEAD -- src/ scripts/probes/` 在整改提交之间只新增两个 release 文件，探针代码路径与接手前逐字节相同；U6 升级的依赖包也不在探针导入图内。详见 [takeover-status.md](../specs/takeover-status.md) §U9。

## 2. 实际制品

`dist/` 恰好 6 个文件，与 `assertReleaseDirectory` 的精确文件集一致：

| 制品 | 体积 |
|---|---:|
| `zymail-1.17.10.tgz` | 1.4M |
| `zymail-1.17.10-macos-linux.tar.gz` | 1.8M |
| `zymail-1.17.10-windows.zip` | 1.8M |
| `zymail-1.17.10-source.tar.gz` | 4.1M |
| `release-manifest.json` | — |
| `SHA256SUMS` | — |

## 3. 逐条核对 SOP 步骤 6 的抽样项

解包 `zymail-1.17.10-macos-linux.tar.gz` 后根目录实测：

| SOP 要求 | 实测 |
|---|---|
| `一键安装或更新.command` 权限 `-rwxr-xr-x` | ✔ `-rwxr-xr-x` |
| `一键安装或更新.bat` | ✔ |
| `极速安装与更新指南.md` | ✔ |
| `版本更新说明.md` | ✔ |
| `packages/` 与 `policies/` | ✔ |
| `install.sh` 可执行 | ✔ `-rwxr-xr-x` |

归档内无 `._*` 与 `.DS_Store`（`assertNoMacMetadataInTar` 在打包后断言，见 SOP 避坑指南第 5 条）。

## 4. 构建身份（U7B 端到端）

此处是**实际解包核对**，不是"测试通过"：

- `dist/release-manifest.json` 的 `build` 段：`build_id=sha256:1b7b6748e868c21d184e5d6a3add9032`、`source_revision=f1e2665b54d2974170a4fdfc34fab4633eebbc7a`、`schema_max=030-recall-approval`、`schema_fingerprint=sha256:925455d9…7371`。
- macOS/Linux 包内 `build-info.json` 的 `build_id` 与 manifest **完全一致**，`build_kind=user`。
- `source_revision` 等于本次验收时的 HEAD，与制品一一对应。这正是当初触发 U7B 的问题——安装产物与仓库都自称 `1.17.10` 但迁移定义不一致——现在可被回答。
- npm tarball 按设计不含该文件，其身份由随其发布的 manifest 承担。

## 5. 私有策略 sidecar 的版本口径

包内为 `packages/zymail-private-policy-1.0.zip`，而应用版本是 `1.17.10`。**这不是缺陷。**

`build-release.js:194` 用 `internalConfig.policy.policy_version` 命名，该值来自 `config/internal-release.yaml` 的 `policy_version: 1.0.0`。策略包有独立版本线，其 manifest 内另有 `min_app_version`，`packPolicyPackage` 会校验它与应用版本兼容。

SOP 步骤 4 写作「`zymail-private-policy-X.Y.Z.zip`」，其中 X.Y.Z 未指明是策略版本还是应用版本，容易被误判为缺陷。建议后续把 SOP 该行写明。

## 6. 本次**未**执行的动作

- **未打标、未推送、未发布**：SOP 步骤 7/8 需要明确授权。
- **未更新 `last-formal-release.json`**：SOP 明文规定「本地发版安装禁止改动该文件」，只有完成步骤 8 正式分发后才可前进该状态文件。已核对保持未变。
- **未在 Linux / Windows 上实机安装并回读 `build-info.json`**：本机只有 macOS/arm64，无法产出该证据。CI 的三平台 `verify` 可作为替代证据，但触发它需要推送到远端，同样在授权之外。
- **未做真实用户交付与群发。**

## 7. 风险与处置

| 风险 | 说明 | 处置 |
|---|---|---|
| `dist/` 含企业私有策略数据 | `policies/` 为 `drwx------`，sidecar 为 `-rw-------` | 目录已被 `.gitignore` 排除；**不得按现状分发**，正式分发走 SOP 步骤 8 的受控渠道 |
| Linux 解压出现 `._*` | macOS `bsdtar` 的 AppleDouble 条目 | 打包已设 `COPYFILE_DISABLE=1` 并在打包后解析 tar 头断言；本次通过 |
| 跨平台未验证 | 三平台实机安装未做 | 见 §6，待 CI 或目标机器证据 |
| 版本号载体一致性 | SOP 步骤 1 的 6 个严格相等载体 + 更新说明双落地 | 由门禁第 5 步 `release-version-consistency` 覆盖，本次通过 |

## 8. 回归条件

若后续任一改动使下列任一为真，U9 结论即失效，需重跑 `npm run verify`：
依赖树变更、迁移定义变更、Skill bundle 变更、`package.json` 版本变更、`scripts/build-release.js` 或 `src/release/**` 变更。

## 9. 遗留的文档漂移（不阻塞验收）

- SOP 与发布检查单都写「`npm run verify` **10 项**检查」，实际是 **13 步**。该漂移早于本轮，建议在下次正式发布前更正，否则照着清单核对会漏掉三步。
- 检查单第 8 项写「体积约 1.4MB」，实测 tar.gz 与 zip 为 1.8M，npm 包才是 1.4M。
