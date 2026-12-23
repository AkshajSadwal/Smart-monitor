import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createApi} from '../apps/service/api';
import type {CollectionDiagnostics} from '../apps/service/collection-diagnostics';
import {type Vault} from '../apps/service/credential-store';
import type {CollectionCredentials} from '../apps/service/desktop-ipc';
import {LocalAccounts} from '../apps/service/local-accounts';
import {Monitor} from '../apps/service/monitor';
import {Store} from '../apps/service/storage';
import {twscrapeDriver} from '../apps/service/twscrape-driver';
import {WebsiteSession,type AuthorizedWebsiteDriver} from '../apps/service/website-session';
import {unknownMetrics,watchlist,type BrowserAccount,type Candidate,type SourceInfo} from '../packages/contracts/index';

const initial=Date.parse('2026-11-24T12:00:00Z'),host='127.0.0.1:43123',origin='http://'+host;
const signal=new AbortController().signal;
const candidate:Candidate={namespace:'x',id:'110000000000000001',canonicalId:'110000000000000001',text:'SQLite release candidate',authorId:'42',
  handle:'fixture',displayName:null,language:'en',createdAt:initial-1000,kind:'original',metrics:{...unknownMetrics,likes:12},observedAt:initial,observation:'fixture'};
const response=(body:unknown,status=200,headers?:HeadersInit)=>new Response(JSON.stringify(body),{status,headers});
function credentials(){
  const values=new Map<string,string>();
  const vault:Vault={get:async k=>values.get(k)??null,set:async(k,v)=>{values.set(k,v);},remove:async k=>{values.delete(k);}};
  return {vault,values};
}

test('disconnect clears the slot grant even after a crash before SQLite recorded the connection',async()=>{
  const store=new Store(':memory:'),{vault,values}=credentials();
  try{
    values.set('website-grant','orphaned-fixture-binding');
    store.run("UPDATE data_sources SET account_id='56' WHERE id='session'");
    store.run("INSERT INTO account_relationships VALUES ('session','56','12','following',1,?),('session','57','12','following',1,?)",initial,initial);
    await new WebsiteSession(store,vault).disconnect();
    assert.equal(values.size,0);
    assert.deepEqual(store.all('SELECT account_id FROM account_relationships'),[{account_id:'57'}]);
  }finally{store.close();}
});

test('twscrape binds the confirmed account, ingests search, and schedules following and engagement independently',async()=>{
  const store=new Store(':memory:'),{vault,values}=credentials();
  let now=initial,fingerprint='a'.repeat(64),profileId='56',browserDeadline=initial+86_400_000;
  const operations:string[]=[];
  const failures:Parameters<CollectionDiagnostics>[]=[];
  const driver=twscrapeDriver({async live(operation,_db,account,options){
    operations.push(operation);
    assert.equal(account.handle,'fixture');
    switch(operation){
      case 'profile':return {status:200,id:profileId,handle:'fixture'};
      case 'search':
        assert.equal((options as {query:string}).query,'sqlite OR "release candidate"');
        return {status:200,items:[{...candidate,namespace:'x',media:null}]};
      case 'following':
        assert.equal((options as {accountId:string}).accountId,'56');
        return {status:200,following:['42']};
      case 'lookup':return {status:200,items:[{...candidate,namespace:'x',metrics:{...candidate.metrics,likes:81},media:null}]};
      default:throw new Error(operation);
    }
  }},'fixture',async()=>({status:'Connected',handle:'fixture',expiresAt:browserDeadline,fingerprint,authToken:'fixture-token',csrfToken:'fixture-csrf'}));
  const connection=new WebsiteSession(store,vault,driver,()=>now,'default',false,(...event)=>failures.push(event));
  const monitor=new Monitor(store,()=>now,async()=>'submitted',undefined,connection);
  store.saveList(watchlist.parse({name:'SQLite',terms:[{kind:'word',text:'SQLite',direction:'include'},
    {kind:'phrase',text:'release candidate',direction:'include'}]}),now);
  try{
    await connection.connect(signal);
    assert.doesNotMatch(values.get('website-grant')??'',/fixture-token|fixture-csrf/);
    store.run('UPDATE data_sources SET active=0 WHERE active=1');
    store.run("UPDATE data_sources SET active=1 WHERE id='session'");
    monitor.pause(false);
    await monitor.tick();
    assert.deepEqual(operations,['profile','search','following']);
    assert.equal(store.count("SELECT count(*) n FROM account_relationships WHERE account_id='56' AND author_id='42'"),1);
    assert.equal(store.matches('x',candidate.id).length,1);
    await connection.refreshSignals(now+1,signal);
    assert.equal(await connection.collect(store.lists,now+119_999,signal,()=>assert.fail()),false);
    assert.equal(operations.length,3);
    now+=15*60_000;
    assert.equal((await connection.lookup!([candidate],now,signal)).posts[0].metrics.likes,81);
    assert.equal((await connection.lookup!([candidate],now+1,signal)).posts.length,0);
    fingerprint='b'.repeat(64);
    browserDeadline+=86_400_000;
    assert.equal(await connection.collect(store.lists,now,signal,posts=>assert.equal(posts.length,1)),true);
    assert.deepEqual(failures,[['grant','grant-binding-renewed',200]]);
    assert.deepEqual(operations,['profile','search','following','lookup','profile','search']);
    assert.deepEqual(JSON.parse(values.get('website-grant')!),[fingerprint,'56']);
    assert.equal(connection.state.expiresAt,initial+86_400_000);
    now+=120_000;
    fingerprint='c'.repeat(64);
    profileId='88';
    assert.equal(await connection.collect(store.lists,now,signal,()=>assert.fail()),false);
    assert.equal(connection.state.status,'Reconnect required');
    assert.deepEqual(failures.at(-1),['search','profile-mismatch',409]);
    assert.deepEqual(operations.slice(-2),['search','profile']);
    assert.deepEqual(JSON.parse(values.get('website-grant')!),['b'.repeat(64),'56']);
  }finally{await monitor.stop();store.close();}
});

