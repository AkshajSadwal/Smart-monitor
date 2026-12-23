import {z} from 'zod';
import {freshnessCutoff,isFresh,type Candidate,type Watchlist} from '../../packages/contracts/index';
import {collectedPost,type Collector,type CommitPage} from '../../packages/collection-core/collector';
import {abortable,readJson,resetTime} from '../../packages/collection-core/http';
import {classifyBatch,planSearch,recordReport,startReport} from './discovery';
import {pageStats,searchTimeoutMs} from './twscrape-worker';
import {ApiError} from './api';
import {hash,type Store} from './storage';
import type {Vault} from './credential-store';
import {CollectionFailure,collectionReason,collectionReasonHeader,type CollectionDiagnostics,type CollectionOperation,type CollectionReason} from './collection-diagnostics';

const grantSchema=z.strictObject({
  handle:z.string().regex(/^[\w]{1,30}$/),expiresAt:z.number().int().positive(),opaqueGrant:z.string().min(1).max(8192),
  accountId:z.string().regex(/^\d{1,25}$/).optional(),
});
const pageSchema=z.strictObject({items:z.array(collectedPost).max(100),next:z.string().min(1).max(4096).nullable()});
const followingSchema=z.strictObject({following:z.array(z.string().regex(/^\d{1,25}$/)).max(100)});
const hour=3_600_000;
const day=24*hour;
type SessionStatus='Connected'|'Collecting'|'Session expired'|'Reconnect required'|'Authentication required'|'Verification required'|'Rate limited'|'Restricted'|'Temporarily unavailable'|'Disconnected'|'Unsupported';
type SessionState={status:SessionStatus;expiresAt?:number;handle?:string;retryAt?:number;failureReason?:CollectionReason;lastSuccess?:number};
const schedulable=['Connected','Collecting','Rate limited','Temporarily unavailable'];
export type BindingRenewal={handle:string;accountId:string;save(verifiedGrant:string):Promise<void>};

export interface AuthorizedWebsiteDriver {
  readonly authorizationReference:string;
  readonly capabilities?:readonly string[];
  readonly minPollMs?:number;
  readonly incremental?:boolean;
  authorizeInteractively(signal:AbortSignal):Promise<unknown>;
  search(grant:string,lists:Watchlist[],cursor:string|null,signal:AbortSignal,since?:number,renew?:BindingRenewal,planned?:string):Promise<Response>;
  lookup?(grant:string,posts:Candidate[],signal:AbortSignal,renew?:BindingRenewal):Promise<Response>;
  following?(grant:string,signal:AbortSignal,renew?:BindingRenewal):Promise<Response>;
  disconnect?(grant:string):Promise<void>;
}

