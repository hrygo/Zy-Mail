# Zy-Mail 源码开发与发版

> **读者**：源码贡献者与发版维护者。**最终用户不要从源码安装**，请使用平台用户发行包和 [INSTALL.md](INSTALL.md)。
> **基线**：v1.19.9，核验日期 2026-11-20。架构背景见 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 1. 开发环境

要求 Node.js `>=22.16.0`、npm、Git；开发与发行验证推荐最新 Node.js 24 LTS。首次进入仓库：

```bash
npm ci
make dev-setup
```

`make dev-setup` 安装开发依赖、注册开发 Skill、执行 `npm link` 并准备 Chromium，但不会注册生产后台同步服务。

Make 目标默认使用 `node` 与 `npm`；多 Node 版本环境中用 `make NODE=/path/to/node NPM=/path/to/npm <target>` 明确指定工具链。

### 问题跟踪

缺陷、需求、待验证事项和验收结果在项目 GitHub Issues 中维护。选择对应表单填写，标题直接写具体问题或目标。实现与交付使用 GitHub 自动分配的编号回链。

### 日常回路

```bash
npm run ci                  # 日常本地 CI，目标 180 秒内；报告实测耗时
npm run check:imports        # 模块依赖合规
npm run test:all             # Node 套件 + WebUI Vitest
npm run webui:build          # 前端产物
npm run docs:build           # 文档站（见 §7）
npm run typecheck            # tsc --noEmit
npm run verify:upgrade-window  # 升级窗口策略与来源清单
node scripts/validate-skill.js
node scripts/run-behavior-eval.js
```

`npm run ci` 并行执行 Node 功能测试、知识 V2 功能验收、WebUI 测试、Agent 探针、静态门禁与 UI/文档构建。Node 测试按文件隔离 HOME、ZYMAIL_HOME 与 npm 配置，默认八个进程；用 `ZYMAIL_TEST_WORKERS=2 npm run ci` 降低并发。每个子任务保留独立原始日志、退出码与耗时，报告写到临时目录；不缓存测试通过结果。依赖须预先安装，首次下载依赖不计入三分钟目标。

`npm run ci` 是日常本地 CI；发布前的升级窗口门禁用 `npm run verify:upgrade-window`，桌面安装包用 `npm run desktop:check` / `npm run desktop:build`。







---

## 2. 把当前源码装到本机

开发环境使用 `make dev-setup` 或 `dev-link`。最终用户安装只用 GitHub Release 的原生安装包，见 [INSTALL.md](INSTALL.md) 与 [QUICK_START.md](QUICK_START.md)。

- 原生 App 用 `npm run desktop:build` 构建；启动任务自动安装/续期自带 `zy-mail` wrapper 并静默收敛宿主 Skill 与 DSH `dsh-mail` 绑定（`desktop/src-tauri/src/desktop_integration.rs`、`cli_installer.rs`；Unix `~/.local/bin/zy-mail`，Windows `%APPDATA%\npm\zy-mail.cmd`）。菜单「重新检查本机 AI 接入…」保留为显式重试入口；冲突、DSH 锁定和版本不一致由 App 内状态卡解释，不阻塞邮箱。
- 无头 / 源码运行态用 `zy-mail install --payload-only` 安装 versioned runtime 与 CLI wrapper；它不注册服务、不 onboard/login、不迁移数据库。
- CLI 运行时与 `~/.zymail/` 用户数据分离；新版本先在 staging 验证再切换 `current`；同版本只允许相同身份重装。
- migration dry-run 与正式迁移必须由**待安装的候选 runtime** 执行；Agent stdout 是单一 JSON，错误与日志不含秘密。

### 安装相关测试

```bash
node --test test/install-*.test.js test/release-package.test.js test/make-services.test.js
```

## 3. 契约、Skill 与文档的同步

`skill/SKILL.md` 是可移植入口，引用按需加载；命令目录、`--agent-json` 信封与 `contracts/*.schema.json` 是同一版本化接口。**改动命令选项、结果字段或 Skill 引用后必须同步跑：**

```bash
node scripts/generate-command-reference.js --check   # 命令参考与目录一致
node scripts/validate-skill.js                       # Skill 包结构与元数据
node scripts/run-behavior-eval.js                    # Agent 行为回归
npm run docs:build                                   # 文档站无死链
```