test('a poll waits for setup and search capacity across both rolling windows without spending requests',async()=>{
  const store=new Store(':memory:'),{vault}=credentials();
  const minute=60_000,day=1440*minute;
  let now=initial,calls=0;
  const session=new WebsiteSession(store,vault,{
    authorizationReference:'fixture',minPollMs:120_000,
    authorizeInteractively:async()=>({handle:'fixture',opaqueGrant:'fixture',expiresAt:now+day}),
    search:async()=>{calls++;return response({items:[],next:null});},
  },()=>now);
  try{
    await session.connect(signal);
    const batch=Array.from({length:39},(_,i)=>initial-45*minute+i*400);
    store.set('twscrape:requests',batch);
    assert.equal(session.nextPollAt,0);
    const ops=batch.map((t,i)=>[t,i<36?'support':i===36?'retry':'search']);
    store.set('twscrape:operations',ops);
    assert.equal(session.nextPollAt,batch[17]+60*minute);
    assert.equal(await session.collect([],now,signal,()=>assert.fail()),false);
    assert.equal(calls,0);
    assert.deepEqual(store.value('twscrape:requests',[]),batch);
    // A later failed setup must not replace the cost estimate. Daily capacity returns last.
    const failed=Array.from({length:21},(_,i)=>initial-10*minute+i*100);
    const earlier=Array.from({length:540},(_,i)=>initial-day+20*minute+i*120_000);
    store.set('twscrape:operations',[...ops,...failed.map(t=>[t,'support'])]);
    store.set('twscrape:requests',[...earlier,...batch,...failed]);
    assert.equal(session.nextPollAt,earlier[38]+day);
    now=session.nextPollAt;
    store.set('twscrape:hold',now+minute);
    assert.equal(await session.collect([],now,signal,()=>assert.fail()),false);
    assert.equal(calls,0);
    now+=minute;
    assert.equal(await session.collect([],now,signal,()=>{}),true);
    assert.equal(calls,1);
    assert.equal(store.value('twscrape:hold',0),now);
  }finally{store.close();}
});

