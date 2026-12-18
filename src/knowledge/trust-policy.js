import { mkdirSync,openSync,closeSync,readFileSync,writeFileSync,unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import { paths } from '../paths.js';
import { replacePath } from '../install/atomic.js';
import { KnowledgeError } from './errors.js';

const validate=new Ajv({strict:false}).compile({type:'array',maxItems:32,items:{type:'object',additionalProperties:false,
  required:['channel_id','source_match','knowledge_types','scope','enabled'],properties:{
    channel_id:{type:'string',pattern:'^[A-Za-z][A-Za-z0-9_-]{1,63}$'},enabled:{type:'boolean'},scope:{const:'personal'},
    source_match:{type:'object',additionalProperties:false,required:['sender'],properties:{sender:{type:'string',pattern:'^[^\\s@<>]+@[^\\s@<>]+$',maxLength:254},subject_prefix:{type:'string',maxLength:256}}},
    knowledge_types:{type:'array',minItems:1,maxItems:2,uniqueItems:true,items:{enum:['formal_rule','decision']}}}}});

export function matchingTrustChannels(ref,policy){
  return (policy?.channels||[]).filter(c=>ref.original&&ref.source_kind==='email'&&c.enabled&&c.scope==='personal'
    &&c.source_match.sender.toLowerCase()===String(ref.sender||'').toLowerCase()
    &&(!c.source_match.subject_prefix||String(ref.subject||'').startsWith(c.source_match.subject_prefix)));
}

export function createKnowledgeTrustPolicyService({accountNamespace='',path=paths.knowledgeTrustPolicy}={}) {
  function read(){
    let value;try{value=JSON.parse(readFileSync(path,'utf8'));}catch(e){if(e.code==='ENOENT')return {version:0,account_namespace:accountNamespace,channels:[]};throw new KnowledgeError('SOURCE_NOT_AVAILABLE');}
    if(value.account_namespace!==accountNamespace||!Number.isSafeInteger(value.version)||!validate(value.channels))throw new KnowledgeError('SOURCE_NOT_AVAILABLE');
    return value;
  }
  function update({expected_version,channels,principal}){
    if(principal?.authority!=='local_session'||principal.kind!=='human'||!principal.authenticated)throw new KnowledgeError('CAPABILITY_DENIED');
    if(!Number.isSafeInteger(expected_version)||!validate(channels)||new Set(channels.map(c=>c.channel_id)).size!==channels.length)throw new KnowledgeError('INVALID_ARGUMENT');
    mkdirSync(dirname(path),{recursive:true,mode:0o700});let fd;
    try{fd=openSync(`${path}.lock`,'wx',0o600);}catch{throw new KnowledgeError('REVISION_CONFLICT');}
    const temporary=`${path}.${randomUUID()}.tmp`;
    try{
      const previous=read();if(previous.version!==expected_version)throw new KnowledgeError('REVISION_CONFLICT');
      const result={version:previous.version+1,account_namespace:accountNamespace,channels};
      writeFileSync(temporary,JSON.stringify(result,null,2)+'\n',{mode:0o600,flag:'wx'});replacePath(temporary,path);return result;
    }finally{closeSync(fd);try{unlinkSync(`${path}.lock`);}catch{}try{unlinkSync(temporary);}catch{}}
  }
  return Object.freeze({read,update});
}
