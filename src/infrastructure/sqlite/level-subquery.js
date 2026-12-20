/**
 * SQLite read model for the effective classification of each email.
 *
 * Manual decisions win; a persisted priority decision supersedes rule rows;
 * historical rows without that decision retain their original ordering.
 * Kept in infrastructure because it is pure SQL projection over the
 * classifications table (the version literal comes from the domain).
 */
import { PRIORITY_RULE_VERSION } from "../../domain/mail/priority-rule-version.js";

/**
 * Canonical subquery to resolve the effective classification level (P0/P1/P2) and details for each email.
 * Manual decisions win. A persisted priority decision supersedes agent rows.
 * Historical rows without that decision retain the original indexed ordering.
 * Intent and confidence come from their original source independently of a
 * priority-only decision, so changing a level cannot move mail into/out of spam.
 * emailIdSelect is optional caller-owned SQL; all filter values are bound parameters.
 */
export function effectiveClassificationsSql(emailIdSelect) {
  const scope = emailIdSelect ? `candidate.email_id IN (${emailIdSelect}) AND` : "";
  return `(
  SELECT priority.email_id, priority.level, semantic.intent, semantic.confidence,
         priority.classified_by, priority.rule_version, priority.reason_code, priority.evidence_json, priority.reasoning
  FROM (
    SELECT id, email_id, level, classified_by, rule_version, reason_code, evidence_json, reasoning,
           ROW_NUMBER() OVER (
             PARTITION BY email_id
             ORDER BY CASE WHEN classified_by = 'user' THEN 0 ELSE 1 END, id DESC
           ) AS rn
    FROM classifications candidate
    WHERE ${scope} (candidate.classified_by IN ('user', 'rule') OR NOT EXISTS (
      SELECT 1 FROM classifications decision
      WHERE decision.email_id = candidate.email_id AND decision.classified_by = 'rule'
        AND decision.rule_version = '${PRIORITY_RULE_VERSION}'
    ))
  ) priority
  LEFT JOIN classifications semantic ON semantic.id = COALESCE((
    SELECT original.id FROM classifications original
    WHERE original.email_id = priority.email_id
      AND (original.classified_by IS NOT 'user' OR original.reason_code IS NOT 'user_override' OR original.intent IS NOT NULL)
    ORDER BY CASE WHEN original.classified_by = 'user' THEN 0 ELSE 1 END, original.id DESC
    LIMIT 1
  ), priority.id)
  WHERE priority.rn = 1
)`;
}

export const LEVEL_SUBQUERY = effectiveClassificationsSql();
