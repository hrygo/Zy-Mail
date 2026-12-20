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
npm run verify              # 完整发布门禁，包含实际安装包升级矩阵
node scripts/validate-skill.js
node scripts/run-behavior-eval.js
```

`npm run ci` 并行执行 Node 功能测试、知识 V2 功能验收、WebUI 测试、Agent 探针、静态门禁与 UI/文档构建。Node 测试按文件隔离 HOME、ZYMAIL_HOME 与 npm 配置，默认八个进程；用 `ZYMAIL_TEST_WORKERS=2 npm run ci` 降低并发。每个子任务保留独立原始日志、退出码与耗时，报告写到临时目录；不缓存测试通过结果。依赖须预先安装，首次下载依赖不计入三分钟目标。

`npm run verify` 仍执行全部发布门禁，具体步骤以 `scripts/verify.js` 为准。日常 CI 不执行会要求固定已提交源码的 `release-package.test.js`、分发包构建、实际包全来源升级矩阵及安装包验证；这些必须在发布时执行。知识 10k 容量专项已有验收，无相关变更不重跑；不执行 100k。CI 通过只证明本次检查范围，不能替代发布验收。

完整发布验证按依赖分阶段执行：静态契约 → 并行功能测试与 Agent 探针 → UI/文档构建 → 打包 → 并行执行全来源升级矩阵与安装包验收。共享构建目录的写入仍等待读任务结束；最终两个门禁只读相同制品，在独立环境与输出目录中执行。每阶段失败都会阻断后续阶段，17 个门禁均保留，完整日志与阶段耗时写入回执声明的临时报告目录。

升级矩阵默认六个独立进程，可用 `ZYMAIL_MATRIX_WORKERS=1 npm run verify` 降低并发，或向 `verify-upgrade-matrix.js` 传 `--workers 1..8`。每次矩阵运行先对实际目标 npm 包执行一次隔离安装，再按包 SHA256 与运行时内容 SHA256 校验各路线的独立副本，避免为同一包重复下载、安装依赖；每条来源仍独立生成历史数据库，完整执行迁移、开放写入后的数据验证与同身份重装。没有跨运行的测试成功缓存；进程崩溃、缺失路线、重复或额外结果均使门禁失败。Node 文件队列优先启动实测最慢的安装与来源测试，减少尾部等待；该提示只改变顺序，新文件和未列出的文件仍全部执行。

历史运行时夹具仍从固定 Git revision 取原版本程序和迁移代码，排除该版本的 `docs/`、`test/`、`issues/` 开发材料，减少重复归档和解压。固定历史转换器实际依赖的审计基线与参考包按原 revision 单独保留。每次继续由历史程序实际生成数据库并校验来源 schema；已迁移夹具继续执行固定历史转换器，没有用当前版本程序代替旧版本或缓存测试结果。

---

## 2. 把当前源码装到本机

```bash
make setup
```

`make setup` 先构建发行包，再通过共享安装器刷新 versioned runtime、CLI wrapper、Skill 和后台同步服务。新版本完成验证后，安装器按平台扫描 `PATH` 与 npm 全局 prefix，仅清理可确认属于旧 Zy-Mail 的 CLI 入口。同版本不同包会拒绝替换，`--force` 不能绕过；静态资源或运行代码改变时必须提升版本并重新验收。

`make install-cli` 只更新全局 npm CLI 包，不切换后台同步服务使用的 versioned runtime；更新源码运行态用 `make setup`。当前版本的 npm 发行包不存在时，该目标会自动先执行 `make dist`。

最终用户安装仍直接使用 `./install.sh` 或 Windows 的 `setup.ps1`。

### 安装相关测试

```bash
node --test test/install-*.test.js test/release-package.test.js test/make-services.test.js
```

安装实现应保持这些不变式：

- 安装运行时与 `~/.zymail/` 用户数据分离；
- 新版本先在 staging 验证，再切换 `current`；
- 每个 versioned runtime 写入 package/CLI entry 身份；同版本只允许相同身份重装；
- migration dry-run 与正式迁移必须由**待安装的候选 runtime** 执行，不能由当前 installer bundle 代跑；
- 服务注册之后必须通过 localhost health，且 `registered/enabled/active/healthy` 四项齐全；
- Agent stdout 是单一 JSON，错误与日志不含秘密；
- 最终用户流程不依赖源码构建工具。

---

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

`make dist` 读取并校验白名单字段，生成 `policies/product-profile.json` 与 `policies/recipient-policy.json`，嵌入完整 macOS/Linux 与 Windows 安装包，并同时写入本机 Git 排除的 `policies/` 目录供 `make setup` 使用。原始 YAML、密码、Session、token 不进入 npm 包、源码包或 Git。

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
make dist
# `make pack` 是兼容别名，执行同一套验证与发行构建
```

