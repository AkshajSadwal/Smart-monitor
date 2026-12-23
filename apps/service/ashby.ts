import {setTimeout as wait} from 'node:timers/promises';
import {boardId,directory,endpoint,normalizeBoard,scan} from './employers';
import {z} from 'zod';
import {unknownMetrics,type Candidate} from '../../packages/contracts/index';
import type {Collector} from '../../packages/collection-core/collector';
import {canonicalUrl,hash,postSelect,type PostRow,type Store} from './storage';
import {keywordEvidence,scorePost} from './rank';

const boards:Record<string,string>={
  'interview-kickstart':'Interview Kickstart',emergence:'Emergence Software',
  outmarket:'Outmarket AI',realmalliance:'Realm',cohere:'Cohere',supabase:'Supabase',
};
const listing=z.object({
  id:z.union([z.uuid(),z.string().regex(/^\d{1,16}$/)]),title:z.string().trim().min(1).max(500),location:z.string().nullish(),
  workplaceType:z.string().nullish(),secondaryLocations:z.array(z.object({location:z.string()})).default([]),
  descriptionPlain:z.string(),publishedAt:z.iso.datetime({offset:true}).nullish(),applyUrl:z.string(),
  compensation:z.object({compensationTierSummary:z.string().nullish(),scrapeableCompensationSalarySummary:z.string().nullish()}).nullish(),
  shouldDisplayCompensationOnJobPostings:z.boolean().optional()
});
const snapshot=z.object({jobs:z.array(z.union([z.object({isListed:z.literal(false)}),listing.extend({isListed:z.literal(true)})])).max(2500)});

// Keep the original title. Expand only equivalent role labels on employer boards.
function roleAlias(title:string){
  const role=title.replace(/^intern(?:ship)?\s*[-–—:]\s*(.+)$/i,'$1 Intern')
    .replace(/\s*(?:,|[-–—])\s*intern\b/i,' Intern').replace(/\s*\(intern\)/i,' Intern')
    .replace(/\bsoftware development engineer(?:\s*\(backend\))? intern\b/i,'SDE Intern')
    .replace(/\bagentic ai intern\b/i,'AI Agent Intern').replace(/\bfullstack\b/i,'Full Stack');
  return title===role?'':'Role keywords: '+role;
}

function candidate(board:string,job:z.infer<typeof listing>,now:number):Candidate {
  const id=board+'_'+job.id;
  const name=Object.hasOwn(boards,board)?boards[board]:board.replace(/^(gh|lv)_/,'');
  if(job.applyUrl!==canonicalUrl('ashby',id))throw Error('Unexpected listing URL');
  const pay=job.shouldDisplayCompensationOnJobPostings===false?null:
    job.compensation?.compensationTierSummary||job.compensation?.scrapeableCompensationSalarySummary;
  const locations=[job.location,...job.secondaryLocations.map(l=>l.location)].filter(Boolean);
  const text=['Hiring: '+job.title,'Company: '+name,roleAlias(job.title),
    locations.length?'Location: '+locations.join(' / '):'',/^on[- ]?site$/i.test(job.workplaceType??'')?'On-site':job.workplaceType,
    pay?'Compensation: '+pay:'','Apply: '+job.applyUrl,job.descriptionPlain.trim()].filter(Boolean).join('\n');
  if(text.length>25_000)throw Error('Oversize listing');
  return {namespace:'ashby',id,canonicalId:id,text,authorId:board,handle:board,displayName:name,
    language:null,kind:'original',createdAt:job.publishedAt?Date.parse(job.publishedAt):null,observedAt:now,metrics:unknownMetrics,observation:'ashby:'+now};
}

async function readBoard(response:Response) {
  if(!response.body)throw Error('Missing snapshot');
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let json='',bytes=0;
  for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    bytes+=value.length;
    if(bytes>12_000_000){await reader.cancel();throw Error('Oversize snapshot');}
    json+=decoder.decode(value,{stream:true});
  }
  return JSON.parse(json+decoder.decode()) as unknown;
}

function retryAt(response:Response,now:number) {
  const header=response.headers.get('retry-after');
  const parsed=header&&/^\d+$/.test(header)?now+Number(header)*1000:Date.parse(header??'');
  return Math.max(now+900_000,Number.isFinite(parsed)?parsed:now+3600_000);
}

