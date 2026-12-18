# 生产依赖修复报告

日期：2026-10-03。基线 `feat/agent-entry-profiles`，修复前 `package.json` 锁定
`fastify 5.11.2` / `fflate 0.8.2`。执行环境 Node `v26.9.0`、darwin/arm64。

## 1. 修复前状态

`npm audit --omit=dev`：**high 4 / moderate 1 / critical 0**，退出码 1。

这是 5 个受影响包节点，不是 5 条漏洞——`@xmldom/xmldom` 一项就对应 10 条公告。

| 包 | 级别 | 直接 | 受影响范围 | 修复版本 |
|---|---|---|---|---|
| `fastify` | high | 是 | `<= 5.12.4`（7 条公告） | `5.12.5` |
| `@xmldom/xmldom` | high | 否 | `<= 0.8.14`（10 条公告） | `0.8.15` |
| `fast-uri` | high | 否 | `3–3.1.7` / `4–4.1.4`（10 条公告） | `3.1.8` / `4.2.1` |
| `brace-expansion` | high | 否 | 3 条公告 | `5.0.12` |
| `fflate` | moderate | 是 | `0.8.0–0.8.2` | `0.8.3` |

## 2. 依赖链与可达性

用 `npm explain` 定位，未凭 severity 推断可利用性。下表版本号为**修复后**实测值：

| 包 | 父链 |
|---|---|
| `@xmldom/xmldom@0.8.15` | `mammoth@1.12.0`（直接依赖，`^0.8.6`）→ 解析 `.docx` |
| `fast-uri@4.2.1` | `fastify@5.12.5` → `@fastify/fast-json-stringify-compiler@5.1.0` → `fast-json-stringify@7.0.1`（`^4.0.0`） |
| `fast-uri@3.1.8` | `ajv@8.20.0`（`^3.0.1`）、`@fastify/ajv-compiler@4.0.5`（`^3.0.0`） |
| `brace-expansion@5.0.12` | `@fastify/static@10.1.3`（直接依赖）→ `glob@13.0.6` → `minimatch@10.2.6`（`^5.0.8`） |

可达性判断：

- **`fast-uri`（SSRF / host 混淆 / authority 注入）** —— 用于 URL 解析，出现在响应 schema
  编译与请求校验路径上。本应用 WebUI 只监听 loopback，远程攻击面小；但恶意构造的
  URL 仍可能从本机请求进入解析路径，故按可达处理。
- **`fastify`（认证绕过 / 校验绕过）** —— 其中 GHSA-p68q-wchp-6fh7（malformed URL 抵达
  封装 not-found handler）需要核对本项目是否注册了 `setNotFoundHandler`。
  **已核对**：`src/webui/server.js:375` 确有该处理器，但它只对 `/api*` 返回 404、
  其余返回静态 `index.html`，**不授予任何数据或权限**，因此该公告描述的
  "封装处理器假定已鉴权" 模式在此不成立。Host 校验（`server.js:218`、`275`）与
  not-found 路径相互独立。
  GHSA-hwr6-493r-vm6h（boolean false schema 跳过）经检索本项目 **Fastify 路由
  schema 中不存在 `type: "boolean"`**；仓库中的 boolean schema 位于 CLI/MCP 输入
  契约（`src/cli/command-schemas.js`、`src/mcp/tools.js`），不经 Fastify 校验器。
- **`@xmldom/xmldom`（注入 / 二次方复杂度）** —— 经 `mammoth` 解析用户提供的 `.docx`。
  这是**实际可达**的攻击面：附件可由外部发送方提供。
- **`brace-expansion`（ReDoS / 栈耗尽）** —— 经 `@fastify/static` → `glob` → `minimatch`。
  本项目静态资源路径不经 glob 模式匹配用户输入，故实际可达性低；
  仍升级以消除锁定树中的已知漏洞。
- **`fflate`（ZIP64 死循环）** —— 用于解压，**实际可达**：同上，附件可由外部提供。

## 3. 修复动作

分两簇小步进行，每簇审查 lockfile 差异。

簇一，直接依赖：`fastify 5.11.2 → 5.12.5`（同 minor，无 major 跳跃）、
`fflate 0.8.2 → 0.8.3`。

簇二，传递依赖，全部落在既有 semver 范围内，仅刷新 lockfile：
`@xmldom/xmldom 0.8.13 → 0.8.15`（mammoth 的 `^0.8.6`）、
`brace-expansion 5.0.9 → 5.0.12`（minimatch 的 `^5.0.8`）、
`fast-uri 4.1.2 → 4.2.1`（fast-json-stringify 的 `^4.0`）、
`fast-uri 3.1.5 → 3.1.8`（ajv 的 `^3.1` / `@fastify/ajv-compiler` 的 `^3.0`）。

lockfile 完整差异：**6 处版本变更 + 1 处去重**，无新增包、无删除直接依赖。

