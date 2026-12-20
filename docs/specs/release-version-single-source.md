---
title: "发布版本号单一事实来源与载体清单校验"
date: 2026-09-29
status: superseded
---

# 发布版本号单一事实来源与载体清单校验

> **已归档（2026-12-21）**：本文描述的独立安装脚本、在线启动器与 MegaCube 渠道已随 PR #61 / #62 退役。当前生效口径见 [INSTALL.md](../INSTALL.md)、[QUICK_START.md](../QUICK_START.md) 与 [UPGRADE.md](../UPGRADE.md)：唯一下载来源是 GitHub Release 的原生安装包，更新只做 `latest.json` 发现。本文保留为历史设计记录，不再作为执行契约。

本文记录已完成的历史设计。当前版本载体及分发契约见 [源码开发与发版](../DEVELOPMENT.md#7-文档与设计产物)。

> 摘要：产品版本号当前有 **15 个人工维护点**，自动校验只覆盖其中 **6 个**。v1.17.10 发布过程中实测漏改 5 处，其中 `docs/UPGRADE.md` 的失效链接已随 `dist/zymail-1.17.10-*.tar.gz` 进入待分发产物。本方案用「删除非必需载体 + 显式载体清单断言 + 构建期强校验」把漏改从「靠人记住」变成「构建即失败」。

---

## 1. 问题结论

### P1 · 产品版本号载体 15 处，自动校验只覆盖 6 处

`test/release-version-consistency.test.js` 断言 6 个文件与 `package.json` 一致。实际需要维护的是 15 处（按文件内出现次数）：

| # | 载体 | 行 | 现有测试覆盖 |
| :--: | :--- | :--- | :--: |
| 1 | `package.json` | 3 | ✅ |
| 2 | `package-lock.json` | 3, 9 | ✅ |
| 3 | `CHANGELOG.md` | 最新 `## vX.Y.Z` 标题 | ✅ |
| 4 | `docs/USER_GUIDE.md` | 3 | ✅ |
| 5 | `docs/PRODUCT_GUIDE.md` | 3 | ✅ |
| 6 | `docs/product_guide.html` | 2759 | ✅ |
| 7 | `极速安装与更新指南.md` | 1（标题） | ❌ |
| 8 | `极速安装与更新指南.md` | 35（安装包名） | ❌ |
| 9 | `极速安装与更新指南.md` | 56（RELEASE_NOTES 链接） | ❌ |
| 10 | `版本更新说明.md` | 1（区间标题） | ❌ |
| 11 | `docs/RELEASE_NOTES_v<X.Y.Z>.md` | 文件名 + 标题 | ❌ |
| 12 | `scripts/build-release.js` | 244（`userFiles`） | ❌ |
| 13 | `一键安装或更新.command` | 6（欢迎语） | ❌ |
| 14 | `一键安装或更新.bat` | 6（欢迎语） | ❌ |
| 15 | `docs/UPGRADE.md` | 7（RELEASE_NOTES 链接） | ❌ |

未覆盖面 9 处（#7–#15）。其中 #7、#8、#10、#11、#13、#14 会直接进入用户分发包。

### P2 · 分发包内死链（实测已发生，尚未修复）

```text
docs/UPGRADE.md:7
  > 💡 面向最终用户的详尽体验升级说明见 [RELEASE_NOTES_v1.17.6.md](RELEASE_NOTES_v1.17.6.md)。
```

当前 `dist/zymail-1.17.10-macos-linux.tar.gz` 与 `zymail-1.17.10-windows.zip` 内的 `docs/` 只包含 `RELEASE_NOTES_v1.17.10.md`。已实测确认：

```bash
tar -xzf dist/zymail-1.17.10-macos-linux.tar.gz -O ./docs/UPGRADE.md | grep -nE 'RELEASE_NOTES'
# 7:> 💡 ...见 [RELEASE_NOTES_v1.17.6.md](RELEASE_NOTES_v1.17.6.md)。
tar -ztf dist/zymail-1.17.10-macos-linux.tar.gz | grep RELEASE_NOTES
# ./docs/RELEASE_NOTES_v1.17.10.md
```

用户点击该链接得到 404。

### P3 · 「已 tag」与「已分发」语义混淆

v1.17.7 / v1.17.8 / v1.17.9 三个 tag 与 CHANGELOG 条目均存在，但从未正式分发，用户手中仍是 v1.17.6。上一版 `版本更新说明.md` 因此写成 `V1.17.8 → V1.17.9`，区间口径失真。

记录机制已在上一次改动中建立（`.agents/skills/zymail-release/last-formal-release.json`），但 SOP 文本仍写「六点强一致性」，与实际载体数量不符，会继续误导执行者。

### P4 · 构建脚本对缺失文件静默容忍

`scripts/build-release.js:247`：

```js
for (const item of userFiles) {
  const source = join(ROOT, item);
  if (statSync(source, { throwIfNoEntry: false })) copyInto(source, join(userRoot, item));
}
```

文件缺失时静默跳过。若 `docs/RELEASE_NOTES_v<version>.md` 不存在，构建成功但产物不含更新说明，无任何报错。

---

## 2. 当前实现与根因

### 2.1 现有校验实现

`test/release-version-consistency.test.js`（全文 21 行）：读取 `package.json` 的 `version`，然后对 6 个目标逐条 `assert.match` / `assert.equal`。执行链路已验证可用：

- `package.json` → `test:node = node scripts/test-runner.js`
- `scripts/test-runner.js:10-13` → `readdirSync(testRoot).filter(name => name.endsWith(".test.js"))`
- `scripts/verify.js` 第 6 步 → `npm run test:all`

结论：**新增测试文件无需任何注册，会自动进入门禁。**

### 2.2 为什么「扫描全仓库版本号」不可行（已实测否决）

曾考虑把校验改为「全仓库不得出现与 `package.json` 不同的版本字面量」。实测否决：

| 实测项 | 结果 |
| :--- | :--- |
| 通用 semver `\b\d+\.\d+\.\d+\b` 命中的受控文件 | 157 个 |
| `package-lock.json` 单文件命中行 | 901 行（依赖版本，本就不同） |
| 用当前行前缀 `1\.17\.` 收窄 | 16 个 |
| 用旧 minor `1\.1[0-6]\.` 扫描 | 27 个，绝大多数为误报 |

**决定性反例**：仓库合法存在多个互不相同的版本命名空间，内容层面无法区分。

| 语义 | 实例 | 位置 |
| :--- | :--- | :--- |
| 产品版本（必须 == package.json） | `1.17.10` | `package.json:3` |
| 最低升级来源版本 | `1.6.0` | `docs/UPGRADE.md:19,20,30,38,40,42,44,89`、`docs/INSTALL.md:158,162,163,165` |
| Node 运行时版本 | `22.16.0` | `docs/UPGRADE.md:22,77`、`Makefile:99`、`.github/workflows/ci.yml:81-87` |
| 依赖版本 | 任意 | `package-lock.json`（901 行） |
| 历史产品版本 | `1.17.5` 等 | `CHANGELOG.md`、`docs/RELEASE_NOTES_v1.17.*.md` |

任何「所有版本号必须相等」的断言都会把 `1.6.0` / `22.16.0` 一并判红。补白名单等于把「手工枚举 6 项」换成「手工枚举 157 项」，问题在原地复发。

### 2.3 根因

**产品版本号是派生数据，却被当作独立数据手工复制到 15 个位置；唯一的保障是一份手写枚举清单。** 手写枚举注定只覆盖作者记得的点，每新增一个载体就再失准一次。

---

## 3. 目标行为

1. **非必需载体归零**：用户可见脚本与指南中不再出现产品版本字面量，改为运行时由其他来源呈现，或使用与版本无关的稳定引用。
2. **必需载体有断言**：剩余每一个载体都在 `test/release-version-consistency.test.js` 中有明确断言。
3. **回归有防线**：已删除的载体用否定断言固化，防止重新引入。
4. **构建即失败**：`docs/RELEASE_NOTES_v<package.version>.md` 缺失或版本不匹配时，`scripts/build-release.js` 直接抛错，不再静默跳过。
5. **SOP 与实现一致**：`.agents/skills/zymail-release/` 的载体数量描述与实际断言集合一致。

**明确的非目标**：不引入版本号生成代码；不改动 `package.json` / `CHANGELOG.md` 的人工升版流程；不做全仓库内容扫描；不新增白名单文件。

---

## 4. 推荐解决方案

采用「**删除 + 断言 + 构建期强校验**」三件套，不引入任何需要长期维护的白名单。

### 方案对比

| 方案 | 做法 | 评价 |
| :--- | :--- | :--- |
| A 模板化注入 | `.command`/`.bat`/指南改模板，构建期替换版本号 | 可行但成本高：repo 根目录会失去可直接双击运行的脚本；需新增模板处理逻辑 |
| B 全仓库内容扫描 | 断言无「不一致的版本号」 | **已实测否决**（见 2.2） |
| C 只补 5 个漏点进现有清单 | 清单从 6 扩到 15 | 治标：下次新增载体仍会漏 |
| **D 删除非必需载体 + 显式清单断言 + 构建期强校验** | 见下文 | **推荐** |

### 选 D 的理由

- **删除优于生成**：`.command` 第 6 行的版本号是冗余信息——紧接着执行的 `install.sh` 会由安装器打印真实版本（实测输出 `正在安装 Zy-Mail 1.17.10（包含 CLI、Agent Skill、Chromium 与 WebUI 服务）…`）。删掉它不损失任何信息，且不需要模板机制。同类判断适用于指南标题与安装包名。
- **稳定引用优于版本化引用**：`版本更新说明.md` 位于仓库根与产物根，每次发布被覆盖、文件名恒定。把 `UPGRADE.md` 与指南的链接指向它，此类死链**永久消失**，无需构建期生成逻辑。
- **否定断言优于内容扫描**：载体删除后加一条「该文件不再包含版本号」的断言，成本极低且不受多命名空间干扰（`极速安装与更新指南.md` 删除后仅剩 `22.16.0`，可用 `v` 前缀区分）。
- **构建期强校验优于静默跳过**：把 `docs/RELEASE_NOTES_v<version>.md` 的存在性变成硬性前置条件，版本不匹配时立即失败。

### 处理后的载体清单

删除 #7、#8、#9、#13、#14 的版本字面量，把 #11、#15 改为稳定引用后，需要与 `package.json` 严格相等的载体降为 **7 处**，另有 3 条否定断言：

| 类别 | 载体 | 断言 |
| :--- | :--- | :--- |
| 严格相等 | `package.json`、`package-lock.json`(2 字段)、`CHANGELOG.md` 最新标题、`docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`docs/product_guide.html` | `== version` |
| 存在性 + 相等 | `版本更新说明.md` 标题区间、`docs/RELEASE_NOTES_v<version>.md` 标题 | 存在且含当前版本 |
| 否定断言 | `一键安装或更新.command`、`一键安装或更新.bat`、`极速安装与更新指南.md` | 不含版本字面量 |
| 稳定引用 | `docs/UPGRADE.md` | 不含 `RELEASE_NOTES_v<数字>`，且引用 `版本更新说明.md` |
| 构建期 | `scripts/build-release.js` | 由 `pkg.version` 推导，缺失即抛错 |

> 注：上表是方案设计时的目标态（否定断言 3 个载体）。实施后经复核已把否定断言扩到 8 个载体，最终断言集合以 §7.2 与 §8.1 为准。

---

## 5. 详细实施步骤

### 步骤 1 · 删除 `一键安装或更新.command` 的版本字面量

- **文件**：`~/Documents/Zy-Mail/一键安装或更新.command`
- **位置**：第 6 行
- **当前**：`echo "   📬 欢迎使用 Zy-Mail v1.17.10 一键极速安装与更新"`
- **目标**：`echo "   📬 欢迎使用 Zy-Mail 一键极速安装与更新"`
- **原因**：版本号冗余，下一行 `./install.sh` 会由安装器打印真实版本
- **边界**：仅删除 `v1.17.10 ` 片段，保留 emoji 与前后空格对齐；不改动脚本其余逻辑与可执行权限（当前 `0755`）

### 步骤 2 · 删除 `一键安装或更新.bat` 的版本字面量

- **文件**：`~/Documents/Zy-Mail/一键安装或更新.bat`
- **位置**：第 6 行
- **当前**：`echo    📬 欢迎使用 Zy-Mail v1.17.10 一键极速安装与更新`
- **目标**：`echo    📬 欢迎使用 Zy-Mail 一键极速安装与更新`
- **原因**：同步骤 1
- **边界**：`.bat` 需保持 UTF-8 编码（第 2 行 `chcp 65001` 依赖它）；只改该行，不动 `-ExecutionPolicy Bypass` 调用行

### 步骤 3 · 清理 `极速安装与更新指南.md` 的 3 处版本引用

- **文件**：`~/Documents/Zy-Mail/极速安装与更新指南.md`

| 行 | 当前 | 目标 |
| :--: | :--- | :--- |
| 1 | `# 📬 Zy-Mail v1.17.10 快速安装与更新指南` | `# 📬 Zy-Mail 快速安装与更新指南` |
| 35 | ``  * 将最新的 `v1.17.10` 安装包解压到本地电脑。`` | ``  * 将收到的安装包解压到本地电脑。`` |
| 56 | `  * 请查阅随包附带的升级说明：[RELEASE_NOTES_v1.17.10.md](docs/RELEASE_NOTES_v1.17.10.md)。` | `  * 请查阅随包附带的升级说明：[版本更新说明.md](版本更新说明.md)。` |

- **原因**：第 1、35 行为冗余版本号；第 56 行是版本化链接，改稳定引用后永久有效
- **边界**：第 9 行的 `>= 22.16.0`（Node 最低版本）**必须保留**；第 26、43、54 行的 `http://127.0.0.1:12345` 含数字但非版本号，不动
- **相对路径正确性**：该文件位于仓库根，`版本更新说明.md` 同目录；在分发包中两者同样同在根目录（已实测产物布局）

### 步骤 4 · 修复 `docs/UPGRADE.md` 死链

- **文件**：`~/Documents/Zy-Mail/docs/UPGRADE.md`
- **位置**：第 7 行
- **当前**：`> 💡 面向最终用户的详尽体验升级说明见 [RELEASE_NOTES_v1.17.6.md](RELEASE_NOTES_v1.17.6.md)。`
- **目标**：`> 💡 面向最终用户的详尽体验升级说明见 [版本更新说明.md](../版本更新说明.md)。`
- **原因**：这是 P2 实际缺陷。改为稳定引用后，不再随版本产生新链接，也不会再出现死链
- **边界**：**只改第 7 行**。该文件第 19、20、22、30、38、40、42、44、77、89 行含 `1.6.0`（最低升级来源版本）与 `22.16.0`（Node 版本），语义完全不同，必须原样保留
- **相对路径正确性**：`docs/UPGRADE.md` → `../版本更新说明.md`；分发包内两者分别位于 `./docs/UPGRADE.md` 与 `./版本更新说明.md`，已实测确认

### 步骤 5 · `scripts/build-release.js` 改为按 `pkg.version` 推导更新说明路径

- **文件**：`~/Documents/Zy-Mail/scripts/build-release.js`
- **位置**：第 239–248 行（`userFiles` 数组及其消费循环）

**当前逻辑**：

```js
const userFiles = [
  "install.sh", "setup.ps1", "一键安装或更新.command", "一键安装或更新.bat", "极速安装与更新指南.md", "版本更新说明.md", "package.json", "README.md",
  "skill", "contracts",
  "config/com.zymail.webui.plist", "config/user.example.toml",
  "scripts/check-node.js", "scripts/install-service.js", "scripts/setup.ps1", "scripts/windows-runtime-smoke.js",
  "docs/INSTALL.md", "docs/UPGRADE.md", "docs/QUICK_START.md", "docs/quick-start.svg", "docs/RELEASE_NOTES_v1.17.10.md",
  "CHANGELOG.md",
];
for (const item of userFiles) {
  const source = join(ROOT, item);
  if (statSync(source, { throwIfNoEntry: false })) copyInto(source, join(userRoot, item));
}
```

**目标逻辑**：

```js
// 更新说明路径由 package.json 版本推导，禁止硬编码；缺失即失败（P4）
const releaseNotesPath = `docs/RELEASE_NOTES_v${pkg.version}.md`;
if (!existsSync(join(ROOT, releaseNotesPath))) {
  throw new Error(`RELEASE_BUILD_FAILED: missing release notes for v${pkg.version}: ${releaseNotesPath}`);
}

const userFiles = [
  ...,
  "docs/INSTALL.md", "docs/UPGRADE.md", "docs/QUICK_START.md", "docs/quick-start.svg", releaseNotesPath,
  "CHANGELOG.md",
];
```

- **依赖前提（已验证）**：
  - `pkg` 在第 210 行已定义：`const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));`
  - `existsSync` 已在 `node:fs` 导入列表中（与 `statSync`、`readdirSync` 同批导入）
- **原因**：消除 P4 的静默跳过；同时让「`package.json` 版本与更新说明文件名不符」在构建期立即失败，而不是产出缺文件的分发包
- **边界**：
  - **不要**改成 glob `readdirSync` 取「最新」——字符串排序下 `1.17.10 < 1.17.9`，会选错版本；按 `pkg.version` 精确推导既简单又更严格
  - 保留既有的 `if (statSync(...)) copyInto(...)` 静默语义用于其余条目（本次不扩大改动范围），仅对 `releaseNotesPath` 增加前置存在性校验
  - 该数组的换行格式需与现有风格一致（长行、逗号分隔）
- **与其他模块的关系**：`scripts/verify-release.js` 与 `src/release/artifacts.js` 的产物边界校验基于实际构建出的目录生成 manifest，条目变化不破坏边界校验

### 步骤 6 · 扩展 `test/release-version-consistency.test.js`

- **文件**：`~/Documents/Zy-Mail/test/release-version-consistency.test.js`（现有 21 行）
- **当前逻辑**：单条 `test(...)`，6 个断言（见 2.1）
- **目标逻辑**：保留现有 6 个断言，新增 3 组断言

**拟新增断言（在现有 `test` 内追加，或新增独立 `test`）**：

```js
// (a) 更新说明双落地：根目录与 docs 归档都必须存在且含当前版本
const versionEscaped = version.replace(/\./g, "\\.");
assert.match(read("版本更新说明.md"), new RegExp(`V[0-9.]+ → V${versionEscaped}`), "根目录版本更新说明区间标题");
assert.match(
  read(`docs/RELEASE_NOTES_v${version}.md`),
  new RegExp(`V[0-9.]+ → V${versionEscaped}`),
  `docs/RELEASE_NOTES_v${version}.md 区间标题`,
);

// (b) 已删除的载体必须保持无产品版本号（防止重新引入）
// 正则按 package.json 的 major.minor 推导：禁止使用宽泛的 /\d+\.\d+\.\d+/，
// 它会误匹配 http://127.0.0.1:12345（实测复现）、22.16.0（Node 下限）、1.6.0（升级基线）
const productVersionPattern = new RegExp(`(?<![0-9])${version.split(".").slice(0, 2).join("\\.")}\\.\\d+`);
assert.doesNotMatch(read("一键安装或更新.command"), productVersionPattern, "一键脚本不得再出现产品版本号");
assert.doesNotMatch(read("一键安装或更新.bat"), productVersionPattern, "一键脚本不得再出现产品版本号");
assert.doesNotMatch(read("极速安装与更新指南.md"), productVersionPattern, "指南不得再出现产品版本号");

// (c) UPGRADE.md 必须使用稳定引用，不得引用版本化更新说明
const upgrade = read("docs/UPGRADE.md");
assert.doesNotMatch(upgrade, /RELEASE_NOTES_v\d/, "UPGRADE.md 不得引用版本化更新说明");
assert.match(upgrade, /版本更新说明\.md/, "UPGRADE.md 必须引用稳定的版本更新说明路径");
```

- **原因**：把 15 个载体收敛为可执行的断言集合；(b) 组是防回归关键
- **边界（务必遵守）**：
  - 断言 (b) **禁止**使用宽泛的 `/\d+\.\d+\.\d+/`。实测证据：`一键安装或更新.command` 第 16 行含 `http://127.0.0.1:12345`，会被该正则匹配出 `127.0.0`，断言立即失败。必须使用由 `package.json` 的 `major.minor` 推导的前缀正则 `(?<![0-9])<major>\.<minor>\.\d+`；该写法已在 node 中验证：对 `v1.17.11`、`1.17.11`、`v1.17.10` 均命中，对 `127.0.0.1`、`22.16.0`、`1.6.0`、`24.13.0` 均不命中，且在三个目标文件修复后实测命中 0 处
  - 不使用 `\b` 作前导边界：`v1.17.11` 中 `v` 与 `1` 之间不存在词边界，`\b1\.17\.\d+\b` 会**漏检**最常见的 `v` 前缀回流形式（已实测）
  - 断言 (c) 中 `docs/UPGRADE.md` **禁止**断言「无版本号」，该文件合法包含 `1.6.0` 与 `22.16.0`
  - `read()` 辅助函数已存在（`readFileSync(resolve(ROOT, relative))`），直接复用；`resolve` / `readFileSync` / `assert` 均已导入，无需新增 import
- **执行链路**：无需注册。`scripts/test-runner.js` 通过 `readdirSync(testRoot).filter(name => name.endsWith(".test.js"))` 收集，`scripts/verify.js` 第 6 步调用 `npm run test:all` 覆盖

### 步骤 7 · 同步发版 SOP 文本

- **文件 A**：`~/Documents/Zy-Mail/.agents/skills/zymail-release/SKILL.md`
  - 位置：「### 步骤 1：版本号六点强一致性同步（ISS-048）」
  - 当前：标题与正文声明「同步以下 **6 个文件**的版本号」，列出 6 项
  - 目标：改为「版本号载体强一致性同步」，列出步骤 3–6 处理后的完整集合：6 个严格相等载体 + `版本更新说明.md` + `docs/RELEASE_NOTES_v<X.Y.Z>.md`，并注明 `.command`/`.bat`/指南/`UPGRADE.md` 已改为无版本或稳定引用，由否定断言保护
  - 原因：P3。当前文本与实现不符，会误导后续执行者按 6 点操作
- **文件 B**：`~/Documents/Zy-Mail/.agents/skills/zymail-release/references/release-checklist.md`
  - 位置：第 1 项「版本号一致性」
  - 当前：声称「6 个关键文件版本号完全一致」，列出 package.json、package-lock.json、CHANGELOG.md、docs/USER_GUIDE.md、docs/PRODUCT_GUIDE.md、docs/product_guide.html
  - 目标：补充 `版本更新说明.md`、`docs/RELEASE_NOTES_v<X.Y.Z>.md` 两项，并注明其余 4 处已无版本字面量、由 `test/release-version-consistency.test.js` 的否定断言保护
- **边界**：两文件均只改载体描述，不改动章节顺序、mermaid 流程图、其他步骤文本

### 步骤 8 · 重建产物、重新验证、重指向 tag

- **前置**：步骤 1–7 完成且工作区自检通过
- **操作**：
  1. `npm run verify`（完整门禁，含新增断言；上次实测耗时 191s）
  2. 检查 `dist/` 产物：`zymail-1.17.10-macos-linux.tar.gz`、`zymail-1.17.10-windows.zip`、`release-manifest.json`、`SHA256SUMS`
  3. 验证死链已消除：`tar -xzf dist/zymail-1.17.10-macos-linux.tar.gz -O ./docs/UPGRADE.md` 应包含 `版本更新说明.md`
  4. `git tag -f v1.17.10` 重指向新提交
- **原因**：P2 的缺陷已进入已构建产物，必须重建
- **边界与授权**：`v1.17.10` **尚未正式分发**（`last-formal-release.json` 仍为 1.17.6），重指向 tag 无外部影响；执行前需确认这一点仍然成立
- **注意**：重建前先 `rm -f dist/.DS_Store`（macOS Finder 临时文件会触发 `RELEASE_BOUNDARY_FAILED`）

---

## 6. 关键实现说明

### 6.1 版本命名空间区分规则（本方案的核心约束）

任何涉及版本号的校验都必须先明确命名空间，禁止跨命名空间比较：

| 命名空间 | 判定依据 | 是否必须 == package.json |
| :--- | :--- | :--: |
| 产品版本 | 出现在载体清单内的位置 | ✅ 是 |
| 最低升级来源版本 | 固定值 `1.6.0` | ❌ 否 |
| Node 运行时版本 | `22.16.0` / `24.x`，通常无 `v` 前缀 | ❌ 否 |
| 依赖版本 | `package-lock.json` 非根字段 | ❌ 否 |
| 历史产品版本 | `CHANGELOG.md` 非首条、`RELEASE_NOTES_v<旧版本>.md` | ❌ 否 |

### 6.2 稳定引用的路径对照

| 引用方 | 引用目标 | 仓库内解析 | 分发包内解析 |
| :--- | :--- | :--- | :--- |
| `极速安装与更新指南.md` | `版本更新说明.md` | 仓库根（同目录） | 产物根（同目录） |
| `docs/UPGRADE.md` | `../版本更新说明.md` | 仓库根 | 产物根 |

两者已按实际产物布局验证：`tar -ztf` 显示产物根含 `./版本更新说明.md` 与 `./docs/UPGRADE.md`。

### 6.3 状态机：版本号改动时的完整动作

```text
升版 vA -> vB
  ├─ 严格相等载体（6 处）：package.json / package-lock.json / CHANGELOG.md / USER_GUIDE / PRODUCT_GUIDE / product_guide.html
  ├─ 更新说明双落地：版本更新说明.md + docs/RELEASE_NOTES_vB.md（文件名与标题）
  ├─ 无需触碰：.command / .bat / 极速安装与更新指南.md / docs/UPGRADE.md（稳定引用与无版本）
  └─ 自动生效：scripts/build-release.js（由 pkg.version 推导）
```

---

## 7. 测试方案

### 7.1 修改的测试文件

`test/release-version-consistency.test.js`（唯一需要改动的测试文件）。

### 7.2 新增断言覆盖的场景

| 场景 | 断言 | 验证目标 |
| :--- | :--- | :--- |
| 更新说明双落地存在 | `read("版本更新说明.md")` 不抛错且含区间标题 | 根目录说明随版本更新 |
| docs 归档存在 | `read("docs/RELEASE_NOTES_v" + version + ".md")` 不抛错 | 归档命名与版本一致 |
| 区间口径 | 两个文件标题匹配 `V<起点> → V<本次版>`，右端 `== package.json` 版本，且起点取自 `last-formal-release.json` | 分发区间不写成单版本增量，也不用「已 tag 但从未正式分发」的版本当起点（§2 的真实事故） |
| 防回归（macOS） | `.command` 不匹配推导前缀正则 | 产品版本号不得回流；不误伤 `127.0.0.1` |
| 防回归（Windows） | `.bat` 不匹配推导前缀正则 | 同上 |
| 防回归（指南） | 指南不匹配推导前缀正则 | 同上；不误伤 `22.16.0` |
| 防回归（其余分发物） | `README.md`、`docs/INSTALL.md`、`docs/QUICK_START.md`、`install.sh`、`setup.ps1` 均不匹配推导前缀正则 | 同为分发包内容，防止版本号回流到其他无版本载体 |
| 稳定引用 | `docs/UPGRADE.md` 不含 `RELEASE_NOTES_v\d` 且含 `版本更新说明.md` | P2 死链不复发 |

### 7.3 构建期校验（非测试层）

`scripts/build-release.js` 在打包前校验 `docs/RELEASE_NOTES_v${pkg.version}.md` 存在，失败时抛 `RELEASE_BUILD_FAILED`。该场景由 `npm run verify` 第 9 步（Release package build）覆盖。

### 7.4 手工验证命令（产物层）

```bash
# 死链已消除
tar -xzf dist/zymail-1.17.10-macos-linux.tar.gz -O ./docs/UPGRADE.md | grep -n '版本更新说明'

# 包内不再出现旧版本链接
tar -ztf dist/zymail-1.17.10-macos-linux.tar.gz | grep -c 'RELEASE_NOTES_v1.17.6.md'   # 期望 0

# 一键脚本不再含版本号
tar -xzf dist/zymail-1.17.10-macos-linux.tar.gz -O ./一键安装或更新.command | grep -c 'v1.17.10'  # 期望 0
```

### 7.5 不适用项说明

- **E2E 测试**：本次改动仅涉及文档与发布脚本，不触及 WebUI 运行时，无需新增 E2E。
- **API Contract**：不涉及。
- **数据迁移**：不涉及。

---

## 8. 验收标准

以下为 2026-09-29 实施后的逐项实测记录（证据见各行）：

- [x] `一键安装或更新.command` 与 `.bat` 中不再出现版本号（仓库与产物内 `v1.17.10` 残留计数均为 0）
- [x] `极速安装与更新指南.md` 中不再出现 `v` 前缀版本号，且 `>= 22.16.0` 保留（`1.17.` 计数 0，`22.16.0` 保留）
- [x] `docs/UPGRADE.md:7` 引用 `../版本更新说明.md`，全文不再出现 `RELEASE_NOTES_v<数字>`（`RELEASE_NOTES_v` 计数 0）
- [x] `scripts/build-release.js` 由 `pkg.version` 推导更新说明路径；删除对应文件后构建抛 `RELEASE_BUILD_FAILED`（实测：移走 `docs/RELEASE_NOTES_v1.17.10.md` 后 `buildRelease({ verify: false })` 抛 `RELEASE_BUILD_FAILED: missing release notes for v1.17.10: docs/RELEASE_NOTES_v1.17.10.md`）
- [x] `test/release-version-consistency.test.js` 覆盖严格相等载体（6 个文件 / 7 处断言：`package.json`、`package-lock.json` 两处、`CHANGELOG.md`、`docs/USER_GUIDE.md`、`docs/PRODUCT_GUIDE.md`、`docs/product_guide.html`）+ 更新说明双落地 2 条（含区间起点绑定 `last-formal-release.json`）+ 8 条否定断言 + 1 条稳定引用断言；`node --test` 全绿，突变自检证明断言确实能捕获版本号回流
- [x] `.agents/skills/zymail-release/SKILL.md` 与 `references/release-checklist.md` 的载体描述与实际断言一致（「六点」表述已清除）
- [x] `npm run verify` 全绿（10/10，174.83s，退出码 0）
- [x] `dist/` 产物内 `docs/UPGRADE.md` 链接目标存在（无死链）：产物根含 `./版本更新说明.md`，包内 `RELEASE_NOTES_v1.17.6.md` 残留计数 0
- [x] `git tag -f v1.17.10` 指向包含本次修复及其复查补强的提交（`git rev-list -n 1 v1.17.10` == 本次工作最终提交 SHA；补强提交合并后已重指向，见 §8.1）
- [x] `last-formal-release.json` **仍为 1.17.6**（本次为本地/构建修复，非正式分发；该文件未被修改）

### 8.1 复查补强（2026-09-29 复核后追加）

初版实现通过验收后，复查发现并修复了以下未闭合项：

- **区间起点未被强制**：原断言 `V[0-9.]+ → V<本次版>` 会放过 `V1.17.10 → V1.17.10`（单版本增量）与任意错误起点，而这正是 §2 记录的真实事故形态（起点用了已 tag 但从未正式分发的版本）。现改为捕获区间两端并断言「右端 == `package.json` 版本」且「起点 == `last-formal-release.json` 版本 或 右端 == 该版本」——后一种相位是「刚正式分发、状态文件已前进」的合法状态，避免门禁在分发后窗口期误报。
- **否定断言覆盖面不足**：由 3 个载体扩到 8 个，纳入 `README.md`、`docs/INSTALL.md`、`docs/QUICK_START.md`、`install.sh`、`setup.ps1`。
- **本文档状态过期**：`status` 由 `draft` 改为 `implemented`，并从 `docs/specs/INDEX.md` 的「草案」段移入「已实施」段。
- **tag 与 HEAD 对齐**：补强提交（测试/文档/站点生成器，未改动任何打包内容）合并后，把 `v1.17.10` 重指向本次工作的最终提交，使 tag 与仓库现状一致；分发包内容未变，`last-formal-release.json` 按约定保持 `1.17.6`（v1.17.10 尚未正式分发）。
- **文档站死链（既有问题，非本次回归）**：`docs/INSTALL.md` 引用 `UPGRADE.md`、`README.md` 与 `docs/ARCHITECTURE.md` 引用 `MAIL_ACTION_LIFECYCLE.md`、`docs/INSTALL.md` 引用 `specs/codex-automation-prompts.md`，这些目标都不在静态文档站的页面集合内，生成结果里全是断链。已按「站点自洽」统一处理：① 链接映射改为按文件名解析，替换原先的硬编码重写链；② 被站点页面链接到的 `docs/` 下文档自动生成页面（可达、不进侧栏导航，本次新增 `mail-action-lifecycle.html` 与 `codex-automation-prompts.html`）；③ 指向站点外文件（仓库根 `AGENTS.md`）的链接降级为纯文本，不再产出死链；④ `test/docs-build.test.js` 新增「站点内不得出现死链」断言防回归。分发包内的 markdown 相对链接本来就成立，故分发包无需重建。

---

## 9. 风险与注意事项

### 9.1 影响范围

| 维度 | 评估 |
| :--- | :--- |
| 改动文件数 | 7 个（5 个文档/脚本 + 1 个测试 + 1 个构建脚本）+ 2 个 SOP 文件 |
| 运行时影响 | 无。不触及 `src/`、`webui/` 业务代码 |
| API 兼容 | 无影响 |
| 数据兼容 | 无影响，不涉及数据库与迁移 |

### 9.2 具体风险

1. **否定断言误伤多版本命名空间**（中风险，已实测复现）
   宽泛的 `/\d+\.\d+\.\d+/` 在 `一键安装或更新.command` 上会匹配 `http://127.0.0.1:12345` 中的 `127.0.0`；而 `\b` 前导边界会漏检 `v1.17.11` 回流。两者均不可用。**必须**使用按 `package.json` 的 `major.minor` 推导的前缀正则 `(?<![0-9])<major>\.<minor>\.\d+`。另：`docs/UPGRADE.md` 合法包含 `1.6.0` 与 `22.16.0`，故该文件只断言链接形态，不施加任何版本号正则。

2. **相对路径在两个上下文都要成立**（低风险）
   `版本更新说明.md` 的引用需同时满足仓库内与分发包内解析。已在 6.2 对照验证，但改动后仍应执行 7.4 的产物层验证。

3. **`userFiles` 数组格式**（低风险）
   该数组是长行、逗号分隔。改动需保持同风格，避免引入格式化噪音淹没本次语义变更。

4. **tag 重指向需确认未分发**（中风险）
   重指向 `v1.17.10` 的前提是该版本尚未交给任何用户。执行前重新读取 `last-formal-release.json` 确认仍为 `1.17.6`；若已被更新为 `1.17.10`，则**不得**重指向，应改用新版本号。

5. **门禁耗时**（低风险）
   `npm run verify` 上次实测 191 秒，属正常范围，不是回归。

### 9.3 本次明确不处理

- 不引入版本号模板化 / 构建期注入机制（方案 A，已评估不采用）
- 不做全仓库版本号内容扫描（方案 B，已实测否决）
- 不实现 `release:bump` 一键升版命令（属后续独立改进，本次不扩大范围）
- 不清理 `docs/RELEASE_NOTES_v1.17.5.md` 至 `v1.17.9.md` 等历史归档
- 不改动 `1.6.0` 最低升级来源版本与 Node 版本下限相关的任何文本
- 不调整 `.agents/skills/zymail-release/last-formal-release.json` 的位置与内容

---

## 10. Luna 执行清单

按顺序执行；每项完成后自行验证该项的完成条件，再进入下一项。

1. **删除 `.command` 版本字面量**
   文件：`一键安装或更新.command` 第 6 行
   改为：`echo "   📬 欢迎使用 Zy-Mail 一键极速安装与更新"`
   完成条件：`grep -c 'v1\.17\.' 一键安装或更新.command` 输出 `0`；文件权限仍为 `0755`

2. **删除 `.bat` 版本字面量**
   文件：`一键安装或更新.bat` 第 6 行
   改为：`echo    📬 欢迎使用 Zy-Mail 一键极速安装与更新`
   完成条件：`grep -c 'v1\.17\.' 一键安装或更新.bat` 输出 `0`；文件仍为 UTF-8

3. **清理指南 3 处版本引用**
   文件：`极速安装与更新指南.md` 第 1、35、56 行（对照见步骤 3 表格）
    完成条件：`grep -cE '1\.17\.' 极速安装与更新指南.md` 输出 `0`；第 9 行 `>= 22.16.0` 仍在

4. **修复 UPGRADE.md 死链**
   文件：`docs/UPGRADE.md` 第 7 行
   改为：`> 💡 面向最终用户的详尽体验升级说明见 [版本更新说明.md](../版本更新说明.md)。`
   完成条件：`grep -c 'RELEASE_NOTES_v' docs/UPGRADE.md` 输出 `0`；`1.6.0` 相关行全部未变

5. **构建脚本按版本推导更新说明路径**
   文件：`scripts/build-release.js` 第 239–248 行
   做法：新增 `releaseNotesPath` 常量与 `existsSync` 前置校验，数组中替换硬编码条目
   完成条件：`grep -c 'RELEASE_NOTES_v1\.17\.10' scripts/build-release.js` 输出 `0`；`grep -c 'releaseNotesPath' scripts/build-release.js` 输出 ≥2

6. **扩展一致性测试**
   文件：`test/release-version-consistency.test.js`
   做法：按步骤 6 的 (a)(b)(c) 三组追加断言
   完成条件：`node --test test/release-version-consistency.test.js` 全绿

7. **同步 SOP 文本**
   文件：`.agents/skills/zymail-release/SKILL.md`（步骤 1 标题与清单）、`.agents/skills/zymail-release/references/release-checklist.md`（第 1 项）
   完成条件：两处不再声称「6 个文件」，实际载体集合与步骤 6 的断言一致

8. **全量门禁**
   命令：`npm run verify`（先 `rm -f dist/.DS_Store`）
   完成条件：10/10 全绿，退出码 0

9. **产物层死链验证**
   命令：`tar -xzf dist/zymail-1.17.10-macos-linux.tar.gz -O ./docs/UPGRADE.md | grep '版本更新说明'`
   完成条件：输出含 `版本更新说明.md`；且 `tar -ztf ... | grep -c 'RELEASE_NOTES_v1.17.6.md'` 输出 `0`

10. **确认未分发后重指向 tag**
    前置：重新读取 `.agents/skills/zymail-release/last-formal-release.json`，`version` 仍为 `1.17.6`
    命令：`git commit` 本次改动后执行 `git tag -f v1.17.10`
    完成条件：`git rev-list -n 1 v1.17.10` 等于本次修复提交的 SHA；`last-formal-release.json` 保持 `1.17.6` 未改动

> 执行前请核对目标分支、工作区改动状态与方案证据是否过期（本方案基于提交 `bd6e3c9` 及 `dist/zymail-1.17.10-*` 实测）。发现偏差先核实，不要覆盖他人改动。