export function ashbyCollector(store:Store,request:typeof fetch=fetch,spacing=1100):Collector {
  return {
    id:'ashby',capabilities:['Ashby','Greenhouse','Lever'],
    get nextAllowedAt(){return store.value('ashby:hold',0);},
    async collect(lists,now,signal,commit){
      if(signal.aborted||!lists.length||now<store.value('ashby:hold',0))return false;
      const stats={checked:0,listed:0,matched:0,added:0,changed:0,withdrawn:0};
      const settings=store.settings;
      const revision=hash(JSON.stringify(lists.map(l=>[l.id,l.revision])));
      let error='';
      let attempts=0;
      for(const entry of directory(store)){
        const board=boardId(entry),before=scan(store,entry),stateKey='board:'+board;
        const key='ashby:revision:'+board;
        const rulesChanged=store.value(key,'')!==revision;
        if(!entry.enabled||(!rulesChanged&&(before.due??0)>now))continue;
        const cadence={Ashby:2700,Greenhouse:5400,Lever:8100}[entry.provider];
        const due=now+1000*cadence;
        if(attempts++&&spacing)await wait(spacing,undefined,{signal});
        if(signal.aborted)return false;
        let posts:Candidate[];
        let etag,modified;
        try{
          const headers:Record<string,string>={};
          if(!rulesChanged&&before.etag)headers['If-None-Match']=before.etag;
          else if(!rulesChanged&&before.modified)headers['If-Modified-Since']=before.modified;
          const response=await request(endpoint(entry),
            {headers,credentials:'omit',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(20_000)])});
          if(signal.aborted)return false;
          if(response.status===304&&Object.keys(headers).length){
            store.set(stateKey,{...before,last:now,due,error:undefined});
            stats.checked++;stats.listed+=before.listed??0;stats.matched+=before.matched??0;continue;
          }
          if(response.status!==200){
            error=board+' · HTTP '+response.status;
            store.set(stateKey,{...before,error,due});
            void response.body?.cancel().catch(()=>{});
            if([401,403,429,503].includes(response.status)||response.headers.has('retry-after')){
              store.set('ashby:hold',[401,403].includes(response.status)?Number.MAX_SAFE_INTEGER:retryAt(response,now));
              break;
            }
            continue;
          }
          const data=await readBoard(response);
          etag=response.headers.get('etag');
          modified=response.headers.get('last-modified');
          const jobs=entry.provider==='Ashby'?snapshot.parse(data).jobs.filter(j=>j.isListed):
            normalizeBoard(entry,data).map(j=>listing.parse(j));
          posts=jobs.map(job=>candidate(board,job,now));
          if(new Set(posts.map(p=>p.id)).size!==posts.length)throw Error('Duplicate IDs');
        }catch{
          if(signal.aborted)return false;
          error=board+' · board unavailable or invalid';
          store.set(stateKey,{...before,error,due});
          continue;
        }
        if(signal.aborted)return false;
        const initial=stats.matched;
        const previous=new Map(store.all<PostRow>(postSelect+" WHERE p.namespace='ashby' AND p.author_id=?",board).map(row=>[row.id,row]));
        const changed:Candidate[]=[];
        stats.checked++;
        stats.listed+=posts.length;
        for(const p of posts){
          const old=previous.get(p.id);
          previous.delete(p.id);
          if(old?.created_at!=null)p.createdAt=Math.min(old.created_at,p.createdAt??Infinity);
          const matches=lists.some(list=>keywordEvidence(p,list).keywords.matched&&scorePost(p,list,settings,{now}).result);
          if(matches)stats.matched++;
          if(!old&&!matches)continue;
          if(old&&!rulesChanged&&p.text===old.text&&p.createdAt===old.created_at&&!old.observation.startsWith('withdrawn:'))continue;
          if(old)stats.changed++;else stats.added++;
          changed.push(p);
        }
        // Only a complete, validated snapshot can withdraw a previously seen vacancy.
        for(const row of previous.values()){
          if(row.observation.startsWith('withdrawn:'))continue;
          changed.push({...store.candidate(row),observedAt:now,observation:'withdrawn:'+now});
          stats.withdrawn++;
        }
        store.db.transaction(()=>{
          for(const p of changed){
            const old=store.row('ashby',p.id);
            if(old&&(old.text!==p.text||old.created_at!==p.createdAt||p.observation.startsWith('withdrawn:'))){
              store.run("DELETE FROM post_display WHERE namespace='ashby' AND post_id=?",p.id);
              store.run("DELETE FROM monitoring_jobs WHERE namespace='ashby' AND post_id=?",p.id);
            }
          }
          commit(changed,false,key,revision);
          store.set(stateKey,{last:now,due,etag,modified,listed:posts.length,matched:stats.matched-initial});
        })();
      }
      if(signal.aborted)return false;
      if(!attempts)return false;
      store.changeCoverage('ashby',{boards:stats,pages:stats.checked,posts:stats.added});
      if(error)store.run("UPDATE data_sources SET status=?,error_code=? WHERE id='ashby'",
        store.value('ashby:hold',0)===Number.MAX_SAFE_INTEGER?'Restricted':stats.checked?'Partial':'Backoff',error);
      return !error;
    }
  };
}
