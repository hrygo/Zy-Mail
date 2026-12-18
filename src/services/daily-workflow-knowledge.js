import { resolve } from 'node:path';
import { contentDigest } from '../cli/agent-result.js';
import { completeDailyDedup } from '../knowledge/daily-capture.js';
import { createResourceService } from '../knowledge/resources.js';
import { createKnowledgeRuntime } from '../knowledge/runtime.js';
import { createObjectStore } from '../workspace/object-store.js';
import { dailyWorkflowError, saveDailyWorkflowSlot } from './daily-workflow-state.js';

function runtimeFor(bundle, { capture = false } = {}) {
  const { db, runtime: runtimePaths, runContext } = bundle;
  const resources = capture ? createResourceService({ db, root: resolve(runtimePaths.workspace, 'files'),
    objects: createObjectStore({ root: runtimePaths.workspaceObjects, tmpRoot: runtimePaths.workspaceTmp }) }) : undefined;
  return createKnowledgeRuntime({ db, resources, accountNamespace: runContext.accountNamespace, runtimePaths });
}

function candidateFor(slot, analysis, proposalId) {
  if (!slot.knowledge_screening?.some(item => item.proposal_id === proposalId && item.eligible)) return null;
  return analysis.knowledge_proposals.find(proposal => proposal.proposal_id === proposalId);
}

function dedupCandidate(runtime, principal, proposal) {
  try {
    const found = completeDailyDedup({ search: runtime.search, principal, proposal });
    if (!found.complete || found.items.length > 20) return { complete: false, items: [], reason_code: 'KNOWLEDGE_DEDUP_INCOMPLETE' };
    const items = found.items.map(({ entry_id, revision_id, version, title, claim }) => ({
      entry_id, revision_id, version, title, claim,
    }));
    return { complete: true, items };
  } catch {
    return { complete: false, items: [], reason_code: 'KNOWLEDGE_DEDUP_INCOMPLETE' };
  }
}

export function readDailyKnowledgeCandidate({ slot, bundle, analysis, proposalId }) {
  const candidate = candidateFor(slot, analysis, proposalId);
  if (!candidate) throw dailyWorkflowError('SOURCE_NOT_AVAILABLE', 'The knowledge candidate is not eligible in this run',
    { reason_code: 'KNOWLEDGE_CANDIDATE_UNAVAILABLE' });
  const dedup = dedupCandidate(runtimeFor(bundle), bundle.principal, candidate);
  (slot.knowledge_seen ??= {})[proposalId] = dedup.complete ? contentDigest(dedup.items) : null;
  saveDailyWorkflowSlot(slot);
  return { candidate, dedup };
}

function selectedCitations(proposal, evidence) {
  return proposal.evidence_refs.map(refId => {
    const ref = evidence.refs.find(item => item.ref_id === refId);
    const excerpt = ref?.read_ranges.find(range => range.text?.trim())?.text;
    if (!ref?.source_ref || !excerpt) throw new Error('The knowledge source is unavailable');
    return {
      id: `ct_daily_${contentDigest([evidence.run_id, proposal.proposal_id, refId]).slice(0, 20)}`,
      source_ref: ref.source_ref,
      excerpt: Array.from(excerpt.trim()).slice(0, 240).join(''),
    };
  });
}

const knownSkip = reason_code => ({ status: 'skipped', reason_code });

export async function applyDailyKnowledge({ slot, bundle, analysis, evidence, ledger, decisions, mayWrite }) {
  const candidates = [];
  let runtime;
  for (const decision of decisions) {
    const { proposal_id, decision: method } = decision;
    if (method === 'skip') { candidates.push({ proposal_id, status: 'skipped' }); continue; }
    if (!mayWrite()) return { status: 'pending', reason_code: 'DAILY_DELIVERY_AUTHORIZATION_CHANGED', candidates };
    const proposal = candidateFor(slot, analysis, proposal_id);
    const binding = slot.capture_contexts?.find(item => item.proposal_id === proposal_id);
    if (!proposal || !binding) {
      candidates.push({ proposal_id, ...knownSkip('KNOWLEDGE_CANDIDATE_UNAVAILABLE') });
      continue;
    }
    runtime ??= runtimeFor(bundle, { capture: true });
    const receipt = await ledger.execute('knowledge', proposal_id, async () => {
      const dedup = dedupCandidate(runtime, bundle.principal, proposal);
      if (!dedup.complete || contentDigest(dedup.items) !== slot.knowledge_seen?.[proposal_id])
        return knownSkip('KNOWLEDGE_DEDUP_INCOMPLETE');
      const citations = selectedCitations(proposal, evidence);
      const command = {
        request_id: binding.request_id, scope_id: 'personal', action: method,
        capture_context: { mode: 'daily', run_id: slot.run_id, proposal_id, capture_context_ref: binding.capture_context_ref },
      };
      if (method === 'create') {
        Object.assign(command, {
          title: Array.from(proposal.claim).slice(0, 120).join(''), claim: proposal.claim,
          kind: { formal_rule: 'rule', decision: 'decision', observation: 'fact' }[proposal.type], sensitivity: 'normal',
          document: { schema_version: 1, blocks: [{ id: 'bk_daily_claim', kind: 'paragraph',
            text: proposal.claim, citation_ids: citations.map(citation => citation.id) }] },
          citations,
        });
      } else {
        const match = dedup.items.find(item => item.entry_id === decision.entry_id
          && item.revision_id === decision.revision_id && item.version === decision.version);
        if (!match) return knownSkip('KNOWLEDGE_REVISION_CHANGED');
        const previous = runtime.read.read({ principal: bundle.principal, scope_id: 'personal',
          items: [{ entry_id: match.entry_id, view: 'document' }] }).items[0];
        if (!previous || previous.revision_id !== match.revision_id || previous.version !== match.version)
          return knownSkip('KNOWLEDGE_REVISION_CHANGED');
        Object.assign(command, { entry_id: match.entry_id, expected_revision_id: match.revision_id,
          patch: { claim: proposal.claim, citations: [...previous.citations, ...citations] } });
      }
      const { results } = await runtime.writer.execute({ principal: bundle.principal, commands: [command] });
      const result = results[0];
      if (['created', 'revised', 'replayed', 'no_change'].includes(result?.outcome)) return { status: 'confirmed', outcome: result.outcome };
      return knownSkip(result?.error?.code ?? 'KNOWLEDGE_NOT_WRITTEN');
    });
    candidates.push({ proposal_id, ...receipt });
    if (!['confirmed', 'skipped'].includes(receipt.status)) return { ...receipt, candidates };
  }
  return { status: candidates.some(candidate => candidate.status === 'confirmed') ? 'confirmed' : 'skipped', candidates };
}
