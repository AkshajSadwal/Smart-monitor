import {searchQueryTerms} from '../../packages/contracts/related-terms';
import type {Candidate,Watchlist,SearchReport} from '../../packages/contracts/index';
import {feedSchema,feedScope} from './feed';
import {hash,type Store} from './storage';

type Checkpoint={turn:number;yield:number;high?:string;before?:string;floor?:string;resume?:boolean;signature?:string};
type Plan={turn:number;points:Record<string,Checkpoint>};
type Batch={id:string;query:string;list:string};

function batches(lists:Watchlist[]){
  const result:Batch[]=[];
  for(const list of lists){
    let group:string[]=[];
    function flush(){
      if(!group.length)return;
      const query=group.join(' OR ');
      result.push({id:hash(JSON.stringify([list.id,list.revision,query])),query,list:list.id});
      group=[];
    }
    for(const term of searchQueryTerms([list])){
      // Rotate very broad searches separately from role-specific phrases.
      const broad=/^"?(?:remote internship|internships?|remote|jobs?|hiring)"?$/i.test(term);
      if(broad||group.length>=4||[...group,term].join(' OR ').length>385)flush();
      group.push(term);
      if(broad)flush();
    }
    flush();
  }
  // A shared query can satisfy several rules for this account with one search.
  const shared=new Map<string,Batch>();
  for(const batch of result){
    const existing=shared.get(batch.query);
    if(existing)existing.id=hash(existing.id+batch.id);
    else shared.set(batch.query,batch);
  }
  return [...shared.values()];
}

export function planSearch(store:Store,slot:string,lists:Watchlist[]){
  const key='discovery:'+slot;
  const plan=store.value<Plan>(key,{turn:0,points:{}});
  const options=batches(lists);
  const points:Plan['points']={};
  for(const {id} of options)if(plan.points[id])points[id]=plan.points[id];
  const last=new Map<string,number>();
  for(const {id,list} of options)last.set(list,Math.max(last.get(list)??0,points[id]?.turn??0));
  // Bounded yield bonus: no query can starve even when one list dominates.
  const priority=({id,list}:Batch)=>!points[id]?Infinity:
    plan.turn-points[id].turn+Math.min(2,options.length/3)*points[id].yield+(plan.turn-last.get(list)!)*.5;
  const batch=options.sort((a,b)=>priority(b)-priority(a)||last.get(a.list)!-last.get(b.list)!)[0];
  if(!batch)return;
  const prev=points[batch.id];
  const backfill=prev?.resume&&prev.before;
  const floor=backfill?prev.floor:prev?.high;
  const query=batch.query;
  const bounds=(floor?' since_id:'+floor:'')+(backfill?' max_id:'+backfill:'');
  return {query:bounds?'('+query+')'+bounds:query,list:batch.list,total:options.length,covered:Object.keys(points).length,
    advance(items:Candidate[],report:SearchReport){
      const ids=items.map(i=>BigInt(i.id)).sort((a,b)=>a<b?-1:a>b?1:0);
      const signature=ids.length?hash(ids.join(',')):undefined;
      const repeated=!!signature&&prev?.signature===signature;
      if(repeated)report.outcome='Repeated';
      const high=ids.length&&ids.at(-1)!>BigInt(prev?.high??0)?String(ids.at(-1)):prev?.high;
      const next=ids.length?ids[0]-1n:0n;
      const more=(report.outcome==='Partial'||report.outcome==='Repeated'&&!repeated)&&next>BigInt(floor??0)&&(!backfill||next<BigInt(backfill));
      // Alternate catching up and checking the head. Never regress a high-water mark.
      const pending=!!prev?.before&&!backfill;
      const before=pending?prev.before:more?String(next):undefined;
      const gain=(report.newPosts+report.relevantNew*2)/(3*Math.max(1,items.length));
      points[batch.id]={turn:++plan.turn,high,signature,before,floor:pending?prev.floor:more?floor:undefined,
        resume:!!before&&!backfill,yield:(prev?.yield??gain)*.6+.4*gain};
      report.covered=Object.keys(points).length;
      store.set(key,{turn:plan.turn,points});
    }};
}

