export const hindsightSpec = () => ({openapi:'3.1.0',info:{title:'Hindsight',version:'fixture'},paths:{
  '/v1/default/banks/{bank_id}/profile':{get:{operationId:'get_bank_profile'}},
  '/v1/default/banks/{bank_id}/memories/recall':{post:{operationId:'recall_memories',requestBody:{content:{'application/json':{schema:{$ref:'#/components/schemas/RecallRequest'}}}}}},
  '/v1/default/banks/{bank_id}/memories':{post:{operationId:'retain_memories',requestBody:{content:{'application/json':{schema:{$ref:'#/components/schemas/RetainRequest'}}}}}},
  '/v1/default/banks/{bank_id}/operations/{operation_id}':{get:{operationId:'get_operation_status'}},
  '/v1/default/banks/{bank_id}/documents/{document_id}':{get:{operationId:'get_document'},delete:{operationId:'delete_document'}},
},components:{schemas:{
  RetainRequest:{properties:{async:{type:'boolean'},operation_id:{type:'string'}}},
  RecallRequest:{properties:{tags:{},tags_match:{},include:{}}},
  RecallResult:{properties:{document_id:{},metadata:{},source_fact_ids:{}}},RecallResponse:{properties:{source_facts:{}}},
}}});
export const hindsightConfig = (overrides={}) => ({mode:'auto',endpoint:'http://127.0.0.1:9899',bank_id:'mail-fixture',scopes:['personal'],...overrides});
export function hindsightFetch({spec=hindsightSpec(),reply=()=>({results:[]})}={}) {
  const calls=[];
  const fetch=async(url,init={})=>{
    const path=new URL(url).pathname;calls.push({path,...init,body:init.body?JSON.parse(init.body):null});
    if(path==='/openapi.json')return Response.json(spec);
    if(path.endsWith('/profile'))return Response.json({bank_id:'mail-fixture',name:'Mail'});
    const result=await reply(path,init,calls);
    return result instanceof Response?result:Response.json(result);
  };
  return {calls,fetch};
}
