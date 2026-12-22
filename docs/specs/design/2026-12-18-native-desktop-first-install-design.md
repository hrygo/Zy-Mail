---
title: Zy-Mail 独立原生桌面端与共享上游载荷架构设计
date: 2026-12-18
status: reference
---

# Zy-Mail 独立原生桌面端与共享上游载荷架构设计

*   **Author:** hrygo
*   **Status:** Revised (Post-EGM Review Resolution)
*   **Date:** 2026-12-18

## Terminology & Acronyms

| 术语 / 缩写 | 定义 |
| :--- | :--- |
| **Zy-Mail** | 本项目邮件自动化与本地客户端产品（Node.js Fastify 本地服务 + React WebUI + `coremail-managed-v2` 受管协议）。 |
| **Coremail** | 企业底层邮件系统（Webmail 与 HTTP API 提供方）。 |
| **`coremail-standalone`** | Zy-Mail 独立原生桌面端形态（Tauri 2 宿主壳 + 内嵌 Node 24 LTS Sidecar + 原生子 WebView `AuthBroker`）。 |
| **`dsh-work`** | DSH Work 桌面端融合形态（相邻 Electron 桌面宿主项目中的只读兼容形态）。 |
| **CUJ / NFR** | Critical User Journey（核心用户旅程）/ Non-Functional Requirement（非功能性需求）。 |
| **NSIS / UAC / UNC** | Nullsoft Scriptable Install System（Windows 安装器）/ User Account Control（Windows 提权弹窗）/ Universal Naming Convention（网络共享路径）。 |
| **UDS / SID / SDDL** | Unix Domain Socket / Security Identifier（Windows 安全标识符）/ Security Descriptor Definition Language（Windows 访问控制描述符）。 |
| **`dsh`** | DSH Work 桌面工作台宿主命名空间（`packages/dsh-mail`，嵌入路由 `/api/dsh-mail/app/?embed=dsh`）。 |

## Overview

本方案定义 **Zy-Mail 独立原生桌面端（`coremail-standalone`）** 的打包、首装与认证架构，同时明确其与 **DSH Work 融合态（`dsh-work`）** 共享上游无 Playwright 运行时载荷及同机共存的边界契约：

1. **项目交付解耦**：相邻桌面宿主项目中的DSH Work 融合态按独立短周期单独收口，不受本方案的 Tauri 2 独立壳开发排期阻塞。本文档聚焦 `Zy-Mail` 仓库内的独立桌面壳（`desktop/`）与统一无 Playwright 生产载荷构建，对融合态仅保留只读兼容契约与回归门禁。
2. **核心后端零侵入（冷启动采用方案 B）**：独立桌面端在无有效本地会话时，由 Tauri 2 原生外壳先拉起原生 WebView 完成 Coremail 登录并提取非空 `canonicalAccountEmail`，再通过既有的不可变 `RuntimeStdinHandshake` 契约拉起内嵌 Node 24 LTS Sidecar。`src/auth/runtime-handshake.js`、`src/auth/session-store.js`、`src/auth/login.js`、`src/webui/routes/auth-session-import.js` 与 `src/auth/desktop-attach.js` **全部冻结，不做破坏性修改**。
3. **单一权威数据目录与单实例附着**：放弃按壳隔离 `COREMAIL_LOCAL_DIR` 的双目录设计。默认统一使用 `~/.coremail-local`（尊重显式 `COREMAIL_LOCAL_DIR` 环境变量覆盖，目录内部按账号隔离），复用 `src/auth/desktop-attach.js` 的 `instance-lock.json`（v2）+ `POST /control/attach-info` 单实例附着机制——先启动的桌面壳持有本地邮件引擎锁，后启动的另一桌面壳或 `zy-mail` CLI 直接附着，避免同机出现两份 12 GB 邮件库与双并行同步流。

## The Problem

基于 `Zy-Mail` 现有安装链路（`install.sh`、`setup.ps1`、`docs/QUICK_START.md`）与桌面化需求，独立用户首装存在 5 个核心断点：

1. **终端与执行策略门槛**：macOS 需运行 `sh ./Zy-Mail-install.sh`，Windows 需绕过 PowerShell ExecutionPolicy 执行安装脚本。
2. **路径与权限脆弱性**：Windows 在网络盘、UNC 路径或虚拟机共享目录执行 `npm install` 易失败；系统级安装触发域控终端 UAC 提权拦截。
3. **运行时与 ~130 MB Chromium 在线拉取**：现有独立登录依赖 `playwright-core` 下载独立 Chromium 与在线拉取 Node/npm 依赖，内网受限环境失败率高。
4. **手工摆放证书与渠道文件**：用户需手动将 `Zy-Mail 根证书.pem` 放置于脚本同目录。
5. **存量 CLI 服务平滑接管**：已通过 `1.29.0` 安装并积累约 12 GB 本地邮件库的用户，安装桌面端时需停用旧 `LaunchAgent`/Windows 计划任务并原地复用数据目录，避免双写冲突或重拉全量历史。

