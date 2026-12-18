import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDailyAnalysisPack } from '../src/services/daily-analysis-pack.js';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeSigner } from '../src/knowledge/runtime.js';
import { readDailyEvidence } from '../src/services/daily-evidence-read.js';
test('compact input keeps P2 attachment availability without implying it was read',()=>{
  const briefing={pipeline:'daily',run_id:'run',emails:[{message_id:'a',level:'P2',attachments:[
    {attachment_id:1,availability:'unread',media_type:'text/plain',read_mode:'text',content_hash:null},
    {attachment_id:2,availability:'not_parsed',media_type:'application/pdf',read_mode:'unsupported',content_hash:null}]}]};
  const pack=buildDailyAnalysisPack(briefing);
  assert.equal(pack.emails[0].attachments.length,2);
  assert.equal(pack.emails[0].attachments[0].availability,'unread');
  assert.equal(pack.emails[0].attachments[0].read_mode,'text');
  assert.equal(pack.emails[0].attachments[1].read_mode,'unsupported');
  assert.deepEqual(pack.emails[0].attachments[0].read_ranges,[]);
});
test('local reads bind Unicode ranges to the run and reject another mail',t=>{
  const root=mkdtempSync(join(tmpdir(),'att-evidence-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'text.txt'),'甲😀乙丙');
  const row={id:1,email_id:9,filename:'text.txt',parsed_path:'text.txt',size:12};
  const db={prepare:()=>({get:()=>row})};
  const briefing={pipeline:'daily',run_id:'run',emails:[{message_id:'m',mail_index:9,text:'正文',attachments:[{attachment_id:1}]}]};
  const signer=createRuntimeSigner({keyPath:join(root,'key'),allowKeyCreation:true}),principal={principal_id:'test'};
  const input={attachment_id:1,run_id:'run',offset:1,max_chars:2};
  const result=readDailyEvidence({db,input,principal,runContext:{briefing},signer,root});
  assert.equal(result.text,'😀乙');assert.equal(result.next_offset,3);
  const receipt=signer.verify('daily-read-v1',result.read_receipt);
  assert.equal(receipt.start,1);assert.equal(receipt.end,3);assert.equal(receipt.principal_id,'test');
  assert.throws(()=>readDailyEvidence({db,input:{...input,run_id:'other'},principal,runContext:{briefing},signer,root}));
});