该命令先运行完整验证门禁，再生成：

| 产物 | 用途 |
|---|---|
| `dist/zymail-<version>.tgz` | 标准 npm 运行时包，仅含应用代码、生产依赖声明与预构建 WebUI；最终用户安装时联网下载依赖 |
| `dist/zymail-<version>-macos-linux.tar.gz` | macOS/Linux 用户包，以 `install.sh` 启动 |
| `dist/zymail-<version>-windows.zip` | Windows 用户包，以 `setup.ps1` 启动 |
| `dist/zymail-<version>-source.tar.gz` | 通过公开 allowlist 构建的源码包 |
| `dist/release-manifest.json` | 机器可读发行清单 |
| `dist/SHA256SUMS` | 发行物校验值 |

源码包只从 Git 已跟踪且通过敏感信息扫描的 allowlist 文件构建，并明确排除本地数据、下载物、问题附件/设计暂存目录和根目录维护文件；`.gitignore` 不作为发布边界。npm、用户包、Windows 包和源码包均执行同一敏感内容门禁。`dist/` 只存放上述四类产物加清单与校验值；完整 profile/policy 只嵌入 macOS/Linux 与 Windows 用户安装包，不作为单独资产发布。原始 YAML 不放入任何制品。

`build-release.js` 校验 `docs/RELEASE_NOTES.md` 的标题版本和内容。缺失、版本不符或说明未写完时返回 `RELEASE_BUILD_FAILED`。同一份说明进入两平台归档、文档站和在线签名索引。区间起点由 `test/release-version-consistency.test.js` 核对。

单独构建而不重复门禁（只用于已完成验证的流水线阶段）：

```bash
node scripts/build-release.js --skip-verify
```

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

`desktop/src-tauri/src/cli_installer.rs` 在用户确认后安装 App 自有 wrapper：Unix 写 `~/.local/bin/zy-mail` 并把该目录加入 shell profile；Windows 写 `%APPDATA%\npm\zy-mail.cmd` 并追加到 HKCU 用户 PATH（不需要管理员权限，也不依赖符号链接）。wrapper 记录 App 版本、Node、CLI 入口与 App 可执行文件路径到 `<data_dir>/cli-wrapper.json`，直接指向随 App 分发的 Node 与 `bin/zy-mail.js`，不依赖全局 Node。

相关命令：`get_cli_wrapper_status`、`install_cli_wrapper`（可选 `force`，仅在用户明确确认后才能替换外部安装）、`renew_cli_wrapper`、`uninstall_cli_wrapper`；macOS 应用菜单与托盘菜单提供「安装 zy-mail 命令行工具…」入口。已有非 App 创建的 `zy-mail` 时状态为 `conflict`，只有 `force` 才备份并覆盖；App 升级或移动后状态为 `needs_renewal`，`renew_cli_wrapper` 更新绑定；卸载只移除 App 自有的 wrapper 与 metadata，不触碰外部 CLI。

---

