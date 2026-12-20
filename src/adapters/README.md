# Adapters 层

Driving Adapters（输入/交付适配器）：协议转换、输入校验、DTO 投影与安全边界。

- 允许依赖 `src/application/**`、`src/domain/**`、`src/composition/**` 和同一适配器分组内的文件；禁止 `src/infrastructure/**`、legacy 模块以及跨适配器互调。
- 适配器分组取 `src/adapters/<group>/` 的第一段：`cli/`、`sidecar/`、`dsh/`；`src/adapters/shared/` 可为各分组共用。`adapters/cli` 不得 import `adapters/sidecar`，反之亦然。
- CLI / DSH 分组属于 headless 范围：其传递 import 闭包不得触达 `ApproveDraft` 授予用例或 `src/composition/ui-container.js`。
- P3-03 将 `bin/zy-mail.js`、`src/webui/server.js` 与路由薄化后迁至 `sidecar/`、`cli/`、`dsh/`。