export function startReport(now:number,total:number):SearchReport{
  return {at:now,outcome:'Failed',total,covered:0,attempts:0,pages:0,requests:0,raw:0,invalid:0,repeated:0,
    known:0,newPosts:0,updated:0,unmatched:0,spam:0,grouped:0,ineligible:0,lowConfidence:0,review:0,recommended:0,
    matches:0,relevantNew:0,newRecommendations:0};
}

export function classifyBatch(store:Store,posts:Candidate[],lists:Watchlist[],report:SearchReport,commit:()=>void){
  const read=(p:Candidate)=>store.get<{id:string;observation:string}>(
    "SELECT id,observation FROM posts WHERE namespace='x' AND canonical_id=? ORDER BY first_seen_at,id LIMIT 1",p.canonicalId);
  const before=posts.map(read);
  commit();
  const active=new Set(lists.map(list=>list.id));
  // Use the same freshness, grouping and prior-session peers as the actual feed.
  const ids=posts.map(p=>read(p)?.id).filter((id):id is string=>!!id);
  const inView=(view:'all'|'low')=>{
    const {checks,values}=feedScope(store,report.at,feedSchema.parse({view,collector:'session'}));
    return new Set(ids.length?store.all<{id:string}>(`SELECT p.id FROM posts p WHERE p.namespace='x'
      AND p.id IN (${ids.map(()=>'?').join(',')}) AND ${checks.join(' AND ')}`,...ids,...values).map(row=>row.id):[]);
  };
  const main=inView('all');
  let low:Set<string>|undefined;
  posts.forEach((p,i)=>{
    const row=read(p);
    if(!row){report.invalid++;return;}
    const known=!!before[i];
    if(known){
      report.known++;
      if(row.observation!==before[i]?.observation)report.updated++;
    }else report.newPosts++;
    const matches=store.matches('x',row.id).filter(m=>active.has(m.listId));
    report.matches+=matches.length;
    const visible=matches.filter(m=>!m.quality?.filtered&&m.eligibility?.state!=='REJECTED');
    const best=visible.find(m=>!m.eligibility||m.eligibility.state==='VERIFIED')??visible.find(m=>!m.eligibility?.lowConfidence)??visible[0];
    if(!matches.length)report.unmatched++;
    else if(!best){
      const reasons=matches.map(m=>[m.quality?.filtered,m.eligibility?.kind,m.eligibility?.reasons[0]].join(' ')).join(' ');
      if(/spam|scam|promotion|bait|recruitment risk/i.test(reasons))report.spam++;
      else if(/duplicate|similar|repeated/i.test(reasons))report.grouped++;
      else report.ineligible++;
    }else if(best.eligibility?.lowConfidence){
      low??=inView('low');
      if(low.has(row.id))report.lowConfidence=(report.lowConfidence??0)+1;
      else report.grouped++;
    }else if(!main.has(row.id))report.grouped++;
    else{
      if(!known)report.relevantNew++;
      if(best.eligibility?.state==='NEEDS VERIFICATION')report.review++;
      else{
        report.recommended++;
        if(!known)report.newRecommendations++;
      }
    }
  });
}

export function recordReport(store:Store,report:SearchReport){
  const operations=store.value<[number,string][]>('twscrape:operations',[]).filter(([at])=>at>=report.at);
  report.requests=operations.length;
  report.operations={};
  for(const [,kind] of operations)report.operations[kind]=(report.operations[kind]??0)+1;
  if(report.outcome==='Failed'){
    const {at,total,covered,list,attempts,pages,requests,operations,raw,repeated}=report;
    report={...startReport(at,total),covered,list,attempts,pages,requests,operations,raw,repeated,invalid:Math.max(0,raw-repeated)};
  }
  const history=store.value<SearchReport[]>('discovery-history',[]).slice(-127);
  history.push(report);
  store.set('discovery-history',history);
  const sum=(field:'requests'|'newPosts'|'newRecommendations')=>history.reduce((n,r)=>n+r[field],0);
  store.changeCoverage('session',{report,pages:report.pages,posts:report.newPosts,
    efficiency:{cycles:history.length,requests:sum('requests'),unique:sum('newPosts'),recommended:sum('newRecommendations')}});
}