## 7. 文档与设计产物

```bash
npm run docs:build                      # 静态文档站 → docs/dist/
node scripts/generate-pdf.js           # docs/product_guide.html → docs/product_guide.pdf
node scripts/export-svg.js             # docs/quick-start.svg → docs/quick-start-4k.png
node scripts/screenshot-webui.js       # 刷新 docs/images/ 下的界面截图
node scripts/build-delivery.js         # 用户交付目录 → 主工作树 delivery/<版本>/
```

`scripts/build-delivery.js` 组装用户交付文件夹，包含 `Zy-Mail 安装步骤.md`、`Zy-Mail 根证书.pem`、`Zy-Mail 用户手册.pdf`、`Zy-Mail 快速上手.png` 和 `SHA256SUMS`。公网证书渠道省略根证书文件。手册和快速上手图取自发布工作树的 `docs/product_guide.pdf` 和 `docs/quick-start-4k.png`，默认写入主工作树的 `delivery/<版本>/`，由 `.gitignore` 排除。交付件在同级临时目录完整组装后原子就位。重试时，只有文件集合、长度、摘要和校验清单一致才复用原交付目录。已有目录缺件、内容不同、含外来文件或符号链接时，脚本报告 `DELIVERY_OUTPUT_UNSAFE` 并保留原目录。若平台或文件系统无法原子替换预建的空目录，脚本保留该目录，首次生成时请选择尚未创建的输出路径。用 `--skip-remote-check` 预览时须用 `--output` 指定独立目录。

