# Domain 层

纯业务规则与端口契约，零框架、零 I/O、零外层依赖。

- `ports/` 是一级端口契约（ISP）：`MailStorePort`、`DraftStorePort`、`CoremailGatewayPort`、`KeychainPort`、`AuthBrokerPort`、`ApprovalAuthorityPort`、`ApprovalEvidencePort`、`PipelineCursorPort`。
- 端口模块只允许 import `src/domain/**` 与纯 Node 内置模块（`node:crypto`、`node:url`、`node:util`、`node:buffer`、`node:path` 等），禁止 `node:sqlite`、`undici`、`fastify` 及任何外层目录。
- 领域实体与规则（分类规则、审批状态机、CST 窗口、草稿绑定校验）由 P3-02/P3-04 从 `src/services/`、`src/constants.js` 等迁入；迁入后即受 `scripts/check-imports.js` 的 `domain` 规则约束。
- 运行时描述符由 `ports/contract.js` 的 `definePort()` 生成，可在组合根装配前校验端口实现。
