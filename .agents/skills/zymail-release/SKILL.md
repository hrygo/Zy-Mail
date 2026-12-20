---
name: zymail-release
description: >-
  Zy-Mail 发布标准化作业程序。用于准备版本和更新说明、构建并验收 npm 制品及安装器、发布 GitHub Release、交付用户或排查发布问题。
---

# Zy-Mail 最终用户版本发布 SOP (Standard Operating Procedure)

发布作业从固定源码提交生成制品，使用实际的用户安装入口验收并交付。项目正式发布包含 GitHub Release，发布授权覆盖指定仓库的精确版本标签和 Release。交付说明写清安装前置条件和已验证的离线范围。

在线发行的签名构建默认生成五件 npm 制品（签名四包与标准市场包 `dsh-coremail`）。每个渠道复用独立验收和归档的两平台单文件启动器。从目标用户网络匿名取包并验签后交付。PD 冷启动首装和冷缓存升级按当次明确要求执行。源码合入、推送 `main` 和额外通知按对应授权执行。 [MegaCube 测试版发布](../zymail-megacube-release/SKILL.md) · [Windows 公网受管升级](../zymail-windows-testing/SKILL.md#公网受管升级验收)

---

## 🧭 核心交付原则（红线法则）

1. **绝对禁语与文案专业性**：
   - 严禁在任何面向用户的脚本、文件名、界面、更新文档中使用“傻瓜”等具有贬损、调侃意味的内部俚语。
   - 统一使用**“一键极速安装与更新”**、**“开箱即用”**、**“无感平滑升级”**等现代、专业的企业级用语。
2. **极简操作门槛（≤ 5 步）**：
   - 全新安装步骤严格控制在 **5 步以内**；
   - 旧版本升级步骤严格控制在 **3 步以内**；
   - 在线安装直接运行平台脚本。压缩包安装解压后运行平台入口。
3. **制品完整与安装前置条件（在线优先、离线回退）**：
   - 分发包必须内嵌编译后的 WebUI 静态资源、独立安装引擎（`scripts/install.js`）、在线 Node 模块包（`packages/zymail-X.Y.Z.tgz`）和完整生产依赖离线载荷（`packages/zymail-X.Y.Z-offline.tgz`）。正式企业分发另按步骤 4 提供企业私有策略。
   - 安装器先检查本机工具链和随包 Playwright 绑定的 Chromium。npm 复用同源缓存，缺少依赖时从私服获取，失败后使用同版本内置离线载荷。需要准备 Chromium 时，匹配的可选离线包可作为回退。 [安装契约](../../../docs/INSTALL.md)
   - CI 可先准备公开依赖缓存，再用 `ZYMAIL_VERIFY_NPM_CACHE_SEED` 指定缓存目录执行断网验收。校验器只将 `_cacache` 复制到隔离临时目录，强制 npm offline；缓存不完整时失败，不回退联网。这仅证明依赖已预备的离线安装。
4. **每位用户领取一个文件**。在线安装交付 `Zy-Mail-install.sh` 或 `Zy-Mail-install.ps1`。选择压缩包交付时，发对应平台的归档，解压后运行包内入口。

---

## 🏷️ 上次正式分发版本（Last Formal Release）

- `last-formal-release.json` 是更新说明及上一正式版验收的项目级基准。从该文件读取 `version`。步骤 2 与步骤 8 用「上一正式版 → 本次版」汇总用户可感知的变化。
- 步骤 8 完成 GitHub 发布、资产回读和实际用户交付后，写入本版 `version`、`tag` 和 `released_at`，把此前的 `version` 写入 `previous_version`。MegaCube 渠道验收以 `status=delivered` 和实际交付证据为准。
- `test/release-version-consistency.test.js` 校验分发区间。待发布版本与状态 `version` 不同时，起点取状态 `version`。重新构建同一已交付版本时，取 `previous_version`。首次发布前使用 `null`。

---

## 📋 8 步标准化发布流程（Step-by-Step SOP）

```mermaid
graph TD
    A[1. 版本号载体同步] --> B[2. 用户视角更新说明]
    B --> C[3. 一键脚本与指南就绪]
    C --> D[4. 企业私有策略核验]
    D --> E[5. 固定源码提交并执行全量门禁]
    E --> F[6. 构建分发包与产物自检]
    F --> G[7. 固定源码标签并准备 GitHub 草稿]
    G --> H[8. 正式渠道验收后发布 GitHub Release 并交付]
```

### 步骤 1：版本号载体强一致性同步（ISS-048）

推荐先执行一键准备脚本自动同步严格相等载体、更新说明区间标题、升级目录/策略及产品手册 PDF，再审阅补充 `CHANGELOG.md` 与更新说明正文：

```bash
npm run release:prepare -- X.Y.Z
```

`scripts/generate-upgrade-catalog.js` 会保留无 tag 的已发布版本条目（如 MegaCube `dev` 过渡版本），生成升级策略后由 `release:prepare` 同步跑通 `verify-upgrade-window`、`upgrade-matrix` 窗口门禁与 `dist/` 输出目录预检。完成更新说明填写后，可在提交与耗时全量门禁前运行 2 秒快速预检：

```bash
npm run release:preflight -- --allow-dirty
```

发布新版本前，必须同步以下载体（若不同步，`test/release-version-consistency.test.js` 将一票否决发布）：

**A. 严格相等载体（版本号必须与 `package.json` 完全一致，共 7 个文件）**

1. `package.json` (`"version": "X.Y.Z"`)
2. `package-lock.json` (`"version": "X.Y.Z"` 以及 `packages[""].version`)
3. `CHANGELOG.md`（在最上方追加新版本号及发布日期 `YYYY-MM-DD`）
4. `docs/USER_GUIDE.md`（首部及相关示例版本号）
5. `docs/PRODUCT_GUIDE.md`（首部及相关示例版本号）
6. `docs/product_guide.html`（HTML 内部展示与标题版本号）
7. `packages/dsh-mail/package.json`（`"version"` 与 `dependencies.zymail` 都必须等于产品版本）。该 bundle 在宿主 import 时锁住这个版本，只驱动同版本的 Zy-Mail；漏更新时安装照常成功，直到宿主加载插件才报 `VERSION_MISMATCH`，用户看到的是邮件入口不可用。`scripts/build-release.js` 打包后会解出该文件复核，不一致直接构建失败。

**B. 更新说明**

`docs/RELEASE_NOTES.md` 使用固定路径，标题写明分发区间 `V<起点> → V<本次>`。起点取上次正式分发版本，终点须与 `package.json` 一致。

**C. 无版本载体**

`README.md`、`docs/INSTALL.md`、`docs/QUICK_START.md`、`install.sh`、`setup.ps1` 和生成的启动器使用通用文案。`docs/UPGRADE.md` 链接 `RELEASE_NOTES.md`。

---

### 步骤 2 撰写版本更新说明

`npm run release:prepare -- X.Y.Z` 更新 `CHANGELOG.md` 和 `docs/RELEASE_NOTES.md`。从日常用户视角补齐 `TODO` 模板，说明软件的可见变化。随包文档、文档站和在线签名索引从同一文件取说明。`test/release-version-consistency.test.js` 校验完成状态和版本区间。

---

### 步骤 3 构建单文件安装入口

在干净的发布工作区运行 `npm ci`，再用 `npm run verify` 验证发布输入。离线打包器要求已安装生产依赖与锁文件版本一致。`scripts/build-online-release.js` 默认输出五件 npm 制品（签名四包与标准市场包 `dsh-coremail`），公网上线候选应用内置 `latest`，企业安装制品内置所选的受管配置。公网自验启动器用 `--env-file "$ZYMAIL_RELEASE_ENV_FILE"` 选择仓库外的受保护开发环境并固定 `dev`。只有显式传入 `--with-launchers` 时，此命令才同时生成 `launchers/Zy-Mail-install.sh` 与 `launchers/Zy-Mail-install.ps1`。

首次建立或更换启动器基线时，优先独立构建。下例用于企业渠道。MegaCube 使用 `--channel development`。`launcher_build_dir` 与 `launcher_originals` 是仓库外预先创建的绝对路径，输出文件须为新路径。

```bash
node scripts/build-online-bootstrap.js \
  --output "$launcher_build_dir/bootstrap-online.mjs" \
  --launchers "$launcher_originals" --channel production
```

启动器与签名安装制品使用同一构建选定渠道。有效企业配置优先，企业配置只有占位时选用 MegaCube `dev`。每位用户领取对应平台的一个文件，匿名取包和验签，无需设置环境变量、配置 npm 或提供发布密码。发布方负责签名、上传和标签写入。 [单文件构建与交付](../zymail-megacube-release/SKILL.md#从构建到用户交付)

按渠道在 `dist/` 外保留已验收的脚本原件、独立交付回读件、构建和发布回执。归档包含两个文件名、字节长度、SHA-256 及由这些字段计算的 `launchers.revision`。该修订独立于应用版本。项目主工作树的 `dist/launchers/` 用于领取，放入已验收的两份原字节并按归档回执核对。

**启动器复用与重建判定**：仅当未触及安装器前端入口与包契约时复用上一组已验收启动器；只要本次改动涉及以下任一项，必须重建启动器、部署至目标渠道并重新执行端到端验收：
- `src/skill/`、`skill/`（Skill 文件集及 `validator.js` 校验逻辑）或 `src/update/`（在线验证与恢复逻辑，`UPDATE_INSTALL_SKILL_MISMATCH` 根因边界）；
- `scripts/online-launcher-inputs.js`、安装引擎入口或渠道 `.env` 配置。
- 注意区分渠道：`dev` 启动器（`index_tag: "dev"`）与 `latest` 正式启动器（`index_tag: "latest"`）内嵌不同更新标签，各自拥有独立的 `launcher_revision`，须分别构建并部署，不可混用同一修订号。

每次发布用已独立回读的脚本验收当次候选。首次分发或更换时，另从无设备策略的环境验收内置入口。渠道地址、标签、CA、公钥、索引和配套包协议、启动脚本或工具链最低要求变化时，确认已交付脚本仍可运行。存在不兼容或联网前故障时，先验收并分发替换脚本，再晋级受影响的应用候选。三端原生验收默认可选，由发布负责人决定；跳过时在交付说明里写明未做原生验收。验收后清理临时隔离目录、服务和进程，停止并删除当次 Lima 和 PD 克隆。macOS 本机隔离安装验证用于 `launchd`、钥匙串等平台专属变更或明确指定的场景。 [候选验收与晋级](../zymail-megacube-release/SKILL.md#验收候选)

单文件安装器必须在最小环境中完成真实首跑。参数预检不得提前加载完整安装引擎、知识 Schema、迁移模块或其它只在安装后存在的运行时文件；依赖链变化后须从最终提交重新构建候选并重跑原生验收。

压缩包的安装入口为 `install.sh` 或 `setup.ps1`。用户指南和更新说明使用 `docs/QUICK_START.md`、`docs/INSTALL.md` 与 `docs/RELEASE_NOTES.md`。 [安装与快速上手](../../../docs/QUICK_START.md)

目标运行时可直接读取并演进旧库时使用单步升级；不能直接转换时使用归档安装和 Agent 迁移交接。旧版本保持运行，用户从就绪回执取得迁移提示词，隔离实测按当次任务要求执行。 [归档安装、迁移提示词与验收](../zymail-megacube-release/references/legacy-archive-agent-migration.md)

---

### 步骤 4：正式企业分发的私有策略包核验

MegaCube 开发制品使用开发签名，随离线载荷交付获准的组织 profile 和空收件人策略。正式企业分发按受管配置生成组织 profile 和策略，受保护收件人缺省为空。GitHub 私有仓库的手动候选在 `enterprise` 模式使用 Actions Secret 注入策略包，`protected_recipients` 固定为 `[]`。`sanitized` 模式使用合成 profile 和策略。正式签名与分发由受控发布机执行。 [GitHub Actions 候选验收](../../../docs/DEVELOPMENT.md#github-actions-快测与候选验收)

企业在线发行从发布机的 `config/update/.env.enterprise` 读取匿名更新源。使用 `--channel production --internal-config "$release_internal_config"` 构建签名制品，启动器沿用该渠道的已验收基线。核对签名渠道、公钥与包内更新配置一致，并从用户所在内网以空 npm 配置和空缓存读取标签、包元数据和精确版本 tarball，核对摘要和签名。 [发行构建输入](../../../docs/DEVELOPMENT.md#9-内部发版与-github-actions)

在目标用户网络核对 Node.js 和 Chromium 下载。使用内网工具链镜像时，在所选渠道 `.env` 写入同源 HTTPS `NODE_MIRROR_URL`，按官网目录提供 `scripts/online-launcher-inputs.js` 固定的官方原始归档。Chromium CDN 不可达时，在同一配置中写入可访问的 `CHROMIUM_MIRROR_URL`。当次要求冷、热路径验收时，核对冷缓存下载进度与摘要，以及已安装的 Node.js、npm 和匹配随包 Playwright 版本的 Chromium 缓存复用。机器模式校验单条 JSON 回执。 [工具链镜像](../../../docs/DEVELOPMENT.md#9-内部发版与-github-actions)

1. 确认根目录下存在 `policies/` 目录，且包含：
   - `policies/product-profile.json`
   - `policies/recipient-policy.json`
2. 打包脚本会自动调用 `packPolicyPackage` 生成 `packages/zymail-private-policy-X.Y.Z.zip` sidecar，并更新 `packages/SHA256SUMS`。

---

### 步骤 5：固定源码提交与全量发布门禁（Verification Gate）

先显式暂存本次发布相关文件、审查并创建本地提交，记录完整 revision。不得包含他人改动。
从独立、干净的固定提交工作树运行门禁与打包；若之后再改运行时代码/契约/Skill，重新提交并重建验收，不能把旧制品标为新提交。

打包器在开始、构建命令结束后和写入发布清单前检查源码来源。tracked 文件有暂存或未暂存改动、
删除，或生产输入目录存在未忽略的 untracked 文件时，返回 `RELEASE_SOURCE_DIRTY`；
构建期间 HEAD 改变返回 `RELEASE_SOURCE_CHANGED`。先提交本轮文件并重新固定源码，
不要为通过门禁清除他人改动。已忽略的编译输出与本地数据不要求入库。

在项目根目录下运行：
1. **快速预检（约 2 秒）**：提交前可加 `--allow-dirty`，提交后跑无参数版本，提前拦截 `dist/` 过期文件、`docs/RELEASE_NOTES.md` 标题/占位符、`verify-upgrade-window` 与 `schema-boundary` 问题：
   ```bash
   npm run release:preflight
   ```
   若预检提示 `dist/` 存在旧版本或非发行文件，先将其移出 `dist/` 归档（`launchers/` 与当前发行产物除外）。
2. **完整发布门禁**：
   ```bash
   npm run verify
   ```
门禁按 `scripts/verify.js` 的 `steps` 数组串行执行（步骤按实际脚本名认定，不按本文档的固定数量引用）：

| 步骤 | 脚本 |
|---|---|
| 模块导入与导出完整性 | `scripts/check-imports.js` |
| 类型检查 | `npm run typecheck`（`tsc --noEmit`） |
| 生成的 Skill 命令参考一致性 | `scripts/generate-command-reference.js --check` |
| Skill 与合约发布门禁（含 `contracts/*.schema.json` 的 Draft 2020-12 / OpenAPI 3.1 校验、敏感信息与私有凭据扫描） | `scripts/validate-skill.js` |
| 升级窗口静态门禁（冻结来源分母与可执行策略比对） | `scripts/verify-upgrade-window.js` |
| 升级边界新鲜度 | `scripts/validate-schema-boundary.js` |
| 知识 V2 存储门禁（七表 + 五十一表） | `scripts/knowledge-v2/validate.js` |
| 知识 V2 小型功能套件（不含容量专项） | `npm run test:knowledge-v2` |
| 发布源闭包 | `scripts/validate-release-closure.js` |
| 行为安全评估 | `scripts/run-behavior-eval.js` |
| Agent 入口验收探针 | `scripts/run-probes.js` |
| 全量自动化测试（Node + WebUI，含版本号载体一致性 ISS-048） | `npm run test:all` |
| WebUI 生产构建 | `npm run webui:build` |
| 文档静态站构建 | `npm run docs:build` |
| 发布包构建（含安装脚本可执行权限 `0755` 的设置） | `scripts/build-release.js` |
| 实际包全来源升级矩阵（构建后对分母逐源执行） | `scripts/run-upgrade-matrix-step.js` |
| 发布包校验（六个发布制品的完整性与发布清单） | `scripts/verify-release.js` |
| 小型原生冒烟（窗口内最早 V1，或全 V2 窗口的最早 V2 / 最新 V2 / 同身份重装 / 切换后服务失败） | `scripts/verify-upgrade-matrix.js --mode native-smoke`（最终发布任务执行） |

> ⚠️ **注意**：必须在全部步骤 100% 绿灯后方可继续。步骤增删以代码为准，不要以本文档的固定数量为准。

升级路由条款：目标安装器按数据库完整性、schema 方向、已审阅迁移前缀和目标运行时实际能力选择直接迁移、辅助迁移或阻止；版本号距离不要求桥接。发布证据仍覆盖来源目录中的全部已审阅结构，tag 创建前先查存在即拒绝，正式包不可同版替换。发布证据含完整来源分母、三原生平台小型 smoke、身份对齐；性能专项复用已通过证据，无相关变化不重跑 10k（口径自 2026-10-05 起覆盖旧专项中的常规容量门禁表述，保留历史验收报告）。

本机在仓库外保留已验证的历史用户包、内嵌 npm 包、manifest 与 SHA256SUMS，校验哈希并保留来源证据；存在源码包时一并保留。这些包用于来源矩阵、能力探测和辅助迁移验收，不再作为用户必须安装的桥接版本。不得因新包构建或清理删除。历史用户包若包含私有策略，只能存放在受限位置，不得作为公开制品分发。仅保留源码或已安装 runtime 不算保留安装包。日常开发使用 `npm run ci`；它不替代本步骤的完整发布门禁。

上一 minor 冻结：在发布 `1.N.0` 前冻结 `1.(N-1).x` 的迁移相关数据格式；之后若仍发布上一 minor 的补丁，它必须保持该格式并用所有已发 `1.N.x` 包通过兼容验收。若后发补丁改 schema 却不能被已发 `1.N.x` 包读取/转换，不得以该补丁号发布，改到新 minor。

---

### 步骤 6：构建用户分发包与产物自检

1. **检查发行输出目录**。验证和构建在执行耗时步骤前预检 `dist/`，输出阻塞路径。失败时先核对归属，再将确认的非发行文件或目录移出 `dist/`。归档的正式制品和已验收的 `launchers/` 按交付约定保留。
2. **执行发布打包**：
   ```bash
   node scripts/build-release.js --skip-verify
   # 或在本地执行完整带校验流程：
   make dist
   ```
3. **检验打包产物**：
   检查 `dist/` 目录下必须存在以下核心文件：
   - `dist/zymail-X.Y.Z-macos-linux.tar.gz`（约 2MB）
   - `dist/zymail-X.Y.Z-windows.zip`（约 2MB）
   - `dist/release-manifest.json`
   - `dist/SHA256SUMS`
4. **抽样校验包内根目录（按平台隔离）**：
   ```bash
   tar -ztvf dist/zymail-X.Y.Z-macos-linux.tar.gz | head -n 20
   python3 -m zipfile -l dist/zymail-X.Y.Z-windows.zip | head -n 25
   ```
   > 注：macOS 自带旧版 `unzip -l` 会将 ZIP 内的 UTF-8 中文文件名显示为乱码，请使用 `python3 -m zipfile -l` 或 `bsdtar -tf` 查验。
   - **macOS / Linux 包**：安装入口为可执行的 `install.sh`，同时包含 `docs/QUICK_START.md`、`docs/RELEASE_NOTES.md`、`packages/`、`policies/` 与 `build-info.json`。独立 WebUI 服务文件（`config/com.zymail.webui.plist`、`scripts/install-service.js`）已退役，不应出现在包内。
   - **Windows 包**：安装入口为 `setup.ps1`，同时包含 `scripts/setup.ps1`、`scripts/windows-runtime-smoke.js`、`docs/QUICK_START.md`、`docs/RELEASE_NOTES.md`、`packages/`、`policies/` 与 `build-info.json`。

5. **核对构建身份（必做，不得跳过）**：
   macOS/Linux 包、Windows 包与源码包三者内嵌 `build-info.json`，`dist/release-manifest.json` 有对应的 `build` 段。
   二者由 `assertReleaseDirectory` 强制校验，但**校验通过不等于你看过它**——
   门禁只保证字段存在且格式正确，不保证它指向你认为的那次构建。

   ```bash
   # 1) 三个内嵌身份制品 + manifest，四方 build_id 必须完全相同
   tar -xzOf dist/zymail-X.Y.Z-macos-linux.tar.gz ./build-info.json
   unzip -p  dist/zymail-X.Y.Z-windows.zip       build-info.json
   tar -xzOf dist/zymail-X.Y.Z-source.tar.gz     ./build-info.json
   python3 -c "import json;print(json.load(open('dist/release-manifest.json'))['build'])"
   ```

   注：三个制品里的路径就是**根目录**（tar 为 `./build-info.json`，zip 为 `build-info.json`）。
   macOS 自带的 bsdtar 不支持 `--wildcards`，`unzip` 的 `*` 也不跨 `/`，不要用通配符去找它。

   逐项确认：
   - 四处 `build_id` **完全一致**；
   - `source_revision` 等于步骤5固定的**源码提交**；步骤7标签必须指向该提交，不要求后续报告提交的 HEAD 等于它；
   - `schema_max` 与当前迁移水位一致。

   `build_kind` 在三个制品间**本就不同**（macOS/Linux 安装包 `user`、Windows 安装包 `windows`、源码包 `source`），
   `build_id` 相同才是对的——它刻意排除 `build_kind`，因为一次发布的多个制品是同一次构建。

   **npm tarball 不内嵌 `build-info.json`，这是设计而非遗漏**：`npm pack` 直接读工作树，
   盖章需要在打包期间往仓库写文件，崩溃或并发构建会留下陈旧身份而门禁照样通过。
   该制品的身份由随其发布的 release manifest 承担。

---

### 步骤 7：固定源码标签并准备 GitHub Release 草稿

获准正式发布后，`vX.Y.Z` 指向签名索引或 `release-manifest.json` 记录的已验收 `source_revision`。同名标签已指向固定提交时复用。发现其他目标时保留原标并对账。

用精确标签创建 GitHub Release 草稿并上传已验收原件。正式 MegaCube 版使用同一批五件 npm 制品、两份正式启动器和 `SHA256SUMS`。新线 `v2.X.Y` 标签触发 `Desktop Release (Zy-Mail Standalone)`：它从同一标签构建三件套共八项资产——`Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg`、`Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe`、`zymail-<version>.tgz`、`dsh-coremail-<version>.tgz`，以及 `SHA256SUMS` 与 `latest.json` 元数据；标签尚无 Release 时由工作流创建草稿。

原生工作流不创建 `desktop-v*` Release、不覆盖已有 Release notes、不把草稿改为正式发布；八项资产集之外的旧线资产会被拒绝。标准标签的正常发布必须配置 Apple 签名与公证凭据；缺少凭据时工作流失败，不能以未签名包冒充签名发布。只有获得明确授权的已发布版本补发才可手工派发 `allow_published_upload=true`，并额外显式选择是否允许未签名 macOS 构建。已有同版 Release 时核对发布状态与资产，匹配即可复用。 [GitHub Release 与合入](references/github-release.md)

---

### 步骤 8：正式发布与用户交付

MegaCube 在 `dev` 阶段完成正式启动器的三端和隔离市场验收，并把证据收录到正式作业。取得同版晋级授权后，复用有效回执，使用 `terminal-release.sh --mode latest` 切换标签。写后回读五个标签，运行三端公网安装命令与默认 DSH 市场冒烟，再以 `--mode deliver --evidence <回执>` 完成渠道交付。 [正式发布作业](../zymail-megacube-release/references/formal-release.md)

正式渠道验收通过后，先等待 `Desktop Release (Zy-Mail Standalone)` 的 `Publish Three-Set Release Assets & Verify 8-Asset Completeness` 作业成功。该作业要求八项三件套资产齐全：四件原生安装包、`zymail-<version>.tgz`、`dsh-coremail-<version>.tgz`、`SHA256SUMS`（覆盖六项载荷）与 `latest.json`，并通过资产摘要和回读校验。门禁成功前不得发布 GitHub 草稿。

发布后按版本标签回读已发布的 Release、源码提交及全部资产 SHA-256，并单独确认 GitHub Latest 指向已发布稳定 `vX.Y.Z` 中 SemVer 最高的版本。GitHub 页面和资产验证完成后再向用户交付正式版本，交付说明同时提供 GitHub Release 链接。GitHub 步骤中断时复用原标签和资产续跑。 [GitHub Release 操作](references/github-release.md)

单独生成用户材料时运行 `node scripts/build-delivery.js --version <版本> --launcher-originals <已验收原件目录>`，传入与正式作业一致的环境。来源取发布工作树，默认输出到主工作树的 `delivery/<版本>/`，其中包含 `Zy-Mail 安装步骤.md`、`Zy-Mail 根证书.pem`、`Zy-Mail 用户手册.pdf`、`Zy-Mail 快速上手.png` 和 `SHA256SUMS`。公网证书渠道省略根证书文件。发布工作树的手册 PDF 由版本准备步骤生成。

MegaCube 公网个人发行使用 `development/latest` 环境构建启动器。安装说明固定绑定 `/zymail-install/development/<launcher_revision>/` 的 URL 和两份脚本的 SHA-256。企业使用经回读的不可变 HTTPS 修订或可信软件中心。生成交付件前，须匿名回读安装说明里的两个下载地址，要求 HTTP 200、格式完整和原件摘要一致。同版本已存在的交付目录按完整文件集和 SHA-256 复用，遇到冲突时保留原件。安装说明描述渠道当前版本，已安装用户从工作台在线升级。整包交付前在该目录运行 `shasum -a 256 -c SHA256SUMS`。 [四件套交付文案](./references/announcement-template.md#四件套交付)

需要单独交付在线命令时，用 `node scripts/print-install-command.js --env-file <环境文件> --launcher-receipt <交付回执>` 输出按摘要固定的两条命令。交付前复核实际入口回读，压缩包交付使用相应文案。 [单文件分发文案](./references/announcement-template.md#单文件在线安装)

交付文案写明从上一正式分发版本到本次的主要变化。发布完成后登记正式分发基准。`main` 合入与发布分支清理按对应授权执行。 [源码合入与清理](references/github-release.md#合入-main-与分支清理)

---

## 🛠️ 常见问题与避坑指南

1. **Unix 归档的执行权限**由 `scripts/build-release.js` 为 `install.sh` 保留，归档验收会核对。
2. **Windows 安装脚本**按安装指南在本机目录打开 PowerShell 运行。命令指定本次进程的执行策略，设备组策略优先。 [Windows 命令](../../../docs/INSTALL.md#独立在线引导与设备策略)
3. **压缩包内中文文件名乱码问题**：
   - 必须确保压缩库（如 `fflate`）启用了 ZIP 格式的 UTF-8 语言标识位（Bit 11，Flag 0x0800）。Windows 10/11 资源管理器原生完全兼容该标准。
4. **`RELEASE_BOUNDARY_FAILED` 报警**：
   - 查看预检报告列出的路径，核实阻塞项归属。构建会清理识别出的过期制品，Finder `.DS_Store` 由发行目录校验忽略。
5. **Linux 用户解压后出现大量 `._*` 文件**：
   - 原因：macOS 的 `bsdtar` 会为带扩展属性（`com.apple.quarantine` / `com.apple.provenance`）的文件额外写入 AppleDouble 条目（`._xxx`）。macOS 自己 `tar -t` 时会隐藏这些条目，因此用 `tar -t` 检查会看不出问题，必须在 Linux 或原始归档层面核对。
   - 解决方案：打包时设 `COPYFILE_DISABLE=1`（`scripts/build-release.js` 已内置），并在打包后解析 tar 头断言归档内不存在 `._*` 与 `.DS_Store`；断言不通过即报 `RELEASE_BUILD_FAILED`。

---

## 📚 附录与参考资源

- [发布前自检检查单](./references/release-checklist.md)
- [群发通知文案模版](./references/announcement-template.md)
