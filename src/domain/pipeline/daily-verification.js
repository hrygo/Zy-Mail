/**
 * Daily pipeline verification rules: ordered coverage, shard-summary validation,
 * shard read coverage and rejection replay policy.
 *
 * Rules return plain issue descriptors; the application verification step
 * turns them into the daily workflow error contract with next actions.
 */

export function isUnreadEvidence({ reason }) {
  return reason === 'ACTION_EVIDENCE_UNREAD' || reason === 'KNOWLEDGE_EVIDENCE_UNREAD';
}

export function mayReplayRejection({ validation_issues = [] }) {
  return !validation_issues.some(issue => isUnreadEvidence(issue) || (issue.reason === 'ANALYSIS_IDENTITY_MISMATCH'
    && /^\/analysis\/knowledge_proposals\/\d+$/.test(issue.path)));
}

/** Returns the first ordered-coverage issue, or null when the order matches. */
export function orderedMessageIssue(expected, actual) {
  const sharedLength = Math.min(expected.length, actual.length);
  let message_offset = actual.slice(0, sharedLength).findIndex((message, index) => message.mail_index !== expected[index].mail_index);
  if (message_offset === -1) {
    if (expected.length === actual.length) return null;
    message_offset = sharedLength;
  }
  return { path: '/analysis/messages', reason: 'ORDERED_COVERAGE_REQUIRED',
    details: {
      expected_count: expected.length, actual_count: actual.length, message_offset,
      expected_mail_index: expected[message_offset]?.mail_index ?? null, actual_mail_index: actual[message_offset]?.mail_index ?? null,
    } };
}

/** Returns the first shard-summary ordering/count issue, or null when valid. */
export function orderedShardIssue(expectedCount, shards) {
  const counts = { expected_count: expectedCount, actual_count: shards.length };
  if (counts.actual_count !== counts.expected_count) {
    return { path: '/analysis/shards', reason: 'ORDERED_SHARDS_REQUIRED', details: { ...counts, rule: counts.expected_count === 0
      ? 'UNEXPECTED_SHARD_SUMMARIES' : 'SHARD_SUMMARY_COUNT_MISMATCH' } };
  }
  const actual_shard_indices = shards.map(({ shard_index }) => shard_index);
  if (actual_shard_indices.some((index, position) => index !== position)) {
    return { path: '/analysis/shards', reason: 'ORDERED_SHARDS_REQUIRED', details: {
      ...counts, rule: 'SHARD_SUMMARY_ORDER_MISMATCH', actual_shard_indices,
      expected_shard_indices: Array.from({ length: counts.expected_count }, (_, index) => index),
    } };
  }
  return null;
}

/** First uncovered shard range as `{ part, offset, end }`, or null when fully covered. */
export function shardCoverageGap(plan, refs) {
  if (plan.state !== 'sharded') return null;
  const rangesByRef = new Map(refs.map(ref => [ref.ref_id, [...ref.read_ranges].sort((a, b) => a.start - b.start)]));
  for (const { parts } of plan.shards) {
    for (const part of parts) {
      let covered = part.start;
      for (const range of rangesByRef.get(`mail:${part.mail_index}`) ?? []) {
        if (covered >= part.end) break;
        if (range.start > covered) return { part, offset: covered, end: Math.min(range.start, part.end) };
        covered = Math.max(covered, range.end);
      }
      if (covered < part.end) return { part, offset: covered, end: part.end };
    }
  }
  return null;
}

/** User-facing correction message for the first validation issue. */
export function rejectionMessage(data) {
  const issue = data.validation_issues?.[0];
  let message = '按校验回执修正这批日报的分析。';
  if (issue?.rule === 'UNEXPECTED_SHARD_SUMMARIES')
    message = `这批邮件不用分组。删除多填的 ${issue.actual_count} 条分组摘要，沿用原批次重新提交。日报尚未生成或发送。`;
  if (issue?.rule === 'SHARD_SUMMARY_COUNT_MISMATCH')
    message = `这批日报需要 ${issue.expected_count} 条分组摘要，收到 ${issue.actual_count} 条。请按末页模板调整数量。`;
  if (issue?.rule === 'SHARD_SUMMARY_ORDER_MISMATCH')
    message = `请按末页模板排列分组摘要。期望编号 ${issue.expected_shard_indices.join('、')}，实际收到 ${issue.actual_shard_indices.join('、')}。`;
  if (issue?.reason === 'ORDERED_COVERAGE_REQUIRED' && Number.isInteger(issue.message_offset))
    message = `本批共 ${issue.expected_count} 封邮件，收到 ${issue.actual_count} 条分析。请从第 ${issue.message_offset + 1} 条开始核对邮件编号和顺序。`;
  if (issue?.reason === 'SHARD_SUMMARY_BUDGET_EXCEEDED')
    message = `分组摘要序列化后共 ${issue.actual_chars} 个字符，上限 ${issue.limit}。请缩短摘要后按原编号提交。`;
  if (issue?.reason === 'ANALYSIS_ACTION_PROVENANCE_FAILED')
    message = '行动项只能引用本批的 P0 或 P1 邮件。请核对对应的 mail_index。';
  if (issue?.reason === 'ACTION_EVIDENCE_WRONG_SOURCE')
    message = '请将回执所指字段改为该行动所属邮件的已读引用。';
  if (data.validation_issues?.some(isUnreadEvidence))
    message = '请补读回执所指字段引用的本批证据，或更正引用，再提交同一批分析。';
  return message;
}
