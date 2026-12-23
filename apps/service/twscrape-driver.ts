import {X_MIN_POLL_SECONDS,type Candidate,type Watchlist} from '../../packages/contracts/index';
import {searchQueryTerms} from '../../packages/contracts/related-terms';
import {z} from 'zod';
import {CollectionFailure,collectionReasonHeader,type CollectionReason} from './collection-diagnostics';
import type {CollectionCredentials} from './desktop-ipc';
import {hash} from './storage';
import type {LiveReply,TwscrapeWorker} from './twscrape-worker';
import type {AuthorizedWebsiteDriver,BindingRenewal} from './website-session';

const binding=z.tuple([z.string().regex(/^[a-f0-9]{64}$/),z.string().regex(/^\d{1,25}$/)]);
type Attempt=Omit<LiveReply,'status'|'reason'>&{status:LiveReply['status']|409;reason?:CollectionReason};
const failures:Record<Exclude<CollectionCredentials['status'],'Connected'>,[Attempt['status'],CollectionReason]>={
  Disconnected:[409,'browser-disconnected'],'Check required':[409,'browser-unconfirmed'],
  'Profile confirmation required':[409,'browser-unconfirmed'],'Authentication required':[409,'browser-unconfirmed'],
  'Session expired':[401,'browser-expired'],'Verification required':[428,'browser-verification'],
  'Rate limited':[429,'browser-rate-limited'],Restricted:[403,'browser-restricted'],'Temporarily unavailable':[503,'desktop-unavailable'],
};
function parseBinding(grant:string){
  try {return binding.parse(JSON.parse(grant));} catch {return null;}
}

function queryBatches(lists:Watchlist[]){
  const terms=searchQueryTerms(lists);
  const queries:string[]=[];
  for(const term of terms){
    const current=queries.at(-1);
    if(current&&current.length+term.length+4<=450)queries[queries.length-1]=`${current} OR ${term}`;
    else queries.push(term);
  }
  return queries;
}

function candidate(item:Candidate,now=Date.now()){
  const {namespace,id,canonicalId,text,authorId,handle,displayName,language,createdAt,kind,metrics,media}=item;
  const post={namespace,id,canonicalId,text,authorId,handle,displayName,language,createdAt,kind,metrics,...(media?{media}:{})};
  return {...post,observedAt:now,observation:'twscrape:'+hash(JSON.stringify(post)),authorCreatedAt:item.authorCreatedAt,authorPostCount:item.authorPostCount};
}

