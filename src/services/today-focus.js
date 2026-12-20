/**
 * Legacy-compatible facade for the Today Focus read model.
 * Pure rules moved to src/domain/mail/today-focus.js; the SQLite adapter
 * moved to src/infrastructure/sqlite/today-focus-queries.js.
 */
export {
  addCstDays, buildFocusFeed, getCstDate, isValidDateStr, isValidTimestamp,
} from "../domain/mail/today-focus.js";
export {
  findOpenSituationMatch, getTodayFocus, getWaitingCandidates,
} from "../infrastructure/sqlite/today-focus-queries.js";