test('without search history a full ledger defers the worker and failures wait for the next interval',async()=>{
  const store=new Store(':memory:'),{vault}=credentials();
  const hour=3600_000,interval=2700_000;
  let now=initial,calls=0;
  const session=new WebsiteSession(store,vault,{
    authorizationReference:'fixture',minPollMs:120_000,
    authorizeInteractively:async()=>({handle:'fixture',opaqueGrant:'fixture',expiresAt:now+24*hour}),
    search:async()=>{calls++;return new Response(null,{status:503});},
  },()=>now,'default',true);
  const monitor=new Monitor(store,()=>now,async()=>'submitted',undefined,session);
  try{
    store.saveList(watchlist.parse({name:'SQLite',terms:[{kind:'word',text:'SQLite',direction:'include'}]}),now);
    store.set('preferences',{...store.settings,intervalSeconds:2700});
    await session.connect(signal);
    store.run('UPDATE data_sources SET active=0 WHERE active=1');
    store.run("UPDATE data_sources SET active=1 WHERE id='session'");
    monitor.pause(false);
    const stamps=Array.from({length:60},(_,i)=>initial-interval+i*100);
    store.set('twscrape:requests',stamps);
    assert.equal(monitor.status.nextDue,stamps[3]+hour);
    await monitor.tick();
    now=stamps[2]+hour;
    await monitor.tick();
    assert.equal(calls,0);
    now=stamps[3]+hour;
    await monitor.tick();
    assert.equal(calls,1);
    assert.equal(monitor.status.nextDue,now+interval);
    now+=interval-1;
    await monitor.tick();
    assert.equal(calls,1);
    assert.deepEqual(store.value('twscrape:requests',[]),stamps);
  }finally{await monitor.stop();store.close();}
});

test('saved slots resume independently after restart and only a rejected grant expires',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'x-monitor-accounts-'));
  const path=join(directory,'monitor.sqlite');
  let store=new Store(path),time=initial,second:string;
  const first=credentials(),other=credentials();
  const failures:[string,...Parameters<CollectionDiagnostics>][]=[];
  const searches:string[]=[];
  const profiles:string[]=[];
  let secondFingerprint='b'.repeat(64),secondReply:CollectionCredentials|undefined,firstRejected=false;
  function session(slot:string){
    const primary=slot==='default',handle=primary?'first':'second',id=primary?'56':'57';
    const vault=primary?first.vault:other.vault;
    const driver=twscrapeDriver({async live(operation,_db,account,options){
      assert.equal(account.handle,handle);
      if(operation==='profile'){profiles.push(slot);return {status:200,id,handle};}
      assert.equal(operation,'search');
      assert.equal((options as {accountId:string}).accountId,id);
      searches.push(slot);
      if(primary&&firstRejected)return {status:401,reason:'upstream-auth-rejected'};
      return {status:200,items:[{...candidate,namespace:'x',media:null}]};
    }},path,async()=>{
      assert.equal(accounts.remembered(slot),true);
      return (!primary&&secondReply)||{status:'Connected',handle,expiresAt:initial+86_400_000,
        fingerprint:primary?'a'.repeat(64):secondFingerprint,authToken:'private-auth-fixture',csrfToken:'private-csrf-fixture'};
    });
    return new WebsiteSession(store,vault,driver,()=>time,slot,true,(...event)=>failures.push([slot,...event]));
  }
  const browser=async(_action:unknown,_remembered:boolean,slot:string):Promise<BrowserAccount>=>
    ({status:'Connected',persistent:true,handle:slot==='default'?'first':'second'});
  let accounts=new LocalAccounts(store,session,browser,undefined,()=>time);
  try{
    second=accounts.add(time).id;
    const lists=['default',second].map((slot,index)=>store.saveList(watchlist.parse({
      name:'Slot '+index,accountSlot:slot,terms:[{kind:'word',text:'SQLite',direction:'include'}],
    }),time));
    for(const slot of ['default',second]){
      await accounts.browser(slot,{action:'check'});
      await accounts.connect(slot,signal);
    }
    store.close();
    secondFingerprint='c'.repeat(64);
    store=new Store(path);
    accounts=new LocalAccounts(store,session,browser,undefined,()=>time);
    assert.deepEqual(accounts.accounts.map(account=>[account.id,account.browser.status,account.collection]),
      [['default','Check required','Connected'],[second,'Check required','Connected']]);
    const committed:string[]=[];
    const commit=(items:Candidate[])=>committed.push(...items.map(item=>item.collectionAccount!));
    assert.ok(await accounts.collect(lists,time,signal,commit));
    time+=300_000;
    assert.ok(await accounts.collect(lists,time,signal,commit));
    assert.deepEqual(committed,['default',second]);
    const firstState=store.value('website:state',{});
    store.set('website:state',{...firstState,status:'Temporarily unavailable',retryAt:time-1,failureReason:'worker-unavailable'});
    assert.equal(accounts.state.status,'Connected');
    assert.equal(accounts.accounts[0].collection,'Temporarily unavailable');
    assert.equal(accounts.accounts[1].collection,'Connected');
    store.set('website:state',firstState);
    assert.deepEqual(profiles,['default',second,second]);
    assert.deepEqual(JSON.parse(other.values.get('website-grant')!),[secondFingerprint,'57']);
    assert.deepEqual(JSON.parse(first.values.get('website-grant')!),['a'.repeat(64),'56']);
    time+=300_000;
    firstRejected=true;
    assert.equal(await accounts.collect(lists,time,signal,commit),false);
    assert.equal(accounts.accounts[0].collection,'Session expired');
    assert.equal(accounts.accounts[1].collection,'Connected');
    time+=300_000;
    assert.ok(await accounts.collect(lists,time,signal,commit));
    assert.equal(accounts.state.status,'Connected');
    time+=300_000;
    secondReply={status:'Authentication required',reason:'browser-csrf-missing'};
    assert.equal(await accounts.collect(lists,time,signal,commit),false);
    assert.equal(accounts.accounts[1].collection,'Reconnect required');
    assert.deepEqual(searches,['default',second,'default',second]);
    assert.deepEqual(failures,[[second,'grant','grant-binding-renewed',200],['default','search','upstream-auth-rejected',401],
      [second,'search','browser-csrf-missing',409]]);
    assert.doesNotMatch(JSON.stringify(failures),/private-(auth|csrf)-fixture/);
    store.close();
    store=new Store(path);
    accounts=new LocalAccounts(store,session,browser,undefined,()=>time);
    assert.deepEqual(accounts.accounts.map(account=>account.collection),['Session expired','Reconnect required']);
    assert.equal(accounts.nextAllowedAt,Infinity);
    store.set('website:state',{status:'Session expired',handle:'first',expiresAt:initial+86_400_000});
    assert.equal(accounts.accounts[0].collection,'Reconnect required');
    assert.equal(accounts.nextAllowedAt,Infinity);
    store.set('website:state',{status:'Connected',handle:'first',expiresAt:initial+86_400_000});
    time=initial+86_400_000;
    assert.equal(accounts.accounts[0].collection,'Session expired');
    assert.equal(accounts.nextAllowedAt,Infinity);
    assert.deepEqual(failures.at(-1),['default','grant','grant-deadline',401]);
  }finally{
    store.close();
    rmSync(directory,{force:true,recursive:true});
  }
});

