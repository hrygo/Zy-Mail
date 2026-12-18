# 晨间日报首次引导实施计划

工作台负责收集时间选择、生成交接指令和显示本机登记。用户的 Agent 调度器负责复用或创建计划，回读后按现有 Skill 登记。界面与验收场景见[功能规格](../specs/daily-schedule-onboarding.md)。

1. 在 WebUI 路由增加受 LocalSession 保护的只读 `GET /api/daily-schedule/status`，每次读取当前配置。使用临时安装检查首次、过期、更新后重读与邮箱脱敏。
2. 以 `DailyScheduleGuide` 共享首次指南与晨报抽屉的交互。用组件测试核对两种重复方式、时区、复制失败、返回时读取、旧计划管理及宿主手动设置。
3. 在 `OnboardingModal` 首屏与 `TodayDailyReportDrawer` 接入设置。让 `TodayPanel` 的晨报入口始终可点击。用隔离浏览器验证空工作台、已生成日报及历史报告的返回路径。
4. 人工安装结果展示本机工作台地址及指南入口。Agent 接力沿用现有动作与退出码。对齐随包 Skill、安装与用户文档，检查机器回执与 `--no-open`。
5. 重新生成源码升级指纹，运行项目 CI、前端构建及隔离体验检查。测试使用一次性 HOME 和 ZYMAIL_HOME。
