# 小原 Mail 原生桌面能力 T10 双端验收报告（Issue #100）

日期：2026-12-23。范围：T04–T09 合入 `main` 后，按 Issue #100 的 V1–V8 矩阵在 macOS 与 Windows 隔离环境中做的真机验收。

## 1. 结论

- 两端都能从 `main` 构建制品、启动，并在隔离数据根内跑通 **Sidecar → Rust 后台事件 → 通知 / 徽标** 链路。
- 验收中发现并修复两个阻塞缺陷（PR #117）：macOS 启动 panic、Windows 目标编译失败。修复前 App 在 macOS 无法启动、Windows 无法出包。
- 未签名构建按设计降级为应用内 toast；真机未覆盖的交互项在「未覆盖与降级」一节如实列出，对应逻辑均有单测覆盖。

## 2. 制品与基线

| 项目 | macOS | Windows |
| --- | --- | --- |
| 源码基线 | `main@f0bf5572`（含 #107 T09、#116 图标修复、#117 修复） | 同左 |
| 制品 | `小原 Mail.app`（99.24 MiB）与 `小原 Mail_2.0.11_aarch64.dmg`（30.97 MiB），`npm run desktop:build`，未签名 | `Zy-Mail-x64-setup.exe`（31,710,865 bytes），SHA-256 `c3e8f1fc7cf3da26a081d96811dffdd9fd143dd2181f0b1e2400fdd26d2d281d`；候选 NSIS，windows-latest 构建，除临时候选工作流外树与 `main@f0bf5572` 一致 |
| 运行环境 | macOS 27.0.1 arm64 | Windows 11 专业版 10.0.26300 ARM64（Parallels 一次性克隆，x64 仿真） |
| 数据隔离 | `HOME` / `ZYMAIL_HOME` / `XDG_DATA_HOME` / `TMPDIR` 指向一次性 `/tmp` 沙箱 | `HOME` / `USERPROFILE` / `ZYMAIL_HOME` / `APPDATA` / `LOCALAPPDATA` / `TEMP` 指向 `C:\\zaccept` |
| 合成账号 | `acceptance@example.invalid`，`coremailUrl=https://mail.example.invalid` | 同左 |
| 安装方式 | 直接执行 `.app` 内二进制，并用 `ps eww` 核对进程环境 | 普通用户（`Admin=False`）静默安装 `/S` |

## 3. 缺陷与修复（PR #117）

1. **macOS 启动即 panic（#112 回归）**。`spawn_background_subscriber` 在 Tauri `setup` 钩子（主线程，无 Tokio reactor 上下文）里直接调用 `tokio::spawn`，启动即崩溃：

   ```
   thread 'main' panicked at src/desktop_events.rs:1093:5:
   there is no reactor running, must be called from the context of a Tokio 1.x runtime
   ```

   改为 `tauri::async_runtime::handle().inner().spawn(...)`。
2. **Windows 目标无法编译（#104）**。`deliver_windows` 末行返回 `Result<(), &str>` 而函数签名要求 `Result<(), String>`（E0308）；仅 macOS 使用的 `tauri::menu::{MenuBuilder, MenuItemBuilder}` 导入缺少 `#[cfg(target_os = "macos")]`（Windows 下 unused import）；`deliver_native` 的 `app` 参数与 `show_via_plugin` 在 Windows 下未使用（dead_code）。修复后 windows-latest 的 `cargo clippy --all-targets -- -D warnings` 与 `tauri build --bundles nsis` 通过。

## 4. V1–V8 结果