test('live feed returns verified twscrape previews and preserves the cache policy on identical observations',async()=>{
  const store=new Store(':memory:');
  let now=initial;
  const monitor=new Monitor(store,()=>now);
  const {api,setOrigin}=createApi(monitor,{profile:'test',controlToken:'fixture-control',stop:()=>{},erase:async()=>{}});
  setOrigin(origin);
  const list=store.saveList(watchlist.parse({name:'SQLite',terms:[{kind:'word',text:'SQLite',direction:'include'}]}),now);
  const live:Candidate={...candidate,collector:'session',displayName:'SQLite News',observation:'website:twscrape:fixture',
    metrics:{...candidate.metrics,replies:0,quotes:2},media:[{kind:'photo',url:null,width:640,height:480,alt:'Fixture photo',durationMs:null}]};
  const historical={...live,id:'22',canonicalId:'22',observation:'historical-source',text:'SQLite historical text'};
  try{
    monitor.ingest(live,[list],now,false,true);
    monitor.ingest(historical,[list],now,false,true);
    const boot=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'fixture-control'},payload:{}});
    const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(boot.json().url).hash.slice(6)}});
    const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
    const feed=(await api.inject({url:'/api/v1/posts?collector=session',headers})).json().items;
    const result=feed.find((post:Candidate)=>post.id===live.id);
    assert.equal(result.preview,'local-collection');
    assert.equal(result.text,live.text);
    assert.equal(result.displayName,'SQLite News');
    assert.equal(result.handle,'fixture');
    assert.equal(result.metrics.replies,0);
    assert.equal(result.metrics.views,null);
    assert.equal(result.originalUrl,`https://x.com/i/web/status/${live.id}`);
    assert.deepEqual(result.media,live.media);
    const retained=feed.find((post:Candidate)=>post.id===historical.id);
    assert.equal(retained.preview,'metadata');
    assert.equal(retained.text,null);
    assert.equal(retained.handle,null);
    const detail=async()=>(await api.inject({url:`/api/v1/posts/x/${live.id}`,headers})).json();
    now+=24*3_600_000+1;
    assert.equal((await detail()).preview,'stale');
    assert.equal((await detail()).text,null);
    monitor.ingest({...live,observedAt:now},[list],now,false,true);
    assert.equal((await detail()).text,live.text);
    assert.equal((await detail()).snapshots.length,1);
  }finally{await api.close();store.close();}
});

