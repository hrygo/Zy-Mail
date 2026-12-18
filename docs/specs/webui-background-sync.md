---
title: WebUI 常驻增量同步与会话维护
date: 2026-08-12
status: implemented
---

# WebUI 常驻增量同步与会话维护

WebUI 是唯一常驻服务：每 60 秒维护 session，收件默认每 120 秒、发件默认每 300 秒执行带抖动的重叠窗口扫描。增量同步只调用 list/read API 和本地 SQLite，不调用标记已读、briefing、Obsidian 或通知链路。

单进程递归定时器与 SQLite 单运行租约防止重叠。单封读取失败进入 `webui_sync_failures`，批次状态写入 `webui_sync_state`；新增或补全数据递增 `webui_meta.data_version`，前端据此自动刷新。

日报以未归档入站数据库行作为持久队列，只归档当前 briefing 的 message_id。日报 fetch 用唯一 `--output-id` 绑定附件提取，因此后台同步与日报并发不会抢占 latest 文件，也不会误归档中途到达的邮件。

`make webui-install` 安装常驻服务并移除 legacy keepalive。独立 keepalive 仅作为 `background_sync=false` 时的显式降级手段保留。