| 编号 | 场景 | macOS | Windows | 证据与说明 |
| --- | --- | --- | --- | --- |
| **V1** | 后台隐藏态可达性 | 通过（未签名降级） | 通过 | macOS 隔离 App 启动后 `lsof` 确认 Rust 主进程已与 sidecar 建立 loopback SSE 连接；向隔离 `mail.db` 写入 1 封 P0 未读邮件后，下一个轮询周期即触发通知管线并记录 `NOTIFICATION_PERMISSION_DENIED` → `NATIVE_NOTIFICATION_DELIVERY_FAILED` →「降级为应用内 toast」（未签名构建按设计降级）。Windows 写入同名 P0 邮件后 UI「总计 1」、任务栏 overlay 徽标出现红色数字（截图）。 |
| **V2** | 通知点击直达（热/冷启动） | 未做端到端点击 | 协议注册通过 | macOS 未签名构建拿不到系统通知权限，无法产生可点击的横幅；`deep_link.rs` 与 `notifications.rs` 单测覆盖路由解析、冷/热启动排队与去重（`cold_start_queues_until_the_sidecar_is_ready_then_delivers`、`hot_start_focuses_the_main_window_before_navigating` 等）。Windows 已核对 `HKCU\Software\Classes\zy-mail` 的 `URL Protocol` 与 `shell\open\command` 指向 `"%LOCALAPPDATA%\\小原 Mail\\zy-mail-desktop.exe" "%1"`。 |
| **V3** | 休眠风暴折叠与去重 | 通过 | 通过 | 单事务写入 10 封 P0 后仅出现 **一次** 通知尝试（1 对 WARN），徽标显示 `10`；单测 `folds_more_than_three_new_mail_events_into_one_summary`、`applies_fifteen_second_deduplication_and_allows_after_window` 覆盖汇总与 15s 去重。 |
| **V4** | 徽标同步与已读撤回 | 通过 | 通过 | macOS：写入 1 封 P0 → Dock 徽标 `1`；标记已读 → 徽标清除；10 封 → `10`。Windows：任务栏 overlay 徽标显示 `1`。单测 `badge.rs`（各模式、DND、`9+` 分桶）与 `overlay_png` 通过。 |
| **V5** | 锁屏隐私与免打扰 | 通过（行为 + 单测） | 同左（单测） | macOS：`notification_privacy_mode=minimal` + 未来 `dnd_until_epoch_ms` 重启后徽标隐藏，新 P0 邮件 **零** 通知尝试（日志 0 条）；`auth_required` 在 DND 下放行由 `dnd_suppresses_normal_events_but_allows_authentication_alerts` 与 `minimal_privacy_hides_sender_subject_and_body_preview` 覆盖。运行态写入会话失效后 UI 显示「尚未保存任何 Coremail Session，需要登录 / 同步任务异常」。 |
| **V6** | 多屏恢复与深色主题 | 源码 + 单测 | 源码 + 单测 | `window_state.rs` 覆盖可见区域校验、副屏负坐标、离屏回中、最小尺寸、极值重叠等；`apply_theme` 的 Windows `DwmSetWindowAttribute` 路径已编译。真机拖窗 / 断外接屏 / 系统深浅色切换未实际操作。 |
| **V7** | DSH 联动与 AI 健康态 | 源码 + 单测 | 安装通过 | Windows：NSIS `currentUser` 静默安装退出码 0、未提权（普通用户），安装到 `%LOCALAPPDATA%\\小原 Mail`，写入 HKCU 协议与卸载项，桌面快捷方式存在；App 启动并渲染工作台。托盘 AI 健康态与 DSH IPC 由 `tray.rs`（`warning_and_unavailable_ai_are_visible_in_the_first_row` 等）与 `desktop_ipc.rs` 单测覆盖；隔离环境未接入真实 DSH。 |
| **V8** | 附件下载与脱敏导出 | 源码 + 单测 | 源码 + 单测 | 同名下载自动编号（`adds_a_numbered_suffix_instead_of_overwriting_an_existing_file`、多段后缀等）、`reveal_downloaded_file` 路径越界校验、`diagnostics.rs` 的 SID / token 脱敏 3 个单测均通过；未做真机托盘点击导出。 |

## 5. 验证记录

- macOS `cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings`：通过；`cargo test`：163 passed（3 suites）。
- macOS 隔离运行：`standalone desktop shell initializing brand=小原 Mail` → `Desktop runtime bootstrap completed phase=NeedsLogin` → `ZyMail WebUI is available at http://127.0.0.1:<port>` → `Auto-resumed Sidecar from saved desktop-profile.json` → `Navigated main window to the desktop WebUI bootstrap entry`。
- Windows 候选构建（windows-latest）：`Desktop Candidate NSIS (Windows x64)` success；guest 内 `Get-FileHash -Algorithm SHA256` 与宿主一致。
- Windows 运行态：App 进程与侧车 node 进程存活，工作台显示合成邮件「总计 1」与「今日聚焦」。

## 6. 未覆盖与降级

- **系统通知横幅 / 点击**：macOS 未签名构建被系统拒绝通知权限（`NOTIFICATION_PERMISSION_DENIED`），按设计降级为应用内 toast，未观察到可点击横幅；点击路由的正确性由单测覆盖。
- **V6 真机多屏 / 主题切换、V7 真实 DSH 会话、V8 托盘导出点击**：未做人工交互；对应纯逻辑单测与编译检查通过。
- 以上三项不阻塞 #100 关闭，但需在后续正式签名发行与专用 DSH 联调时补做真机复验。

## 7. 清理

- macOS：已结束本次启动的 `小原 Mail.app` 与 sidecar 进程，一次性沙箱移入废纸篓，真实 `~/.zymail` 未被读写。
- Windows：一次性克隆 `zymail-desktop-accept-20261223c` 已停止并删除；源 `Windows 11` 基线保持 `stopped`，快照未修改。
- 候选分支 `ci/desktop-candidate-windows` 与临时制品已删除。

