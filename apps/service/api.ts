import Fastify,{type FastifyRequest} from 'fastify';
import staticFiles from '@fastify/static';
import { existsSync,readFileSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash,randomBytes,timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { normalize,accountSlot,browserActionSchema,collectorSchema,feedbackSchema,freshnessCutoff,historyCollectorSchema,isFresh,kindSchema,metricsSchema,namespaceSchema,preferencesSchema,settingsSchema,unknownMetrics,watchlist,X_MIN_POLL_SECONDS,type BrowserAccount,type BrowserAction,type Candidate,type Post,type SourceInfo,type WatchlistPreview } from '../../packages/contracts/index';
import { freshnessFilter,localTime,scorePost } from './rank';
import { hash,postSelect,type PostRow } from './storage';
import type { Monitor } from './monitor';
import type {WebsiteSession} from './website-session';
import type {LocalAccounts} from './local-accounts';
import type {TwscrapeWorker} from './twscrape-worker';
import {selectedPost,importedPosts} from './manual-posts';
import {listingAddress,assessInternship} from './internship';
import {assessQuality} from './quality';

const nonce=()=>randomBytes(32).toString('base64url');
const sessionLife=2*60*60_000;
type Session={csrf:string;view:string;expires:number;erase?:{nonce:string;expires:number}};
export class ApiError extends Error {
  constructor(readonly statusCode:number,readonly code:string,message:string) {super(message);}
}
const missing=()=>new ApiError(404,'NOT_FOUND','That item is unavailable.');
const denied=()=>new ApiError(403,'FORBIDDEN','This local request is forbidden.');
const choice=z.strictObject({id:collectorSchema});
const itemParams=z.strictObject({id:z.string().regex(/^[\w-]{1,100}$/),namespace:namespaceSchema});
const idParam=z.strictObject({id:z.uuid()});
function freshSql(post:string,now:number,defaultCutoff:number|null,alias='w'){
  const cutoff=`CASE json_extract(${alias}.rule_json,'$.freshness.mode') WHEN 'none' THEN NULL
    WHEN 'after' THEN json_extract(${alias}.rule_json,'$.freshness.at')
    WHEN 'duration' THEN max(0,${now}-1000*json_extract(${alias}.rule_json,'$.freshness.seconds')) ELSE ${defaultCutoff??'NULL'} END`;
  return `((${cutoff}) IS NULL OR ${post}.created_at BETWEEN (${cutoff}) AND ${now+60_000})`;
}

export function createApi(monitor:Monitor,options:{
  webRoot?:string;profile:string;controlToken:string;stop:()=>void;
  browserLauncher?:(url:string)=>string;
  browserAccount?:(action:BrowserAction)=>Promise<BrowserAccount>;
  website?:WebsiteSession;
  accounts?:LocalAccounts;
  collectionPermission?:(enabled:boolean)=>void;
  twscrape?:Pick<TwscrapeWorker,'status'|'normalize'>;
  cleanupRetiredCredentials?:()=>Promise<void>;
  erase:()=>Promise<void>;
  eraseForUninstall?:boolean;
}) {
  const {store}=monitor;
  const website=options.accounts??options.website;
  const savedBrowser=store.value<{persistent:boolean}|null>('session:browser',null);
  let browserState:BrowserAccount=savedBrowser?.persistent?{status:'Check required',persistent:true}:{status:'Disconnected',persistent:false};
  // Only the desktop keeps the session-bound identity on disk.
  if(savedBrowser)store.set('session:browser',{persistent:browserState.persistent});
  function setBrowserAccount(next:BrowserAccount){
    if(!store.db.open)return;
    if(next.persistent!==browserState.persistent)store.set('session:browser',{persistent:next.persistent});
    if(JSON.stringify(browserState)===JSON.stringify(next))return;
    browserState=next;
    monitor.signal('source.changed');
  }
  const api=Fastify({logger:false,bodyLimit:65536,forceCloseConnections:true});
  const scripts=new Set<string>(["'self'"]);
  if(options.webRoot&&existsSync(options.webRoot)){
    for(const file of readdirSync(options.webRoot,{recursive:true,encoding:'utf8'})){
      if(!file.endsWith('.html'))continue;
      const html=readFileSync(join(options.webRoot,file),'utf8');
      for(const [,body] of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g))
        if(body)scripts.add(`'sha256-${createHash('sha256').update(body).digest('base64')}'`);
    }
  }
  const policy=`default-src 'self'; script-src ${[...scripts].join(' ')}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
  let origin='';
  const bootstrap=new Map<string,number>();
  const sessions=new Map<string,Session>();
  let importJob:AbortController|undefined;
  let erasing=false;
  api.addHook('preClose',async()=>{importJob?.abort();});
  const attached=new WeakMap<FastifyRequest,Session>();
  const epoch=nonce().slice(0,12);
  const cookieName=`monitor_${epoch}`;
  let sequence=0;
  const buffer:{id:string;type:string}[]=[];
  const subscribers=new Set<(id:string,type:string)=>void>();
  const onChange=(type:string)=>{
    const id=`${epoch}-${++sequence}`;
    buffer.push({id,type});
    if (buffer.length>128) buffer.shift();
    for (const send of subscribers) send(id,type);
  };
  monitor.events.on('change',onChange);
  api.addHook('onClose',async()=>{monitor.events.off('change',onChange);});
  api.addHook('onRequest',async(req,res)=>{
    if (!origin || req.headers.host!==new URL(origin).host) throw denied();
    const originHeader=req.headers.origin;
    if (originHeader && originHeader!==origin) throw denied();
    const path=req.routeOptions.url??'';
    const writes=!['GET','HEAD','OPTIONS'].includes(req.method);
    res.header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff').header('X-Frame-Options','DENY');
    res.header('Content-Security-Policy',policy);
    if (!path.startsWith('/api/')) return;
    res.header('Cache-Control','no-store');
    if (path.startsWith('/api/control/')) {
      const secret=req.headers['x-monitor-control'];
      if (typeof secret!=='string' || secret.length!==options.controlToken.length ||
          !timingSafeEqual(Buffer.from(hash(secret)),Buffer.from(hash(options.controlToken))) || originHeader || req.headers['sec-fetch-site']) throw denied();
      return;
    }
    if (writes && originHeader!==origin) throw denied();
    if (['same-site','cross-site'].includes(String(req.headers['sec-fetch-site']))) throw denied();
    if (path==='/api/v1/health' || (path==='/api/v1/session' && req.method==='POST')) return;
    const cookie=req.headers.cookie?.split(/;\s*/).find(entry=>entry.startsWith(cookieName+'='))?.slice(cookieName.length+1);
    const session=cookie?sessions.get(cookie):undefined;
    if (!session || session.expires<Date.now()) {
      if (cookie) sessions.delete(cookie);
      throw new ApiError(401,'SESSION_REQUIRED','Open Smart Monitor from the local launcher.');
    }
    // Loopback cookies are shared across ports. Bind private reads and writes to the UI origin too.
    const viewOnly=req.method==='GET'&&(path==='/api/v1/events'||path==='/api/v1/embed/x/:id');
    if(req.headers['x-monitor-csrf']!==session.csrf&&!(viewOnly&&(req.query as {view?:string}).view===session.view))throw denied();
    session.expires=Date.now()+sessionLife;
    attached.set(req,session);
  });
  api.setErrorHandler((error,req,res)=>{
    if (error instanceof z.ZodError) {
      const issue=error.issues[0];
      void res.status(400).send({error:{code:issue?.path[0]==='immediate'?'INVALID_THRESHOLD':'INVALID_INPUT',field:issue?.path.join('.'),message:issue?.message??'Invalid request'}});
      return;
    }
    if (error instanceof ApiError) {
      void res.status(error.statusCode).send({error:{code:error.code,message:error.message}});
      return;
    }
    const status=typeof error==='object'&&error!==null&&'statusCode' in error?Number(error.statusCode):500;
    void res.status(status>=400&&status<500?status:500).send({error:{code:'REQUEST_FAILED',message:status===500?'Local service could not complete this request.':'The request could not be accepted.'}});
  });
  api.get('/api/v1/health',()=>({ok:true,protocol:1}));
  api.get('/api/control/status',()=>monitor.status);
  api.post('/api/control/stop',(_req,res)=>{setTimeout(options.stop,20);return res.status(202).send({stopping:true});});
  if(options.eraseForUninstall)api.post('/api/control/erase-for-uninstall',async req=>{
    z.strictObject({confirm:z.literal(true)}).parse(req.body);
    await options.erase();
    return {erased:true};
  });
  api.post('/api/control/pause',req=>monitor.pause(z.strictObject({paused:z.boolean()}).parse(req.body).paused));
  api.post('/api/control/bootstrap',req=>{
    const {post,source,external}=z.strictObject({post:z.string().regex(/^[\w-]{1,100}$/).optional(),source:namespaceSchema.optional(),external:z.literal(true).optional()}).parse(req.body??{});
    const fragment=nonce(),now=Date.now();
    for (const [key,expires] of bootstrap) if (expires<now) bootstrap.delete(key);
    for (const [key,session] of sessions) if (session.expires<now) sessions.delete(key);
    bootstrap.set(fragment,now+60_000);
    const path=post?`/feed/?post=${encodeURIComponent(post)}&source=${source??'mock'}`:'/';
    const url=`${origin}${path}#open=${fragment}`;
    if(external){
      if(!options.browserLauncher)throw missing();
      return {url:options.browserLauncher(url)};
    }
    return {url};
  });
  api.post('/api/control/cleanup-retired-credentials',async req=>{
    z.strictObject({confirm:z.literal(true)}).parse(req.body);
    if(!options.cleanupRetiredCredentials)throw missing();
    await options.cleanupRetiredCredentials();
    return {removed:true};
  });
  api.post('/api/control/purge-x',req=>{
    const {id}=z.strictObject({id:z.string().regex(/^\d{1,25}$/)}).parse(req.body);
    store.db.transaction(()=>store.removeX(id))();
    monitor.signal('posts.changed','notifications.changed','overview.changed');
    return {removed:true};
  });
  api.post('/api/v1/session',(req,res)=>{
    const {nonce:key}=z.strictObject({nonce:z.string().length(43)}).parse(req.body);
    const expires=bootstrap.get(key);
    bootstrap.delete(key);
    if (!expires || expires<Date.now()) throw denied();
    const previous=req.headers.cookie?.split(/;\s*/).find(entry=>entry.startsWith(cookieName+'='))?.slice(cookieName.length+1);
    const existing=previous?sessions.get(previous):undefined;
    const reuse=existing&&existing.expires>Date.now();
    const id=reuse?previous!:nonce(),csrf=reuse?existing.csrf:nonce(),view=reuse?existing.view:nonce();
    if(reuse)existing.expires=Date.now()+sessionLife;
    else sessions.set(id,{csrf,view,expires:Date.now()+sessionLife});
    res.header('Set-Cookie',`${cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/api/; Max-Age=7200`);
    return {csrf,view};
  });
  api.get('/api/v1/session',req=>({view:attached.get(req)!.view}));
  api.get('/api/v1/monitor',()=>monitor.status);
  api.put('/api/v1/monitor',req=>monitor.pause(z.strictObject({paused:z.boolean()}).parse(req.body).paused));
  api.get('/api/v1/overview',()=>{
    const {source}=monitor.status;
    const now=monitor.clock(),settings=store.settings;
    monitor.expireReviews(now);
    const day=localTime(now,settings.quiet.zone).day;
    const rows=store.all<{first_seen_at:number;priority:number}>(`SELECT p.first_seen_at,max(w.enabled=1 AND s.score>=json_extract(w.rule_json,'$.immediate') AND coalesce(json_extract(s.explanation,'$.eligibility.state'),'VERIFIED')='VERIFIED') priority
      FROM posts p JOIN scores s ON s.namespace=p.namespace AND s.post_id=p.id JOIN watchlists w ON w.id=s.list_id
      WHERE EXISTS(SELECT 1 FROM post_sources o WHERE o.namespace=p.namespace AND o.post_id=p.id AND o.collector=?) AND p.first_seen_at>=?
      AND w.enabled=1 AND json_extract(s.explanation,'$.quality.filtered') IS NULL AND ${freshSql('p',now,freshnessCutoff(settings.freshness,now))}
      GROUP BY p.namespace,p.id`,source,now-26*3600_000)
      .filter(row=>localTime(row.first_seen_at,settings.quiet.zone).day===day);
    const lists=store.lists.filter(l=>l.enabled);
    const counts=lists.some(l=>l.jobs||l.remoteInternship)?store.all<{state:string;n:number}>(`SELECT json_extract(s.explanation,'$.eligibility.state') state,count(DISTINCT coalesce(json_extract(s.explanation,'$.quality.group'),p.id)) n
      FROM scores s JOIN posts p ON p.namespace=s.namespace AND p.id=s.post_id JOIN watchlists w ON w.id=s.list_id AND w.enabled=1
      JOIN post_sources o ON o.namespace=p.namespace AND o.post_id=p.id WHERE o.collector=? AND json_extract(s.explanation,'$.quality.filtered') IS NULL
      AND ${freshSql('p',now,freshnessCutoff(settings.freshness,now))} GROUP BY state`,source):[];
    return {verified:counts.find(c=>c.state==='VERIFIED')?.n??0,review:counts.find(c=>c.state==='NEEDS VERIFICATION')?.n??0,
      saved:store.count('SELECT count(*) n FROM feedback WHERE favorite=1'),today:rows.length,priority:rows.filter(row=>row.priority).length,lists:lists.length,
      unread:store.count('SELECT count(*) n FROM notifications WHERE collector=? AND read_at IS NULL',source),status:monitor.status};
  });
  const listChanged=()=>{
    store.set('next:'+store.active.id,monitor.clock());
    monitor.invalidate();
    monitor.signal('watchlists.changed','overview.changed');
  };
  const currentList=(req:FastifyRequest)=>{
    const {id}=idParam.parse(req.params);
    const previous=store.lists.find(l=>l.id===id);
    if (!previous) throw missing();
    return previous;
  };
  const revision=(req:FastifyRequest,value:number)=>{
    if (req.headers['if-match']!==String(value) && req.headers['if-match']!==`"${value}"`) throw new ApiError(409,'REVISION_CONFLICT',`Current revision is ${value}. Reload and try again.`);
  };
  api.get('/api/v1/watchlists',()=>store.lists);
  api.get('/api/v1/watchlists/:id',currentList);
  api.post('/api/v1/watchlists',(req,res)=>{
    if (store.lists.length>=100) throw new ApiError(409,'LIST_LIMIT','The profile already has 100 watchlists.');
    const rule=watchlist.parse(req.body);
    if(rule.accountSlot&&!store.localAccounts.some(row=>row.id===rule.accountSlot))throw new ApiError(400,'ACCOUNT_NOT_FOUND','Choose a saved X account.');
    const saved=store.saveList(rule,monitor.clock());
    listChanged();
    return res.status(201).send(saved);
  });
  api.patch('/api/v1/watchlists/:id',req=>{
    const previous=currentList(req);
    revision(req,previous.revision);
    const rule=Object.fromEntries(Object.entries(previous).filter(([key])=>!['id','revision','createdAt','updatedAt','matches'].includes(key)));
    const patch=z.record(z.string(),z.unknown()).parse(req.body);
    const choosingAccount='accountSlot' in patch;
    for(const key of ['accountSlot','jobs','remoteInternship','freshness','quality','intent','customIntentTerms','dailyAlertCap','authorCooldownSeconds'])if(patch[key]===null){delete patch[key];delete rule[key];}
    const nextRule=watchlist.parse({...rule,...patch});
    if(nextRule.accountSlot&&!store.localAccounts.some(row=>row.id===nextRule.accountSlot))
      throw new ApiError(400,'ACCOUNT_NOT_FOUND','Choose a saved X account.');
    const saved=store.db.transaction(()=>{
      const updated=store.saveList(nextRule,monitor.clock(),previous);
      if(choosingAccount&&(nextRule.accountSlot||store.localAccounts.some(row=>row.id==='default')))
        store.run('DELETE FROM settings WHERE key=?','account-unassigned:'+updated.id);
      monitor.rerankStored(updated.id);
      return updated;
    })();
    listChanged();
    monitor.signal('posts.changed');
    return saved;
  });
  api.delete('/api/v1/watchlists/:id',(req,res)=>{
    const previous=currentList(req);
    revision(req,previous.revision);
    store.run('DELETE FROM watchlists WHERE id=?',previous.id);
    listChanged();
    return res.status(204).send();
  });
  api.post('/api/v1/watchlists/preview',(req):WatchlistPreview=>{
    const {rule,sample}=z.strictObject({rule:watchlist,sample:z.strictObject({text:z.string().trim().min(1).max(5000),
      language:z.string().max(50).nullable().default('en'),handle:z.string().max(30).nullable().default(null),
      ageMinutes:z.number().finite().nonnegative().max(5256000).optional(),metrics:metricsSchema.partial().default({})})}).parse(req.body);
    const now=monitor.clock(),settings=store.settings;
    const metrics={...unknownMetrics,...sample.metrics};
    const post:Candidate={id:'preview',canonicalId:'preview',namespace:'x',text:sample.text,language:sample.language,handle:sample.handle,
      authorId:null,displayName:null,createdAt:sample.ageMinutes===undefined?null:now-sample.ageMinutes*60_000,
      kind:'original',metrics,observedAt:now,observation:'preview'};
    const freshness=post.createdAt===null?undefined:freshnessFilter(post,rule,settings,now);
    const policy=rule.quality??settings.quality;
    const {result,reason,keywords,intent,requiredFilter}=scorePost(post,rule,settings,{
      quality:freshness?undefined:intent=>assessQuality(undefined,post,policy,now,{},intent),
    });
    const content=result?.quality??assessQuality(undefined,post,policy,now,{},intent)?.quality;
    const filters=[...new Set([reason,freshness,requiredFilter,result?.eligibility?.state==='NEEDS VERIFICATION'?'Official listing verification required':undefined,intent.status==='match'?undefined:intent.reason,freshness?undefined:content?.filtered]
      .filter(value=>value!=null))];
    const classification=result?.classification;
    if(settings.alerts==='off'||settings.alerts==='summary'||settings.alerts==='important'&&classification==='standard')filters.push('Individual alerts disabled by delivery preference');
    if(!filters.length&&classification==='silent')filters.push('Below the standard notification threshold');
    return {result,reason,keywords,intent,contentQuality:content?.score??null,filters,metrics,warnings:content?.warnings??[],
      notification:!filters.length&&(classification==='standard'||classification==='immediate')?classification:'ineligible',
      unavailable:[...(post.createdAt===null?['Publication age and date filtering']:[]),
        ...(Object.values(metrics).some(value=>value===null)?['Unentered engagement counts']:[]),
        'Measured engagement growth and author-relative popularity','Author history, duplicate history, and account relationships',
        'Delivery limits, cooldowns, and quiet hours'],
    };
  });
  api.get('/api/v1/posts',req=>{
    monitor.expireReviews(monitor.clock());
    const query=z.strictObject({q:z.string().max(200).default(''),source:namespaceSchema.optional(),collector:historyCollectorSchema.optional(),listId:z.uuid().optional(),
      priority:z.enum(['silent','standard','immediate','delayed']).optional(),kind:kindSchema.optional(),sort:z.enum(['recent','score']).default('recent'),
      view:z.enum(['all','verified','review','saved','recent']).default('all'),
      visibility:z.enum(['visible','filtered']).default('visible'),limit:z.coerce.number().int().min(1).max(100).default(30),cursor:z.string().max(500).optional()}).parse(req.query);
    const collector=query.collector??(query.source||query.view==='saved'?undefined:store.active.id);
    const key=hash(JSON.stringify({...query,collector,cursor:undefined,limit:undefined})).slice(0,24);
    const checks:string[]=[],values:unknown[]=[];
    if(query.source){checks.push('p.namespace=?');values.push(query.source);}
    if(collector){checks.push('EXISTS(SELECT 1 FROM post_sources o WHERE o.namespace=p.namespace AND o.post_id=p.id AND o.collector=?)');values.push(collector);}
    if (query.q.trim()) {
      checks.push("(instr(p.id,?)>0 OR (p.namespace='mock' AND (instr(lower(p.text),lower(?))>0 OR instr(lower(a.handle),lower(?))>0)) OR EXISTS(SELECT 1 FROM post_display d WHERE d.namespace=p.namespace AND d.post_id=p.id AND instr(lower(json_extract(d.metadata,'$.shared')),lower(?))>0))");
      const term=query.q.trim(); values.push(term,term,term,term);
    }
    if (query.kind) {checks.push('p.kind=?');values.push(query.kind);}
    if(query.view==='recent'){checks.push('p.created_at BETWEEN ? AND ?');values.push(monitor.clock()-86400000,monitor.clock()+60000);}
    const matchChecks=['s.namespace=p.namespace','s.post_id=p.id'];
    if (query.listId) {matchChecks.push('s.list_id=?');values.push(query.listId);}
    if (query.priority) {matchChecks.push("json_extract(s.explanation,'$.classification')=?");values.push(query.priority);}
    if(query.view==='verified'||query.view==='review')matchChecks.push("json_extract(s.explanation,'$.eligibility.state')='"+(query.view==='verified'?'VERIFIED':'NEEDS VERIFICATION')+"'");
    const matches=`EXISTS(SELECT 1 FROM scores s WHERE ${matchChecks.join(' AND ')})`;
    const now=monitor.clock(),settings=store.settings,lists=store.lists.filter(list=>list.enabled);
    // This expression reads the effective policy at request time, so ageing never depends on a new collection.
    const defaultCutoff=freshnessCutoff(settings.freshness,now);
    const eligible=`EXISTS(SELECT 1 FROM scores s JOIN watchlists w ON w.id=s.list_id AND w.enabled=1 WHERE ${matchChecks.join(' AND ')}
      AND ${freshSql('p',now,defaultCutoff)} AND json_extract(s.explanation,'$.quality.filtered') IS NULL)`;
    const duplicateParameters=[...(query.listId?[query.listId]:[]),...(collector?[collector]:[])];
    const duplicate=`EXISTS(SELECT 1 FROM post_quality q JOIN post_quality other ON other.namespace=q.namespace AND other.group_key=q.group_key
      JOIN posts peer ON peer.namespace=other.namespace AND peer.id=other.post_id
      JOIN scores ranked ON ranked.namespace=peer.namespace AND ranked.post_id=peer.id
      JOIN scores own ON own.namespace=q.namespace AND own.post_id=q.post_id
      JOIN watchlists w ON w.id=own.list_id AND w.enabled=1
      JOIN watchlists related ON related.id=ranked.list_id AND related.enabled=1
      WHERE q.namespace=p.namespace AND q.post_id=p.id AND peer.id<>p.id
      ${query.listId?'AND own.list_id=? AND ranked.list_id=own.list_id':''}
      AND (ranked.list_id=own.list_id OR (json_extract(ranked.explanation,'$.eligibility') IS NOT NULL AND json_extract(own.explanation,'$.eligibility') IS NOT NULL))
      ${collector?'AND EXISTS(SELECT 1 FROM post_sources h WHERE h.namespace=peer.namespace AND h.post_id=peer.id AND h.collector=?)':''}
      AND json_extract(ranked.explanation,'$.quality.filtered') IS NULL AND json_extract(own.explanation,'$.quality.filtered') IS NULL
      AND json_extract(own.explanation,'$.quality.group') IS NOT NULL
      AND ${freshSql('peer',now,defaultCutoff,'related')} AND ${freshSql('p',now,defaultCutoff)} AND json_extract(own.explanation,'$.quality.restored') IS NOT 1
      AND (coalesce(json_extract(ranked.explanation,'$.eligibility.state')='VERIFIED',0),ranked.score,-peer.first_seen_at,peer.id)>
          (coalesce(json_extract(own.explanation,'$.eligibility.state')='VERIFIED',0),own.score,-p.first_seen_at,p.id)
      AND own.score=(SELECT max(os.score) FROM scores os WHERE os.namespace=p.namespace AND os.post_id=p.id
        AND json_extract(os.explanation,'$.quality.filtered') IS NULL AND (${query.listId?1:0}=0 OR os.list_id=own.list_id)))`;
    const supplemental=collector==='manual'?'1':collector==='hosted'?
      "p.namespace='x' AND p.text IS NULL":null;
    if(query.view==='saved'){
      checks.push('EXISTS(SELECT 1 FROM feedback f WHERE f.namespace=p.namespace AND f.post_id=p.id AND f.favorite=1)');
      if(query.listId||query.priority)checks.push(matches);
    }else if(query.visibility==='filtered'){
      checks.push(matches,`(NOT (${eligible}) OR ${duplicate})`);
      if(query.listId)values.push(query.listId);
      if(query.priority)values.push(query.priority);
      values.push(...duplicateParameters);
    }else if(supplemental&&query.view==='all'&&!query.listId&&!query.priority){
      checks.push(`(${eligible} OR ((${supplemental}) AND NOT (${matches}) AND (p.created_at IS NULL OR ${defaultCutoff===null?'1':`p.created_at BETWEEN ${defaultCutoff} AND ${now+60_000}`})) OR
        (${collector==='manual'?1:0} AND p.created_at IS NULL AND NOT EXISTS(SELECT 1 FROM scores m WHERE m.namespace=p.namespace AND m.post_id=p.id AND json_extract(m.explanation,'$.quality.filtered') NOT IN ('Published time unavailable'))))`);
    }else checks.push(eligible);
    if(query.visibility==='visible'&&query.view!=='saved'&&collector!=='manual'){
      checks.push(`NOT (${duplicate})`);
      values.push(...duplicateParameters);
    }
    const sort=query.sort==='score'?'coalesce((SELECT max(score) FROM scores ss WHERE ss.namespace=p.namespace AND ss.post_id=p.id),-1)':'coalesce(p.created_at,p.first_seen_at)';
    if (query.cursor) {
      let cursor: {key:string;value:number;id:string};
      try { cursor=z.strictObject({key:z.literal(key),value:z.number().int(),id:z.string().max(100)}).parse(JSON.parse(Buffer.from(query.cursor,'base64url').toString())); }
      catch {throw new ApiError(400,'INVALID_CURSOR','This cursor does not match the feed filters.');}
      checks.push(`(${sort},p.id)<(?,?)`);values.push(cursor.value,cursor.id);
    }
    const rows=store.all<PostRow & {sort_value:number}>(`${postSelect.replace('SELECT p.*,','SELECT p.*,'+sort+' AS sort_value,')} WHERE ${checks.join(' AND ')} ORDER BY sort_value DESC,p.id DESC LIMIT ?`,...values,query.limit+1);
    const page=rows.slice(0,query.limit),last=page.at(-1);
    return {items:page.map(row=>{
      const post=store.post(row,false,now);
      const scoped=post.matches.filter(match=>(!query.listId||query.listId===match.listId)&&
        (!query.priority||query.priority===match.classification));
      const active=scoped.filter(match=>lists.some(list=>list.id===match.listId));
      const fresh=active.filter(match=>isFresh(row.created_at,lists.find(list=>list.id===match.listId)?.freshness??settings.freshness,now));
      if(query.visibility==='filtered'){
        post.matches=fresh.length?fresh:scoped;
        if(!active.length)post.filteredReason='Matching watchlist is paused';
        else if(!fresh.length)post.filteredReason=row.created_at===null?'Published time unavailable':
          row.created_at>now+60_000?'Publication time is in the future':'Older than your selected date limit';
        else post.filteredReason=fresh.some(match=>!match.quality?.filtered)?'Similar opportunity grouped in the feed':fresh[0].quality?.filtered;
      }else if(query.view==='saved'){
        if(!fresh.length)post.filteredReason='Saved outside current watchlist or date limits';
        else if(fresh.every(m=>m.quality?.filtered))post.filteredReason=fresh[0].quality?.filtered;
      }else if(collector!=='manual'||query.view!=='all')post.matches=fresh.filter(match=>!match.quality?.filtered&&
        (query.view!=='verified'||match.eligibility?.state==='VERIFIED')&&(query.view!=='review'||match.eligibility?.state==='NEEDS VERIFICATION'));
      return post;
    }),cursor:rows.length>query.limit&&last?Buffer.from(JSON.stringify({key,value:last.sort_value,id:last.id})).toString('base64url'):null};
  });
  function saveManualPosts(posts:(Candidate&{media?:Post['media']|null})[],kind:'user-shared'|'manual-import',now:number){
    const lists=store.lists.filter(list=>list.enabled);
    const ids=store.db.transaction(()=>posts.flatMap(post=>{
      const id=monitor.ingest(post,lists,now,false,true);
      if(!id)return [];
      const display={shared:post.text,manual:kind,
        ...(post.displayName?{displayName:post.displayName}:{}),...(post.media?{media:post.media}:{})};
      store.run("INSERT INTO post_display VALUES ('x',?,?) ON CONFLICT(namespace,post_id) DO UPDATE SET metadata=json_patch(post_display.metadata,excluded.metadata)",id,JSON.stringify(display));
      return [id];
    }))();
    if(ids.length)monitor.signal('posts.changed','overview.changed','source.changed');
    return ids;
  }
  api.post('/api/v1/posts/share',(req,res)=>{
    const now=monitor.clock();
    const [id]=saveManualPosts([selectedPost(req.body,now)],'user-shared',now);
    if(!id)throw missing();
    return res.status(201).send(store.post(store.row('x',id)!,false,now));
  });
  async function normalizeExport(input:unknown,now:number,requestSignal:AbortSignal){
    const {twscrape:text}=z.strictObject({twscrape:z.string().min(1).max(60*1024),consent:z.literal(true)}).parse(input);
    if(Buffer.byteLength(text)>60*1024)throw new ApiError(413,'IMPORT_TOO_LARGE','Choose an export up to 60 KB.');
    if(!options.twscrape)throw new ApiError(503,'PYTHON_UNAVAILABLE','Set up the local Python worker first.');
    if(importJob)throw new ApiError(409,'IMPORT_IN_PROGRESS','Wait for the current twscrape import to finish.');
    importJob=new AbortController();
    const signal=AbortSignal.any([requestSignal,importJob.signal]);
    try {
      const batch=await options.twscrape.normalize(text,now,signal);
      signal.throwIfAborted();
      return batch.map(post=>({
        ...post,collector:'manual' as const,observation:'manual:twscrape:'+hash(JSON.stringify({...post,observedAt:null})),
      }));
    } catch(error) {
      if(signal.aborted)throw new ApiError(409,'IMPORT_CANCELLED','The import was cancelled.');
      if(error instanceof z.ZodError||(error instanceof Error&&error.message==='Invalid request'))
        throw new ApiError(400,'INVALID_TWSCRAPE_EXPORT','Choose a twscrape JSONL export with up to 50 valid post records.');
      throw new ApiError(503,'PYTHON_UNAVAILABLE','The local Python worker is unavailable. Check your Python setup.');
    } finally {importJob=undefined;}
  }
  api.post('/api/v1/posts/import',{bodyLimit:128*1024},async(req,res)=>{
    if(erasing)throw new ApiError(409,'PROFILE_ERASING','The local profile is being erased.');
    const now=monitor.clock(),input=req.body;
    const posts=typeof input==='object'&&input&&'twscrape' in input
      ? await normalizeExport(input,now,req.signal)
      : importedPosts(input,now);
    if(new Set(posts.map(post=>post.id)).size!==posts.length)
      throw new ApiError(400,'DUPLICATE_IMPORT','Include each post at most once per import. Import a later observation in a separate file.');
    const ids=saveManualPosts(posts,'manual-import',now);
    return res.status(201).send({saved:ids.length,skipped:posts.length-ids.length});
  });
  api.get('/api/v1/embed/x/:id',(req,res)=>{
    const {id}=z.object({id:z.string().regex(/^\d{1,25}$/)}).parse(req.params);
    if(!store.settings.officialEmbeds||req.headers['sec-fetch-dest']!=='iframe'||!store.row('x',id))throw missing();
    res.header('X-Frame-Options','SAMEORIGIN').header('Content-Security-Policy',[
      "default-src 'none'","sandbox allow-scripts","frame-ancestors 'self'","base-uri 'none'",
      "script-src https://platform.twitter.com","frame-src https://platform.twitter.com https://syndication.twitter.com",
      "connect-src https://platform.twitter.com https://syndication.twitter.com",
      "style-src 'unsafe-inline'","img-src https://pbs.twimg.com https://platform.twitter.com",
    ].join('; '));
    return res.type('text/html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Official X post</title>
      <blockquote class="twitter-tweet" data-dnt="true"><a href="https://x.com/i/web/status/${id}">View post on X</a></blockquote>
      <script async src="https://platform.twitter.com/widgets.js" charset="utf-8"></script></html>`);
  });
  api.get('/api/v1/posts/:namespace/:id',req=>{
    monitor.expireReviews(monitor.clock());
    const {namespace,id}=itemParams.parse(req.params);
    const row=store.row(namespace,id);
    if (!row) throw missing();
    return store.post(row,true,monitor.clock());
  });
  api.put('/api/v1/posts/:namespace/:id/feedback',req=>{
    const {namespace,id}=itemParams.parse(req.params);
    const input=feedbackSchema.parse(req.body);
    const saved=store.row(namespace,id);
    if(!saved)throw missing();
    store.run('INSERT INTO feedback VALUES (?,?,?,?,?) ON CONFLICT(namespace,post_id) DO UPDATE SET rating=excluded.rating,favorite=excluded.favorite,updated_at=excluded.updated_at',namespace,id,input.rating,+input.favorite,monitor.clock());
    if(input.rating&&input.rating!=='useful')store.run('DELETE FROM quality_overrides WHERE namespace=? AND post_id=?',namespace,id);
    monitor.rerank(namespace,id,saved.author_id);
    monitor.signal('posts.changed','overview.changed');
    return input;
  });
  api.post('/api/v1/listing-preview',req=>{
    const {text,listId}=z.strictObject({text:z.string().trim().min(1).max(12000),listId:z.uuid()}).parse(req.body);
    const list=store.lists.find(l=>l.id===listId);
    if(!list?.jobs)throw missing();
    const now=monitor.clock();
    const post:Candidate={namespace:'mock',id:'listing',canonicalId:'listing',text,authorId:null,handle:null,displayName:null,
      language:null,kind:'original',metrics:unknownMetrics,createdAt:null,observedAt:now,observation:'preview'};
    return assessInternship(post,{status:'match',intent:'Opportunities and hiring',reason:'',details:0},now,undefined,list.jobs);
  });
  api.put('/api/v1/posts/:namespace/:id/listing-review',req=>{
    const {namespace,id}=itemParams.parse(req.params),row=store.row(namespace,id);
    if(namespace!=='x'||!row?.text||!store.matches(namespace,id).some(match=>match.eligibility))throw missing();
    const input=z.union([z.strictObject({clear:z.literal(true)}),z.strictObject({
      text:z.string().max(25_000),source:z.url({protocol:/^https$/}).max(1500),confirmed:z.literal(true),
      decision:z.enum(['verified','office','country','closed','pay','experience','education']),
      listId:z.uuid().optional(),revision:z.number().int().positive().optional(),
      employer:z.string().trim().max(100).optional(),role:z.string().trim().max(100).optional(),
      fixedBase:z.number().positive().max(100_000_000).optional(),monthly:z.number().positive().max(100_000_000).optional(),deadline:z.number().int().positive().max(8640000000000000).optional()
    })]).parse(req.body);
    if('clear' in input)monitor.reviewListing(id,null);
    else{
      const now=monitor.clock(),source=listingAddress(input.source);
      if(input.text!==row.text)throw new ApiError(409,'CHANGED','Reload the post before verifying this vacancy.');
      if(!source)throw new ApiError(400,'LISTING','Use the employer’s official HTTPS listing.');
      const lists=store.lists.filter(l=>l.jobs&&l.enabled&&(!input.listId||l.id===input.listId));
      const list=lists.length===1?lists[0]:undefined;
      const match=store.matches(namespace,id).find(m=>m.listId===list?.id);
      if(!list?.jobs||!match?.eligibility||list.revision!==match.revision||input.revision!==undefined&&input.revision!==list.revision)
        throw new ApiError(409,'CHANGED','Reload and choose the current watchlist.');
      if(input.decision==='verified'&&(row.verified_at!==null&&row.verified_at<now-86_400_000||((list.jobs.period&&list.jobs.period!=='month'?input.fixedBase:input.monthly)??0)<Math.max(list.jobs.minimum,list.jobs.paidOnly?1:0)||input.deadline!==undefined&&input.deadline<=now||
        !row.created_at||row.created_at>now+60_000||!isFresh(row.created_at,list.freshness??store.settings.freshness,now)||
        match.eligibility.state==='REJECTED'||match.quality?.filtered||match.eligibility.multiple&&!input.role||
        match.eligibility.validUntil!==undefined&&match.eligibility.state!=='VERIFIED'&&match.eligibility.validUntil<=now))
        throw new ApiError(400,'INELIGIBLE','Check the role, publication age, deadline, eligibility and fixed pay for the selected period.');
      monitor.reviewListing(id,{decision:input.decision,checkedAt:now,hash:hash(normalize(row.text)),source,
        listId:list.id,revision:list.revision,role:input.role,employer:input.employer,monthly:input.monthly,fixedBase:input.fixedBase,deadline:input.deadline});
    }
    return {saved:true};
  });
  api.put('/api/v1/posts/:namespace/:id/restore',req=>{
    const {namespace,id}=itemParams.parse(req.params),restored=z.strictObject({restored:z.boolean()}).parse(req.body).restored;
    if(!store.row(namespace,id))throw missing();
    if(restored)store.run('INSERT OR IGNORE INTO quality_overrides VALUES (?,?)',namespace,id);
    else store.run('DELETE FROM quality_overrides WHERE namespace=? AND post_id=?',namespace,id);
    monitor.rerank(namespace,id,null);
    monitor.signal('posts.changed','overview.changed');
    return {restored};
  });
  api.get('/api/v1/authors/preferences',()=>store.all<{namespace:string;author_id:string;muted:number;favorite:number;trusted:number;handle:string|null}>(
    'SELECT f.*,a.handle FROM author_preferences f LEFT JOIN authors a ON f.namespace=a.namespace AND f.author_id=a.id WHERE f.muted=1 OR f.favorite=1 OR f.trusted=1')
    .map(row=>({namespace:row.namespace,id:row.author_id,handle:row.handle,muted:!!row.muted,favorite:!!row.favorite,trusted:!!row.trusted})));
  api.put('/api/v1/authors/:namespace/:id/preferences',req=>{
    const {namespace,id}=itemParams.parse(req.params), prefs=preferencesSchema.parse(req.body);
    store.db.transaction(()=>{
      store.run('INSERT INTO author_preferences(namespace,author_id,muted,favorite,updated_at,trusted) VALUES (?,?,?,?,?,?) ON CONFLICT(namespace,author_id) DO UPDATE SET muted=excluded.muted,favorite=excluded.favorite,updated_at=excluded.updated_at,trusted=coalesce(?,author_preferences.trusted)',
        namespace,id,+prefs.muted,+prefs.favorite,monitor.clock(),+(prefs.trusted??false),prefs.trusted===undefined?null:+prefs.trusted);
      if (prefs.muted) store.run("DELETE FROM monitoring_jobs WHERE namespace=? AND type='alert' AND post_id IN (SELECT id FROM posts WHERE namespace=? AND author_id=?)",namespace,namespace,id);
    })();
    monitor.rerank(namespace,'',id);
    monitor.signal('posts.changed','settings.changed');
    return prefs;
  });
  api.get('/api/v1/notifications',req=>{
    const {source,collector,unread,limit,before,beforeId}=z.strictObject({
      source:namespaceSchema.optional(),collector:historyCollectorSchema.optional(),unread:z.enum(['true','false']).optional(),
      limit:z.coerce.number().int().min(1).max(100).default(50),
      before:z.coerce.number().int().nonnegative().optional(),beforeId:z.uuid().optional(),
    }).refine(v=>!v.beforeId||v.before!==undefined).parse(req.query);
    const rows=store.all<Parameters<typeof store.alert>[0]>(`SELECT * FROM notifications
      WHERE ${source&&!collector?'namespace':'collector'}=? AND (decision_at,id)<(?,?) ${unread==='true'?'AND read_at IS NULL':''}
      ORDER BY decision_at DESC,id DESC LIMIT ?`,collector??source??store.active.id,before??Number.MAX_SAFE_INTEGER,beforeId??'',limit+1);
    const page=rows.slice(0,limit),last=page.at(-1);
    return {items:page.map(row=>store.alert(row,monitor.clock())),cursor:rows.length>limit&&last?{before:last.decision_at,beforeId:last.id}:null};
  });
  api.put('/api/v1/notifications/:id/read',req=>{
    const {id}=idParam.parse(req.params),{read}=z.strictObject({read:z.boolean()}).parse(req.body);
    if (!store.run('UPDATE notifications SET read_at=? WHERE id=?',read?monitor.clock():null,id).changes) throw missing();
    monitor.signal('notifications.changed','overview.changed');
    return {read};
  });
  api.post('/api/v1/notifications/read-all',req=>{
    const {source,collector,cutoff}=z.strictObject({source:namespaceSchema.optional(),collector:historyCollectorSchema.optional(),cutoff:z.number().int().nonnegative()}).parse(req.body);
    const result=store.run(`UPDATE notifications SET read_at=? WHERE read_at IS NULL AND ${source&&!collector?'namespace':'collector'}=? AND decision_at<=?`,monitor.clock(),collector??source??store.active.id,cutoff);
    monitor.signal('notifications.changed','overview.changed');
    return {updated:result.changes};
  });
  let lastNotificationTest:number|undefined;
  api.post('/api/v1/notifications/test',async()=>{
    const now=monitor.clock();
    if(lastNotificationTest!==undefined&&now-lastNotificationTest<5000)throw new ApiError(429,'TEST_COOLDOWN','Wait five seconds before testing again.');
    lastNotificationTest=now;
    return {result:await monitor.notify({title:'Smart Monitor · Test',message:'Check that this notification appeared on your system.'})};
  });
  api.get('/api/v1/settings',()=>({...store.settings,revision:store.revision('preferences')}));
  api.patch('/api/v1/settings',req=>{
    revision(req,store.revision('preferences'));
    const patch=z.record(z.string(),z.unknown()).parse(req.body);
    const previous=store.settings;
    const preferences=settingsSchema.parse({...previous,...patch});
    if(store.active.id==='session'&&preferences.intervalSeconds<X_MIN_POLL_SECONDS){
      if('intervalSeconds' in patch)throw new ApiError(400,'X_POLL_INTERVAL',`Set the Local X Account polling interval to at least ${X_MIN_POLL_SECONDS} seconds.`);
      preferences.intervalSeconds=X_MIN_POLL_SECONDS;
    }
    store.db.transaction(()=>{
      if (previous.quiet.zone!==preferences.quiet.zone) {
        const now=monitor.clock();
        const oldDay=localTime(now,previous.quiet.zone).day;
        const newDay=localTime(now,preferences.quiet.zone).day;
        if (oldDay!==newDay) {
          const admitted=store.count('SELECT count(*) n FROM notifications WHERE local_day=?',oldDay);
          const oldCarry=store.get<{value:number}>('SELECT value FROM notification_limits WHERE key=?','cap:'+oldDay)?.value??0;
          const current=store.count('SELECT count(*) n FROM notifications WHERE local_day=?',newDay);
          const existing=store.get<{value:number}>('SELECT value FROM notification_limits WHERE key=?','cap:'+newDay)?.value??0;
          store.run('INSERT INTO notification_limits VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
            'cap:'+newDay,Math.max(existing,admitted+oldCarry-current));
        }
      }
      store.set('preferences',preferences);
      if(JSON.stringify(previous.weights)!==JSON.stringify(preferences.weights)||JSON.stringify(previous.importantTerms)!==JSON.stringify(preferences.importantTerms)||
        JSON.stringify(previous.freshness)!==JSON.stringify(preferences.freshness)||JSON.stringify(previous.quality)!==JSON.stringify(preferences.quality))
        monitor.rerankStored();
    })();
    store.set('next:'+store.active.id,monitor.clock()+preferences.intervalSeconds*1000);
    monitor.invalidate();
    monitor.signal('settings.changed','overview.changed','source.changed','posts.changed');
    return {...preferences,revision:store.revision('preferences')};
  });
  api.get('/api/v1/sources',async():Promise<SourceInfo[]>=>{
    const worker=await options.twscrape?.status();
    const status=monitor.status;
    const accounts=options.accounts?.accounts;
    return store.sources.map(row=>{
      const browser=row.id==='session'?(accounts?accounts.find(account=>account.id==='default')?.browser??
        {status:'Disconnected' as const,persistent:false}:browserState):undefined;
      const session=row.id==='session'?website?.state:undefined;
      const supported=row.id!=='session'||(!!session&&session.status!=='Unsupported');
      const pythonWorker=worker?.status==='Ready'?`Ready for ${supported?'live collection':'local imports'} (twscrape ${worker.version})`:worker?.status;
      const postCount=store.count(`SELECT count(*) n FROM post_sources s JOIN posts p ON p.namespace=s.namespace AND p.id=s.post_id
        WHERE s.collector=? AND (?<>'session' OR (p.observation NOT LIKE 'user-shared:%' AND p.observation NOT LIKE 'manual:%'))`,row.id,row.id);
      return {
        id:row.id,active:!!row.active,configured:supported&&!!row.configured,status:session?.status??row.status,error:supported?row.error_code:null,
        lastSuccess:row.last_success_at,nextDue:row.active&&supported?status.nextDue:null,postCount,gap:row.gap,coverage:store.coverage(row.id),capabilities:[...(monitor.sources.get(row.id)?.capabilities??[])],
        ...(browser?{browser:{...browser,available:!!options.browserAccount},account:browser.status==='Connected'?browser.handle:null,pythonWorker,accounts,
          ...(worker?.status==='Ready'&&options.collectionPermission?{collectionPermission:store.value('collection:permission',false)}:{}),
          requestUsage:worker?.status==='Ready'?store.requestUsage(monitor.clock(),worker.limits):undefined,
          manualPosts:store.count("SELECT count(*) n FROM post_sources WHERE collector='manual'")}:{}),
      };
    });
  });
  api.put('/api/v1/sources/session/permission',async req=>{
    if(!options.collectionPermission)throw missing();
    const {enabled}=z.strictObject({enabled:z.boolean()}).parse(req.body);
    if(enabled&&(await options.twscrape?.status())?.status!=='Ready')
      throw new ApiError(503,'COLLECTION_UNAVAILABLE','The collection engine is unavailable.');
    if(enabled!==store.value('collection:permission',false))options.collectionPermission(enabled);
    return {enabled};
  });
  api.post('/api/v1/sources/session/browser',async req=>{
    if(options.accounts){
      monitor.invalidate();
      try{return await options.accounts.browser('default',browserActionSchema.parse(req.body));}
      finally{monitor.wake();}
    }
    if(!options.browserAccount)throw new ApiError(409,'DESKTOP_REQUIRED','Open the Smart Monitor desktop app to use the local X sign-in window.');
    const action=browserActionSchema.parse(req.body);
      if (action.action === 'disconnect') {
        monitor.invalidate();
        await options.website?.disconnect();
      }
    const result=await options.browserAccount(action);
    setBrowserAccount(result);
    return result;
  });
  api.post('/api/v1/sources/session/connect', async () => {
    if(options.accounts){
      monitor.invalidate();
      try{return await options.accounts.connect('default',AbortSignal.timeout(20_000));}
      finally{monitor.wake();}
    }
    if (!options.website) {
      throw new ApiError(
        503,
        'COLLECTION_UNAVAILABLE',
        'Local collection is unavailable.'
      );
    }

    if (options.website.state.status === 'Unsupported') {
      throw new ApiError(
        403,
        'WEBSITE_PERMISSION_REQUIRED',
        'An authorized website collection interface is required.'
      );
    }

    if (browserState.status !== 'Connected') {
      throw new ApiError(
        401,
        'AUTHENTICATION_REQUIRED',
        'Sign in and confirm your X account first.'
      );
    }

    monitor.invalidate();

    try {await options.website.connect(AbortSignal.timeout(20000));}
    finally {
      monitor.wake();
      monitor.signal('source.changed','overview.changed');
    }

    return {
      status: options.website.state.status,
    };
  });
  const slotParams=z.strictObject({id:accountSlot});
  const accounts=()=>{
    if(erasing)throw new ApiError(409,'PROFILE_ERASING','The local profile is being erased.');
    if(!options.accounts)throw missing();
    return options.accounts;
  };
  api.post('/api/v1/accounts',(_req,res)=>res.status(201).send(accounts().add(monitor.clock())));
  api.patch('/api/v1/accounts/:id',req=>{
    const {id}=slotParams.parse(req.params),{enabled}=z.strictObject({enabled:z.boolean()}).parse(req.body);
    monitor.invalidate();
    accounts().enable(id,enabled);
    monitor.wake();
    return {enabled};
  });
  api.post('/api/v1/accounts/:id/browser',async req=>{
    const {id}=slotParams.parse(req.params),action=browserActionSchema.parse(req.body);
    if(action.action==='disconnect')monitor.invalidate();
    try{return await accounts().browser(id,action);}
    finally{monitor.wake();}
  });
  api.post('/api/v1/accounts/:id/connect',async req=>{
    const {id}=slotParams.parse(req.params);
    monitor.invalidate();
    try{return await accounts().connect(id,AbortSignal.timeout(20_000));}
    finally{monitor.wake();}
  });
  api.delete('/api/v1/accounts/:id',async(req,res)=>{
    const {id}=slotParams.parse(req.params);
    z.strictObject({confirm:z.literal(true)}).parse(req.body);
    monitor.invalidate();
    try{await accounts().remove(id);}
    finally{monitor.wake();}
    monitor.signal('watchlists.changed','posts.changed');
    return res.status(204).send();
  });
  api.put('/api/v1/sources/:id/active',async req=>{
    const {id}=choice.parse(req.params);
    if(id==='session'&&website?.state.status==='Unsupported')throw new ApiError(409,'SOURCE_NOT_READY','An authorized X collection interface is not available.');
    if(id==='session'&&!options.accounts&&website?.nextAllowedAt===Infinity)throw new ApiError(409,'SOURCE_NOT_READY','Reconnect your collection session before selecting it.');
    if (id===store.active.id) return monitor.status;
    if(!store.sources.find(s=>s.id===id)?.configured||!monitor.sources.get(id))throw new ApiError(409,'SOURCE_NOT_READY','Configure and authorize this source before selecting it.');
    monitor.invalidate();
    store.db.transaction(()=>{
      store.run('UPDATE data_sources SET active=0 WHERE active=1');
      store.run('UPDATE data_sources SET active=1,generation=generation+1 WHERE id=?',id);
      store.run("DELETE FROM monitoring_jobs WHERE type='alert'");
      store.set(`next:${id}`,monitor.clock());
    })();
    monitor.wake();
    monitor.signal('source.changed','posts.changed','overview.changed');
    return monitor.status;
  });
  api.post('/api/v1/sources/mock/replay',()=>{
    if(store.active.id!=='mock')throw new ApiError(409,'SOURCE_NOT_READY','Select the simulated source before replaying.');
    store.db.transaction(()=>{
      store.set('cursor:mock',0);
      store.set('run:mock',store.value('run:mock',0)+1);
      store.set('next:mock',monitor.clock());
    })();
    monitor.invalidate();
    monitor.signal('source.changed','overview.changed');
    return monitor.status;
  });
  api.post('/api/v1/sources/:id/disconnect',async req=>{
    const {id}=choice.parse(req.params);
    const source=monitor.sources.get(id);
    if(!source?.disconnect)throw missing();
    monitor.invalidate();
    await source.disconnect();
    monitor.signal('source.changed','overview.changed','posts.changed');
    return monitor.status;
  });
  api.get('/api/v1/data/export',()=>({
    preferences:store.settings,watchlists:store.lists.map(list=>({...list,accountSlot:undefined})),
    saved:store.all('SELECT namespace,post_id,rating FROM feedback WHERE favorite=1')
  }));
  api.post('/api/v1/data/clear-history',req=>{
    z.strictObject({confirm:z.literal('CLEAR')}).parse(req.body);
    if(!store.paused||importJob)throw new ApiError(409,'BUSY','Pause monitoring and finish any import first.');
    const removed=store.db.transaction(()=>{
      const result=store.run(`DELETE FROM posts WHERE NOT EXISTS (SELECT 1 FROM feedback f WHERE f.namespace=posts.namespace AND f.post_id=posts.id AND f.favorite=1)`).changes;
      store.run("DELETE FROM monitoring_jobs WHERE NOT EXISTS(SELECT 1 FROM posts WHERE posts.namespace=monitoring_jobs.namespace AND posts.id=monitoring_jobs.post_id)");
      store.run("UPDATE notifications SET post_id=NULL,reason='Post unavailable' WHERE post_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM posts WHERE posts.namespace=notifications.namespace AND posts.id=notifications.post_id)");
      return result;
    })();
    monitor.signal('posts.changed','overview.changed','notifications.changed','watchlists.changed');
    return {removed};
  });
  api.post('/api/v1/data/erase-preview',req=>{
    const key=nonce();
    attached.get(req)!.erase={nonce:key,expires:Date.now()+60_000};
    return {nonce:key,profile:options.profile,posts:store.count('SELECT count(*) n FROM posts'),lists:store.lists.length};
  });
  api.post('/api/v1/data/erase',async(req,res)=>{
    const {nonce:key}=z.strictObject({nonce:z.string().length(43),confirm:z.literal('ERASE')}).parse(req.body);
    const session=attached.get(req)!;
    if (session.erase?.nonce!==key || session.erase.expires<Date.now()) throw denied();
    if(erasing)throw new ApiError(409,'PROFILE_ERASING','The local profile is being erased.');
    delete session.erase;
    erasing=true;
    importJob?.abort();
    try {
      await options.erase();
      for(const active of sessions.values())active.expires=0;
      sessions.clear();bootstrap.clear();
      onChange('reset');
    } finally {erasing=false;}
    return res.status(204).send();
  });
  api.get('/api/v1/events',(req,res)=>{
    const session=attached.get(req)!;
    res.hijack();
    res.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive','X-Accel-Buffering':'no'});
    const send=(id:string,type:string)=>{
      if (session.expires<Date.now()) {res.raw.end();return;}
      if (!res.raw.write(`id: ${id}\ndata: ${JSON.stringify({type})}\n\n`)) res.raw.end();
    };
    const last=req.headers['last-event-id'];
    const index=buffer.findIndex(event=>event.id===last);
    if (index<0) send(`${epoch}-${sequence}`,'reset');
    else for (const event of buffer.slice(index+1)) send(event.id,event.type);
    subscribers.add(send);
    const heartbeat=setInterval(()=>{
      if (session.expires<Date.now()) res.raw.end();
      else res.raw.write(': heartbeat\n\n');
    },20_000);
    res.raw.once('close',()=>{clearInterval(heartbeat);subscribers.delete(send);});
  });
  if (options.webRoot && existsSync(options.webRoot)) void api.register(staticFiles,{root:options.webRoot,index:['index.html']});
  else api.get('/',(_req,res)=>res.type('text/plain').send('Smart Monitor runs locally. Build the web app to open the dashboard.'));
  return {api,setOrigin:(value:string)=>{origin=value;}};
}
