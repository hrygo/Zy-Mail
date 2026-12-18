---
title: Session Keepalive 与 WebUI 服务编排优化设计
date: 2026-08-09
status: reference
---

# Session Keepalive 与 WebUI 服务编排优化设计

**日期：** 2026-08-09  
**状态：** 已确认，进入实施  
**范围：** ZyMail Coremail session 健康检查、keepalive 日志和本地后台服务安装入口

## 1. 目标

在保持 WebUI 与 keepalive 独立运行生命周期的前提下，减少重复的 Coremail session ping 逻辑，降低 keepalive 长期日志噪声，并提供一个可重复执行的统一服务安装入口。

## 2. 不做事项

- 不把 keepalive 定时器或浏览器刷新逻辑并入 WebUI 常驻进程。
- 不改变 `ApiSession` 的按需刷新、浏览器登录和 2FA 行为。
- 不移除 `zy-mail keepalive`、`make keepalive-install` 或现有独立 launchd/systemd/crontab 服务。
- 不在本次改动中引入新的后台守护进程、消息队列或持久化 session 状态数据库。

## 3. 方案

### 3.1 共享 session 健康检查

新增 `src/auth/session-health.js`，集中构造 Coremail `mbox:listMessages` 轻量请求并返回结构化结果：

```js
{
  ok: Boolean,
  reason: "ok" | "missing-session" | "api-rejected" | "invalid-response" | "request-error",
  code: string | null,
  status: number | null,
  errorMessage: string | null,
}
```

该模块支持注入 `fetchImpl`、`base` 和 `timeoutMs`，以便 Node 原生测试覆盖成功、Coremail 拒绝、无效响应和网络异常。`ApiSession._validate()` 与 `session-keepalive.js` 均调用它，保持请求体、超时和成功判定一致。

### 3.2 Keepalive 输出策略

keepalive 成功 ping 时默认不输出日志；失效、刷新成功或刷新失败仍输出可诊断信息。需要手工排查时通过 `ZYMAIL_KEEPALIVE_VERBOSE=1 zy-mail keepalive` 恢复成功日志。退出码保持不变：成功或成功刷新为 0，刷新失败为 1。

### 3.3 服务安装编排

Makefile 新增：

```text
make services-install    # 依次安装 WebUI 与 keepalive
make services-uninstall  # 依次移除 WebUI 与 keepalive
```

`make setup` 保持现有行为，避免在尚未完成交互式登录/2FA 的新环境中隐式启动后台登录尝试。现有单独的 `webui-install` 与 `keepalive-install` 保持可用；`uninstall` 改用统一卸载目标但行为不变。

macOS 的 `launchctl bootout` 是异步卸载操作，服务重注册前会轮询 `launchctl print`，确认旧 label 已消失；超过 2 秒仍未完成时终止安装并给出明确错误，避免直接 `bootstrap` 产生 I/O error 5。

## 4. 故障与兼容性

- 健康检查网络异常只返回失败结果，不抛出未处理异常；调用方决定日志和刷新策略。
- `ApiSession` 继续负责按需刷新，keepalive 继续负责 OS 调度下的主动保活。
- WebUI 仍然是常驻服务，keepalive 仍然是每 60 秒一次性任务；两者日志、重启和故障域保持分离。
- 共享模块不读取或输出密码、Cookie 或完整 SID。
- 服务安装目标兼容现有 macOS launchd、Linux systemd/crontab 分支。

## 5. 验证标准

1. session-health 单元测试覆盖 S_OK、API 拒绝、缺少 session、无效 JSON、fetch 异常和超时清理。
2. `ApiSession` 既有半认证 SID 回归测试继续通过。
3. keepalive 脚本使用共享健康检查，健康运行默认无 stdout；verbose 环境变量可恢复成功输出。
4. `make services-install` 与 `make services-uninstall` 的目标和帮助文本存在，不改变现有单服务目标。
5. 全量 Node 测试、WebUI 测试、WebUI 构建和 `make check` 通过。