test('global pause aborts active collection, preserves the earliest next search, and exposes rolling usage',async()=>{
  const store=new Store(':memory:'),{vault}=credentials();
  let now=initial,searches=0;
  const hour=3_600_000;
  let start!:(signal:AbortSignal)=>void,finish!:(response:Response)=>void;
  const started=new Promise<AbortSignal>(resolve=>{start=resolve;});
  const pending=new Promise<Response>(resolve=>{finish=resolve;});
  const account=new WebsiteSession(store,vault,{
    authorizationReference:'fixture-only',minPollMs:120_000,
    authorizeInteractively:async()=>({handle:'fixture',opaqueGrant:'fixture',expiresAt:initial+hour}),
    search:async(_grant,_lists,_cursor,request)=>{searches++;start(request);return pending;},
  },()=>now);
  const monitor=new Monitor(store,()=>now,async()=>assert.fail('Cancelled collection dispatched an alert'),undefined,account);
  const {api,setOrigin}=createApi(monitor,{profile:'test',controlToken:'fixture-control',stop:()=>{},erase:async()=>{},website:account,
    twscrape:{status:async()=>({status:'Ready',version:'0.21.1',limits:{hour:60,day:600}}),normalize:async()=>[]}});
  setOrigin(origin);
  try{
    await account.connect(signal);
    store.run('UPDATE data_sources SET active=0 WHERE active=1');
    store.run("UPDATE data_sources SET active=1 WHERE id='session'");
    store.saveList(watchlist.parse({name:'SQLite',terms:[{kind:'word',text:'SQLite',direction:'include'}]}),now);
    store.set('twscrape:requests',[now-86400000,now-hour,now-hour+1,now-1]);
    const boot=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'fixture-control'},payload:{}});
    const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(boot.json().url).hash.slice(6)}});
    const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
    const source=async()=>(await api.inject({url:'/api/v1/sources',headers})).json<SourceInfo[]>().find(item=>item.id==='session')!;
    assert.equal((await source()).pythonWorker,'Ready for live collection (twscrape 0.21.1)');
    assert.deepEqual((await source()).requestUsage,{hour:{used:2,limit:60},day:{used:3,limit:600},heldUntil:null});
    now++;
    assert.equal((await source()).requestUsage?.hour.used,1);
    store.set('twscrape:hold',now+600_000);
    assert.equal((await source()).requestUsage?.heldUntil,now+600_000);
    store.set('twscrape:hold',0);
    assert.equal(monitor.status.intervalSeconds,300);
    const interval=(intervalSeconds:number)=>api.inject({method:'PATCH',url:'/api/v1/settings',headers:{...headers,'if-match':'0'},payload:{intervalSeconds}});
    assert.equal((await interval(119)).json().error.code,'X_POLL_INTERVAL');
    assert.equal((await interval(180)).json().intervalSeconds,180);
    const pause=(paused:boolean)=>api.inject({method:'PUT',url:'/api/v1/monitor',headers,payload:{paused}});
    await pause(false);
    const flight=monitor.tick();
    const request=await started;
    assert.equal(monitor.status.status,'Collecting');
    assert.equal(monitor.status.nextDue,null);
    assert.equal((await pause(true)).json().nextDue,null);
    assert.ok(request.aborted);
    finish(response({items:[candidate],next:null}));
    await flight;
    await monitor.tick();
    assert.equal(store.row('x',candidate.id),undefined);
    assert.equal(searches,1);
    assert.equal((await pause(false)).json().nextDue,now+120_000);
  }finally{await monitor.stop();await api.close();store.close();}
});

