---
name: zymail-uat
description: 准备、预置数据并启动完全隔离的 Zy-Mail 本地 WebUI UAT 服务，并在验收结束后按回执核验归属、停止进程并清理临时沙箱。用户要求「启动 uat」「重开 uat」「准备 uat 环境」或「停止/清理 uat」时使用。
---

# Zy-Mail 本地 WebUI UAT 作业流程

用于在开发阶段快速拉起一套数据完整、与本机真实运行态完全隔离的 WebUI UAT 服务（默认端口 `12346`），并在用户验收结束后安全停服与清理沙箱。

## 隔离与安全红线

1. **严禁触碰真实数据与生产服务**：禁止读写 `~/.zymail` 与真实密钥环；脚本硬编码拒绝 `--port 12345`，防止与本机常驻 WebUI 冲突。
2. **固定使用独立沙箱与状态回执**：每次 `start` 在 `/tmp/zymail-uat-XXXXXX` 新建独立沙箱，显式设置 `HOME`、`ZYMAIL_HOME` 与 `XDG_DATA_HOME`，并将 `pid`、`port`、`uatDir` 写入状态回执（默认 `/tmp/zymail-uat-current.json`）。
3. **只杀已核验归属的进程**：`stop` 停止进程前核验 `ps` 命令行包含 `zy-mail.js` 与 `webui`，且仅清理前缀为 `/tmp/zymail-uat-`（或系统临时目录 `zymail-uat-`）的沙箱目录。

---

## 快速操作

### 1. 构建并启动 UAT（默认 12346 端口并注入预置数据）

```bash
node .agents/skills/zymail-uat/scripts/uat.mjs start
```

常用参数：
- `--port <端口号>`：指定备用端口（默认 `12346`，禁止 `12345`）。
- `--skip-build`：确认 `webui/dist/` 已是最新构建时跳过 `npm run webui:build`。
- `--no-seed`：启动空白初始化库，不写入合成数据。
- `--state-file <路径>`：自定义回执文件路径（默认 `/tmp/zymail-uat-current.json`），并行多实例自测时使用。

### 2. 检查 UAT 运行状态

```bash
node .agents/skills/zymail-uat/scripts/uat.mjs status
```

返回当前 `running`、`pid`、`url`、`healthStatus` 与 `今日` 五区实时计数。

### 3. 停止 UAT 并清理临时沙箱

用户确认“验收完成 / 停止 UAT”后执行：

```bash
node .agents/skills/zymail-uat/scripts/uat.mjs stop
```

如需保留现场排查日志，可附加 `--keep-sandbox`；事后须手动移除对应 `/tmp/zymail-uat-*` 目录。

---

## 默认预置 UAT 场景（全部使用相对北京时间动态日期）

| 模块 / 区块 | 预置数据 | 覆盖验证点 |
| --- | --- | --- |
| **今日 — 今天要做 (`today`)** | 逾期 `-2d` 高优待办、今日截止且已安排今天待办、今日到点 `waiting` 事项 | 逾期与今日分层、分诊快键 `j`/`k`/`e`/`h`（`1`/`2`/`3`）/`t`/`z` 撤销 |
| **今日 — 待你回应与新进展 (`review`)** | 今日与昨日未读直接 `P0` 来信、今日 `P1` 来信 | 分诊「已处理」「转待办」「我已了解」、行内快捷操作与详情阅读 |
| **今日 — 近期临期 (`upcoming`)** | `+2d` 截止中优待办 | 临期区域展示与一键「+ 今天」安排 |
| **今日 — 等待中 (`waiting`)** | `+3d` 跟进事项（等待对象 `采购部-赵敏`） | 等待对象、起草催办邮件与状态回写 |
| **今日 — 持续跟踪 (`tracking`)** | 无截止日低优待办（可在「规划今天」挑选）与 `P2` 跟踪事项 | 「规划今天」抽屉容量计与优先级分组排序 |
| **今日 — 晨报工作台 (`TodayDailyReportDrawer`)** | 当日结构化 v2 日报（`daily-wf-<今日>-uat-v2`），含乱序 P0/P1、P2 证书风险提级（`110`）及 4 类动作 | 信号徽章计数、P2 风险提级告警、`attentionRank` 自动重排与 4 类动作排序展示 |
| **草稿箱 & 收发信箱** | `awaiting_confirmation`、`draft`、`sent` 提案各 1 封；个人草稿 `hc_uat_1`；已发回复样本 `107` | 5 个状态筛选标签、全局 `/` 聚焦、预览/审批流程与发件箱列表 |

---

## 向用户汇报与收尾核对

1. **启动汇报必填项**：访问地址（`http://127.0.0.1:<port>`）、PID、隔离沙箱路径（`zymailHome`）、接口实测计数（`today` / `review` / `upcoming` / `waiting` / `tracking`）以及本次变更的重点验收项。
2. **收尾确认**：执行 `stop` 后核对 `stopped: true` 与 `sandboxRemoved: true`，并确认目标端口已释放且 `127.0.0.1:12345` 生产服务未受影响。
