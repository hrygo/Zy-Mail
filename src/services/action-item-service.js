/**
 * Legacy-compatible facade for the shared action-item query and state machine.
 * Domain rules: src/domain/action/action-item-rules.js
 * SQLite store: src/infrastructure/sqlite/action-item-store.js
 */
import { bumpWebuiDataVersion } from "../db/index.js";
import { configureActionItemStoreDependencies } from "../infrastructure/sqlite/action-item-store.js";

configureActionItemStoreDependencies({ bumpWebuiDataVersion });

export * from "../infrastructure/sqlite/action-item-store.js";
export {
  ACTION_ITEM_TRANSITIONS, STATUSES, assertActionItemTransition,
} from "../domain/action/action-item-rules.js";
