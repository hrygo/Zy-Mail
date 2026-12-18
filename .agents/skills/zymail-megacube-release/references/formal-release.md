# MegaCube 正式发布作业

## dev 阶段准备正式作业

1. 同一候选完成 `candidate` 暂存及公网验签后，从暂存回执固定版本、`build_id`、签名索引 SHA-256 和五件制品。从已验签的索引正文读取 `source_revision`，在该提交的干净工作树运行正式作业。复用同批制品、功能回归和完整升级矩阵。运行时修复须从新提交重建，并以新版本重新暂存。
2. 在 `dev` 阶段并行进行用户自验、DSH 包龄检查和正式启动器的三端隔离验收。等待用户确认期间即可完成正式回执。写入 `latest` 需要同一版本的 `dev` 通过和明确晋级授权。一条回复可同时确认两项。
3. 为 `development/latest` 创建仓库外的独立作业目录。按启动器构建与部署命令使用正式 `$latest_env`，保存两份原件、`$latest_build_receipt` 和公网回读。已有相同修订时复用原件，并独立回读校验。将同一原件和构建回执交给 `preflight`，从磁盘的 `release-job.json` 核对 `launcher_revision` 和 `launchers`。发布凭据通过受控环境注入。 [启动器构建与部署](../SKILL.md#从构建到用户交付)

```sh
node scripts/release-private.js preflight --release-root "$official_release_root" \
  --env-file "$latest_env" --expected-index-tag latest --signer "$env_signer" \
  --launcher-originals "$latest_launcher_originals" --launcher-build "$latest_build_receipt"
node scripts/release-private.js stage --release-root "$official_release_root" \
  --env-file "$latest_env" --expected-index-tag latest \
  --candidate-directory "$release_root/candidate" --signer "$env_signer"
node scripts/release-private.js verify --release-root "$official_release_root" \
  --env-file "$latest_env" --expected-index-tag latest \
  --acceptance-inputs "$official_release_root/acceptance-inputs"
```

`stage` 签发有效期 24 小时的隔离候选授权。根据 DSH 最早放行时间、QA 耗时和预期用户确认时间安排签发。可以先完成 `preflight` 和三端基线准备，再选取能覆盖隔离验收及预计晋级时刻的签发窗口。若需换发，用同一作业运行 `verify --signer "$env_signer" --acceptance-inputs <新目录>`，在 `dev` 阶段用新授权取得与其绑定的回执。保留旧授权及原始证据以供对账。

## 公网 DSH 包龄

DSH 的有效 pnpm 配置决定市场何时可选择新包。pnpm 11 默认 `minimumReleaseAge=1440` 分钟。审核以实际受验 DSH 宿主和内置 pnpm 的配置为准。市场可能在公网 `latest` 已指向候选时安装仍符合包龄的旧版。 [pnpm 11 发布说明](https://pnpm.io/blog/releases/11.0) · [pnpm 依赖解析设置](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)

从目标用户网络匿名读取 `dsh-coremail` 和 `zymail` 的候选 `time[version]`。分别加上该包在各受验宿主的有效等待时间，取最晚时间作为包龄放行时间。切标签与重新验签沿用原发布时间。写入前刷新包龄回执，保存宿主版本、pnpm 版本、有效分钟数、两包发布时间、匿名观察时间和预计放行时间。

从正式环境的 `REGISTRY_URL` 取用户读取源 `user_registry`，使用对应 CA 原件 `megacube_ca`。两包各取受验宿主中的最长有效等待时间，填入只读命令。将结果保存到作业目录。

```sh
node --input-type=module - "$user_registry" "$megacube_ca" "$release_version" \
  "$dsh_coremail_age_minutes" "$zymail_age_minutes" > "$market_age_receipt" <<'NODE'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const [endpoint, ca, version, dshAge, appAge] = process.argv.slice(2);
const registry = new URL(endpoint);
assert(registry.protocol === "https:" && !registry.username && !registry.password
  && !registry.search && !registry.hash && registry.pathname.endsWith("/"));
assert.match(version, /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/);
const read = (name, accept) => JSON.parse(execFileSync("curl", [
  "-q", "--silent", "--show-error", "--fail", "--max-time", "30",
  "--cacert", ca, "--header", "Cache-Control: no-cache", "--header", "Accept: " + accept,
  new URL(name, registry).href,
], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }));
const packages = [["dsh-coremail", dshAge], ["zymail", appAge]].map(([name, age]) => {
  assert.match(age, /^\d+$/);
  const minutes = Number(age);
  assert(Number.isSafeInteger(minutes) && Number.isSafeInteger(minutes * 60_000), name);
  const full = read(name, "application/json");
  const install = read(name, "application/vnd.npm.install-v1+json");
  for (const metadata of [full, install]) assert.equal(metadata.versions?.[version]?.version, version, name);
  assert.equal(install["dist-tags"]?.latest, full["dist-tags"]?.latest, name);
  const published_at = full.time?.[version];
  assert.equal(typeof published_at, "string", name);
  const publication = Date.parse(published_at);
  assert(Number.isFinite(publication) && publication <= Date.now(), name);
  const installTime = install.time?.[version];
  if (installTime !== undefined) assert.equal(Date.parse(installTime), publication, name);
  return { name, published_at, minimum_release_age_minutes: minutes,
    install_time_present: installTime !== undefined,
    eligible_at: new Date(publication + minutes * 60_000).toISOString() };
});
const observed = Date.now();
const eligible = packages.map(({ eligible_at }) => eligible_at).sort().at(-1);
const status = observed >= Date.parse(eligible) ? "eligible" : "waiting";
console.log(JSON.stringify({ status, version,
  observed_at: new Date(observed).toISOString(), eligible_at: eligible, packages }, null, 2));
if (status === "waiting") process.exitCode = 2;
NODE
```

`waiting` 时留在 `dev` 阶段，保留签名候选和原 `latest`，到达放行时间后刷新并保存同版 `status=eligible` 回执。发布时间缺失、精确版本缺失或两种元数据冲突时，先核对真实 DSH 请求和读取源。精简元数据省略 `time` 时，核对实际客户端的完整元数据回读或默认市场解析。用隔离配置绕开包龄、清空时间字段或显式锁定版本的结果只用于定位。实际默认市场在切换后冒烟。

## dev 阶段验收正式启动器

- Windows、macOS、Linux 可并行。在一次性 QA 环境以 `scripts/release-acceptance-registry.js` 加载 `verify --acceptance-inputs` 的导出目录，保留实际使用的签名授权摘要，运行目录中绑定的 `latest` 正式启动器。记录普通用户首装、同一入口续跑、当前线上 `latest` 升级、迁移样本摘要及工作台健康。首跑 `CONFIG_REQUIRED` 表示配置交接。续跑以 `ready`、SQLite、Chromium 和原生服务就绪为准。暂存回执的 `latest_before` 固定验收起点。 [隔离候选运行方式](../../../../docs/DEVELOPMENT.md#公网与企业发布作业)
- Linux 和 Windows 克隆助手使用原 `dev` 作业的 `staged.json`，搭配同一候选和 `--launcher-build "$latest_build_receipt"` 可补采正式脚本的原生证据。需要核对版本、五包和脚本摘要与正式作业一致。克隆助手的逐场回执、正式候选输入目录和正式汇总回执各有固定格式。 [候选验收命令](../SKILL.md#验收候选)
- 在同一 `dev` 阶段使用全新 DSH profile 和缓存验证隔离候选解析及同版依赖锁。隔离源省略发布时间时，该回执证明签名候选可解析及安装，包龄由公网回执证明。涉及 DSH 面板或市场安装器的修复时，在受影响宿主以隔离测试身份明确确认「准备并启动」，验证 `EMAIL_READY` 和工作台版本。
- 市场锁定成功后仍可能在面板启动失败。保留发布源选择、同版依赖、实际 Node/npm、安装方式和启动回执。对 `UPDATE_POLICY_CHANGED` 核对面板请求时的市场源和安装器有效配置。对 `UPDATE_TOOLCHAIN_INVALID` 核对宿主实际提供的 Node 与 npm，并检查签名离线载荷是否可用。预先填写发布源或另供 npm 的诊断只用于定位，复验仍走正常面板。
- 分开记录来宾工具、安装、迁移和市场异常。Parallels 在启动安装器前报传输错误时，核实克隆与来宾 Tools，再从干净快照补跑缺失的 `--scenario fresh|upgrade`。原安装器和候选字节沿用同一组。

将记录到的真实结果汇总成 `schema_version: 1` 的正式 JSON。绑定 `release-job.json` 的 `environment_fingerprint`、`version`、`source_revision`、`build_id`、`launcher_revision`、`index_sha256` 和 `artifacts`，如实填写 `target_network_readback`。`stage: "verify"` 还要绑定 `candidate_authorization_sha256`。`platforms` 下的 `windows`、`macos`、`linux` 分别记录 `ordinary_user`、`actual_version`、`node_sqlite`、`chromium_started`、`service_ready`、`webui_healthy` 和 `scenarios`。验证阶段回执的场景键为 `fresh`、`upgrade`、`resume`、`migration`、`marketplace`。交付阶段用 `stage: "deliver"` 和 `command`、`marketplace` 两项场景。完成的场景写 `"passed"`，原始证据随作业归档。 [校验契约](../../../../scripts/lib/private-release-receipts.js)

三端和隔离市场通过后，在 `dev` 阶段把 `stage: "verify"` 回执收录到正式作业，确认 `release-job.json` 的 `status=verified` 并保存原始证据。

```sh
node scripts/release-private.js verify --release-root "$official_release_root" \
  --env-file "$latest_env" --expected-index-tag latest --evidence "$verify_evidence"
```

## 复用回执晋级 latest

收到同版晋级授权后，复用已验收的正式作业。核对同版 `status=eligible` 的 DSH 包龄回执，确认受验宿主的有效策略仍适用。正式回执须与作业的版本、源码、构建、签名索引、五包摘要、脚本修订、环境及签名候选授权一致。候选授权须在实际写入时仍有效，以对应 `candidate-authorization.json` 的 `expires_at` 为准。

回执缺失、过期或绑定发生变化时，返回 `dev` 阶段更新相应证据。换发签名候选授权后取得绑定新授权的正式三端回执。正式晋级命令在写入时检查已收录的回执、授权和标签。提前直切走本页的明确授权路径。

```sh
sh "$terminal" --mode latest --release-root "$official_release_root" \
  --env-file "$latest_env" --authorize "$accepted_index_sha256"
node scripts/print-install-command.js --env-file "$latest_env" \
  --launcher-receipt "$official_release_root/release-job.json"
```

切换后的验收只有三项。把同一版本的写后回执传给 `deliver`。

1. 从目标用户网络匿名回读五个 `latest` 标签，确认都指向目标版本。
2. 在 Windows、macOS、Linux 运行生成的公网安装命令，确认装到目标版本并且工作台健康。
3. 在三端用默认 DSH 市场冒烟，记录宿主和 pnpm 版本、实际插件和依赖锁版。明确确认「准备并启动」后检查 `EMAIL_READY` 和工作台版本。

```sh
sh "$terminal" --mode deliver --release-root "$official_release_root" \
  --env-file "$latest_env" --evidence "$write_readback_evidence"
```

MegaCube 作业进入 `status=delivered` 后发布同版 GitHub Release。核对草稿并发布后回读源码标签、发布状态与资产 SHA-256。使用同一批五包、两份正式启动器和摘要清单，已发布且一致的同版 Release 可直接复用。两处回执齐备后交付用户并登记正式分发基准。 [GitHub Release 操作](../../zymail-release/references/github-release.md)

## 暂停、回退和直接切换

| 观察 | 处理 |
| --- | --- |
| 写入前包龄未到或候选验收失败 | 保留原标签、签名制品及回执。包龄满足后复用原件。产品修复走新的签名版本。 |
| 写入结果不明或五包不一致 | 从发布端与匿名入口对账。`RELEASE_TARGET_TAG_READBACK_PENDING` 在同一作业复核。部分推进或出现计划外标签时冻结，交发布负责人核对。 |
| 常规晋级后实际冒烟失败 | 暂缓交付，对照实际失败和当前标签。由获准的同一发布作业执行 `rollback`，匿名核对持续一致的五包原值及 `dev`。 |
| 用户明确要求在已知包龄窗口内直接切换指定版本 | 记录授权、版本、签名索引摘要、已满足与待补验收项、市场可能继续选择的版本及复验时间。按下述受控标签操作执行。 |
| MegaCube 渠道已验收，GitHub 发布或回读待完成 | 保留已验收的渠道状态和签名制品，核对现有标签、草稿和资产，从 GitHub 步骤续跑。完成后再登记正式分发基准。 |

```sh
sh "$terminal" --mode rollback --release-root "$official_release_root" \
  --env-file "$latest_env" --authorize "$accepted_index_sha256"
```

直接切换只处理经核对的五个 `latest`。有效的已验证作业优先沿用 `--mode latest`。历史作业处于 `rolled_back` 时终端助手返回 `RELEASE_ROLLED_BACK`。保留历史回执，获授权的发布者在受控发布机按下列步骤另立作业。 [仓库锁](../../../../scripts/lib/release-writer-lock.js) · [仓库客户端](../../../../scripts/lib/release-registry.js) · [标签对账](../../../../scripts/lib/private-release-receipts.js)

1. 绑定实际 `development/latest` 环境、已验签目标及原五包预期值。独立匿名回读真实 `dev` 和精确版本五包，复核长度、哈希、签名索引和正式脚本修订。
2. 使用同一仓库的 `withReleaseWriterLock(environment.writeUrl, …)`。经 `openReleaseRegistry` 连接正式写端和匿名读端。在锁内重读两个端的 `dev` 及五个 `latest`。版本须与验签目标一致，五包原值须与预期一致。用 `moveReleaseTags` 传入完整的 `before` 和 `after`，通过 `save` 持久化意图、逐包结果和待对账状态。
3. 在锁内从匿名端回读五个 `latest`、`dev` 及目标签名制品，记录实际值和时间。发生混合值或读回延迟，按上表对账。成功后回报 `latest` 的实际版本和已登记的市场待验项。

补办正式交付时在包龄放行后新建作业，依次执行 `preflight → stage → verify → promote → deliver`。沿用签名原件，绑定新作业的三端回执。五包已同版时 `promote` 对账并记录 `promoted_at`。真实三端入口通过后运行 `deliver`，随后核验已有同版 GitHub Release 或完成发布。

## 源码归档与验收清理

获准的项目正式发布包含源码标签和 GitHub Release。仅切标签、开发自验或单独补发按本次范围执行。`main` 合入和分支清理按对应授权执行。 [GitHub Release 与合入](../../zymail-release/references/github-release.md)

各平台验收收尾时删除本次隔离目录、服务和 QA 克隆，并核对基线停机。清理临时发布工作树前保留源码引用、原件和回执。源码合入并回读远端后再清理本次发布分支。