唯一删除项是 `node_modules/read-excel-file/node_modules/fflate@0.8.3`。该嵌套副本被
去除，因为顶层 `fflate` 现已是 `0.8.3`，`npm ls` 确认
`read-excel-file → fflate@0.8.3 deduped`。这是修复的预期结果而非回归：该嵌套副本
原本就是已修复版本，去重后 `read-excel-file` 解析到同一份已修复代码。

未执行 `npm audit fix --force`，未手工编辑 lockfile，未跨 major 升级。

### 3.1 差异复核更正（提交前审查发现）

本文初稿对 `brace-expansion` 的版本与父链记录有误，按实测更正，并补三项初稿未记录的事实：

1. **`brace-expansion` 实装 `5.0.9 → 5.0.12`**（lockfile diff 实测），
   父链为 `minimatch@10.2.6` 的 `^5.0.8`。初稿写的「`5.9 → 5.12`」与
   「minimatch 的 `^5.8`」均不正确——该包的 `5.x` 线发布到 `5.0.x`，
   `5.12` 不是可安装的版本串；§1、§2、§6 三处表格已按实测值更正。
2. **`process-warning` 的范围由 `^5.0` 收紧为 `^5.1.0`**（fastify 传递依赖树内），
   初稿未记录。该包实装版本未变，仅声明范围变化。
3. **lockfile 内嵌的 package 元数据此前是陈旧的**：`packages[""].bin` 只有
   `zy-mail`，而 `package.json` 早已声明 `zy-mail-mcp`。本次 `npm install`
   顺带同步了它。这是修正而非回归。

关于 registry：HEAD 上该 lockfile 本就是**混源**——307 条
`registry.npmmirror.com` 对 14 条 `registry.npmjs.org`，后者包含直接依赖
`fflate`、`parse5`、`read-excel-file` 等。本次 6 个包中有 4 个由 mirror 切到 npmjs
（`fflate` 本就在 npmjs 源），净变化 14 → 18。**混源是既有状态，本次未改变
仓库的 registry 策略。** 已尝试用 `--registry=https://registry.npmmirror.com`
重新解析，但 npm 对已写入的 `resolved` URL 具有粘性，未能回迁，故如实记录而不手工编辑。

## 4. 修复后验证

全部于 2026-10-03 在新依赖树上实测：

| 检查 | 结果 |
|---|---|
| `npm audit --omit=dev` | **found 0 vulnerabilities**，退出码 0 |
| `npm ls fflate fast-uri` | 全部 dedupe 到已修复版本 |
| `npm run typecheck` | 退出码 0 |
| `npm run test:webui` | **572 / 572**，57 files |
| Fastify 路由定向测试 | `webui-server` / `mail-draft-routes` / `mail-approval-review-routes` 共 24 / 24 |
| `node scripts/test-runner.js` | **2325 / 2325**，0 失败 |

### 4.1 全量测试中发现并修复的一例

首轮全量测试为 2324 通过 / **1 失败**：
`release builder emits standard npm, user, Windows, source and checksum artifacts`。

根因：`test/release-package.test.js:88` 的 `assert.deepEqual(npmManifest.dependencies, …)`
**硬编码了发布清单的完整依赖映射**，断言 `fastify: "5.11.2"` / `fflate: "0.8.2"`。
这是一处有意的发布契约测试，U6 合法改变了该契约，因此更新期望值而非放宽断言。

更新后单文件复跑 **2 / 2 通过**，第二轮全量 **2325 / 2325，0 失败**。
测试契约保持严格：仍然逐项断言全部 11 个直接依赖的精确版本。

## 5. 未验证 / 后续

- 本次未执行完整 `npm run verify`（含发行构建与隔离验收），需在 U9 发行验收中覆盖。
- 未做畸形 ZIP64 / 恶意 DOCX 的对抗性夹具验证。计划要求此类输入在**有时间与资源
  上限的子进程**中测试，避免为证明 DoS 而实际耗尽本机资源。本报告只声明依赖已升到
  修复版本，不声明已复现并阻断了该攻击。
- 未验证 Node 22.16.0 / 24 与 Linux / Windows 上的行为差异。
- `brace-expansion` 的实际可达性判断基于静态检索，未经动态验证。
- §1 表格中 `fastify`、`@xmldom/xmldom`、`fast-uri` 三行的「受影响范围」与
  「修复版本」取自修复前的 `npm audit` 输出，**本次未重新核对**（核对需回退 lockfile）。
  `brace-expansion` 一行以 §2、§3.1 的实测值为准。

## 6. 处置结论

| 公告 | 处置 | 理由 |
|---|---|---|
| `fastify` 7 条 | 已修复（5.12.5） | 直接依赖，同 minor |
| `@xmldom/xmldom` 10 条 | 已修复（0.8.15） | 附件解析实际可达 |
| `fast-uri` 10 条 | 已修复（3.1.8 / 4.2.1） | URL 解析路径可达 |
| `brace-expansion` 3 条 | 已修复（5.0.12） | 可达性低，仍消除 |
| `fflate` 1 条 | 已修复（0.8.3） | 附件解压实际可达 |

生产依赖审计由红转绿，无忽略项、无临时豁免。