type Credentials=(signal:AbortSignal)=>Promise<CollectionCredentials>;
export function twscrapeDriver(worker:Pick<TwscrapeWorker,'live'>,db:string,credentials:Credentials,
  permission?:()=>AbortSignal|undefined,slot?:string):AuthorizedWebsiteDriver{
  async function desktopSession(signal:AbortSignal){
    const session=await credentials(signal).catch(()=>{signal.throwIfAborted();return null;});
    if(!session)return {failure:{status:503,reason:'desktop-unavailable'} as const};
    if(session.status!=='Connected'){
      const [status,reason]=failures[session.status];
      return {failure:{status,reason:session.reason??reason}};
    }
    return {session};
  }
  async function request(operation:string,session:Extract<CollectionCredentials,{status:'Connected'}>,options:object,signal:AbortSignal):Promise<LiveReply>{
    signal.throwIfAborted();
    const {handle,authToken,csrfToken}=session;
    return worker.live(operation,db,{handle,authToken,csrfToken},options,signal,slot).catch(()=>{
      signal.throwIfAborted();
      return {status:503,reason:'worker-unavailable'};
    });
  }
  async function verifyProfile(session:Extract<CollectionCredentials,{status:'Connected'}>,signal:AbortSignal){
    const profile=await request('profile',session,{},signal);
    if(profile.status!==200)throw new CollectionFailure(profile.status,profile.reason??'collection-request-failed',
      profile.retryAt?`Collection is paused until ${new Date(profile.retryAt).toISOString()}.`:'X did not validate collection. Check the X account window.',profile.retryAt);
    if(!profile.id||!profile.handle)throw new CollectionFailure(503,'worker-profile-unavailable','X did not return the account profile.');
    if(profile.handle.toLowerCase()!==session.handle.toLowerCase())
      throw new CollectionFailure(409,'profile-mismatch','The collection profile differs from the confirmed X profile.');
    return profile.id;
  }
  async function run(operation:string,options:object,signal:AbortSignal,grant:string,renew?:BindingRenewal):Promise<Attempt>{
    signal=withPermission(signal);
    const parsed=parseBinding(grant);
    if(!parsed)return {status:409,reason:'grant-invalid'};
    const [fingerprint,accountId]=parsed;
    if(renew&&accountId!==renew.accountId)return {status:409,reason:'grant-invalid'};
    const {session,failure}=await desktopSession(signal);
    if(failure)return failure;
    if(fingerprint!==session.fingerprint){
      if(!renew)return {status:409,reason:'grant-binding-changed'};
      if(renew.handle.toLowerCase()!==session.handle.toLowerCase()||await verifyProfile(session,signal)!==accountId)
        return {status:409,reason:'profile-mismatch'};
      await renew.save(JSON.stringify([session.fingerprint,accountId]));
    }
    return request(operation,session,{...options,accountId},signal);
  }
  function response(result:Attempt,body?:object){
    const headers=new Headers();
    if(result.pages)headers.set('x-monitor-pages',JSON.stringify(result.pages));
    if(result.retryAt)headers.set('x-rate-limit-reset',String(Math.ceil(result.retryAt/1000)));
    if(result.reason)headers.set(collectionReasonHeader,result.reason);
    return body?Response.json(body,{status:result.status,headers}):new Response(null,{status:result.status,headers});
  }
  function withPermission(signal:AbortSignal){
    if(!permission)return signal;
    const allowed=permission();
    if(!allowed||allowed.aborted)throw new DOMException('Automatic collection is disabled.','AbortError');
    return AbortSignal.any([signal,allowed]);
  }
  return {
    // This is the local permission acknowledgement. X controls actual access.
    get authorizationReference(){return !permission||permission()?'local-collection-consent':'';},
    minPollMs:X_MIN_POLL_SECONDS*1000,
    capabilities:['Latest search','Search pagination','Post engagement refresh','Following (up to 100 accounts)'],
    async authorizeInteractively(signal){
      signal=withPermission(signal);
      const {session,failure}=await desktopSession(signal);
      if(failure)throw new CollectionFailure(failure.status,failure.reason,failure.status===409
        ?'Open the existing X account window, then reconnect collection.'
        :'Check your authenticated X session and try again.');
      const {handle,fingerprint,expiresAt}=session;
      const accountId=await verifyProfile(session,signal);
      return {handle,expiresAt,accountId,opaqueGrant:JSON.stringify([fingerprint,accountId])};
    },
    incremental:!!slot,
    async search(grant,lists,cursor,signal,since,renew,planned){
      const queries=planned?[planned]:queryBatches(lists);
      if(!queries.length)return Response.json({items:[],next:null});
      const index=cursor!==null&&/^\d{1,6}$/.test(cursor)&&+cursor<queries.length?+cursor:0;
      const query=since===undefined?queries[index]:`(${queries[index]}) since:${new Date(since).toISOString().slice(0,10)}`;
      const result=await run('search',{query},signal,grant,renew);
      if(result.status!==200||!result.items)return response(result.status===200?{status:503,reason:'upstream-response-invalid'}:result);
      const next=queries.length>1?String((index+1)%queries.length):null;
      return response(result,{items:result.items.map(post=>candidate(post)),next});
    },
    async lookup(grant,posts,signal,renew){
      const result=await run('lookup',{ids:posts.slice(0,3).map(post=>post.id)},signal,grant,renew);
      if(result.status!==200||!result.items)return response(result.status===200?{status:503,reason:'upstream-response-invalid'}:result);
      return response(result,{items:result.items.map(post=>candidate(post)),next:null});
    },
    async following(grant,signal,renew){
      const result=await run('following',{},signal,grant,renew);
      if(result.status!==200||!result.following)return response(result.status===200?{status:503,reason:'upstream-response-invalid'}:result);
      return response(result,{following:result.following});
    },
  };
}