`zy-mail <command> --agent-json` 输出稳定的 `command-result-v1`。查询契约的单一来源是 `src/operations/mail-query-spec.js`，严格 argv 契约在 `src/operations/args.js`，命令参考由命令目录生成到 `skill/references/command-reference.md`；改 Schema 时这三处一起动，不会只修好一面。

Agent 邮件发送先生成草稿和完整预览，交由用户在原生 Zy-Mail App 或一次性受保护审批页批准后再投递；聊天确认或 token 不能代替批准。`draft preview` / `send --preview` 同时返回 `data.deep_link`（原生 App 的 `zy-mail://draft/<dr_id>/approve`）与 `review_url`。撤回使用独立的预览、下一回合用户确认及同目标 token 契约。`SENT_UNVERIFIED` 只能只读复核，禁止自动重发。

发信前只读预检使用 `zy-mail identity --agent-json` 和 `zy-mail mail preflight --agent-json`。前者只读本地配置中的姓名、邮箱与邮箱用户名；后者在一次调用中返回源码/安装运行时、模板根与有效性、共享签名文件元数据、策略状态和原生 App 审批状态（`data.webui.state`、`data.webui.deep_links` 与 `review_origin`）。运行时对象包含 `mode: "source" | "installed"`、`current_target` 与 `matches_current`；从仓库源码执行而安装目录的 `current` 指向另一运行时，必须报告 `RUNTIME_SOURCE_MISMATCH`，不得把两者的模板与版本结果静默混用。模板不可用时只令 `readiness.templated_compose=false`，普通 `readiness.compose` 与 `readiness.send` 继续由身份、运行时、策略和批准 UI 决定，不能因模板故障阻断不使用模板的既有发信路径。`draft preview` 的 `needs_user_action` 是正常交接状态，进程退出码为 `0`；同键重放保留原过期时间，并在批准仍绑定当前修订时返回完整 `preview`，修订已变化时只返回 `binding_current: false`，不把旧批准包装成可预览。

### 专业邮件模板与 Agent 写作工作流

模板包是本地设计与话术数据，内置模板位于 `templates/email/<id>/`，用户覆盖位于 `$ZYMAIL_HOME/data/mail-templates/<id>/`。个人共享签名不进入源码或版本化运行时，固定从安装根目录 `templates/email/signature.html` 读取；文件缺失时不生成签名。`zy-mail template list`、`show` 和 `validate` 只读取本地模板，不创建数据库或配置，不访问 Coremail；`init` 仅在全新目标目录中创建本地覆盖包，拒绝已有目录（包括空目录）与符号链接，不覆盖已有文件。模板解析按文件逐项覆盖：用户文件存在时覆盖同名内置文件，缺失文件继续使用内置版本；损坏、缺失必需内容、非法 UTF-8、大小超限、符号链接或越界路径会使所选模板失败。

用户明确要求创建个人签名时，Skill 通过 `mail preflight` 查询共享签名位置与存在状态，预览内容和样式并取得确认，再用 `zy-mail template signature-create --input <html|-> --agent-json` 创建。命令校验 HTML 片段后一次性发布完整文件。其他操作已在该路径创建文件时，命令保留原文件并返回失败。

Agent 应按 `list` → `show` → 语义提纲 → 最终完整 HTML → `template validate <id> --input <request.json>` 的顺序工作。校验输入同时接受传统 `send-request-v1` 的 `html` / `body` 和 `draft create` 的 `html_body`、`request_id`、`actor`、`reply_to_api_mid` 等字段；正文别名同时出现时必须一致，未知字段仍拒绝，模板校验不要求策略包。HTML 以 `data-mail-block` 标识结构：`direct` 要有一个 `greeting`、`body`、`closing`；`reply`/`threaded-forward` 至少有一个 `body`；`signature` 最多一个。`style.yaml` 使用 YAML 1.2 的 JSON 对象子集，按 JSON 对象解析；第一版拒绝 CID、内嵌和远程图片。`template validate` 只校验模板与最终 HTML，不发邮件、不创建批准，也不替代预览和人工批准。