## Architectural Decisions (Closed)

评审阶段识别的全部架构分歧与开放问题均已拍板定案，不再遗留未决阻塞项：

| 编号 | 决策项 | 已拍板结论 | 对本规格的约束 |
| :--- | :--- | :--- | :--- |
| **D1** | 项目范围与相邻桌面宿主边界 | **拆分独立交付** | 相邻桌面宿主项目独立收口；本规格仅负责 `Zy-Mail` 独立桌面端与共享上游载荷，验证阶段引用宿主锁定基线而非双向阻塞。 |
| **D2** | 同机共存数据目录策略 | **单一权威目录 + 单实例附着** | 取消双目录隔离；默认 `~/.coremail-local`（支持 `COREMAIL_LOCAL_DIR` 覆盖），复用 `desktop-attach.js` 与 `instance-lock.json` v2 附着在先启动的桌面实例。 |
| **D3** | 独立态冷启动方案 | **方案 B（原生壳先登录再起 Sidecar）** | 冻结 `runtime-handshake.js`（保持 `Object.freeze` 与非空 `canonicalAccountEmail` 不变量）等 5 个核心后端模块；登录引导由 Tauri 壳承载。 |
| **D4** | Windows 代码签名（原 Q1） | **首期暂不签名** | Windows NSIS `currentUser` 安装包首期不签名；CUJ 1 与安装说明明确告知 SmartScreen 放行步骤，不承诺“免 SmartScreen 弹窗”，后续按需补齐签名流水线。 |
| **D5** | 存量 1.29.0（12 GB）承接（原 Q2） | **停用旧服务 + 校验 schema 原地接管** | 结合 D2 单一目录，Rust 侧 `cli_migration.rs` 仅在用户确认后停用旧 `LaunchAgent`/计划任务并做只读 schema 校验，原地复用原目录，不做 12 GB 数据拷贝。 |
| **D6** | DSH Work 重启无 live agent 返回 204（原 Q3） | **点击「邮件」按需激活受管挂载** | 记入跨项目契约交由相邻桌面宿主项目独立实现：用户点击左侧一级导航「邮件」时允许按需创建/激活受管挂载，消除重启后 `204` 断层。 |
| **D7** | 非登录场景 Playwright 兜底（原 Q4） | **桌面端彻底禁用 Playwright** | 独立桌面端与融合态统一禁用 Playwright 浏览器回退（边缘场景返回结构化错误并引导打开 Webmail）；`playwright-core` 仅保留在无头 CLI 发布包中。 |

## Goals

*   **统一无 Playwright 桌面运行时载荷**：上游装配脚本产出不含 `playwright-core` 及浏览器闭包的精简 Node 24 LTS 运行时载荷，同时满足独立桌面端体积预算与相邻桌面宿主项目的零 Playwright 打包门禁。
*   **零终端、零管理员权限首装**：macOS 提供签名、公证且 `stapler` 离线装订的拆包 `.dmg`（`aarch64` / `x64`）；Windows 提供 NSIS `currentUser` 安装器（落盘 `%LOCALAPPDATA%\Zy-Mail`，常规 Evergreen 与纯离线内网双 SKU），无需终端命令与 UAC 提权。
*   **协议级对齐既有 `AuthBroker` 与 `desktop-attach` 契约**：Tauri 2 壳实现与 `src/auth/auth-broker-client.js` 和 `src/auth/desktop-attach.js` 严格匹配的本地 IPC 端点（`POST /internal/coremail-auth`、`POST /control/attach-info`），支持 Coremail 2FA `j-authorize-device` 30 天设备信任与静默续期。
*   **零拷贝承接存量 CLI 数据与双态安全共存**：一键停用旧 `1.29.0` 后台服务并经只读 schema 校验原地接管本地库；与DSH Work 融合态通过 `instance-lock.json` v2 附着互斥，杜绝双写 SQLite。
*   **开箱即用的内网证书与渠道配置**：内置 `config/update-channel.json` 与 `config/update-channel-ca.pem`，通过 `NODE_EXTRA_CA_CERTS` 与 `--use-system-ca` 兼容企业 MITM 代理与私有根证书。

## Non-Goals

*   不将现有 Node.js Fastify 后端（`src/`）或 `coremail-managed-v2` 受管协议重写为 Rust。
*   不修改 `src/auth/runtime-handshake.js` 的不可变非空账号校验，不引入空账号后端引导状态机。
*   不将相邻桌面宿主项目中的DSH Work 桌面壳从 Electron 迁移为 Tauri 2，且不打破两个项目的仓库解耦边界（独立桌面壳位于 `Zy-Mail/desktop/`）。
*   首期不对 Windows NSIS 安装包执行代码签名，不发布 macOS Universal Fat Binary。
*   不在服务器端/无头 CLI 分发包中移除 `playwright-core`。

## Critical User Journeys (CUJs)

### CUJ 1: Windows 无管理员权限终端独立首装（`coremail-standalone`）

