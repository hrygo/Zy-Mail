# Agent 入口验收探针

这些探针是能力矩阵与 §7 配对矩阵的证据来源。它们此前放在
`.superpowers/sdd/2026-09-30-agent-entry-architecture-luna-guide/probes/`，而该目录被
`.git/info/exclude` 排除。后果有三个：改动无法提交、无法复核、无法交接——一份不能被
审阅的证据不构成证据。现已移入仓库。

## 运行

每个探针是独立脚本，直接运行即可，不需要额外参数：

```bash
node scripts/probes/probe-goal-argv.mjs
node scripts/probes/probe-goal-execution.mjs
```

## 三类

| 类别 | 文件 | 作用 |
| --- | --- | --- |
| 目标执行 | `probe-goal-execution` | 28 个端到端场景在隔离 home 里跑真实 CLI，断言到达终态 |
| argv 审计 | `probe-goal-argv` | 每个场景发出的 argv 对着真实 `parseStrictArgs` 与已发布 schema 校验，带反向对照 |
| 分母与安装 | `probe-capability-denominator`、`probe-install-entry` | 能力分母、单入口安装 |
| 单能力 | 其余 10 个 | 撤回批准链、回复目标三面一致、附件幂等、槽位解析、request_id 契约等 |

## 移入仓库时修掉的三处桩漂移

`probe-goal-argv` 的契约桩与产品不同步过三次，每次都让一个目标停在早期守卫上，
于是该目标剩余的 argv **从未被审计**，而报告看起来是干净的。三处：

1. `query search` 的桩不返回 `direction` 字段，也不支持 `--direction`。真实产品两者都有。
2. 撤回桩曾省略旧入口实际返回的批准 token。当前桩模拟 `approval_request_id`、`preview_hash` 和本机 `review_url`，并验证不同预览指纹与尚待 UI 批准的分支。
3. 桩在拒绝时丢弃整个回执，于是目标无法断言具体错误码；产品是分码的
   （`APPROVAL_CONTENT_MISMATCH` / `INPUT_INVALID` / `COMMAND_FAILED`）。

第 2 条尤其要紧：它会让泄漏检查在桩里通过、在真实产品上失败。桩必须跟着产品走，
否则它审计的是自己的想象。