export class WebsiteSession implements Collector {
  readonly id='session';
  private generation=0;
  private pendingChanges=0;
  private collecting=false;
  private reportedExpiration?:number;
  private credentials=Promise.resolve<unknown>(undefined);
  constructor(private readonly store:Store,private readonly vault:Vault,private readonly driver?:AuthorizedWebsiteDriver,private readonly clock=Date.now,
    private readonly slot='default',private readonly isolated=false,private readonly diagnose?:CollectionDiagnostics){}
  private key(name:string){return this.slot==='default'?'website:'+name:'account:'+this.slot+':'+name;}
  get capabilities() {
    return this.driver?.authorizationReference
      ? this.driver.capabilities??['Session search and pagination']
      : [];
  }
  get availabilityStatus(){return this.state.status;}
  get nextAllowedAt(){
    const state=this.state;
    if(this.pendingChanges||!state.expiresAt||!schedulable.includes(state.status))return Infinity;
    return state.retryAt??0;
  }
  get nextPollAt(){
    if(!this.driver?.minPollMs)return 0;
    const next=this.store.value('twscrape:search-next',0);
    // Estimate a whole poll from the last search worker, ignoring later setup-only failures.
    const operations=this.store.value<[number,string][]>('twscrape:operations',[]);
    const end=operations.findLastIndex(([,kind])=>kind==='search');
    // Without a recent sample, still budget for a bootstrap page, a script and two search pages.
    let cost=4;
    if(end>=0&&operations[end][0]+day>this.clock()){
      let start=end;
      while(start>0&&operations[end][0]-operations[start-1][0]<=searchTimeoutMs&&
        ['support','retry','search'].includes(operations[start-1][1]))start--;
      cost=Math.max(cost,end-start+1);
    }
    if(this.driver.incremental){
      const samples=this.store.value<{requests:number;outcome:string}[]>('discovery-history',[]).slice(-12);
      // Include costly cold starts and failed initialization, even after ledger expiry.
      cost=Math.max(cost,...samples.map(s=>s.requests+(s.outcome==='Failed'?2:0)));
    }
    // Scheduling hint only. The worker still enforces both rolling caps on every request.
    const stamps=this.store.value<number[]>('twscrape:requests',[]);
    const available=(limit:number,window:number)=>(stamps.at(Math.min(cost,limit)-1-limit)??-window)+window;
    return Math.max(next,available(60,hour),available(600,day));
  }
  private change<T>(work:()=>Promise<T>):Promise<T>{
    this.generation++;
    this.pendingChanges++;
    const result=this.credentials.then(work).finally(()=>{this.pendingChanges--;});
    this.credentials=result.catch(()=>{});
    return result;
  }
  get state():SessionState {
    if(!this.driver?.authorizationReference)return {status:'Unsupported'};
    const saved=this.store.value<SessionState>(this.key('state'),{status:'Authentication required'});
    // Older builds also used 401 for local credential handoff failures.
    if(saved.status==='Session expired'&&!saved.failureReason&&saved.expiresAt&&saved.expiresAt>this.clock())
      return {...saved,status:'Reconnect required'};
    if(saved.expiresAt&&saved.expiresAt<=this.clock()&&schedulable.includes(saved.status)){
      if(this.reportedExpiration!==saved.expiresAt){
        this.reportedExpiration=saved.expiresAt;
        this.diagnose?.('grant','grant-deadline',401);
      }
      return {...saved,status:'Session expired'};
    }
    const hold=this.driver.minPollMs?this.store.value('twscrape:hold',0):0;
    if(hold>this.clock()&&schedulable.includes(saved.status))
      return {...saved,status:'Rate limited',retryAt:Math.max(hold,saved.retryAt??0)};
    return saved.status==='Collecting'&&!this.collecting?{...saved,status:'Connected'}:saved;
  }
  private setState(state:SessionState) {
    this.store.set(this.key('state'),state);
    if(!this.isolated)this.store.run("UPDATE data_sources SET status=?,error_code=? WHERE id='session'",state.status,
      ['Connected','Collecting','Disconnected'].includes(state.status)?null:state.status);
  }
  private hold(state:SessionState) {
    this.setState(state);
    if(!this.isolated)this.store.set('next:session',Number.MAX_SAFE_INTEGER);
  }
  private failed(operation:CollectionOperation,state:SessionState,statusCode:number,headers=new Headers(),
    reason=collectionReason.safeParse(headers.get(collectionReasonHeader)).data??'collection-request-failed'){
    this.diagnose?.(operation,reason,statusCode);
    const status:SessionStatus=statusCode===409?(reason==='browser-disconnected'?'Disconnected':'Reconnect required'):
      statusCode===401?'Session expired':statusCode===403?'Restricted':
      statusCode===428?'Verification required':statusCode===429?'Rate limited':'Temporarily unavailable';
    const now=this.clock();
    const retryAt=statusCode===429?resetTime(headers,now,60_000):status==='Temporarily unavailable'?now+60_000:undefined;
    if(retryAt){
      this.setState({...state,status,retryAt,failureReason:reason});
      if(!this.isolated)this.store.set('next:session',Math.max(this.store.value('next:session',0),retryAt));
    }else this.hold({...state,status,retryAt:undefined,failureReason:reason});
  }
  private requestFailed(operation:CollectionOperation,state:SessionState,error:unknown,signal:AbortSignal){
    if(error instanceof CollectionFailure){
      const headers=error.retryAt?new Headers({'x-rate-limit-reset':String(Math.ceil(error.retryAt/1000))}):undefined;
      this.failed(operation,state,error.statusCode,headers,error.reason);
    }else this.failed(operation,state,503,undefined,readFailure(error,signal));
  }
  private renewal(state:SessionState,generation:number,signal:AbortSignal):BindingRenewal|undefined{
    const accountId=this.store.accountIdentity(this.slot);
    const {handle,expiresAt}=state;
    if(!accountId||!handle||!expiresAt)return;
    return {handle,accountId,save:grant=>{
      // Serialize with manual connect and disconnect. Never extend the grant deadline.
      const write=this.credentials.then(async()=>{
        signal.throwIfAborted();
        if(generation!==this.generation)throw new CollectionFailure(409,'grant-binding-changed','The collection session changed.');
        if(expiresAt<=this.clock())throw new CollectionFailure(401,'grant-deadline','The collection grant expired.');
        await this.vault.set('website-grant',grant);
        this.diagnose?.('grant','grant-binding-renewed',200);
        signal.throwIfAborted();
      });
      this.credentials=write.catch(()=>{});
      return write;
    }};
  }
  connect(signal:AbortSignal){
    return this.change(async()=>{
      if(!this.driver?.authorizationReference)throw new ApiError(403,'WEBSITE_PERMISSION_REQUIRED','Session search requires an approved X integration.');
      let raw:unknown;
      try{raw=await abortable(this.driver.authorizeInteractively(signal),signal);}
      catch(error){
        if(!signal.aborted&&error instanceof ApiError){
          const reason=error instanceof CollectionFailure?error.reason:'collection-request-failed';
          if(this.isolated&&error instanceof CollectionFailure)this.requestFailed('connect',this.state,error,signal);
          else if(this.isolated)this.failed('connect',this.state,error.statusCode);
          else this.diagnose?.('connect',reason,error.statusCode);
        }
        throw error;
      }
      const parsed=grantSchema.safeParse(raw);
      if(!parsed.success)throw new ApiError(503,'INVALID_COLLECTION_GRANT','The desktop returned an invalid collection grant.');
      const grant=parsed.data;
      if(this.isolated&&grant.accountId&&this.store.localAccounts.some(row=>row.id!==this.slot&&this.store.accountIdentity(row.id)===grant.accountId))
        throw new ApiError(409,'DUPLICATE_ACCOUNT','This X account is already configured in another slot.');
      signal.throwIfAborted();
      if(grant.expiresAt<=this.clock())throw new ApiError(401,'WEBSITE_SESSION_EXPIRED','The website-session authorization expired.');
      const previous=await this.vault.get('website-grant');
      signal.throwIfAborted();
      await this.vault.set('website-grant',grant.opaqueGrant);
      try {
        signal.throwIfAborted();
        this.store.db.transaction(()=>{
          if(this.store.accountIdentity(this.slot)!==grant.accountId)this.store.run('DELETE FROM settings WHERE key=?','discovery:'+this.slot);
          if(this.state.handle!==grant.handle)
            this.store.run('DELETE FROM settings WHERE key LIKE ? OR key=?',this.key('cursor:%'),this.key('following-next'));
          this.setState({status:'Connected',handle:grant.handle,expiresAt:grant.expiresAt});
          if(this.slot==='default')this.store.run("UPDATE data_sources SET configured=1,generation=generation+1,account_id=? WHERE id='session'",grant.accountId??null);
          else this.store.set(this.key('identity'),grant.accountId??null);
          this.store.set('next:session',0);
        })();
      } catch(error) {
        if(previous)await this.vault.set('website-grant',previous);
        else await this.vault.remove('website-grant');
        throw error;
      }
    });
  }
  async collect(lists:Watchlist[],now:number,signal:AbortSignal,commit:CommitPage) {
    const state=this.state, generation=this.generation;
    if(!this.driver?.authorizationReference||this.pendingChanges)return false;
    if(!state.expiresAt||!schedulable.includes(state.status)){
      this.hold(state);
      return false;
    }
    if((state.retryAt??0)>now){if(!this.isolated)this.store.set('next:session',state.retryAt);return false;}
    const minPoll=this.driver.minPollMs;
    const searchKey='twscrape:search-next';
    if(minPoll&&this.nextPollAt>now){
      this.store.set('next:session',this.nextPollAt);
      return false;
    }
    const current=()=>!signal.aborted&&generation===this.generation;
    const settings=this.store.settings;
    const key=this.key('cursor:')+hash(JSON.stringify([settings.freshness,lists.map(list=>[list.id,list.revision])]));
    const plan=this.driver.incremental?planSearch(this.store,this.slot,lists):undefined;
    if(this.driver.incremental&&!plan)return false;
    const report=plan?{...startReport(now,plan.total),covered:plan.covered,list:plan.list}:undefined;
    const cursor=plan?null:this.store.value<string|null>(key,null);
    const requestSignal=AbortSignal.any([signal,AbortSignal.timeout(searchTimeoutMs+3000)]);
    try {
      const grant=await this.vault.get('website-grant');
      if(!current())return false;
      if(!grant){this.failed('search',state,409,undefined,'grant-missing');return false;}
      if(minPoll)this.store.set(searchKey,now+minPoll);
      this.collecting=true;
      this.setState({...state,status:'Collecting'});
      const cutoffs=lists.map(list=>freshnessCutoff(list.freshness??settings.freshness,now));
      const since=this.isolated&&cutoffs.length&&cutoffs.every(cutoff=>cutoff!==null)?Math.min(...cutoffs as number[]):undefined;
      const request=this.driver.search(grant,lists,cursor,requestSignal,since,this.renewal(state,generation,requestSignal),plan?.query).then(response=>{
        if(requestSignal.aborted)void response.body?.cancel().catch(()=>{});
        return response;
      });
      const response=await abortable(request,requestSignal);
      const stats=report&&response.headers.has('x-monitor-pages')?pageStats.parse(JSON.parse(response.headers.get('x-monitor-pages')!)):undefined;
      if(report&&stats)Object.assign(report,{attempts:stats.attempted,pages:stats.received,raw:stats.raw,repeated:stats.repeated});
      if(!current()){void response.body?.cancel().catch(()=>{});return false;}
      if(!response.ok){
        void response.body?.cancel().catch(()=>{});
        if(!current())return false;
        // Only explicit cursor rejection (410) resets pagination; generic 400 errors
        // may indicate an invalid query and must not silently discard the checkpoint.
        if(response.status===410&&cursor!==null){
          const receivedAt=this.clock();
          this.store.db.transaction(()=>{
            this.store.set(key,null);
            if(!this.isolated)this.store.set('next:session',receivedAt+60_000);
            this.setState({...state,status:'Temporarily unavailable',retryAt:receivedAt+60_000});
          })();
          return false;
        }
        this.failed('search',state,response.status,response.headers);
        return false;
      }
      if(!response.body)throw new Error('Empty session page');
      const page=pageSchema.parse(await readJson(response.body,requestSignal));
      requestSignal.throwIfAborted();
      if(!current())return false;
      if(state.expiresAt<=this.clock()){this.failed('search',state,401,undefined,'grant-deadline');return false;}
      if(page.next&&page.next===cursor)throw new Error('Repeated session cursor');
      const valid=page.items.filter(post=>post.namespace==='x'&&(!plan||post.text.trim()&&!this.store.blockedX(post.id)&&!this.store.blockedX(post.canonicalId))&&(!lists.length||lists.some(list=>
        isFresh(post.createdAt,list.freshness??settings.freshness,now))));
      const posts=[...new Map(valid.map(post=>[post.canonicalId,{...post,...(this.isolated?{collectionAccount:this.slot}:{}),observedAt:Math.min(post.observedAt,now),observation:'website:'+post.observation}])).values()];
      this.store.db.transaction(()=>{
        if(plan&&report){
          if(stats&&(stats.raw-stats.repeated!==page.items.length||stats.received>stats.attempted))throw new Error('Invalid search totals');
          report.raw=stats?.raw??page.items.length;
          report.invalid=page.items.length-valid.length;
          report.repeated+=valid.length-posts.length;
          report.outcome=stats?.samePage?'Repeated':stats?.limited?'Partial':!report.raw?'Empty':report.repeated===report.raw?'Repeated':'Exhausted';
          classifyBatch(this.store,posts,lists,report,()=>commit(posts,false,'',null));
          plan.advance(page.items,report);
          recordReport(this.store,report);
        }else commit(posts,false,key,page.next);
        this.setState({...state,status:'Connected',lastSuccess:this.clock(),retryAt:undefined,failureReason:undefined});
      })();
      return true;
    } catch(error) {
      if(report)report.outcome='Failed';
      if(current())this.requestFailed('search',state,error,requestSignal);
      return false;
    } finally {
      if(report&&report.outcome==='Failed'&&this.store.db.open&&generation===this.generation&&!signal.aborted){
        if(!report.attempts)report.attempts=this.store.value<[number,string][]>('twscrape:operations',[]).filter(([at,k])=>at>=now&&k==='search').length;
        recordReport(this.store,report);
      }
      if(signal.aborted&&generation===this.generation&&this.state.status==='Collecting')this.setState(state);
      this.collecting=false;
    }
  }
  get nextLookupAt(){return this.store.value('twscrape:lookup-next',0);}
  get lookup(){
    const driver=this.driver;
    if(!driver?.lookup)return undefined;
    return async(posts:Candidate[],now:number,signal:AbortSignal)=>{
      const empty={posts:[],removed:[]};
      if(!posts.length||now<this.nextLookupAt)return empty;
      this.store.set('twscrape:lookup-next',now+15*60_000);
      const result=await this.readOperation('lookup',signal,(grant,request,renew)=>driver.lookup!(grant,posts,request,renew));
      if(!result)return empty;
      const page=pageSchema.safeParse(result);
      const ids=new Set(posts.map(post=>post.id));
      return {posts:page.success?page.data.items.filter(post=>post.namespace==='x'&&ids.has(post.id))
        .map(post=>({...post,...(this.isolated?{collectionAccount:this.slot}:{}),observedAt:Math.min(now,post.observedAt),observation:'website:'+post.observation})):[],removed:[]};
    };
  }
  async refreshSignals(now:number,signal:AbortSignal){
    const driver=this.driver;
    const account=this.store.accountIdentity(this.slot);
    const next=this.key('following-next');
    if(!driver?.following||!account||now<this.store.value(next,0))return;
    this.store.set(next,now+hour);
    const result=await this.readOperation('following',signal,(grant,request,renew)=>driver.following!(grant,request,renew));
    if(!result||signal.aborted)return;
    const parsed=followingSchema.safeParse(result);
    if(!parsed.success)return;
    this.store.db.transaction(()=>{
      this.store.run("DELETE FROM account_relationships WHERE source_id='session' AND account_id=? AND kind='following'",account);
      for(const id of new Set(parsed.data.following))this.store.run("INSERT INTO account_relationships VALUES ('session',?,?,'following',1,?)",account,id,now+2*day);
      this.store.set(next,now+day);
      this.store.set('session:signals',{account,at:now});
    })();
  }
  private async readOperation(operation:'lookup'|'following',signal:AbortSignal,
    run:(grant:string,signal:AbortSignal,renew?:BindingRenewal)=>Promise<Response>){
    if(this.clock()<this.nextAllowedAt||signal.aborted)return;
    const generation=this.generation,state=this.state;
    const request=AbortSignal.any([signal,AbortSignal.timeout(20_000)]);
    const current=()=>!signal.aborted&&this.generation===generation;
    try {
      const grant=await this.vault.get('website-grant');
      if(!current())return;
      if(!grant){this.failed(operation,state,409,undefined,'grant-missing');return;}
      const response=await abortable(run(grant,request,this.renewal(state,generation,request)),request);
      if(response.status===204)return; // Optional work deferred to preserve the search budget.
      if(!current()||!response.ok){
        void response.body?.cancel().catch(()=>{});
        if(current())this.failed(operation,state,response.status,response.headers);
        return;
      }
      if(!response.body)throw new Error('Empty collection response');
      const result=await readJson(response.body,request);
      if(current()&&state.expiresAt&&state.expiresAt>this.clock())return result;
    }catch(error){
      if(current())this.requestFailed(operation,state,error,request);
    }
  }
  disconnect(){
    return this.change(async()=>{
      const account=this.store.accountIdentity(this.slot);
      this.store.db.transaction(()=>{
        this.store.run('DELETE FROM settings WHERE key=?','discovery:'+this.slot);
        this.setState({status:'Disconnected'});
        if(!this.isolated)this.store.deactivate('session');
        if(account){
          this.store.run("DELETE FROM account_relationships WHERE source_id='session' AND account_id=?",account);
          const signals=this.store.value<{account?:string;accountId?:string}|null>('session:signals',null);
          if(signals?.account===account||signals?.accountId===account)this.store.run("DELETE FROM settings WHERE key='session:signals'");
        }
        if(this.slot==='default')this.store.run("UPDATE data_sources SET account_id=NULL WHERE id='session'");
      })();
      try {
        const grant=this.driver?.disconnect?await this.vault.get('website-grant'):null;
        if(grant)await this.driver?.disconnect?.(grant);
      } finally {
        await this.vault.remove('website-grant');
        this.store.run('DELETE FROM settings WHERE key LIKE ?',this.key('%'));
      }
    });
  }
}

function readFailure(error:unknown,request:AbortSignal):CollectionReason{
  if(request.aborted)return 'collection-timeout';
  if(error instanceof ApiError&&error.code==='VAULT_UNAVAILABLE')return 'vault-unavailable';
  return error instanceof SyntaxError||error instanceof z.ZodError?'upstream-response-invalid':'collection-request-failed';
}