*   **Given**: 已预装 Evergreen WebView2 的 Win10/11 办公终端，当前用户无本地管理员权限，下载 `Zy-Mail-x64-setup.exe`（NSIS `currentUser`，首期未签名）。
*   **When**: 用户双击安装（若触发 Windows SmartScreen，按引导点击“更多信息 -> 仍要运行”），启动后在原生欢迎页点击“登录企业邮箱”，在原生 WebView2 窗口完成 Coremail 登录与短信 2FA。
*   **Then**:
    1. 安装全程不弹 UAC 提权框，落盘至 `%LOCALAPPDATA%\Zy-Mail`，无终端黑框且零 Chromium 下载。
    2. 登录窗使用固定持久化目录 `%LOCALAPPDATA%\Zy-Mail\webview2-auth` 保存 `j-authorize-device` 30 天设备信任；协议级探测（URL `sid=` + HttpOnly Cookie + 会话探活）确认登录成功并提取 `extractedAccount`、`sid` 与 `cookieString`。
    3. Tauri 壳以非空 `canonicalAccountEmail` 拉起 Node 24 LTS Sidecar，调用 `POST /api/auth/session-import` 校验返回 `200` 后销毁登录窗，主窗口加载 WebUI 并优先渲染最近 50 封邮件（按 `RECEIVED_AT DESC`）。

### CUJ 2: macOS Apple Silicon 终端独立首装（含纯内网离线环境）

*   **Given**: 位于无外网内网的 Apple Silicon Mac，用户从发布页默认主按钮下载已签名、公证且 `stapler` 装订的 `Zy-Mail-aarch64.dmg`（下载页结合 `navigator.userAgentData` / WebGL Renderer 向 Intel 用户提示 `x64` 安装包）。
*   **When**: 用户拖入 `Applications` 并首次启动，完成内置 `WKWebView` 登录。
*   **Then**:
    1. Gatekeeper 通过离线装订票据放行；Sidecar 启动前自动注入 `NODE_EXTRA_CA_CERTS`（指向内置 `update-channel-ca.pem`）与 `--use-system-ca`，无需手工摆放证书。
    2. `WKWebView` 通过 `WKHTTPCookieStore` 提取含 `HttpOnly` 的完整 Cookie 与 `localStorage["Coremail.auth.*"]`，32 字节 KEK（`sessionKey`）仅存 macOS Keychain（严禁存 Cookie 原文），待 `session-import` 校验成功后销毁登录窗并进入收件箱。

### CUJ 3: 存量 `1.29.0` CLI 原地接管与DSH Work 同机共存

*   **Given**: 用户本机已安装旧版 `zy-mail 1.29.0`（含 12 GB 本地库与 `com.zymail.webui.plist` / Windows 计划任务），或同时运行DSH Work 融合版。
*   **When**: 用户首次启动 Zy-Mail 独立桌面端。
*   **Then**:
    1. 若探测到 `instance-lock.json` v2 指向正在运行的 `dsh-work` 实例且 `POST /control/attach-info` 健康，独立桌面端直接附着到该本地邮件引擎（不重复拉起第二份 Sidecar，不双写 SQLite），并在顶部提示“已附着至DSH Work 邮件引擎”。
    2. 若无活跃桌面实例但探测到旧 CLI 后台服务，原生弹窗提示用户确认停用旧 `LaunchAgent`/计划任务（支持“确认停用并接管”与“取消并退出”双路径），随后做只读 schema 版本检查，原地复用 `~/.coremail-local`（无 12 GB 拷贝），有效会话免重登。

## Technical Plan (Architecture)

### 1. 架构全景（方案 B 壳层先登 + 单一目录单实例附着）

```text
+-----------------------------------------------------------------------+
| Zy-Mail 统一上游运行时载荷（Node 24 LTS + 零 Playwright 闭包）         |
| src/ (冻结核心认证) + webui/dist + contracts/ + packages/dsh-mail/    |
+------------------------+---------------------------+------------------+
                         |                           |
                         v                           v
+----------------------------------------+  +-----------------------------------+
| Zy-Mail 独立桌面端 (coremail-standalone)|  | DSH Work 融合态 (dsh-work)  |
| Tauri 2 (Rust) — 本文档交付范围         |  | Electron（相邻项目独立交付线）   |
| 1. 启动检查 instance-lock.json v2       |  | 1. 按会话/点击「邮件」按需激活     |
|    -> 有活实例则直接 attach             |  | 2. 同样读写单一权威数据目录锁      |
| 2. 探测旧 CLI 服务 -> 确认停用原地接管  |  | 3. ?embed=dsh 嵌入画布 + 0斜杠命令 |
| 3. 无有效会话 -> auth_webview.rs 先登录 |  +-----------------+-----------------+
| 4. 拿到非空 email -> 经 stdin 握手拉起  |                    |
|    Node 24 Sidecar + session-import    |                    |
+--------------------+-------------------+                    |
                     |                                        |
                     +-------> 共享单一权威数据目录 <----------+
                     |  ~/.coremail-local (或 COREMAIL_LOCAL_DIR)
                     |  instance-lock.json (schema_version: 2 + OS flock/LockFileEx)
                     |  POST /control/attach-info & POST /internal/coremail-auth
                     +------------------------------------------------------------+
```

