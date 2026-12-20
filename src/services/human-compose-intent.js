/**
 * Legacy-compatible entry point for human compose intent.
 *
 * Pure rules: `src/domain/draft/compose-intent.js`
 * Use case:   `src/application/draft/compose-intent-use-case.js`
 */
import { createHumanComposeIntentUseCase } from "../application/draft/compose-intent-use-case.js";

export {
  parseStoredRecipientList,
  normalizeHumanComposeMode,
  normalizeReplyScope,
  buildReplySubject,
  buildForwardSubject,
} from "../domain/draft/compose-intent.js";

export { createHumanComposeIntentUseCase };

export function buildHumanComposeIntent(db, options = {}) {
  return createHumanComposeIntentUseCase({ db })(options);
}
