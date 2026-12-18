import { tokenizeText } from './tokenizer.js';
/** Four deterministic terms stay below the search service's 16-token budget. */
export function boundedKnowledgeQuery(text){
  const tokens=tokenizeText(String(text||'')).map(t=>t.token.replace(/^email:/,''));
  const strong=tokens.filter(t=>Array.from(t).length>1);
  const candidates=strong.length?strong:tokens;
  if(candidates.length<=4)return candidates.join(' ');
  return [0,1,2,3].map(i=>candidates[Math.floor(i*(candidates.length-1)/3)]).join(' ');
}