### 2. 核心协议与状态文件内联 Schema

以下契约与 `src/auth/runtime-handshake.js`、`src/auth/desktop-attach.js`、`src/auth/auth-broker-client.js` 保持字节级一致：

#### 2.1 `RuntimeStdinHandshake`（父进程写入匿名 `stdin` 单行 JSON 后立即 `close`）

```json
{
  "shellId": "coremail-standalone",
  "canonicalAccountEmail": "user@example.com",
  "authBroker": {
    "transport": "uds",
    "socketPath": "/tmp/zm-<uid>-<rand8>.sock",
    "brokerToken": "<32-byte-hex>"
  },
  "sessionImportToken": "<32-byte-hex>",
  "localApiToken": "<32-byte-hex>",
  "sessionKey": "<44-char-base64-encoding-32-bytes-or-null>"
}
```

- `canonicalAccountEmail` 必须为非空字符串（方案 B 保证登录成功后再 spawn Sidecar）。
- `authBroker.transport` 取值 `"uds"`（macOS，路径严格 `< 104` 字节，权限 `0600`，启动前清理残留 stale socket）、`"named-pipe"`（Windows，`\\.\pipe\zymail-broker-<rand16>`，强制 `FILE_FLAG_FIRST_PIPE_INSTANCE` + 仅当前用户 SID SDDL）或 `"loopback-http"`（仅限异常降级，提供 `brokerUrl`，强制 256-bit Token + `Host` 头精确匹配 + 审计日志）。
- `sessionKey` 为 32 字节 KEK 的标准 Base64 字符串（由 `keychain.rs` 生成并托管于 macOS Keychain / Windows Credential Manager）；严禁将 Cookie 或 `localStorage` 原文写入 Windows Credential Manager（规避 2560 字节上限）。若 Keychain 拒绝访问（例如未签名构建更新后签名标识变化），`keychain.rs` 改用与受管会话同目录的仅当前用户可读（`0600`）KEK 文件 `data/.session-kek` 持久化同一把 32 字节密钥，并保留告警标记；受管会话仍是 AES-256-GCM 密文，**绝不把明文 sid/cookie 写入磁盘**。只有本地 KEK 文件也无法写入时，才将 `sessionKey` 置为 `null`：`session-store.js` 随即进入 `memoryOnly: true` 的纯内存会话（重启即丢失，需重新登录并提示用户授权）。

#### 2.2 `instance-lock.json` v2（位于 `resolveDesktopLocalDir()`，辅以 OS 级文件锁 `flock` / `LockFileEx`）

```json
{
  "schema_version": 2,
  "holder": "coremail-standalone",
  "pid": 48210,
  "startedAtMs": 1766018400000,
  "controlSocketPath": "/tmp/zm-<uid>-<rand8>.sock",
  "controlToken": "<32-byte-hex>"
}
```

- 写入采用“临时文件 + `fsync` + 原子 `rename`”，并持有同目录 `instance.lock` OS 级排他锁防 TOCTOU。
- 判活策略：先请求 `POST /control/attach-info`（超时 1500 ms）；若不可达且 OS 锁未持有（或 PID / `startedAtMs` 不匹配），视为 stale lock 并安全清理重建。

#### 2.3 `POST /control/attach-info` 与 `POST /internal/coremail-auth`

- **`POST /control/attach-info`**（Header: `x-coremail-control-token`）：返回 `200 OK`:
  ```json
  {
    "ok": true,
    "holder": "coremail-standalone",
    "port": 18423,
    "origin": "<loopback-origin-with-port>",
    "localApiToken": "<32-byte-hex>",
    "authBroker": { "transport": "uds", "socketPath": "...", "brokerToken": "..." }
  }
  ```
- **`POST /internal/coremail-auth`**（Header: `x-coremail-auth-broker-token`）：
  - Request: `{ "mode": "silent" | "interactive", "accountHint"?: string, "coremailUrl"?: string, "reason"?: string, "requestId": string }`
  - Origin 校验：区分导航允许域（企业 SSO/IdP 跳转白名单）与凭据收割终态 Origin（精确比对 `scheme + host + port`，不匹配返回 `403 COREMAIL_ORIGIN_MISMATCH`）。
  - Response `200 OK`: `{ "ok": true, "sid": string, "cookieString": string, "auth": object | null, "finalUrl": string, "extractedAccount"?: string }`（`auth` 与 `POST /api/auth/session-import` 请求体的 `body.auth` 同契约：对象或 `null`；`auth-session-import.js` 拒绝字符串和数组）
  - 错误码：`401 AUTH_BROKER_UNAUTHORIZED`、`403 COREMAIL_ORIGIN_MISMATCH`、`409 AUTH_INTERACTIVE_REQUIRED` / `AUTH_INTERACTIVE_IN_PROGRESS`（单飞锁）、`499 AUTH_CANCELLED`（用户关闭窗口或取消 MFA）、`503 AUTH_NETWORK_UNREACHABLE`、`504 AUTH_TIMEOUT`（`interactive` 300s / `silent` 35s，超时后立即主动销毁登录窗口）。

