# Infrastructure 层

Driven Adapters（被驱动适配器）：把端口契约落到具体驱动上。

- 允许依赖 `src/domain/**`、`src/infrastructure/**`、Node 内置模块与驱动库（`node:sqlite`、`undici`、`playwright-core` 等）；禁止 `src/application/**`、`src/adapters/**`、`src/composition/**` 与 legacy `src/**`。
- 禁止 import `fastify`（HTTP 交付框架属于 `src/adapters/**`）。
- 目录规划：`sqlite/`（WAL/事务/migrations）、`coremail/`（HTTP/EML 客户端）、`keychain/`、`desktop-ipc/`、`parsers/`、`skill/`、`platform/`。
- P3-02 的 `CoremailGatewayPort` / `AuthBrokerPort` 实现以及 P3-04 的 SQLite 存储实现落在本层；当前 `src/db/`、`src/auth/` 等 legacy 模块在迁入前不套用新层矩阵。