test('an authorized session fixture persists the cursor and dispatches through the actual monitor',async()=>{
  const store=new Store(':memory:'),{vault,values}=credentials();
  let time=initial,dispatches=0,handle='fixture';
  const cursors:(string|null)[]=[];
  const driver:AuthorizedWebsiteDriver={
    authorizationReference:'fixture-only',
    authorizeInteractively:async()=>({handle,opaqueGrant:'test-local-grant',expiresAt:time+3_600_000}),
    async search(grant,lists,cursor){
      assert.equal(grant,'test-local-grant');
      assert.deepEqual(lists[0].terms.map(term=>term.text),['SQLite','release candidate']);
      cursors.push(cursor);
      if(cursors.length===2)return response({},429,{'retry-after':'120'});
      if(cursors.length===3)return response({},401);
      if(cursors.length===4)return response({items:[{...candidate,metrics:'invalid'}],next:'discard'});
      return response({items:[{...candidate,observedAt:time,observation:String(time)}],next:'next-page'});
    },
  };
  try {
    const unavailable=new WebsiteSession(store,vault);
    assert.equal(unavailable.state.status,'Unsupported');
    await assert.rejects(()=>unavailable.connect(signal),/approved X integration/);
    assert.equal(await unavailable.collect([],time,signal,()=>assert.fail()),false);
    let account=new WebsiteSession(store,vault,driver,()=>time);
    await account.connect(signal);
    assert.equal(values.get('website-grant'),'test-local-grant');
    assert.equal(store.count("SELECT count(*) n FROM settings WHERE value_json LIKE '%test-local-grant%'"),0);
    store.saveList(watchlist.parse({name:'SQLite',mode:'ALL',terms:[
      {kind:'word',text:'SQLite',direction:'include'},{kind:'phrase',text:'release candidate',direction:'include'},
    ],standard:20,immediate:30}),time);
    store.run('UPDATE data_sources SET active=0 WHERE active=1');
    store.run("UPDATE data_sources SET active=1 WHERE id='session'");
    const monitor=()=>new Monitor(store,()=>time,async()=>{dispatches++;return 'submitted';},undefined,account);
    let app=monitor();
    app.pause(false);
    await app.tick();
    assert.equal(store.matches('x',candidate.id).length,1);
    assert.equal(store.candidate(store.row('x',candidate.id)!).metrics.views,null);
    assert.equal(dispatches,1);
    account=new WebsiteSession(store,vault,driver,()=>time);
    app=monitor();
    time+=300_000;
    await app.tick();
    assert.equal(account.state.status,'Rate limited');
    assert.equal(store.value('next:session',0),time+120_000);
    time+=119_000;
    await app.tick();
    assert.equal(cursors.length,2);
    time+=1000;
    await app.tick();
    assert.equal(account.state.status,'Session expired');
    time+=300_000;
    await app.tick();
    assert.equal(cursors.length,3);
    await account.connect(signal);
    await app.tick();
    assert.equal(account.state.status,'Temporarily unavailable');
    time+=60_000;
    await app.tick();
    assert.deepEqual(cursors,[null,'next-page','next-page','next-page','next-page']);
    assert.equal(account.state.status,'Temporarily unavailable','repeated cursor cannot be committed');
    handle='different_account';
    await account.connect(signal);
    await app.tick();
    assert.equal(cursors.at(-1),null);
    assert.equal(dispatches,1);
    assert.equal(store.count('SELECT count(*) n FROM posts'),1);
    await account.disconnect();
    assert.equal(account.state.status,'Authentication required');
    assert.equal(values.size,0);
    assert.equal(store.active.id,'mock');
    assert.equal(store.paused,true);
  } finally {store.close();}
});

test('session check classifies verification, restrictions and unexpected network failures',async()=>{
  const store=new Store(':memory:'),{vault}=credentials();
  let status=428,time=initial;
  const account=new WebsiteSession(store,vault,{
    authorizationReference:'fixture-only',
    authorizeInteractively:async()=>({handle:'fixture',opaqueGrant:'saved-on-device',expiresAt:time+600_000}),
    async search(){
      if(status===500)throw new Error('fixture private transport payload');
      return response({},status);
    },
  },()=>time);
  try {
    for(const [code,expected] of [[428,'Verification required'],[403,'Restricted'],[500,'Temporarily unavailable']] as const){
      status=code;
      await account.connect(signal);
      assert.equal(await account.collect([],time,signal,()=>assert.fail()),false);
      assert.equal(account.state.status,expected);
      assert.equal(store.count("SELECT count(*) n FROM settings WHERE value_json LIKE '%private transport%'"),0);
      time+=60_000;
    }
  } finally {store.close();}
});