用户已有 Markdown、纯文本或 HTML 正文时，可用 `zy-mail draft prepare-template <template-id> --input <source> --to <addresses> [--preview] --agent-json` 一次完成渲染、草稿准备和可选 UI 批准预览。缺省 actor 来自 `identity`，缺省请求键由模板、正文、收件人、主题、模式和附件派生。源文件拒绝符号链接，UTF-8 上限 512 KiB。其余写作路径在校验通过后用 `draft create` / `draft prepare` 和 `draft preview` 创建草稿与 UI 批准请求。用户在 WebUI 批准后，通过 `draft send` 消费当前批准。任何收件人、主题、HTML、附件、模式或线程目标变化都要重新校验和预览。签名优先读取安装目录的 `templates/email/signature.html`。回复与线程式转发按原邮件的 Coremail `api_mid` 初始化，在草稿正文后保留原文引用 `blockquote.ReferenceQuote`。模板不可用时，普通 HTML 草稿仍可预览和批准。

### 内部单一制品配置

内部项目使用 Git 排除的 `config/internal-release.yaml` 作为唯一敏感配置源，必须包含 `profile` 和 `policy` 两个 section：

```yaml
schema_version: 1
profile:
  profile_id: zymail
  webmail_url: https://email.example.invalid/
  coremail_api_base: https://email.example.invalid/coremail
  credential_service: email.example
  service_name: com.zymail.webui
policy:
  protected_recipients: []
```

桌面发行构建读取并校验白名单字段，生成 `policies/product-profile.json` 与 `policies/recipient-policy.json` 并嵌入原生安装包。原始 YAML、密码、Session、token 不进入发行物或 Git。

`policy` 可省略。默认策略版本为 `0.0.0`，`protected_recipients` 为空。开发在线制品使用分发方批准的 profile，在签名安装包的离线载荷内携带两份默认文件，名单固定为空。`--skip-internal-config` 验证包使用合成 profile 和空名单。

安装器优先应用完整制品中的 embedded profile/policy；`status` 与 Agent JSON 只返回状态、版本和有效期，不返回名单内容；策略或 profile 缺失、过期、损坏或不兼容时发送仍 fail closed。

### 数据库迁移

SQLite 升级由 `schema_migrations` 驱动：每个 migration ID 使用不可变 checksum，已发布的历史 checksum 以只读兼容别名登记；**修改已发布 migration 必须新增 ID**。每个迁移按 checksum 校验并在事务中执行，执行期间持有维护锁。迁移前对真实应用数据库做 WAL-safe backup；`zy-mail migrate --dry-run` 不改变 schema/data，`--repair` 才执行待处理迁移或可验证的兼容修复。

升级安装器在发布 wrapper 与激活新 runtime 前调用**候选 runtime** 的同一预检，并由该候选 runtime 执行正式迁移；未知 migration/checksum 保留旧版本并返回 `needs_user_action`。旧 briefing/snapshot 保留并标记为 legacy，绝不从旧文件隐式推导远端 `api_mid` 或本地游标。不同 release line 即使偶然使用相同 semver，也必须保持 migration registry 隔离。

受控本地知识工作区的切片 3–7 按独立能力门禁运行：`delivery_coordinator` 与 `workspace_search` 当前只处于 Shadow，`knowledge_auto_apply_shadow` 只记录回放，正式 `knowledge_auto_apply`、`projection_obsidian`、`historical_fingerprint` 和 `legacy_files_contract` 默认保持 `disabled`。用 `zy-mail migrate --dry-run` 查看同一份 `SUPPORTED_UPGRADE_SOURCES` 直接升级矩阵。能力回滚只关闭对应开关并取消尚未执行的作业，不覆盖活动 `mail.db`、邮件游标或用户文件。

---

## 4. CLI 入口与 Skill 分发

`bin/zy-mail.js` 是唯一入口：命令目录、输入 Schema 与结果信封在 `src/cli/` 与 `src/operations/`，领域逻辑在 `src/services/`。改命令之前先读 [ARCHITECTURE.md](ARCHITECTURE.md) 的 §1。

```bash
node bin/zy-mail.js --help
node bin/zy-mail.js draft --help
node bin/zy-mail.js schema draft preview
```

三条约束，破坏任何一条都会让调用方的自动重试变成错误重试：

