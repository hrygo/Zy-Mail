import { atomicWriteJson } from '../artifacts/builders.js';
import { createLocalCliPrincipal } from '../knowledge/policy.js';
import { createRuntimeSigner } from '../knowledge/runtime.js';
import { paths } from '../paths.js';
import { assertDailyAnalysisPack, buildDailyAnalysisPack, buildAnalysisScaffold } from './daily-analysis-pack.js';
import { planDailyRunShards } from './daily-analysis-shards.js';
import { prepareLocalDailyContext } from './daily-context-runtime.js';
import { issueDailySourceContext } from './daily-source-context.js';

export async function prepareDailyAgentInputs({ db, briefing, accountNamespace, runtime = paths, localOnly = false }) {
  if (!briefing) return null;
  const hasDailyContext = briefing.pipeline === 'daily' && briefing.emails.length > 0;
  const signer = hasDailyContext ? createRuntimeSigner({ allowKeyCreation: true }) : null;
  const evidence = hasDailyContext ? issueDailySourceContext({
    briefing, accountNamespace, signer,
    loadEmail: apiMid => db.prepare('SELECT * FROM emails WHERE api_mid = ?').get(apiMid),
  }) : null;
  const pack = buildDailyAnalysisPack(briefing, { evidence });
  pack.analysis_plan = planDailyRunShards(pack);
  assertDailyAnalysisPack(pack, briefing);
  const scaffold = buildAnalysisScaffold(briefing);
  if (hasDailyContext) {
    const context = await prepareLocalDailyContext({
      db, briefing, accountNamespace, principal: createLocalCliPrincipal(), signer, runtimePaths: runtime,
      ...(localOnly ? { memoryProvider: { recall: async () => ({ state: 'unavailable', items: [], reason: 'local_only' }) } } : {}),
    });
    atomicWriteJson(runtime.analysisContextPages, context.pages);
    atomicWriteJson(runtime.analysisContext, context);
    pack.context_fingerprint = context.fingerprint;
    if (scaffold.schema_version === 2) scaffold.context_fingerprint = context.fingerprint;
  }
  atomicWriteJson(runtime.analysisInput, pack);
  atomicWriteJson(runtime.analysisScaffold, scaffold);
  return { pack, scaffold };
}