test('desktop sign-in returns metadata only and leaves session collection unsupported',async()=>{
  const store=new Store(':memory:'),monitor=new Monitor(store);
  store.set('session:browser',{status:'Connected',persistent:true,handle:'old_unbound'});
  let report:BrowserAccount={status:'Disconnected',persistent:false};
  const {api,setOrigin}=createApi(monitor,{profile:'fixture',controlToken:'fixture-control',stop:()=>{},erase:async()=>{},
    website:new WebsiteSession(store,credentials().vault),
    browserAccount:async action=>{
      if(action.action==='open')report={status:'Authentication required',persistent:action.remember};
      if(action.action==='confirm')report={status:'Connected',persistent:true,handle:'fixture_user'};
      if(action.action==='disconnect')report={status:'Disconnected',persistent:false};
      return report;
    },
  });
  setOrigin(origin);
  try {
    const bootstrap=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'fixture-control'}});
    const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(bootstrap.json().url).hash.slice(6)}});
    const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
    const url='/api/v1/sources/session/browser';
    const send=(payload:unknown)=>api.inject({method:'POST',url,headers,payload:payload as object});
    const restored=(await api.inject({url:'/api/v1/sources',headers})).json<SourceInfo[]>().find(source=>source.id==='session')!;
    assert.equal(restored.account,null);
    assert.equal(restored.browser?.status,'Check required');
    assert.deepEqual(store.value('session:browser',null),{persistent:true});
    assert.equal((await api.inject({method:'POST',url,headers:{host,origin},payload:{action:'check'}})).statusCode,401);
    assert.equal((await send({action:'open',remember:true,cookies:'rejected'})).statusCode,400);
    assert.deepEqual((await send({action:'open',remember:true})).json(),{status:'Authentication required',persistent:true});
    report={status:'Profile confirmation required',persistent:true};
    assert.deepEqual((await send({action:'check'})).json(),report);
    assert.equal((await send({action:'confirm',handle:'user_input'})).statusCode,400);
    assert.deepEqual((await send({action:'confirm'})).json(),{status:'Connected',persistent:true,handle:'fixture_user'});
    const sources=(await api.inject({url:'/api/v1/sources',headers})).json<SourceInfo[]>();
    assert.equal(sources.find(source=>source.id==='session')?.status,'Unsupported');
    const collection=await api.inject({method:'POST',url:'/api/v1/sources/session/connect',headers});
    assert.equal(collection.statusCode,403);
    assert.equal(collection.json().error.code,'WEBSITE_PERMISSION_REQUIRED');
    assert.equal(sources.find(source=>source.id==='session')?.account,'fixture_user');
    assert.deepEqual(store.value('session:browser',null),{persistent:true});
    store.run("UPDATE data_sources SET configured=1 WHERE id='session'");
    const stale=(await api.inject({url:'/api/v1/sources',headers})).json<SourceInfo[]>().find(source=>source.id==='session')!;
    assert.equal(stale.configured,false);
    assert.equal((await api.inject({method:'PUT',url:'/api/v1/sources/session/active',headers})).statusCode,409);
    assert.deepEqual((await send({action:'disconnect'})).json(),{status:'Disconnected',persistent:false});
  } finally {await api.close();store.close();}
});


test('rate-limit deadline survives resume and rescheduling; expired cursors restart safely',async()=>{
  const store=new Store(':memory:'),{vault}=credentials();
  let time=initial;
  const cursors:(string|null)[]=[];
  const account=new WebsiteSession(store,vault,{
    authorizationReference:'fixture-only',
    authorizeInteractively:async()=>({handle:'fixture',opaqueGrant:'local-test',expiresAt:initial+3_600_000}),
    async search(_grant,_lists,cursor){
      cursors.push(cursor);
      if(cursors.length===1)return response({items:[candidate],next:'expired-cursor'});
      if(cursors.length===2)return response({},429,{'retry-after':'120'});
      if(cursors.length===3)return response({},410);
      return response({items:[candidate],next:null});
    },
  },()=>time);
  try{
    await account.connect(signal);
    store.saveList(watchlist.parse({name:'SQLite',terms:[{kind:'word',text:'SQLite',direction:'include'}]}),time);
    store.run("UPDATE data_sources SET active=0 WHERE id='mock'");
    store.run("UPDATE data_sources SET active=1 WHERE id='session'");
    const app=new Monitor(store,()=>time,async()=> 'submitted',undefined,account);
    app.pause(false);
    await app.tick();
    time+=300_000;
    await app.tick();
    const deadline=time+120_000;
    app.pause(true);
    app.pause(false);
    store.set('next:session',time); // watchlist or interval edit
    assert.equal(app.status.nextDue,deadline);
    await app.tick();
    assert.equal(cursors.length,2);
    time=deadline;
    await app.tick();
    assert.equal(account.state.status,'Temporarily unavailable');
    time+=60_000;
    await app.tick();
    assert.deepEqual(cursors,[null,'expired-cursor','expired-cursor',null]);
    assert.equal(store.count('SELECT count(*) n FROM posts'),1);
    time=initial+3_600_000;
    assert.equal(app.status.status,'Session expired');
    assert.equal(app.status.nextDue,null);
    await app.tick();
    assert.equal(cursors.length,4);
  }finally{store.close();}
});

