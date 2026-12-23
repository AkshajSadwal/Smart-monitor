import {randomUUID} from 'node:crypto';
import {type BrowserAccount,type BrowserAction,type Candidate,type LocalAccount,type Watchlist} from '../../packages/contracts/index';
import type {Collector,CommitPage} from '../../packages/collection-core/collector';
import {ApiError} from './api';
import type {Store} from './storage';
import type {WebsiteSession} from './website-session';

const browserKey=(id:string)=>id==='default'?'session:browser':'account-browser:'+id;

export class LocalAccounts implements Collector {
  readonly id='session';
  private readonly sessions=new Map<string,WebsiteSession>();
  private readonly browsers=new Map<string,BrowserAccount>();
  private readonly removing=new Set<string>();
  private lastSearch?:string;
  constructor(private readonly store:Store,private readonly makeSession:(id:string)=>WebsiteSession,
    private readonly desktop?:(action:BrowserAction,remembered:boolean,id:string)=>Promise<BrowserAccount>,
    private readonly changed=()=>{},private readonly clock=Date.now){}
  remembered(id:string){return this.store.value(browserKey(id),{persistent:false}).persistent;}
  private session(id:string){
    if(!this.sessions.has(id))this.sessions.set(id,this.makeSession(id));
    return this.sessions.get(id)!;
  }
  private require(id:string){
    const account=this.store.localAccounts.find(row=>row.id===id);
    if(!account||this.removing.has(id))throw new ApiError(404,'ACCOUNT_NOT_FOUND','This X account is unavailable.');
    return account;
  }
  setBrowser(browser:BrowserAccount,id:string){
    if(!this.store.db.open||!this.store.localAccounts.some(row=>row.id===id)||this.removing.has(id))return;
    if(this.remembered(id)!==browser.persistent)this.store.set(browserKey(id),{persistent:browser.persistent});
    const previous=this.browsers.get(id);
    this.browsers.set(id,browser);
    if(JSON.stringify(previous)!==JSON.stringify(browser))this.changed();
  }
  private browserState(id:string):BrowserAccount {
    return this.browsers.get(id)??(this.remembered(id)?{status:'Check required',persistent:true}:{status:'Disconnected',persistent:false});
  }
  private blockedBrowser(id:string){
    const status=this.browserState(id).status;
    return status==='Restricted'||status==='Verification required'||status==='Session expired'||status==='Rate limited'?status:undefined;
  }
  private collectionState(id:string){
    const state=this.session(id).state,browser=this.browserState(id);
    if(state.status==='Unsupported')return state;
    const blocked=this.blockedBrowser(id);
    if(blocked)return {...state,status:blocked};
    if(browser.status==='Disconnected'&&state.status==='Connected')return {...state,status:'Disconnected' as const};
    return state;
  }
  get accounts():LocalAccount[]{
    return this.store.localAccounts.map(({id,enabled})=>{
      const state=this.collectionState(id);
      const authorized=!!state.expiresAt&&state.expiresAt>this.clock()&&
        ['Connected','Collecting','Temporarily unavailable','Rate limited'].includes(state.status);
      return {id,enabled:!!enabled,browser:this.browserState(id),collection:state.status,available:!!this.desktop,
        authorized,issue:state.failureReason,lastSuccess:state.lastSuccess,retryAt:state.retryAt};
    });
  }
  add(now:number){
    if(!this.desktop)throw new ApiError(409,'DESKTOP_REQUIRED','Open Smart Monitor desktop to add an X account.');
    if(this.store.localAccounts.length>=5)throw new ApiError(409,'ACCOUNT_LIMIT','You can save up to five X accounts.');
    const id=randomUUID();
    this.store.run('INSERT INTO local_accounts VALUES (?,1,?)',id,now);
    this.changed();
    return {id};
  }
  enable(id:string,enabled:boolean){
    this.require(id);
    this.store.run('UPDATE local_accounts SET enabled=? WHERE id=?',+enabled,id);
    this.sync();
  }
  async browser(id:string,action:BrowserAction){
    this.require(id);
    if(!this.desktop)throw new ApiError(409,'DESKTOP_REQUIRED','Open Smart Monitor desktop to use the X sign-in window.');
    if(action.action==='disconnect')await this.session(id).disconnect();
    const state=await this.desktop(action,this.remembered(id),id);
    this.setBrowser(state,id);
    this.sync();
    return state;
  }
  async connect(id:string,signal:AbortSignal){
    const account=this.require(id);
    if(!account.enabled)throw new ApiError(409,'ACCOUNT_DISABLED','Enable this account first.');
    if(this.browserState(id).status!=='Connected')throw new ApiError(401,'AUTHENTICATION_REQUIRED','Sign in and confirm your X profile first.');
    try{await this.session(id).connect(signal);}
    finally{this.sync();}
    return {status:this.session(id).state.status};
  }
  async remove(id:string){
    this.require(id);
    if(!this.desktop&&this.remembered(id))throw new ApiError(409,'DESKTOP_REQUIRED','Open the desktop app to clear the saved X session.');
    this.removing.add(id);
    try{
      await this.session(id).disconnect();
      if(this.desktop&&(await this.desktop({action:'disconnect'},this.remembered(id),id)).status!=='Disconnected')
        throw new ApiError(503,'DISCONNECT_INCOMPLETE','The desktop could not clear this account. Retry removal.');
      this.store.db.transaction(()=>{
        for(const list of this.store.lists.filter(list=>(list.accountSlot??'default')===id)){
          this.store.set('account-unassigned:'+list.id,true);
          this.store.run("UPDATE watchlists SET enabled=0,revision=revision+1,updated_at=?,rule_json=json_set(rule_json,'$.enabled',json('false')) WHERE id=?",this.clock(),list.id);
        }
        this.store.run('DELETE FROM settings WHERE key=?',browserKey(id));
        this.store.run("DELETE FROM monitoring_jobs WHERE collector='session' AND type='recheck' AND json_extract(payload,'$.slot')=?",id);
        this.store.run('DELETE FROM local_accounts WHERE id=?',id);
      })();
      this.sessions.delete(id);
      this.browsers.delete(id);
    }finally{this.removing.delete(id);this.sync();}
  }
  async disconnect(){
    for(const {id} of this.store.localAccounts)await this.browser(id,{action:'disconnect'});
  }
  private active(ids?:Set<string>){
    return this.store.localAccounts.filter(row=>row.enabled&&!this.removing.has(row.id)&&(!ids||ids.has(row.id)));
  }
  private allowed(id:string){
    const {status}=this.browserState(id);
    if(status!=='Connected'&&status!=='Check required')return Infinity;
    return this.session(id).nextAllowedAt;
  }
  private assigned(lists:Watchlist[]){
    return new Set(lists.filter(list=>!this.store.value('account-unassigned:'+list.id,false)).map(list=>list.accountSlot??'default'));
  }
  get state(){
    if(!this.capabilities.length)return this.session('default').state;
    const accounts=this.active();
    const states=accounts.map(({id})=>this.collectionState(id));
    // Elapsed backoff permits a retry. It doesn't turn a failed search into a successful one.
    const ready=states.filter((_,i)=>this.allowed(accounts[i].id)<=this.clock());
    if(ready.length)return ready.find(s=>s.status==='Collecting')??ready.find(s=>s.status==='Connected')??ready[0];
    if(!accounts.length&&this.capabilities.length)return {status:'Disconnected' as const};
    return states.find(state=>state.status==='Collecting')??states.find(state=>state.status==='Rate limited')??
      states.find(state=>state.status==='Restricted'||state.status==='Verification required'||state.status==='Session expired')??
      states.find(state=>state.status!=='Unsupported')??this.session('default').state;
  }
  get availabilityStatus(){return this.state.status;}
  get capabilities(){return this.session('default').capabilities;}
  get nextAllowedAt(){
    const assigned=this.assigned(this.store.lists.filter(list=>list.enabled));
    return Math.min(...this.active(assigned.size?assigned:undefined).map(({id})=>this.allowed(id)));
  }
  get nextPollAt(){return this.session('default').nextPollAt;}
  get nextLookupAt(){return this.session('default').nextLookupAt;}
  sync(){
    const configured=this.active().some(({id})=>Number.isFinite(this.allowed(id)));
    this.store.run("UPDATE data_sources SET configured=?,status=? WHERE id='session'",+configured,this.state.status);
    this.changed();
  }
  async collect(lists:Watchlist[],now:number,signal:AbortSignal,commit:CommitPage){
    const assigned=this.assigned(lists);
    const candidates=this.active(assigned).filter(({id})=>this.allowed(id)<=now);
    const previous=this.store.value<string|null>('twscrape:last-account-slot',null);
    const all=this.store.localAccounts;
    const previousOrder=all.findIndex(account=>account.id===previous);
    const selected=candidates.find(account=>all.findIndex(row=>row.id===account.id)>previousOrder)??candidates[0];
    this.lastSearch=undefined;
    if(!selected)return false;
    const {id}=selected;
    const task=lists.filter(list=>(list.accountSlot??'default')===id&&!this.store.value('account-unassigned:'+list.id,false));
    this.store.set('twscrape:last-account-slot',id);
    const success=await this.session(id).collect(task,now,signal,commit);
    if(success)this.lastSearch=id;
    this.sync();
    return success;
  }
  async refreshSignals(now:number,signal:AbortSignal){
    if(this.lastSearch)await this.session(this.lastSearch).refreshSignals(now,signal);
    this.sync();
  }
  async lookup(posts:Candidate[],now:number,signal:AbortSignal){
    const selected=posts.flatMap(post=>{
      const slot=post.collectionAccount??this.store.get<{slot:string}>('SELECT slot FROM account_posts WHERE namespace=? AND post_id=? ORDER BY first_seen_at,slot LIMIT 1',post.namespace,post.id)?.slot;
      return slot?[{slot,post}]:[];
    });
    const eligible=new Set(this.active().filter(({id})=>this.allowed(id)<=now).map(({id})=>id));
    const slot=selected.find(record=>eligible.has(record.slot))?.slot;
    if(!slot)return {posts:[],removed:[]};
    const result=await this.session(slot).lookup?.(selected.filter(record=>record.slot===slot).map(record=>record.post),now,signal);
    this.sync();
    return result??{posts:[],removed:[]};
  }
}
