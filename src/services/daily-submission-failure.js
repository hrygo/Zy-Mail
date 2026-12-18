// Submission failures must say where they happened. Opening the database for
// writing touches the journal, so `local_write` alone cannot tell a consumer
// whether any analysis or evidence file was written.

export const ANALYSIS_VALIDATE_STAGE = 'validate';
export const ANALYSIS_WRITE_STAGE = 'write';

/**
 * Project the submission failure shape returned in `data` for `analysis-submit`.
 * A validate-stage INVALID_ARGUMENT is repairable: the caller can fix the
 * request or evidence and submit the same run again.
 */
export function submissionFailureFields({ businessWriteStarted = false, code = null, issues = [] } = {}) {
  const stage = businessWriteStarted ? ANALYSIS_WRITE_STAGE : ANALYSIS_VALIDATE_STAGE;
  const fields = {
    failure_stage: stage,
    business_write_started: businessWriteStarted === true,
    retryable_repair: stage === ANALYSIS_VALIDATE_STAGE && code === 'INVALID_ARGUMENT',
  };
  if (fields.retryable_repair && Array.isArray(issues) && issues.length > 0) {
    fields.validation_issues = issues.slice(0, 12);
  }
  return fields;
}