启动器原件默认取主工作树 `dist/launchers/`，也可用 `--launcher-originals` 指向对应档案。生成交付件前，从安装命令实际使用的入口回读两份启动器并校验原件摘要。MegaCube 的 `development` 渠道使用 `/zymail-install/development/latest/` 提供已验收的启动器修订。其他发布源或渠道从 `/zymail-install/<channel>/<version>/` 下载启动器。脚本运行时从对应渠道发现并验签应用版本，后续升级由工作台完成。 [发行工作流程](../.agents/skills/zymail-release/SKILL.md#步骤-8正式发布与用户交付)

几点必须知道：

- **文档站由 Markdown 生成**。`scripts/build-docs.js` 只收录 `pages` 列表中的 8 个入口页；被这些页面链接到的其他 `docs/` 文档会按**文件名**自动生成可达页面但不进侧栏。链接到站点外的文件（例如根目录 `AGENTS.md`）降级为纯文本。`test/docs-build.test.js` 断言站内不得出现死链——新增交叉链接后跑一次。
- **PDF 与 4K PNG 是生成物**，不是手写源。改 `product_guide.html` 后必须重跑 `generate-pdf.js`；改 `quick-start.svg` 后必须重跑 `export-svg.js`。
- **`scan-sensitive` 的二进制白名单按内容哈希登记**。重新生成 `docs/quick-start-4k.png` 后，必须用 `shasum -a 256 docs/quick-start-4k.png` 取新哈希并更新 `scripts/scan-sensitive.js` 的 `binaryAllowlist`，否则 `npm run scan:sensitive` 会以 `unreviewed-binary` 失败。
- **有测试断言的文档字符串不要随手改**。`test/install-docs.test.js`、`test/release-version-consistency.test.js` 与 `test/docs-build.test.js` 对安装/快速上手/升级/版本载体的具体措辞、章节顺序与版本号落点有硬断言。改文档前先读这三个测试；改不动断言就改文档，不要改测试去迁就文档。
- **无版本载体使用通用文案**。`docs/INSTALL.md`、`docs/QUICK_START.md`、`README.md`、`install.sh` 和 `setup.ps1` 由 `test/release-version-consistency.test.js` 校验。`docs/UPGRADE.md` 使用 `RELEASE_NOTES.md` 的稳定链接。
- **有版本载体必须落版本**。`docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md` 与 `docs/product_guide.html` 各有固定格式的版本行，由同一测试强制。

---

## 8. 隔离发行验收

```bash
node scripts/verify-release.js
```

验收器在精确的临时 HOME/XDG/npm cache 中，以联网 npm 模式安装真实用户包，并验证：checksum、Agent JSON/退出码、CLI 版本、审批入口状态与后台 health、失败升级回滚。它尊重执行环境已有的 registry/proxy 配置，关闭 audit/fund 侧向请求以保持验收边界稳定；registry 不可达时验收应明确失败。验收结束后仅清理它创建的临时目录。

最终用户 `.tgz` 不携带 `node_modules`；发布构建同时把完整依赖打成 `packages/zymail-<version>-offline.tgz` 一并放进发行包。安装器采用**在线优先、离线回退**策略：标准 `.tgz` 内含 `config/release-dependency-lock.json`，在线安装先把该锁物化为暂存根的 `package-lock.json`，再用 `npm ci --omit=dev --ignore-scripts` 安装固定版本并校验每个包的 integrity（旧版包无此文件时保持原 `npm install` 路径）；当 `npm` 缺失或在线安装失败时自动回退就地解包内置离线载荷。`.tgz` 也可供 `npm install -g` 或 registry 已就绪的场景使用。Chromium 由 `playwright-core` 在安装阶段单独准备，它是首装耗时的主要来源：交互模式下会先打印提示并实时转发下载进度，连续 3 分钟无输出即判定停滞并结束等待，非交互模式给 15 分钟硬上限。npm 拦截 `prepare`（`webui:build`）不是打包缺陷——包内已带预构建 WebUI 产物。

**Chromium 可选离线包**由 `npm run chromium:bundle`（`make dist-chromium`）单独构建，产物是 `chromium-bundles/zymail-<version>-chromium-<platform>-<arch>.tgz` 与 `.sha256`，内部为对应 revision 的 `chromium-*`、`chromium_headless_shell-*`、`ffmpeg-*` 目录加一份逐文件校验清单。**它刻意不进入主发行包、也不放进 `dist/`**——`dist/` 是发布边界目录，会拒绝任何未登记的条目。在已装好浏览器的机器上按平台各构建一次，再把 `.tgz` 单独分发给无法访问 CDN 的目标机，放到安装器旁的 `packages/` 目录即可。安装器用 `--chromium=auto|download|offline`（或 `ZYMAIL_CHROMIUM_SOURCE`）选择来源：默认 `auto` 优先尝试在线下载，下载或探活失败时再回退校验并释放可选离线包；`offline` 绝不联网。构建与验收命令见 `scripts/build-chromium-offline.mjs`，安装期校验见 `src/install/chromium-offline.js`。

---

## 9. 内部发版与 GitHub Actions

正式发版以 `package.json` 的版本号为唯一来源。完整内部制品必须在拥有被 Git 排除的 `config/internal-release.yaml` 的受控工作目录中生成：

```bash
make dist
node scripts/verify-release.js
git tag vX.Y.Z
```

`make dist` 会从该 YAML 生成 profile 与收件人策略，嵌入 macOS/Linux 和 Windows 用户安装包，并在同一 `dist/` 目录生成 `.tgz`、用户包、源码包、`release-manifest.json` 与 `SHA256SUMS`。原始 YAML 不进入任何制品；安装器会自动应用包内 profile/策略。

### 公网与企业发布作业

`node scripts/release-private.js <阶段> --env-file <文件> --release-root <目录>` 按固定提交运行，`--env-file` 必须指向仓库外的受保护环境文件。唯一发布机为每个仓库串行执行写入。公网制品和启动器的默认更新标签为 `latest`。开发自验启动器显式选择仓库外的受保护开发环境文件，同版候选应用包仍内置 `latest`，设备在签名升级切换时保留同源同公钥的自验选择。个人正式发布作业使用按 `.env.megacube-latest.example` 字段准备的仓库外配置；示例文件只含合成值，真实注册源、公钥、CA、签名种子和凭据由 Actions Secrets 或受控发布机注入，不得提交。企业发布使用基于 `.env.enterprise.example` 的仓库外配置。受控发布进程为受管文件库提供路径限定的 Basic 凭据，签名适配器从标准输入读取原文，向标准输出返回 64 字节 Ed25519 签名。 [环境与阶段契约](specs/release-install-user-journeys.md#3-发布实现)

| 阶段 | 作业输入与回执 |
| --- | --- |
| `preflight` | `--signer <适配器>` 验证实际签名键、干净提交、版本、部分读权限和原标签。在线可加 `--launcher-originals <目录> --launcher-build <构建回执>` 导入已批准的双平台脚本。 |
| `stage` | `--signer <适配器>` 签名本次作业。企业本机打包使用 `--internal-config <文件>`。跨网交接用 `--candidate-directory <目录>` 导入同一固定提交的制品。五包按精确版本逐一回读。线上签发隔离候选授权。 |
| `verify` | 在线从目标网络回读五包、索引和不可变脚本，用 `--acceptance-inputs <新目录>` 导出已验签的精确候选和授权供隔离验收。企业离线用 `--mode offline --signer <适配器> --offline-inputs <目录>` 封装并验签三端安装材料。 `--evidence <回执>` 纳入三端原生验收。 |
| `promote` | `--authorize <签名索引正文 SHA-256>` 记录发布负责人对该候选的授权，复用正式作业的有效验收回执，核对原标签并逐包晋级。MegaCube 在 `dev` 阶段收录正式启动器的三端和隔离市场验收，并完成同版自验与包龄核对。 |
| `deliver` | `--evidence <回执>` 纳入真实入口的三端写后冒烟。生成说明、双脚本命令和交付回执，企业离线核对软件中心原件。 |
| `renew` / `rollback` | 使用同一作业与 `--authorize`。HTTP 作业另给出新 `--channel-version`、`--sequence`、`--channel-signer`。核对实际标签后续签或恢复。遇到第三方写入时作业冻结。 |
| `archive` | `--archive-directory <新目录>` 归档已验收的 MegaCube 原件和独立回执。 |

隔离候选用 `node scripts/release-acceptance-registry.js --directory <导出目录> --env-file <所选环境>` 在 QA 设备的回环地址提供精确版本。HTTPS 模式加 `--tls-cert` 与 `--tls-key`。进程核对授权、公钥、启动器修订、五包及适用的 HTTP 清单，并在各包路径下提供归档和精确依赖元数据。`--dependency-registry <获准 HTTPS 镜像>` 为五包以外的依赖提供只读元数据重定向。每次读取检查授权时效。一次性 QA 设备运行导出目录中的原始脚本，必要时用临时受保护策略绑定同渠道、同签名键的回环镜像。受管 HTTP 模式加 `--preserve-endpoint` 保留发布源的主机与路径前缀，QA 网络将该源仅路由到 `listen_url`。目标网络回读在发布作业中独立记录。

`managed-http-readonly` 使用独立 `--channel-signer`。发布、续签和回退使用新清单包版本及同一 profile、代次、标签下严格递增的序号。发布机以同一账户运行，在 `~/.local/state/zy-mail/release-publisher/` 保存仓库写锁与序号账本。候选的清单临近到期时，对原索引执行 `renew` 并提供 `--signer <索引签名适配器>`，随后导出并验收新的精确授权。活动清单同索引续签时在写锁内复核实际指针，可用更高序号替换过期待回读的续签。交付复查活动清单和设备信任有效期。

HTTPS 正式发布（`latest` 或 `stable`）推进五包 `latest`，交付需通过三端命令和标准市场冒烟。HTTPS `dev`、`pilot` 保留隔离候选的市场验证，交付三端命令。受管 HTTP 仅推进签名渠道清单标签，五包仍按精确版本回读，可用于软件中心的签名离线交付。

MegaCube 从候选入库即计算 DSH 市场包龄，按公网 `dsh-coremail`、`zymail` 的发布时间和受验宿主的有效 pnpm 等待时间取得放行回执。结合包龄与预计晋级时间，在 `dev` 阶段安排正式启动器验收及签名候选授权。常规切换后独立回读五标签、冒烟实际安装和默认市场。经明确授权的直接切换另行留证。 [正式发布作业](../.agents/skills/zymail-megacube-release/references/formal-release.md)

离线软件中心通过 `node scripts/release-private-offline.js --directory <实际投放目录> --public-key <独立交付的公钥> --key-id <ID> --profile-id <ID>` 核验。同一命令加 `--print-install-receipt` 输出 `install_receipt`，由 IT 写为管理员保护的 `offline-install.json`，与停用在线检查的 `updates.json` 同目录。离线输入目录提供按平台和架构分组的 Node 官方归档、Chromium 归档及配套 `.sha256`。交付目录包含停用策略模板、三端平台包、同版离线插件和工具链。 [企业信任与交付](specs/release-install-user-journeys.md#4-folib-用户读取与-http-安全边界)

要求 Windows `AllSigned` 时，构建 `stage` 与生成启动器的 `verify` 均提供 `--windows-script-signer <适配器绝对路径>`。签名完成后生成平台包清单和启动器修订。 [签名适配器与服务模板](../config/windows-allsigned/README.md)

`release-job.json` 保存环境指纹、源码身份、五包摘要、脚本修订、原标签和逐包对账。验收回执携带同一 `environment_fingerprint`、`source_revision`、`version`、`build_id`、`index_sha256`、`launcher_revision` 和 `artifacts`。在线候选验收还携带 `candidate_authorization_sha256`，HTTP 回执附 `channel_manifest`，离线回执附 `offline_manifest_sha256`。实际写权限由对应写入和写后回读证明。开入口前核对各平台的验收项目。 [原生验收矩阵](specs/release-install-user-journeys.md#6-实施清单和验收)

`scripts/build-online-release.js` 同批次产出签名四包和标准市场包 `dsh-coremail`。包索引协议保留三个制品字段。市场包以独立摘要和 manifest 校验进入发布回执。MegaCube 开发自验可沿用终端助手。 [MegaCube 发布流程](../.agents/skills/zymail-megacube-release/SKILL.md#执行发布)

### 端到端发版与跨平台验收流程

```mermaid
flowchart TD
    A["准备版本和更新说明<br/>读取 last-formal-release.json"] --> B["固定干净源码提交<br/>npm run verify 与全来源升级矩阵"]
    B --> C["构建签名四包与标准市场包<br/>绑定两平台启动器修订"]
    C --> D["暂存 candidate 并匿名回读五件制品<br/>校验摘要、签名和启动器"]
    D --> E["Linux 和 Windows 原生候选验收<br/>晋级 dev 并交给用户自验"]
    D --> F["dev 阶段核对公网 DSH 包龄<br/>取得同版放行回执"]
    D --> H["dev 阶段使用正式启动器验收三端<br/>收录正式作业回执"]
    E --> G["取得同版验收结论与晋级授权"]
    F --> I["复用有效回执<br/>写入五包 latest"]
    G --> I
    H --> I
    I --> J["匿名回读五个标签<br/>三端实际安装与默认 DSH 市场冒烟"]
    J --> K["发布同版 GitHub Release<br/>回读源码标签和资产"]
    K --> L["交付用户并登记正式分发基准"]
```

图示为 MegaCube 常规正式路线。项目正式版本包含 GitHub Release，使用同版签名候选及正式启动器。直接切换和回退按正式作业参考处理。合入 `main` 与发布分支清理按对应授权执行。 [MegaCube 正式发布作业](../.agents/skills/zymail-megacube-release/references/formal-release.md) · [GitHub Release 与合入](../.agents/skills/zymail-release/references/github-release.md)

跨平台验收使用隔离环境。MegaCube `dev` 启动器候选使用 Linux 和 Windows 克隆，同一阶段用 `latest` 正式启动器完成 Windows、macOS、Linux 原生验收。保留绑定正式候选授权的回执，清理本次验收资源。 [MegaCube 候选验收](../.agents/skills/zymail-megacube-release/SKILL.md#验收候选)

- **macOS** 在仓库外隔离 `HOME`、`ZYMAIL_HOME`、`XDG_DATA_HOME`、测试端口、launchd 服务与钥匙串条目。完成后停止并注销本次进程与服务，移除沙箱。
- **Linux** 从停机 Lima 基线克隆，验证 `Zy-Mail-install.sh`、`systemd --user` 和工作台。完成后清理本次克隆并确认基线停机。
- **Windows** 从停机 Parallels 基线克隆，在普通用户会话及来宾固定磁盘运行本平台入口。核对计划任务和凭据管理器。完成后清理本次克隆并确认基线停机。

在干净的发布工作区运行 `npm ci`。离线打包器核对已安装生产依赖与 `package-lock.json` 的版本，缺失必需依赖或版本不一致时停止构建。

首次安装的 Node.js 下载源是一份内嵌候选表，见 `scripts/online-launcher-inputs.js` 的 `NODE_PUBLIC_MIRRORS`：npmmirror、阿里云、清华、中科大与 Node.js 官网。启动器对这些候选并发探测 `v<版本>/SHASUMS256.txt` 的首字节延迟，按最快且可达的顺序尝试下载，全部不可达时回退所选渠道的 `NODE_MIRROR_URL`。

`NODE_MIRROR_URL` 使用与 `REGISTRY_URL` 相同的 HTTPS 源，按官网目录结构提供 `v<版本>/node-v<版本>-<平台>-<架构>.<扩展名>`，脚本内置该地址和所选渠道的 CA。候选从 `scripts/online-launcher-inputs.js` 取版本与 SHA-256，新增镜像前从目标用户网络确认匿名下载可用；只有字节与固定 SHA-256 一致才继续检验归档、Node.js、npm 和 SQLite。字段为空时没有私服回退，公网候选失败即报下载失败。

该地址指向独立的静态文件路由，不能复用 Verdaccio 的包路径。旧线 MegaCube 渠道已冻结在 1.30.0，不再随新线发布，节点镜像的暂存脚本（`stage-node-mirror.js`）随之退役；新线只通过 GitHub Release 三件套资产交付，不再维护 `NODE_MIRROR_URL` 目录布局。

### GitHub Actions 快测与候选验收

使用源码快照同步时，目标仓库接收经扫描的快照。快照提交的 `Local-source` 记录本地源码 SHA，两个提交的 Git 树一致。快照按远端 `main` 快进累积。按授权直接合入已验收发布提交时，保留签名制品对应的源码身份。 [GitHub Release 与合入](../.agents/skills/zymail-release/references/github-release.md)

在干净的本地 `main` 预检并同步快照。`github` 远端指向目标仓库，发布者使用已登录的 `gh`。 [实施计划](plans/2026-11-21-github-free-ci-and-git-history.md)

```bash
node scripts/sync-github-snapshot.mjs --dry-run
ZYMAIL_ALLOW_PUSH=1 node scripts/sync-github-snapshot.mjs --push
```

`.github/workflows/ci.yml` 在 `quick-check`（Ubuntu 24.04）内由 `scripts/github-ci.mjs` 按 `fetch-depth: 2` 浅差异路径路由（PR 与 `main` 推送共用同一套规则），先运行依赖安全审计、文档构建与完整静态/契约门禁（导入、类型、生成式命令参考、Skill、升级窗口、Schema 边界、发布闭包、敏感扫描、行为评估）：仅改文档时就地执行文档与发布一致性校验；涉及对应路径时，并行调度下游作业 `webui-and-compat`（WebUI 测试/构建与 Node 22.16.0 SQLite/CLI 兼容性）、`knowledge-and-probes`（知识库 V2 验收与 Agent 探针）、4 分片 LPT 均衡的 `node-suite`（单文件独立进程隔离、按需启用 `mock.module`、单文件超时保护、实时失败输出与进度心跳）、`windows-smoke` 与 macOS 的 `desktop-check`（品牌构建、桌面/WebUI 测试、sidecar 体积断言、Rust clippy/tests），并在 `quick-check` 输出 `$GITHUB_STEP_SUMMARY` 门禁回执。`main` 推送不再强制全量，与 PR 一样按合并提交的变更路径路由；无法取得差异时回退 full。涉及共享 `dist/` 打包、真机启动 Chromium 或完整本地历史标签的 19 项测试继续由本地 `npm run ci` / `npm run verify` 与 `release-validation.yml` 覆盖。

`.github/workflows/desktop-release.yml` 只在 `v*` 标签推送与手动 `workflow_dispatch` 触发，负责构建、签名并发布八项发行资产；日常 PR 与 `main` 推送不构建安装包。

`.github/workflows/release-validation.yml` 由 `main` 手动触发，仅提供 `sanitized` 模式，使用合成 profile 和空名单，构建不读取仓库 Secret。企业策略候选只在私有维护仓库构建；公开仓库不得上传或分发内部策略材料。

Linux 构建同一套六件制品，Linux、Windows x64、Windows ARM64 和 macOS ARM64 按同一份清单校验并冒烟测试。策略包随两份平台用户包交付。上传前校验策略 ZIP 摘要，并核对包内策略文件、离线载荷和策略 ZIP 中的策略一致。Unix 验证在线 npm 安装。两个 Windows 作业以空 npm 缓存验证依赖失败后切到内置载荷，并检查 Chromium、任务计划与凭据管理器。回执记录快照、源码树、运行架构、包摘要、策略模式、空名单与策略摘要。候选制品和回执保留 1 天，已登录且有仓库读取权限的人员可下载。 [GitHub Actions 制品下载权限](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)

本地 `npm run verify` 验证完整升级来源矩阵。发布者在受控环境构建和签名正式制品，使用 Lima、Parallels 和按需启用的 macOS 隔离环境收集与正式候选绑定的回执。正式渠道晋级使用 MegaCube 的回读、验签和原生回执门禁。

如果 Windows 执行策略阻止了从浏览器下载的脚本，先在可信发布页核对 ZIP 的 SHA-256，再解除下载标记重试；不要在未核对来源时全局放宽 PowerShell 执行策略：

```powershell
Get-FileHash .\zymail-<version>-windows.zip -Algorithm SHA256
Get-Content .\SHA256SUMS
Unblock-File -LiteralPath .\setup.ps1
.\setup.ps1 -Agent -Json -NoOpen
```

---

## 10. 版本与文档同步

修改 `package.json` 版本时，`test/release-version-consistency.test.js` 核对 `package-lock.json`、`CHANGELOG.md`、`docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`docs/product_guide.html` 和 `docs/RELEASE_NOTES.md`。分发区间以 `.agents/skills/zymail-release/last-formal-release.json` 的上一正式分发版本为起点。重新构建已登记的同一版本时，起点为该回执的 `previous_version`。缺少更早的正式锚点时，起点为升级来源目录中早于目标的最高版本。

安装契约以 [INSTALL.md](INSTALL.md) 与 [QUICK_START.md](QUICK_START.md) 为准；产品语义与阶段门槛以 [MAIL_ACTION_LIFECYCLE.md](MAIL_ACTION_LIFECYCLE.md) 为准。