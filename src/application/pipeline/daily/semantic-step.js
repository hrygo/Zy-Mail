/**
 * Semantic step of the daily pipeline: assembling the model decision into the
 * sealed analysis shape and paging the semantic packet under a byte budget.
 *
 * Pure orchestration over injected collaborators: no filesystem, SQLite or
 * legacy imports. The coordinator/legacy facade supplies measure and failure.
 */
import { COORDINATE_LIMITS, SEMANTIC_PACKET_CONTRACT } from "../../../domain/pipeline/daily-limits.js";
import { stepAction } from "../../../domain/pipeline/daily-actions.js";

export function createSemanticStep({ assembleDailyAnalysis, requireOrderedMessages, requireOrderedShardSummaries, invalidAnalysis }) {
  function assembleSemantic({ slot, bundle, semantic }) {
    const { briefing, context, plan } = bundle;
    const { actions, shards = [], ...decision } = semantic;
    const byIndex = new Map(briefing.emails.map(email => [email.mail_index, email]));
    requireOrderedMessages(briefing.emails, decision.messages);
    requireOrderedShardSummaries(plan, shards);
    const shard_results = shards.map(({ summary }, index) => {
      const shard = plan.shards[index];
      return { summary, shard_id: shard.shard_id, input_hash: shard.content_hash,
        message_ids: [...new Set(shard.parts.map(part => part.message_id))] };
    });
    const analysis = assembleDailyAnalysis({ briefing, context, semantic: { ...decision, context_fingerprint: context.fingerprint,
      actions: actions.map(({ mail_index, ...action }, index) => {
        const mail = byIndex.get(mail_index);
        if (!mail) invalidAnalysis(`/analysis/actions/${index}/mail_index`, 'MAIL_NOT_IN_RUN');
        return { priority: mail.level === 'P0' ? 'high' : 'normal', responsibility: null, outcome: null,
          existing_action: null, deadline_sources: [], ...action, message_id: mail.message_id };
      }) } });
    return { analysis: shards.length ? { ...analysis, shard_summaries: shards } : analysis, shard_results };
  }
  return { assembleSemantic };
}

export function wirePacket(packet, records, nextStart, pageStart, maxBytes, packetBytes,
  { includePreprocessed = true, tasks = [], nextTaskStart = null, taskStart = 0 } = {}) {
  const totalTasks = Array.isArray(packet.existing_tasks) ? packet.existing_tasks.length : 0;
  const continues = nextStart !== null || nextTaskStart !== null;
  const nextAction = continues
    ? { action: 'coordinate', args: {
      operation: 'read', run_id: packet.run_id, packet_id: packet.packet_id,
      page_start: nextStart ?? packet.mails.length,
      ...(totalTasks ? { task_page_start: nextTaskStart ?? totalTasks } : {}),
      max_bytes: maxBytes,
    } }
    : stepAction(packet.run_id, packet.packet_id);
  const taskContext = totalTasks || packet.task_context ? {
    ...(packet.task_context ?? {}),
    ...(totalTasks ? { total: totalTasks } : {}),
    next_action: nextTaskStart !== null ? nextAction : null,
  } : null;
  return {
    contract: SEMANTIC_PACKET_CONTRACT,
    packet_id: packet.packet_id,
    ...(packet.correlation_id ? { correlation_id: packet.correlation_id } : {}),
    run_id: packet.run_id,
    report_date: packet.report_date,
    cursor: packet.cursor,
    counts: packet.counts,
    mails: records,
    page: { page_start: pageStart, next_start: nextStart, has_more: continues,
      max_bytes: maxBytes, packet_bytes: packetBytes },
    analysis_plan: packet.analysis_plan,
    ...(pageStart === 0 && taskStart === 0 && includePreprocessed && packet.preprocessed
      ? { preprocessed: packet.preprocessed } : {}),
    template: packet.template,
    ...(tasks.length ? { existing_tasks: tasks } : {}),
    ...(taskContext ? { task_context: taskContext } : {}),
    next_action: nextAction,
  };
}

export function analyzeResponse(wire, extra = null) {
  return { step: 'analyze', state: 'needs_analysis', ...wire, ...(extra ?? {}) };
}