test('aborting a stalled session response cannot commit posts or a cursor',async()=>{
  const store=new Store(':memory:'),{vault}=credentials();
  const controller=new AbortController();
  let entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const account=new WebsiteSession(store,vault,{
    authorizationReference:'fixture-only',
    authorizeInteractively:async()=>({handle:'fixture',opaqueGrant:'local-test',expiresAt:initial+600_000}),
    async search(){return new Response(new ReadableStream<Uint8Array>({pull(){entered();}}));},
  },()=>initial);
  try{
    await account.connect(signal);
    const collection=account.collect([],initial,controller.signal,()=>assert.fail('Aborted page was committed'));
    await started;
    controller.abort();
    assert.equal(await collection,false);
    assert.equal(account.state.status,'Connected');
    assert.equal(store.count("SELECT count(*) n FROM settings WHERE key LIKE 'website:cursor:%'"),0);
  }finally{store.close();}
});

test('production query protocol counts raw, stale, repeated, unmatched and updated posts once',async t=>{
  const store=new Store(':memory:'),{vault}=credentials();
  let now=initial,index=0;
  const driver=twscrapeDriver({async live(operation,_file,_account,options){
    if(operation==='profile')return {status:200,id:'56',handle:'fixture'};
    const item=(id:string,text:string)=>({...candidate,id,canonicalId:id,namespace:'x' as const,text,media:null});
    const query=(options as {query:string}).query;
    if(index++)assert.match(query,/since_id:3/);
    store.set('twscrape:operations',[[now,'support'],[now+1,'search']]);
    const pages={attempted:1,received:1,raw:4,repeated:1,limited:false};
    if(index===3)return {status:200,items:[],pages:{...pages,raw:0,repeated:0}};
    if(index===4)return {status:403,reason:'upstream-restricted',pages:{...pages,raw:0,repeated:0,received:0}};
    return {status:200,pages,items:[item('1','SQLite release '+index),item('2','unrelated material'),
      {...item('3','SQLite'),createdAt:initial-8*86400000}]};
  }},'fixture',async()=>({status:'Connected',handle:'fixture',expiresAt:initial+86400000,fingerprint:'a'.repeat(64),authToken:'fixture',csrfToken:'fixture'}),undefined,'default');
  const connection=new WebsiteSession(store,vault,driver,()=>now,'default',true);
  const monitor=new Monitor(store,()=>now,async()=>'submitted',undefined,connection);
  t.after(async()=>{await monitor.stop();store.close();});
  store.set('preferences',{engagementRefresh:false,followingSync:false,intervalSeconds:2700});
  for(const name of ['One','Two'])store.saveList(watchlist.parse({name,freshness:{mode:'duration',seconds:172800},
    terms:[{kind:'word',text:'SQLite',direction:'include'}]}),now);
  await connection.connect(signal);
  store.run('UPDATE data_sources SET active=0 WHERE active=1');
  store.run("UPDATE data_sources SET active=1 WHERE id='session'");
  monitor.pause(false);
  for(let cycle=0;cycle<4;cycle++){
    await monitor.tick();
    const r=store.coverage('session').report!;
    assert.equal(r.requests,2,JSON.stringify({cycle,r,index}));
    assert.equal(r.raw,r.known+r.newPosts+r.invalid+r.repeated);
    assert.equal(r.known+r.newPosts,r.unmatched+r.review+r.recommended+r.spam+r.ineligible+r.grouped+(r.lowConfidence??0));
    if(cycle===0)assert.deepEqual([r.newPosts,r.invalid,r.repeated,r.matches,r.unmatched],[2,1,1,2,1]);
    if(cycle===1)assert.deepEqual([r.known,r.updated,r.newPosts],[2,1,0]);
    if(cycle===2)assert.equal(r.outcome,'Empty');
    if(cycle===3)assert.equal(r.outcome,'Failed');
    now+=2700000;
  }
  assert.equal(connection.state.status,'Restricted');
  assert.equal(connection.nextAllowedAt,Infinity);
  now+=2*3600000;
  await monitor.tick();
  const restored=new WebsiteSession(store,vault,driver,()=>now,'default',true);
  assert.equal(restored.state.status,'Restricted');
  assert.equal(await restored.collect(store.lists,now,signal,()=>assert.fail('Restricted')),false);
  assert.equal(index,4);
});
