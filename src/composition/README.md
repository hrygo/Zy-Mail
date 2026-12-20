# Composition 层

显式装配容器（组合根），只做依赖选择与接线，不实现业务规则。

- 允许 import `src/domain/**`、`src/application/**`、`src/infrastructure/**`、`src/composition/**`；禁止 `fastify` 请求对象与 `process.argv`。
- `headless-container.js`：CLI / `dsh-mail` 使用，只装配 `mailStore`、`draftStore`、`coremailGateway`、`keychain`、`authBroker`、`pipelineCursor` 端口与非批准用例；不 import 也不可达 `ApproveDraft`。
- `ui-container.js`：唯一接受 `ApprovalAuthorityPort` 并装配 `ApproveDraft` 授予用例的组合根；复用 headless 容器装配共享端口，额外暴露 `useCases.approveDraft` / `approveDraft`。
- `scripts/check-imports.js` 静态强制：只有 `ui-container.js` 可以 import approval-grant 模块；headless 根（本文件、`bin/**`、`src/adapters/cli/**`、`src/adapters/dsh/**`、`packages/dsh-mail/**` 生产源码）的传递闭包不得触达该用例。