export function createSemanticPacketPager({ fail }) {
  /**
   * Page the merged material by the envelope budget using binary search (O(log N)
   * serializations instead of O(N^2)). The packet id stays identical across pages.
   * Existing tasks page alongside mails under the same continuation. On page 0
   * under a tight budget, gracefully shed optional `preprocessed` before failing
   * OUTPUT_BUDGET_TOO_SMALL. Collected `existing_tasks` are material decisions
   * depend on, so they are never silently discarded.
   */
  function packetResponse(packet, { pageStart = 0, taskPageStart, maxBytes, measure, extra = null }) {
    const tasks = Array.isArray(packet.existing_tasks) ? packet.existing_tasks : [];
    const taskStart = Number.isSafeInteger(taskPageStart) ? taskPageStart : (pageStart === 0 ? 0 : tasks.length);
    if (taskStart < 0 || taskStart > tasks.length)
      fail('INVALID_ARGUMENT', 'task_page_start is outside this packet', { reason_code: 'PACKET_TASK_PAGE_OUT_OF_RANGE' });
    if (!Number.isSafeInteger(pageStart) || pageStart < 0 || pageStart > packet.mails.length
      || (pageStart === packet.mails.length && taskStart >= tasks.length))
      fail('INVALID_ARGUMENT', 'page_start is outside this packet', { reason_code: 'PACKET_PAGE_OUT_OF_RANGE' });
    const packetBytes = measure(analyzeResponse(wirePacket(
      packet, packet.mails, null, 0, maxBytes, 0, { tasks, nextTaskStart: null, taskStart: 0 },
    )));
    const remainingMails = packet.mails.slice(pageStart);
    const remainingTasks = tasks.slice(taskStart);
    const build = (mailCount, taskCount, opts = {}) => {
      const nextStart = mailCount < remainingMails.length ? pageStart + mailCount : null;
      const nextTaskStart = taskCount < remainingTasks.length ? taskStart + taskCount : null;
      return analyzeResponse(wirePacket(
        packet, remainingMails.slice(0, mailCount), nextStart, pageStart, maxBytes, packetBytes,
        { ...opts, tasks: remainingTasks.slice(0, taskCount), nextTaskStart, taskStart },
      ), extra);
    };

    const tryLayout = (opts = {}) => {
      if (!remainingTasks.length) {
        if (!remainingMails.length) return null;
        if (measure(build(remainingMails.length, 0, opts)) <= maxBytes) return build(remainingMails.length, 0, opts);
        let lo = 1;
        let hi = remainingMails.length - 1;
        let best = 0;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (measure(build(mid, 0, opts)) <= maxBytes) { best = mid; lo = mid + 1; }
          else hi = mid - 1;
        }
        return best ? build(best, 0, opts) : null;
      }
      if (measure(build(remainingMails.length, remainingTasks.length, opts)) <= maxBytes)
        return build(remainingMails.length, remainingTasks.length, opts);
      if (measure(build(0, remainingTasks.length, opts)) <= maxBytes) {
        let lo = 1;
        let hi = remainingMails.length - 1;
        let best = 0;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (measure(build(mid, remainingTasks.length, opts)) <= maxBytes) { best = mid; lo = mid + 1; }
          else hi = mid - 1;
        }
        return build(best, remainingTasks.length, opts);
      }
      let lo = 1;
      let hi = remainingTasks.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (measure(build(0, mid, opts)) <= maxBytes) { best = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      return best ? build(0, best, opts) : null;
    };

    const primary = tryLayout();
    if (primary) return primary;
    if (pageStart === 0 && taskStart === 0 && packet.preprocessed) {
      const bare = tryLayout({ includePreprocessed: false });
      if (bare) return bare;
    }
    const retryBytes = Math.min(COORDINATE_LIMITS.maxPacketBytes, Math.max(2048, maxBytes * 2));
    fail('OUTPUT_BUDGET_TOO_SMALL', 'Byte budget cannot hold the next packet item', {
      run_id: packet.run_id, packet_id: packet.packet_id, max_bytes_limit: COORDINATE_LIMITS.maxPacketBytes,
      ...(retryBytes > maxBytes ? { next_action: { action: 'coordinate', args: {
        operation: 'read', run_id: packet.run_id, packet_id: packet.packet_id, page_start: pageStart,
        ...(tasks.length ? { task_page_start: taskStart } : {}), max_bytes: retryBytes,
      } } } : {}),
    });
    return null;
  }
  return { packetResponse };
}
