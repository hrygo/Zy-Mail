/**
 * Effective priority-rule version shared by the domain matcher and the
 * SQLite classification projections. Bumping it invalidates persisted
 * rule-version decisions in the read model at one place.
 */
export const PRIORITY_RULE_VERSION = "priority-v2";
