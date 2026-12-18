import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDatabase } from '../../src/db/driver.js';
import { createSchemaV2 } from '../../src/db/schema-v2.js';
import { runV2Migrations } from '../../src/upgrade/v2.js';
import { createObjectStore } from '../../src/workspace/object-store.js';
import { createResourceService } from '../../src/knowledge/resources.js';
import { createKnowledgeRuntime } from '../../src/knowledge/runtime.js';
import { createLocalCliPrincipal,createLocalKnowledgePrincipal } from '../../src/knowledge/policy.js';
import { createKnowledgeTrustPolicyService } from '../../src/knowledge/trust-policy.js';
import { prepareDailyAnalysisContext } from '../../src/services/daily-analysis-context.js';
import { issueDailySourceContext } from '../../src/services/daily-source-context.js';
import { buildDailyAnalysisPack,buildAnalysisScaffold } from '../../src/services/daily-analysis-pack.js';
import { submitDailyAnalysis } from '../../src/services/daily-analysis-submission.js';

export async function dailyValueFixture(t){
  const root=mkdtempSync(join(tmpdir(),'mail-value-flow-'));mkdirSync(join(root,'data'));
  const db=createDatabase(join(root,'data','mail.db'));createSchemaV2(db);runV2Migrations(db);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const runtimePaths={home:root,data:join(root,'data'),workspaceCache:join(root,'data','workspace','cache'),attachments:join(root,'data','attachments'),
    agentBrief:join(root,'data','agent-briefing.json'),agentAnalysis:join(root,'data','agent-analysis.json'),analysisInput:join(root,'data','agent-analysis-input.json'),
    analysisScaffold:join(root,'data','agent-analysis-scaffold.json'),analysisContext:join(root,'data','agent-analysis-context.json'),
    analysisContextPages:join(root,'data','agent-analysis-context-pages.json'),analysisEvidence:join(root,'data','agent-analysis-evidence.json'),
    knowledgeTrustPolicy:join(root,'data','knowledge-trust-policy.json'),actionItems:join(root,'data','action-items.json'),
    feishuCard:join(root,'data','feishu-card.json'),artifactManifest:join(root,'data','agent-artifact-manifest.json'),
    obsidianOut:join(root,'data','obsidian-output'),obsidianArchive:join(root,'data','obsidian-archive'),deployState:join(root,'data','deploy-state.json')};
  const now=new Date(),clock=()=>now,principal=createLocalCliPrincipal(),human=createLocalKnowledgePrincipal({session:{authenticated:true}});
  const objects=createObjectStore({root:join(root,'objects'),tmpRoot:join(root,'tmp')});
  const resources=createResourceService({db,objects,root:join(root,'files')});
  const runtime=createKnowledgeRuntime({db,resources,runtimePaths,clock,accountNamespace:'test',allowKeyCreation:true});
  const emails=[{mail_index:1,message_id:'m-rule',api_mid:'api-rule',level:'P1',subject:'发布制度',from:'rules@example.test',text:'项目发布制度持续执行，要求双人审核，直至正式替代。'},
    {mail_index:2,message_id:'m-action',api_mid:'api-action',level:'P0',subject:'材料审核',from:'sender@example.test',text:'请你审核本次材料并确认审核结论，同时协调提交。'},
    {mail_index:3,message_id:'m-risk',api_mid:'api-risk',level:'P2',subject:'阶段提醒',from:'notice@example.test',text:'阶段截止为2026-11-20，请核实适用范围。'}]
    .map(email=>({...email,date:now.toISOString(),attachments:[]}));
  for(const e of emails)db.prepare('INSERT INTO emails (id,message_id,api_mid,subject,from_addr,date,text_body,direction) VALUES (?,?,?,?,?,?,?,?)')
    .run(e.mail_index,e.message_id,e.api_mid,e.subject,e.from,e.date,e.text,'inbound');
  const briefing={schema_version:2,pipeline:'daily',source:'local-db',run_id:'daily-value-fixture',generated_at:now.toISOString(),
    meta:{date:new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(now)},analysis_contract:'agent-analysis-v2',new_count:3,cursor:{start_exclusive:0,end_inclusive:3,committed:true},emails};
  db.prepare("INSERT INTO pipeline_runs(run_id,pipeline,start_index,end_index,input_count,status,created_at,briefing_path) VALUES (?,'daily',0,3,3,'ready',?,?)")
    .run(briefing.run_id,now.toISOString(),runtimePaths.agentBrief);
  db.prepare("INSERT INTO action_items(id,email_id,description,status,version) VALUES(1,2,'已有材料协调','pending',0)").run();
  const policy=createKnowledgeTrustPolicyService({accountNamespace:'test',path:runtimePaths.knowledgeTrustPolicy});
  policy.update({principal:human,expected_version:0,channels:[{channel_id:'rules',enabled:true,scope:'personal',knowledge_types:['formal_rule','decision'],source_match:{sender:'rules@example.test'}}]});
  const context=await prepareDailyAnalysisContext({briefing,principal,signer:runtime.signer,local:{tasks:()=>({items:[{action_id:1,version:0,status:'pending'}],complete:true}),knowledge:()=>({items:[],complete:true})},
    knowledgePolicy:{state:'available',version:1,matches:[{ref_id:'mail:1',channel_id:'rules',knowledge_types:['formal_rule','decision']}]}});
  const source=issueDailySourceContext({briefing,accountNamespace:'test',signer:runtime.signer,loadEmail:mid=>db.prepare('SELECT * FROM emails WHERE api_mid=?').get(mid)});
  const pack=buildDailyAnalysisPack(briefing,{evidence:source}),scaffold=buildAnalysisScaffold(briefing);
  scaffold.context_fingerprint=context.fingerprint;
  const analysis={...scaffold,summary:'需要审核与协调；P2 阶段截止2026-11-20，核实适用范围。',
    messages:scaffold.messages.map((m,i)=>({...m,facts:[emails[i].text],interpretation:i===0?'持续制度可供后续发布使用':i===1?'明确审核责任':'截止适用范围待核实',
      action_state:i===1?'required':'none',knowledge_assessment:{decision:i===0?'candidate':'not_reusable',reason:i===0?'持续生效规则':'一次性事务'}})),
    actions:[{message_id:'m-action',description:'审核本次材料并确认结论',priority:'high',disposition:'create',outcome:'确认审核结论',responsibility:{kind:'perform',evidence_refs:['mail:2']},evidence_refs:['mail:2'],existing_action:null,deadline:null,deadline_sources:[]},
      {message_id:'m-action',description:'协调沿用已有材料任务',priority:'normal',disposition:'relate',outcome:'协调提交',responsibility:{kind:'coordinate',evidence_refs:['mail:2']},evidence_refs:['mail:2'],existing_action:{action_id:1,version:0},deadline:null,deadline_sources:[]},
      {message_id:'m-rule',description:'可选订阅发布提醒',priority:'low',disposition:'suggest',outcome:null,responsibility:null,evidence_refs:[],existing_action:null,deadline:null,deadline_sources:[]}],
    knowledge_proposals:[{proposal_id:'proposal_rule',claim:'项目发布执行双人审核',type:'formal_rule',scope:'personal',evidence_refs:['mail:1'],
      validity:{expected_valid_days:null,valid_until:null,review_after:null,basis_refs:['mail:1'],basis:'制度持续执行直至替代'},reuse_reason:'后续每次发布选择审核流程'}]};
  const write=(path,value)=>writeFileSync(path,JSON.stringify(value,null,2)+'\n');
  write(runtimePaths.agentBrief,briefing);write(runtimePaths.analysisContext,context);write(runtimePaths.analysisContextPages,context.pages);
  write(runtimePaths.analysisInput,pack);write(runtimePaths.analysisScaffold,scaffold);
  const submitted=submitDailyAnalysis({db,analysis,principal,signer:runtime.signer,runContext:{briefing,accountNamespace:'test'},context,pages:context.pages,pack,
    analysisPath:runtimePaths.agentAnalysis,evidencePath:runtimePaths.analysisEvidence,trustPolicyService:policy});
  const binding=submitted.capture_contexts[0];
  const command={request_id:binding.request_id,scope_id:'personal',action:'create',title:'发布双人审核',claim:analysis.knowledge_proposals[0].claim,
    document:{schema_version:1,blocks:[{id:'bk_rule',kind:'paragraph',text:'项目发布执行双人审核',citation_ids:['ct_rule']}]},
    citations:[{id:'ct_rule',excerpt:'要求双人审核',source_ref:source.items[0].source_ref}],kind:'rule',sensitivity:'normal',
    capture_context:{mode:'daily',run_id:briefing.run_id,proposal_id:binding.proposal_id,capture_context_ref:binding.capture_context_ref}};
  return {root,db,runtimePaths,clock,principal,human,runtime,briefing,context,pack,analysis,submitted,command,policy};
}
