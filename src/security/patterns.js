/**
 * 审批凭据的字面格式。
 *
 * 单独成模块，让 `src/cli/command-schemas.js` 这类只做格式描述的模块不必加载
 * `approval-token.js`（它会经由 constants/config 读取用户配置，给只读命令带来
 * 与本次任务无关的副作用与噪声）。
 */

export const TOKEN_PREFIX = "zat_v1_";
export const TOKEN_PATTERN = /^zat_v1_[A-Za-z0-9_-]{32,}$/;
export const HANDLE_PREFIX = "zah_v1_";
export const HANDLE_PATTERN = /^zah_v1_[A-Za-z0-9_-]{32,}$/;
