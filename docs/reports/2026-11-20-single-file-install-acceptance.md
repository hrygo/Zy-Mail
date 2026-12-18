# 单文件在线安装验收

2026-11-20 使用由 `npm ci` 准备的隔离发布工作区构建 Zy-Mail 1.19.7 测试制品。macOS 和 PD Windows 从同一个隔离 HTTPS npm 源获取签名制品，Node.js 和 Chromium 由构建时内置的镜像提供。验证使用合成邮箱与隔离用户目录。

| 环境 | 交付文件 | 空白启动 | 续装结果 | 独立诊断 |
| --- | --- | --- | --- | --- |
| macOS ARM64 本机隔离目录 | `Zy-Mail-install.sh` | 退出 10，`CONFIG_REQUIRED` | 退出 0，`UPDATE_INSTALL_READY` | `overall=ready` |
| PD Windows 11 ARM64 虚机隔离目录 | `Zy-Mail-install.ps1` | 退出 10，`CONFIG_REQUIRED` | 退出 0，`UPDATE_INSTALL_READY` | `overall=ready` |

每个输入目录只有对应平台的一个脚本。两端均在无预装 Node.js、npm 和 Chromium 的测试目录启动，自动安装 Node.js `v24.22.3` 并运行 Chromium `148.0.7778.96`。签名索引、应用包、平台制品及镜像归档的 29 次读取均无 Authorization 请求头。npm 应用包从私服取得，生产依赖通过随平台制品提供的离线载荷安装，回执为 `install_method=offline`。

测试使用合成身份和会话完成首次邮箱配置，随后再次运行同一文件。两端的原生后台服务均已注册、启用并运行，`/api/health` 返回 HTTP 200，SQLite `quick_check=ok`，活动 CLI 的应用包摘要与签名索引一致。验收后停止隔离服务，恢复 PD 测试改动的用户 PATH。

- 应用包 SHA-256 `a79473542aebcaed06e628057a8a64e3d22d955ccb7f959d5cacac9f2e7f2b8c`
- 签名索引 SHA-256 `cc303c0e185e4827894bf9c921e50d436e95d6b04d3ca5506596e49c47d11590`

冷启动发现的发布问题已覆盖。Windows 预检允许省略 `ProgramFiles` 环境变量。空白账户首次安装会注册通用 Agent Skill。首次测试构建复用了偏离锁文件的本地依赖，最终验收用 `npm ci` 重建，并实测版本不匹配的 `undici` 会触发离线打包失败。隔离演练的版本准备只更新 `docs/RELEASE_NOTES.md`，旧版签名制品可由当前验证器回读。

锁文件环境上的 `npm run ci` 通过 15 项检查。最终定向回归通过 35 项，`git diff --check` 与敏感内容扫描通过。

北京时间 15:17，MegaCube `dev` 公网索引的匿名探测返回 HTTP 401。上述结果覆盖隔离源的匿名单文件安装，真实 Dev 分发以目标网络的匿名回读结果为准。