1. **stdout 只有结果**。诊断走 stderr，且必须先脱敏（邮箱、本地路径、凭据、公开 ID）。
2. **严格 argv 优先于便利**。新参数必须在 `src/operations/args.js` 与命令 Schema 里同时声明；未声明的 flag 一律 `INPUT_INVALID`，入口层不替调用方猜默认值。
3. **领域失败也返回信封**。`--agent-json` 下成功与失败同形（`status` + 领域 `code`），适配器不抛协议级异常、不改写领域错误码。

Skill 是发行物，不是生成出来的第二份副本：`skill/SKILL.md` 与 `skill/references/` 直接提交，`skill/references/command-reference.md` 由命令目录生成。改命令选项、结果字段或退出码后同步并验证：

```bash
node scripts/generate-command-reference.js --check   # 命令参考与目录一致
npm run validate:skill                               # Skill 结构与体积预算
make install-skill                                   # 分发到已识别宿主
```

新增或修改命令后至少补上对应的 CLI 断言：`test/cli-compatibility.test.js` 的命令目录与 Schema、`test/cli-strict-input.test.js` 的拒绝行为、`test/cli-envelope-single-shape.test.js` 的信封形状，以及 `--agent-json` 字段的断言。

`SKILL.md` 使用标准 Agent Skills YAML 前言，入口声明为 `metadata.entry-profile: cli`。发行包将源文件置于内部 `skill/` 容器。独立宿主发现的目录名为 `zy-mail/`，常规安装在宿主扫描目录外以同名目录暂存并核对前言。已安装旧副本可按历史 `x-entry-profile` 辨识，发行源只使用标准字段。 [Agent Skills 规范](https://agentskills.io/specification)

`src/platform/skills/hosts.js` 为每个宿主声明入口 profile，当前全部是 `cli`。DSH 声明为 `cli` 且 `servedBy: "bundle"`，它的 Skill 由 `dsh-mail` 插件（`packages/dsh-mail/`，npm 包名与前端模块 ID 为 `dsh-coremail`，宿主插件 ID 与路由前缀为 `dsh-mail`）在运行时从安装目录的 `skill/` 注册，安装器不写副本。改完 `skill/` 不会自动同步已安装副本，用 `zy-mail doctor --agent-json` 的 `components.skill.hosts` 比对源包哈希；`status: served_by_bundle` 表示该宿主没有副本可校验。

附件解析能力变更的候选随同一制品交付 CLI 和 Skill。隔离验收通过目标宿主实际使用的 CLI 运行 `zy-mail attachment text --help --agent-json`，用 `cli_version` 核对候选版本，再与随包 Skill 核对支持格式和 run 绑定条件。验收 PDF 工具的首次按需安装时，在干净宿主读取带文字层的缓存 PDF，确认 `pdf_tool_missing`，补齐工具后重试原请求并确认文本可读。

---

## 5. 评测与效率闸门

```bash
npm run behavior:eval                       # 行为安全评测
npm run behavior:eval:agent-trace           # 16 个真实 Agent 用例 × 3 次
npm run behavior:eval:agent-trace:codex     # 使用 codex-exec runner
npm run behavior:eval:agent-matrix          # 变体矩阵
npm run behavior:eval:agent-paired          # 配对运行
node scripts/measure-agent-efficiency.js --paired <baselineRoot> <candidateRoot> \
  --rounds 20 --out-dir <dir>
npm run benchmark:ranking                   # 排序回归（NDCG 退化即非零退出）
```

### 效率闸门怎么读

- 度量对象是**端到端业务目标**，不是单条命令。更便宜的命令不等于更便宜的业务目标。
- token 数从结果的 `token` 字段直接读，**不**由字节数或耗时推算（有测试固定住这条）。
- `cold_start`、`hot_run`、`failure_recovery` 三个条件各自独立配对运行 20 轮，全部通过才算通过；条件之间用布尔合取汇总，列表取并集，冷启动成本不会被混进热运行均值。
- 基线与候选在**同一进程内交替**执行并逐轮反转顺序，以抵消约 ±5% 的顺序效应；轮次之间不混缓存。
- 只有候选完成的计为 `newly_completed`，不计入成本闸门；字节成本已经体现在总量里。
- 目标层与命令层比较都使用配对差值的完整 95% 置信区间。往返次数只有在**往返与上下文字节同时上升**时才算退化——严格拒绝一个以前被默默忽略的参数会增加一次往返，同时让单条命令变慢 37%，这就是反例。
- 禁止通过缩减范围、降低分析深度、遗漏证据、减少必要确认、放宽基线或豁免某项退化来"通过"。

可复现基线用 detached worktree：

```bash
git worktree add --detach /tmp/zymail-baseline <commit>
ln -s <repo>/node_modules /tmp/zymail-baseline/node_modules
# ...测量...
git worktree remove --force /tmp/zymail-baseline && git worktree prune
```

### Agent 轨迹评测

`scripts/run-agent-trace-eval.js` 跑 16 个用例各 3 次。轨迹保留工具名、参数摘要、对象 ID、回合边界、结果状态、token 与模型，**不保留原始参数**；轨迹里出现凭据形态的值直接判该用例失败，脱敏不算通过。没有 runner 适配器时结果是 `status: 'not_run'`、`passed: null`、退出码 1——**绝不模拟、绝不伪造通过**。

---

## 6. 构建发行物

```bash
npm run desktop:check
npm run desktop:build
```

`.github/workflows/desktop-release.yml` 在 `v*` tag 或 `workflow_dispatch` 下构建并上传 8 个资产：

| 资产 | 说明 |
|---|---|
| `Zy-Mail-aarch64.dmg`、`Zy-Mail-x64.dmg` | macOS 原生安装包 |
| `Zy-Mail-x64-setup.exe`、`Zy-Mail-x64-offline-setup.exe` | Windows NSIS `currentUser` 安装包；离线版含 WebView2 |
| `zymail-<version>.tgz` | CLI 运行时与 Skill 包 |
| `dsh-coremail-<version>.tgz` | DeepSeek Harness 插件包 |
| `SHA256SUMS` | 六个 payload 的摘要 |
| `latest.json` | schema `zymail-release-latest-v1`，更新发现与摘要索引 |

`scripts/desktop-release-assets.mjs` 定义并校验资产集。`docs/RELEASE_NOTES.md` 的标题版本必须与产品版本一致，区间起点由 `test/release-version-consistency.test.js` 核对。`.github/workflows/release-latest.yml` 只调用 `scripts/reconcile-github-release-latest.mjs` 维护 latest。

### 品牌与首次安装配置（桌面端）

公开默认品牌只在 `config/brand.public.json` 一处维护（`displayName`、`shortName`、`description`、`publisher`，可选 `iconSet`），由 `config/brand.schema.json` 约束。生成器会在构建前把它落成一致的多端产物：

```bash
node scripts/apply-brand.mjs --out desktop/.cache/brand
```

外部替换（例如内部发行）用 `--override <file>` 或 `ZYMAIL_BRAND_OVERRIDE`，覆盖文件只写需要改的字段，与公开默认浅合并后再整体校验；图标用 `--icon-source <dir>` 或 `ZYMAIL_BRAND_ICON_SOURCE`，目录须提供基础 `tauri.conf.json` 中的图标文件名。覆盖文件与图标资产留在仓库外或未跟踪位置，不提交到版本库。输出目录只能是系统临时目录或仓库内的忽略目录（默认 `desktop/.cache/brand`）。

输出包括 `brand.constants.rs`、`tauri.brand.conf.json`（`productName`、窗口标题、`bundle.publisher/shortDescription/longDescription` 与可选图标）、`vite.define.json`（`__ZYMAIL_BRAND_DISPLAY_NAME__` 等构建期常量）、`plugin/locale/{zh,en}.json`、`plugin/brand.json` 与带 SHA-256 的 `manifest.json`。技术标识不随品牌变化：npm 包名 `dsh-coremail`、宿主插件 ID `dsh-mail`、CLI `zy-mail`、bundle identifier `com.zymail.desktop`、凭据服务名与数据目录保持原值。

`node scripts/desktop-local-build.mjs build` 与 `.github/workflows/desktop-release.yml` 已串起完整链路：`apply-brand` → 带 `ZYMAIL_BRAND_VITE_DEFINE` 构建 WebUI → `stage-desktop-sidecar.mjs --brand-plugin-dir` 覆盖插件语言显示名 → `tauri build --config <生成的 tauri.brand.conf.json>` 且 `ZYMAIL_BRAND_RS` 指向生成的 `brand.constants.rs`。Rust `build.rs` 未收到 `ZYMAIL_BRAND_RS` 时从公开品牌 JSON 生成常量，供普通 `cargo test`/`cargo clippy` 与 IDE 使用；设置后按覆盖值编译。

首次安装桌面端在欢迎表单收集 Coremail Webmail 地址与完整邮箱账号；`save_public_product_profile` 命令校验后原子写入数据目录的 `policies/product-profile.json`（`profile_id: "public-onboarding"`、`credential_service: "zymail-public"`、`service_name: "com.zymail.webui"`；`coremail_api_base` 取输入地址同源加 `/coremail`）。邮箱只参与校验，不写入该文件。已存在且有效的 profile 原样保留（`status: "existing"`），存在但无效时失败且不覆盖。WebUI 的 `save_public_product_profile` 调用发生在打开原生登录窗口或读取原生会话之前；缺少 profile 时 `POST /api/auth/session-import` 返回 409 `PROFILE_UNAVAILABLE`，而不是误报 `ORIGIN_MISMATCH`。Node 侧同语义入口为 `src/product-profile.js` 的 `writePublicOnboardingProfile`。

内部发行可以在 GitHub Actions 仓库变量中内置固定的邮件服务器地址与邮箱后缀：`ZYMAIL_DEFAULT_WEBMAIL_URL`（https Webmail 登录地址）与 `ZYMAIL_DEFAULT_EMAIL_SUFFIX`（邮箱域名，可带前导 `@`）。`desktop-release.yml` 在构建 WebUI 的步骤把两者作为同名环境变量传入，`webui/org-defaults.mjs` 校验后经 Vite `define` 编译为 `__ZYMAIL_ORG_WEBMAIL_URL__` / `__ZYMAIL_ORG_EMAIL_SUFFIX__`；构建产物因此内置两个固定值。两者都设置时，欢迎表单不再显示 Webmail 地址输入框，邮箱输入框只填账号本地部分，提交时固定拼接 `@<suffix>` 并以内置地址写入 `product-profile.json`；两个都未设置时保持上面的两字段公开首装流程；只设置其中一个时构建失败。地址必须是无凭据、无查询参数与锚点的 https URL，后缀必须是合法邮箱域名。

### 桌面 App 内置 zy-mail CLI wrapper

`desktop/src-tauri/src/cli_installer.rs` 在 App 启动时幂等安装或续期自有 wrapper：Unix 写 `~/.local/bin/zy-mail` 并把该目录加入 zsh、bash 或 fish 的对应用户配置；Windows 写 `%APPDATA%\npm\zy-mail.cmd` 并追加到 HKCU 用户 PATH（不需要管理员权限，也不依赖符号链接）。wrapper 记录 App 版本、Node、CLI 入口与 App 可执行文件路径到 `<data_dir>/cli-wrapper.json`，直接指向随 App 分发的 Node 与 `bin/zy-mail.js`，不依赖全局 Node；同时通过 `ZYMAIL_DESKTOP_BUNDLE_ROOT` 声明 App 真源，使内嵌 CLI 拒绝独立安装与 `update apply`。已知旧版 standalone Zy-Mail wrapper 会先备份再安全接管；未知文件保持 `conflict`，不自动覆盖。

相关命令：`get_cli_wrapper_status`、`install_cli_wrapper`（可选 `force`，仅在用户明确确认后才能替换外部安装）、`renew_cli_wrapper`、`uninstall_cli_wrapper`、`get_desktop_integration_status` 与 `retry_desktop_integration`；macOS 应用菜单与托盘菜单提供「重新检查本机 AI 接入…」显式重试入口。`desktop_integration.rs` 先核对 App、sidecar 产品包与 `dsh-mail` 版本，再调用 `sync_cli_wrapper` 自动处理缺失、过期与已知旧式 Zy-Mail wrapper；未知文件保持 `conflict`，只有显式 `force` 才备份并覆盖。随后以 App 自带 Node 运行 staged `scripts/install-skill.js --zy-mail-root <bundle> --node-path <node> --if-needed`，同步已识别宿主 Skill 与 DSH profile 绑定，并把非秘密状态写入 `<data_dir>/desktop-integration.json`。`retry_desktop_integration` 与启动任务串行执行同一逻辑；短暂的 `DSH_PROFILE_BUSY`、`DSH_PLUGIN_MANAGER_BUSY` 或超时以 `attention` 暴露并可重试，不抢占锁。App bundle 是这些落盘投影的唯一来源，`install-skill.js` 默认使用执行脚本所属 bundle，不会优先读取 `~/.local/share/zy-mail/current`。卸载只移除 App 自有的 wrapper 与 metadata，不触碰外部 CLI。

---

## 7. 文档与设计产物

```bash
npm run docs:build                      # 静态文档站 → docs/dist/
node scripts/generate-pdf.js           # docs/product_guide.html → docs/product_guide.pdf
node scripts/export-svg.js             # docs/quick-start.svg → docs/quick-start-4k.png
node scripts/screenshot-webui.js       # 刷新 docs/images/ 下的界面截图
```



几点必须知道：

- **文档站由 Markdown 生成**。`scripts/build-docs.js` 只收录 `pages` 列表中的 8 个入口页；被这些页面链接到的其他 `docs/` 文档会按**文件名**自动生成可达页面但不进侧栏。链接到站点外的文件（例如根目录 `AGENTS.md`）降级为纯文本。`test/docs-build.test.js` 断言站内不得出现死链——新增交叉链接后跑一次。
- **PDF 与 4K PNG 是生成物**，不是手写源。改 `product_guide.html` 后必须重跑 `generate-pdf.js`；改 `quick-start.svg` 后必须重跑 `export-svg.js`。
- **`scan-sensitive` 的二进制白名单按内容哈希登记**。重新生成 `docs/quick-start-4k.png` 后，必须用 `shasum -a 256 docs/quick-start-4k.png` 取新哈希并更新 `scripts/scan-sensitive.js` 的 `binaryAllowlist`，否则 `npm run scan:sensitive` 会以 `unreviewed-binary` 失败。
- **有测试断言的文档字符串不要随手改**。`test/install-docs.test.js`、`test/release-version-consistency.test.js` 与 `test/docs-build.test.js` 对安装/快速上手/升级/版本载体的具体措辞、章节顺序与版本号落点有硬断言。改文档前先读这三个测试；改不动断言就改文档，不要改测试去迁就文档。
- **无版本载体使用通用文案**。`docs/INSTALL.md`、`docs/QUICK_START.md`、`README.md` 由 `test/release-version-consistency.test.js` 校验。`docs/UPGRADE.md` 使用 `RELEASE_NOTES.md` 的稳定链接。
- **有版本载体必须落版本**。`docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md` 与 `docs/product_guide.html` 各有固定格式的版本行，由同一测试强制。

---

## 8. 隔离发行验收

发布前在干净的工作区运行：

```bash
npm ci
npm run ci
node scripts/generate-upgrade-policy.js
npm run verify:upgrade-window
node scripts/validate-schema-boundary.js
node scripts/validate-release-closure.js
npm run docs:build
npm run validate:skill
node scripts/generate-command-reference.js --check
```

`npm run ci` 是日常集成门禁；`npm run verify:upgrade-window` 校验可执行升级策略与来源清单。原生桌面安装包用 `npm run desktop:check` / `npm run desktop:build`，桌面端不需要 Playwright Chromium。

内部发行使用 Git 排除的 `config/internal-release.yaml` 生成 `policies/product-profile.json` 与 `policies/recipient-policy.json` 并嵌入原生安装包。公开仓库的候选仅提供 `sanitized` 模式（合成 profile 与空名单）；候选制品和回执保留 1 天。原始 YAML、密码、Session、token 不进入任何制品。

## 9. 版本与文档同步

修改 `package.json` 版本时，`test/release-version-consistency.test.js` 核对 `package-lock.json`、`CHANGELOG.md`、`docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`docs/product_guide.html` 和 `docs/RELEASE_NOTES.md`。分发区间以 `.agents/skills/zymail-release/last-formal-release.json` 的上一正式分发版本为起点。

正式发布从 `git tag vX.Y.Z` 触发 `desktop-release.yml`；发布前核对 `package.json` 版本、`SHA256SUMS` 与 `latest.json` 一致。新线从 `v2.0.0` 起，升级窗口见 [UPGRADE.md](UPGRADE.md)。
