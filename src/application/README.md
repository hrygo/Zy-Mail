# Application 层

用例编排与事务边界。只依赖 `src/domain/**`、`src/application/**` 与纯 Node 内置模块。

- 禁止 import `fastify`、HTTP Request/Response、`process.argv`、`src/adapters/**`、`src/infrastructure/**` 或 legacy 模块。
- 目录按聚合域预留：`mail/`、`draft/`、`action/`、`knowledge/`、`pipeline/`、`auth/`。
- `draft/approve-draft.js` 是当前唯一的批准授予用例（`ApproveDraft`）。它只能由 `src/composition/ui-container.js` 装配；`scripts/check-imports.js` 对 headless/CLI/dsh-mail 做传递可达性拦截。
- 其余用例由 P3-02/P3-03/P3-04 从 `src/services/` 等迁入，并改为通过 `src/domain/ports/` 依赖基础设施。
