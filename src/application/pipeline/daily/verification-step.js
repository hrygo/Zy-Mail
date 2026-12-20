/**
 * Verification step of the daily pipeline.
 *
 * Turns pure domain issue descriptors (ordered coverage, shard summaries,
 * shard read coverage) into the public daily workflow error contract with
 * next actions. All I/O-free collaborators are injected by the legacy facade.
 */
import { next } from "../../../domain/pipeline/daily-actions.js";
import {
  isUnreadEvidence, mayReplayRejection, orderedMessageIssue, orderedShardIssue,
  rejectionMessage, shardCoverageGap,
} from "../../../domain/pipeline/daily-verification.js";

export function createVerificationStep({
  failure, invalidAnalysis, requiredShardSummaryCount,
  maxBodyPageChars, maxPageBytes,
}) {
  function requireOrderedMessages(expected, actual) {
    const issue = orderedMessageIssue(expected, actual);
    if (issue) invalidAnalysis(issue.path, issue.reason, issue.details);
  }

  function requireOrderedShardSummaries(plan, shards) {
    const issue = orderedShardIssue(requiredShardSummaryCount(plan), shards);
    if (issue) invalidAnalysis(issue.path, issue.reason, issue.details);
  }

  function requireShardCoverage(slot, plan, evidence) {
    const gap = shardCoverageGap(plan, evidence.refs);
    if (!gap) return;
    const { part, offset, end } = gap;
    failure('DAILY_SHARD_READ_REQUIRED', 'Read the missing part of this shard before submitting', {
      reason_code: 'SHARD_EVIDENCE_INCOMPLETE',
      next_action: next('read', { run_id: slot.run_id, section: 'body', mail_index: part.mail_index,
        offset, max_chars: Math.min(maxBodyPageChars, end - offset), max_bytes: maxPageBytes }),
    });
  }

  return {
    requireOrderedMessages, requireOrderedShardSummaries, requireShardCoverage,
    isUnreadEvidence, mayReplayRejection, rejectionMessage,
  };
}