### 3. 原生 WebView 登录与跨平台线程模型（`auth_webview.rs`）

1. **解决冷启动分区鸡生蛋问题**：独立桌面端作为单主账号应用，使用固定持久化 WebView 存储分区（macOS 独立非临时 `WKWebsiteDataStore` / Windows 显式指定 `%LOCALAPPDATA%\Zy-Mail\webview2-auth` 作为 `UserDataFolder`），不在首次登录前后切换分区，确保 `j-authorize-device` 30 天设备信任 Cookie 持续有效；仅在用户显式点击“切换账号/退出登录”时清空该分区。
2. **协议级登录完成判定**：以“终态 Origin 匹配 + URL 提取 `sid=([^&#]+)` + 读取含 `HttpOnly` 的 Cookie + 轻量会话探活”作为主判定；`DOM_PROBE_SCRIPT` 仅限主文档（`window === window.top`）执行，降级为可选 UX 辅助（预填账号、聚焦密码框、勾选 `j-authorize-device`）。扫描 `localStorage` 时按前缀 `Coremail.auth.` 精确过滤键值提取 `auth` 与 `extractedAccount`。
3. **跨平台异步提取与销毁时序**：
   - macOS：通过 `objc2` / `block2` 在主线程队列调用 `WKHTTPCookieStore::getAllCookies`，经 `tokio::sync::oneshot` 回传结果。
   - Windows：在 WebView2 COM STA 线程调用 `ICoreWebView2CookieManager::GetCookies` 回调回传。
   - **安全关窗顺序**：必须等待 Cookie 与 `localStorage` 提取完成、Sidecar `POST /api/auth/session-import` 返回 `200`（冷启动阶段）或 IPC 响应发送完毕（续期阶段）后，再销毁子窗口，避免 `WKHTTPCookieStore` 异步落盘竞态。

### 4. Sidecar 生命周期、TLS 信任链与运行表面隔离

1. **TLS 与企业 MITM 代理**：`sidecar.rs` 在 spawn Node 24 LTS 进程前通过环境变量注入 `NODE_EXTRA_CA_CERTS=<bundled_ca_pem_path>` 并追加启动参数 `--use-system-ca`（合并系统根证书与内置更新渠道 CA，严禁设置 `NODE_TLS_REJECT_UNAUTHORIZED=0`）。原生 WebView 直接继承操作系统根证书库。
2. **进程健壮性**：`sidecar.rs` 写入单行握手 JSON 后立即关闭子进程 `stdin`，启动独立异步任务持续排空 `stdout`/`stderr` 并写滚动日志（防管道缓冲写满死锁）；通过 `GET /api/health` 轮询就绪（超时 25 s）；异常退出采用退避重试（最多 3 次，间隔 1s/2s/4s）；退出时 macOS 发送 `SIGTERM` 并在 3 s 宽限后转 `SIGKILL`（子进程已退出则直接返回），Windows 为 Sidecar 绑定并核验 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，确认进程在 Job 内且限制回读生效），退出或壳异常终止时由内核终止整棵进程树。
3. **运行表面权威判定（`hostSurface.ts`）**：WebUI 不再单靠易失的 `?embed=dsh` 查询参数判断宿主形态，而是由服务端新增轻量只读端点 `GET /api/runtime/surface`（返回 `{ surface: "standalone-desktop" | "embed-dsh" | "browser-cli", holder, desktopCapabilities }`）与 CSP `frame-ancestors` 协同提供权威依据；在首屏渲染前完成同步门控，确保 `embed-dsh` 融合画布绝不渲染独立桌面托盘/自启设置。

### 5. 统一无 Playwright 载荷与体积预算

- **锁定运行时**：统一锁定 **Node 24 LTS**（复用内置 `node:sqlite`，避免 Node 22 ABI 127 与 Node 24 ABI 137 跨版本原生模块不兼容）。
- **Playwright 彻底剥离**：审计 `src/` 确认不存在顶层 ESM 静态 `import "playwright-core"`（所有引用改为按需动态 `import()` 并在桌面环境变量 `ZYMAIL_DISABLE_PLAYWRIGHT=1` 下直接返回 `PLAYWRIGHT_DISABLED_IN_DESKTOP` 错误引导用户打开 Webmail）；`stage-desktop-sidecar.mjs` 裁剪 `playwright-core` 及浏览器二进制，并执行裁剪后冷启动冒烟检查。
- **体积统计口径**：Node 24 LTS 未压缩二进制约 90–110 MB，因此体积门禁拆分为两项可验证指标：（1）排除 Node 二进制后的 JS + 静态资源载荷 `<= 15 MB`（未压缩）；（2）最终压缩安装包（macOS `.dmg` / Windows 常规版 NSIS LZMA `.exe`）`<= 65 MB`（离线含 WebView2 版单独豁免）。
- **macOS 签名与权限**：打包的内嵌 Node 二进制与所有 `.node` 模块单独使用 `Developer ID Application` 签名并附加 Hardened Runtime entitlements（`com.apple.security.cs.allow-jit`、`com.apple.security.cs.allow-unsigned-executable-memory`），整包经 `notarytool` 公证并 `stapler` 离线装订。

