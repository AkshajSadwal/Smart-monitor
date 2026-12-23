import {normalize,type SearchIntent} from '../../packages/contracts/index';
import {createHash} from 'node:crypto';

// Transparent multi-label concept vectors. Cache only digests and bits, never excerpts.
const concepts=[
  /\b(recruiting|hiring|vacanc(?:y|ies)|referring|opening|join our team)\b/,
  /\b(apply|resume|portfolio|send your|submit|applications?|deadline)\b/,
  /\b(requirements?|skills|base pay|stipend|salary|remote|location)\b/,
  /\b(announced|statement|confirms?|announces|reports?|official)\b/,
  /\b(policy|investigation|impact|change|today|supply|results?)\b/,
  /\b(tutorial|implementation|walkthrough|how (?:to|we)|deep dive|guide)\b/,
  /\b(source code|code|github|benchmark|latency|examples?|repository|measured)\b/,
  /\b(launch(?:ed)?|ships?|release[ds]?|now live|public beta)\b/,
  /\b(features?|changelog|version|download|pricing|demo|available)\b/,
  /\b(preprint|paper|dataset|study|arxiv|replication)\b/,
  /\b(ablation|experiment|results?|findings|accuracy|evaluation|method)\b/
];
const targets:Partial<Record<SearchIntent,number[]>>={
  'Opportunities and hiring':[0,1,2],'News and announcements':[3,4],
  'Technical insights and educational content':[5,6],'Product releases':[7,8],'Research and discoveries':[9,10]
};
const cache=new Map<string,number>();
export function encodeBatch(texts:string[]){
  return texts.map(text=>{
    const key=createHash('sha256').update(text).digest('hex');
    const hit=cache.get(key);
    if(hit!==undefined)return hit;
    const clean=normalize(text).replace(/https?:\/\/\S+/g,'');
    const vector=concepts.reduce((mask,re,i)=>re.test(clean)?mask|(1<<i):mask,0);
    if(cache.size>=1024)cache.delete(cache.keys().next().value!);
    cache.set(key,vector);
    return vector;
  });
}
export function contextualFit(text:string,intent:SearchIntent){
  const target=targets[intent];
  if(!target)return;
  const [vector]=encodeBatch([text]);
  return target.filter(i=>vector&(1<<i)).length/target.length;
}