## Cross-Repo Contract（相邻桌面宿主项目独立交付边界）

本设计不阻塞相邻桌面宿主项目，但双方共享以下只读契约：
1. **重启后按需激活（决策 D6）**：相邻桌面宿主项目在 `dsh-work` 中实现用户点击左侧一级导航「邮件」时按需创建/激活受管挂载，消除重启后 `受管挂载接口` 返回 `204` 的体验断点。
2. **单一目录附着**：`dsh-work` 与 `coremail-standalone` 均通过 `instance-lock.json` v2 + `POST /control/attach-info` 发现并附着在先启动的本地引擎；若双方均未启动，则各自以自身 `holder` 写入锁并拉起引擎。
3. **零 Playwright 门禁**：`Zy-Mail` 上游产物必须继续通过相邻桌面宿主项目的共享打包门禁校验。

## Non-Functional Requirements

| 维度 | 指标 / 约束 | 测量口径与前提 |
| :--- | :--- | :--- |
| **Security** | `RuntimeStdinHandshake` 仅走父子匿名 `stdin`；Named Pipe 强制 `FILE_FLAG_FIRST_PIPE_INSTANCE` + 当前用户 SID SDDL；UDS 权限 `0600`；Keychain 仅存 32B KEK；日志脱敏禁止输出 `sid`/`cookieString`。 | 代码审查 + Rust/Node 安全单测强制断言。 |
| **Performance (Clean)** | 全新空库：原生窗口首帧 P95 `<= 2s`；登录完成后 Sidecar 握手就绪 P95 `<= 4s`；前 50 封邮件（`RECEIVED_AT DESC`）首屏渲染 P95 `<= 25s`。 | 标准办公网（>= 20 Mbps）、SSD、无杀软全盘拦截下的冷启动实测。 |
| **Performance (12 GB Legacy)** | 存量 12 GB 本地库原地接管：停旧服务 + 只读 schema 校验 P95 `<= 3s`；Sidecar 打开既有 SQLite 并响应首屏列表 P95 `<= 8s`（零数据拷贝）。 | macOS APFS / Windows NTFS 本地盘，既有 1.29.0 数据库。 |
| **Packaging Budget** | JS 载荷（不含 Node）`<= 15 MB`；macOS `.dmg` 与 Windows 常规 NSIS `.exe` 压缩包 `<= 65 MB`。 | `stage-desktop-sidecar.mjs` 与 CI 构建后自动断言。 |
| **Observability & Rollback** | 本地滚动日志落盘至 `<dataDir>/logs/desktop-*.log`（支持界面一键导出脱敏诊断包）；保留 `install.sh` / `setup.ps1` 与旧服务配置备份，接管失败零删除原数据。 | 故障注入单测 + 真机回滚验证。 |
| **Known Limitation (V1)** | Windows NSIS 安装包首期不签名，可能触发 SmartScreen 警告；下载页与文档提供明确放行指引。 | 待后续企业 CA/GPO 或公网证书就绪后补签。 |

## Future Improvements (Deferred to V2)

- **Windows 代码签名流水线**：引入企业内部 CA + GPO 信任或公网代码签名证书消除 SmartScreen 警告。
- **双轨增量热更新**：分离 Native/Node Runtime 更新与 JS 差分热更，对接 `config/update-channel.json`。
- **共享内容寻址附件缓存（CAS / CoW）**：在未来多账号或复杂隔离场景下减少重复附件占用。
- **MDM 静默下发包**：按需补充 `Developer ID Installer` `.pkg` 与 Windows MSI。

## Detailed Implementation Plan

### 跨栈责任归属矩阵

| 层级 | 负责模块 / 文件 | 单一职责边界 |
| :--- | :--- | :--- |
| **Node Backend (最小增量)** | `src/webui/server.js`, `src/auth/login.js`（仅禁用 Playwright 门禁检查）, `scripts/validate-release-closure.js`, `src/db/migrations/supported-upgrade-sources.json` | 暴露只读 `/api/runtime/surface`；尊重 `ZYMAIL_DISABLE_PLAYWRIGHT=1`；不改动 `runtime-handshake.js`、`session-store.js`、`auth-session-import.js`、`desktop-attach.js`。 |
| **WebUI (React)** | `webui/src/utils/hostSurface.ts`, `webui/src/components/OnboardingModal.tsx` | 依据 `/api/runtime/surface` 隔离独立桌面托盘/自启开关；不再新增 `ColdStartWizard.tsx`（冷启动登录已由 Tauri 原生壳承载）。 |
| **Tauri 2 Native Shell (Rust)** | `desktop/src-tauri/*`（`tauri.conf.json`, `capabilities/default.json`, `sidecar.rs`, `ipc_server.rs`, `auth_webview.rs`, `keychain.rs`, `cli_migration.rs`, `commands.rs`） | 单实例附着检测、旧 CLI 服务停用与 schema 校验、原生欢迎页与 WebView 登录、32B KEK 管理、Node Sidecar 生命周期与 TLS 环境变量注入、原生托盘/自启/通知。 |
| **Build & CI** | `scripts/stage-desktop-sidecar.mjs`, `.github/workflows/desktop-release.yml` | 装配零 Playwright 统一载荷、校验体积与启动冒烟、打包签名公证 macOS `.dmg` 与 Windows 双 SKU NSIS `.exe`、留存失败诊断产物。 |

### Target Files to Create / Modify

1. **`src/webui/server.js` (Modify)**
   - 新增只读路由 `GET /api/runtime/surface`（Fastify 5 async plugin 风格），依据运行期 `shellId` 与请求上下文返回 `{ surface, holder, desktopCapabilities }`；保持既有 `/api/dsh-mail/app/*` 反代、SSE 与受管行为不变。
   - 当检测到 `ZYMAIL_DISABLE_PLAYWRIGHT=1` 时，拦截非登录路径的 Playwright 浏览器回退并返回结构化错误 `PLAYWRIGHT_DISABLED_IN_DESKTOP`。
2. **`webui/src/utils/hostSurface.ts` (Create) & `webui/src/components/OnboardingModal.tsx` (Modify)**
   - `hostSurface.ts` 在首屏渲染前同步消费 `/api/runtime/surface` 结果（含 loading gate 与错误兜底），区分 `standalone-desktop`、`embed-dsh`、`browser-cli`。
   - `OnboardingModal.tsx` 仅在 `standalone-desktop` 下展示托盘/开机自启/通知勾选（调用 Tauri IPC commands），在 `embed-dsh` 下完全隐藏。
3. **`desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/tauri.conf.json`, `desktop/src-tauri/tauri.windows-offline.conf.json`, `desktop/src-tauri/capabilities/default.json`, `desktop/src-tauri/entitlements.plist` (Create)**
   - 配置 Tauri 2（`tauri-plugin-autostart`、`tauri-plugin-notification`）、最小权限 `capabilities/default.json`、macOS Hardened Runtime entitlements（`allow-jit`、`allow-unsigned-executable-memory`）、macOS 拆包 `aarch64`/`x64` `.dmg` 与 Windows NSIS `currentUser` 双 SKU（常规 `downloadBootstrapper` 失败时输出离线包引导错误码；离线 `offlineInstaller` 内嵌 WebView2 引导器）。
4. **`desktop/src-tauri/src/sidecar.rs` (Create)**
   - 启动前检查 `instance-lock.json` v2（附着健康已有实例则跳过 spawn）；spawn 内嵌 Node 24 LTS 时注入 `NODE_EXTRA_CA_CERTS`、`ZYMAIL_DISABLE_PLAYWRIGHT=1` 与 `--use-system-ca`；写入单行 `RuntimeStdinHandshake` 后立即关闭 `stdin` 并持续异步排空 `stdout`/`stderr`；实现就绪探活、退避重启（最多 3 次）与 macOS `SIGTERM` / Windows Job Object 优雅退出。
5. **`desktop/src-tauri/src/ipc_server.rs` (Create)**
   - 按 `COREMAIL_LOCAL_DIR` 覆盖或默认 `~/.coremail-local` 读写 `instance-lock.json` v2（配合 OS 文件锁 `flock` / `LockFileEx` 与 `startedAtMs` 判活）；实现 `POST /internal/coremail-auth` 与 `POST /control/attach-info`；macOS UDS 路径 `< 104` 字节并清理 stale socket；Windows Named Pipe 强制 `FILE_FLAG_FIRST_PIPE_INSTANCE` + 当前用户 SID SDDL + 随机后缀；`loopback-http` 降级强制 256-bit Token + `Host` 校验。
6. **`desktop/src-tauri/src/auth_webview.rs` (Create)**
   - 实现方案 B 原生登录窗与续期隐藏窗：固定持久化存储分区（Windows `%LOCALAPPDATA%\Zy-Mail\webview2-auth` / macOS 独立持久 `WKWebsiteDataStore`）；协议级登录成功判定（Origin + `sid=` + Cookie + 探活）辅以主文档 `DOM_PROBE_SCRIPT`；ObjC 主线程 `WKHTTPCookieStore` / Windows COM STA `ICoreWebView2CookieManager` 异步提取；等待校验成功后销毁窗口；完整映射 `401/403/409/499/503/504` 错误码与超时强制关窗。
7. **`desktop/src-tauri/src/keychain.rs`, `desktop/src-tauri/src/cli_migration.rs`, `desktop/src-tauri/src/commands.rs` (Create)**
   - `keychain.rs`：管理 32 字节 KEK（macOS Keychain / Windows Credential Manager），输出 Base64 给 `RuntimeStdinHandshake.sessionKey`；访问被拒时降级为 `data/.session-kek`（`0600`）持久密钥，仅当该文件也不可用才退到纯内存会话；密钥损坏时轮换并走重新登录路径。
   - `cli_migration.rs`：单一责任模块，探测 `~/Library/LaunchAgents/com.zymail.webui.plist` / Windows 计划任务，驱动“确认停用并原地接管 / 取消退出”状态机，执行只读 SQLite schema 版本检查，不拷贝或删除原 12 GB 数据。
   - `commands.rs`：暴露托盘、开机自启、系统通知与脱敏诊断日志导出的 Tauri Commands。
8. **`scripts/stage-desktop-sidecar.mjs` & `.github/workflows/desktop-release.yml` (Create)**
   - 预装配零 Playwright 载荷，审计无顶层 `playwright-core` 静态导入，执行裁剪后冷启动冒烟与体积断言（JS 载荷 `<= 15 MB`，压缩安装包 `<= 65 MB`）；CI 产出 macOS 公证装订 `.dmg` 与 Windows 未签名双 SKU `.exe`，保留构建日志与失败诊断包。
9. **`scripts/validate-release-closure.js` & `src/db/migrations/supported-upgrade-sources.json` (Modify)**
   - 将桌面载荷校验与新版本升级源哈希纳入发布闭包验证。
10. **Automated Tests (Create / Update)**
    - Node 契约与冒烟测试：`test/runtime-surface-and-playwright-guard.test.js`（覆盖 `/api/runtime/surface`、`ZYMAIL_DISABLE_PLAYWRIGHT=1` 拦截、裁剪 `playwright-core` 后冷启动冒烟）与既有 `packages/dsh-mail/test/index.test.mjs`（0 斜杠命令断言）。
    - WebUI 测试：`webui/src/utils/__tests__/hostSurface.test.ts` 与 `webui/src/components/__tests__/OnboardingModal.test.tsx`。
    - Rust 单测与故障注入：`desktop/src-tauri/src/ipc_server.rs`、`sidecar.rs`、`keychain.rs`、`cli_migration.rs` 内联 `#[cfg(test)]` 模块（覆盖 stale lock 清理、UDS 路径上限、Named Pipe Token 校验、Keychain 拒绝降级、旧服务确认/取消状态机）。
11. **Documentation (Modify)**
    - `docs/specs/dsh-mail-host-surface.md`：更新 `coremail-standalone` 与 `dsh-work` 单一目录附着共存规则，保持 0 斜杠命令守卫不变。
    - `docs/QUICK_START.md` & `docs/INSTALL.md`：将原生 `.dmg` / `.exe` 升为默认安装路径，注明 Windows 首期未签名 SmartScreen 放行步骤，CLI 脚本移入运维折叠区。

### Verification Plan

*   **Static Check & Build Gate（全部要求退出码 0，零跳过）**:
    - `npm run check:imports && npm run typecheck && npm run webui:build`
    - `node scripts/validate-release-closure.js`
    - `node scripts/stage-desktop-sidecar.mjs --target <platform-arch> --assert-budget`（断言零 Playwright 闭包、裁剪后冷启动冒烟通过、JS 载荷 `<= 15 MB`）
    - `cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings`
    - `cargo test --manifest-path desktop/src-tauri/Cargo.toml`
*   **Node & WebUI Unit / Contract Tests**:
    - `npm run test:node && npm run test:webui`（含 `packages/dsh-mail/test/index.test.mjs`、新增表面隔离与 Playwright 禁用测试，以及既有 `desktop-attach` / `runtime-handshake` / `auth-broker-session-import` 回归）
*   **Cross-Repo Compatibility Smoke（非阻塞独立校验）**:
    - 在相邻桌面宿主项目的指定基线提交上运行共享打包门禁，验证共享上游载荷仍满足零 Playwright 门禁。
*   **Real-Device E2E Matrix（全新环境 vs 存量 1.29.0 环境 × macOS / Windows）**:
    - **Windows 全新无管理员环境**：NSIS `currentUser` 零 UAC 安装至 `%LOCALAPPDATA%\Zy-Mail` -> WebView2 登录 + `j-authorize-device` 持久化 -> 25s 内首屏渲染前 50 封邮件（超时阈值 60s，失败保留 `%LOCALAPPDATA%\Zy-Mail\logs`）。
    - **macOS 离线断网环境**：`stapler` 装订 `.dmg` 离线通过 Gatekeeper -> `WKHTTPCookieStore` 提取 + Keychain 32B KEK 持久化 -> 内置 CA 与 `--use-system-ca` 生效。
    - **存量 1.29.0 接管与双态共存**：验证旧 `com.zymail.webui.plist` / 计划任务确认停用并原地复用本地库（零拷贝）；验证先启 `dsh-work` 再启 `coremail-standalone`（以及反向顺序）时正确附着同一引擎且无 SQLite 写锁错误。
