import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test,{type TestContext} from 'node:test';
import {createApi} from '../apps/service/api';
import type {Vault} from '../apps/service/credential-store';
import {LocalAccounts} from '../apps/service/local-accounts';
import {Monitor} from '../apps/service/monitor';
import {Store} from '../apps/service/storage';
import {WebsiteSession} from '../apps/service/website-session';
import {defaults,unknownMetrics,watchlist,type BrowserAccount,type Candidate} from '../packages/contracts/index';

const epoch=Date.parse('2026-11-24T12:00:00Z'),minute=60_000,day=24*60*minute;
const localRule=watchlist.parse({name:'Kernel updates',terms:[{direction:'include',kind:'word',text:'kernel'}],cooldownSeconds:0});
function database(t:TestContext){
  const local=resolve('.local');
  mkdirSync(local,{recursive:true});
  const root=mkdtempSync(join(local,'acceptance-'));
  const path=join(root,'monitor.sqlite');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return path;
}
function selectSession(store:Store){
  store.run("UPDATE data_sources SET active=0 WHERE id='mock'");
  store.run("UPDATE data_sources SET active=1,configured=1 WHERE id='session'");
}
function offlinePost(id:string,at:number,patch:Partial<Candidate>={}):Candidate{
  return {namespace:'x',id,canonicalId:id,text:'Kernel synchronization benchmark shows improved lock latency',authorId:'500',
    handle:'kernel_team',displayName:null,language:'en',createdAt:at-minute,kind:'original',metrics:unknownMetrics,observedAt:at,
    observation:'offline:'+id,collector:'session',...patch};
}
async function authenticated(monitor:Monitor){
  const {api,setOrigin}=createApi(monitor,{profile:'offline-acceptance',controlToken:'fixture-control',stop:()=>{},erase:async()=>{}});
  const host='127.0.0.1:43123',origin='http://'+host;
  setOrigin(origin);
  const boot=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'fixture-control'},payload:{}});
  const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(boot.json().url).hash.slice(6)}});
  const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
  return {api,headers};
}
function vault(values:Map<string,string>,prefix:string):Vault{
  return {get:async key=>values.get(prefix+key)??null,set:async(key,value)=>{values.set(prefix+key,value);},
    remove:async key=>{values.delete(prefix+key);}};
}

test('automatic scheduling is fair across five saved accounts and does not replay missed polls',async t=>{
  const path=database(t),secrets=new Map<string,string>(),calls:{slot:string;count:number}[]=[];
  let now=epoch,store=new Store(path),monitor:Monitor|undefined;
  const browser=async():Promise<BrowserAccount>=>({status:'Connected',persistent:true,handle:'fixture'});
  function connectAccounts(){
    return new LocalAccounts(store,slot=>new WebsiteSession(store,vault(secrets,slot),{
      authorizationReference:'offline-fixture',minPollMs:120_000,
      authorizeInteractively:async()=>({handle:'fixture',expiresAt:epoch+30*day,opaqueGrant:'grant-'+slot,
        accountId:String(store.localAccounts.findIndex(account=>account.id===slot)+1)}),
      search:async(grant,lists)=>{
        assert.equal(grant,'grant-'+slot);
        assert.ok(lists.every(list=>list.accountSlot===slot));
        calls.push({slot,count:lists.length});
        return Response.json({items:[],next:null});
      },
    },()=>now,slot,true),browser,undefined,()=>now);
  }
  async function automatic(target:number){
    monitor!.wake();
    const deadline=Date.now()+3_000;
    while(calls.length<target&&Date.now()<deadline)await delay(20);
    assert.equal(calls.length,target);
    await monitor!.tick();
  }
  try{
    selectSession(store);
    store.set('preferences',{...defaults,intervalSeconds:120,nativeNotifications:false});
    let accounts=connectAccounts();
    for(let i=1;i<5;i++)accounts.add(now+i);
    const slots=accounts.accounts.map(account=>account.id);
    for(const slot of slots){
      await accounts.browser(slot,{action:'check'});
      await accounts.connect(slot,AbortSignal.timeout(2000));
      for(let i=0;i<2;i++)store.saveList({...localRule,name:slot+' '+i,accountSlot:slot},now);
    }
    monitor=new Monitor(store,()=>now,async()=> 'unavailable',undefined,accounts);
    monitor.pause(false);
    monitor.start();
    for(let i=1;i<=10;i++){
      await automatic(i);
      now+=120_000;
    }
    assert.deepEqual(calls,[...slots,...slots].map(slot=>({slot,count:2})));
    monitor.pause(true);
    now+=4*60*minute;
    await delay(160);
    assert.equal(calls.length,10);
    monitor.pause(false);
    await automatic(11);
    await delay(160);
    assert.equal(calls.length,11);
    assert.equal(monitor.status.nextDue,now+120_000);
    await monitor.stop();
    store.close();
    now+=day;
    store=new Store(path);
    accounts=connectAccounts();
    monitor=new Monitor(store,()=>now,async()=> 'unavailable',undefined,accounts);
    monitor.start();
    await automatic(12);
    assert.equal(calls[11].slot,slots[1]);
    await delay(160);
    assert.equal(calls.length,12);
    assert.equal(monitor.status.nextDue,now+120_000);
    for(let cycle=0;cycle<50;cycle++){
      monitor.pause(true);
      now+=120_000;
      await monitor.tick();
      assert.equal(calls.length,12+cycle);
      monitor.pause(false);
      await monitor.tick();
    }
    const lastRound=calls.slice(-50);
    for(const slot of slots)assert.equal(lastRound.filter(call=>call.slot===slot).length,10);
  }finally{await monitor?.stop();if(store.db.open)store.close();}
});

test('local X rejects polling intervals below 120 and evaluates effective publication cutoffs',async()=>{
  const store=new Store(':memory:'),monitor=new Monitor(store,()=>epoch);
  const {api,headers}=await authenticated(monitor);
  try{
    selectSession(store);
    for(const seconds of [0,60,119,120,300]){
      const result=await api.inject({method:'PATCH',url:'/api/v1/settings',
        headers:{...headers,'if-match':String(store.revision('preferences'))},payload:{intervalSeconds:seconds}});
      assert.equal(result.statusCode,seconds<120?400:200,result.body);
      if(seconds>=120)assert.equal(store.settings.intervalSeconds,seconds);
    }
    const cutoff=Date.parse('2026-11-24T15:30:00+05:30');
    store.set('preferences',{...defaults,freshness:{mode:'after',at:cutoff},nativeNotifications:false});
    const base=store.saveList(localRule,epoch),override=store.saveList({...localRule,name:'Last hour',freshness:{mode:'duration',seconds:3600}},epoch);
    for(const [id,at,text] of [['1',cutoff-1,'Kernel logging thread safety guide'],['2',cutoff,'Kernel compilation tooling explains memory allocation'],
      ['3',epoch-10*minute,'Kernel networking benchmark compares packet throughput']] as const)
      monitor.ingest(offlinePost(id,epoch,{createdAt:at,text,metrics:{likes:10000,replies:90,reposts:300,views:200000}}),
        [base,override],epoch,false,true);
    const results=await api.inject({url:'/api/v1/posts?collector=session&listId='+base.id,headers});
    assert.deepEqual(results.json().items.map((post:Candidate)=>post.id),['3','2']);
    assert.ok(store.matches('x','1').every(match=>match.quality?.filtered==='Older than your selected date limit'));
    assert.equal(store.matches('x','2').find(match=>match.listId===override.id)?.quality?.filtered,'Older than your selected date limit');
  }finally{await api.close();await monitor.stop();store.close();}
});

test('feedback and author controls affect ranking, persist, undo, and remove from preference lists',async t=>{
  const path=database(t);
  let store=new Store(path),monitor=new Monitor(store,()=>epoch),session=await authenticated(monitor);
  const prefs=(body:object)=>session.api.inject({method:'PUT',url:'/api/v1/authors/x/500/preferences',headers:session.headers,payload:body});
  const feedback=(rating:string|null)=>session.api.inject({method:'PUT',url:'/api/v1/posts/x/1/feedback',headers:session.headers,payload:{rating,favorite:false}});
  const match=()=>store.matches('x','1')[0];
  try{
    const list=store.saveList(localRule,epoch);
    const item=offlinePost('1',epoch);
    monitor.ingest(item,[list],epoch,false,true);
    const initial=match().score;
    assert.ok(match().unavailable.includes('following')&&match().unavailable.includes('likedAuthor'));
    assert.equal((await feedback('useful')).statusCode,200);
    assert.ok(match().score>initial);
    await feedback('irrelevant');
    assert.ok(match().score<initial);
    await feedback(null);
    assert.equal(match().score,initial);
    await prefs({favorite:true,trusted:true,muted:false});
    assert.ok(match().signals.some(signal=>signal.key==='favorite'&&signal.value===1));
    assert.equal(match().quality?.signals.find(signal=>signal.name==='Author quality')?.value,78);
    await prefs({favorite:true,trusted:true,muted:true});
    assert.equal(match().quality?.filtered,'Author muted');
    await session.api.close();
    store.close();
    store=new Store(path);
    monitor=new Monitor(store,()=>epoch);
    session=await authenticated(monitor);
    assert.deepEqual(store.preferences('x','500'),{favorite:true,trusted:true,muted:true});
    await prefs({favorite:false,trusted:false,muted:false});
    assert.equal(match().score,initial);
    assert.equal(match().quality?.filtered,undefined);
    assert.deepEqual((await session.api.inject({url:'/api/v1/authors/preferences',headers:session.headers})).json(),[]);
  }finally{await session.api.close();await monitor.stop();if(store.db.open)store.close();}
});

test('watchlist cooldown suppresses the next alert and read state is persisted by the API',async()=>{
  const store=new Store(':memory:');
  let now=epoch;
  const monitor=new Monitor(store,()=>now),{api,headers}=await authenticated(monitor);
  try{
    store.set('preferences',{...defaults,nativeNotifications:false});
    const list=store.saveList({...localRule,cooldownSeconds:180,standard:40,immediate:50,quality:{...defaults.quality,level:'Off'}},now);
    monitor.pause(false);
    store.set('next:mock',now+day);
    const collect=async(id:string)=>{monitor.ingest(offlinePost(id,now),[list],now,false,false);await monitor.tick();};
    await collect('1'); now+=minute;
    await collect('2'); now+=2*minute;
    await collect('3');
    assert.equal(store.matches('x','2')[0].suppression,'Watchlist cooldown');
    const alerts=async()=>(await api.inject({url:'/api/v1/notifications?unread=true',headers})).json().items as {id:string;originalUrl:string}[];
    const unread=await alerts();
    assert.equal(unread.length,2);
    assert.match(unread[0].originalUrl,/^https:\/\/x\.com\/i\/web\/status\/[13]$/);
    const flags=async(read:boolean)=>api.inject({method:'PUT',url:'/api/v1/notifications/'+unread[0].id+'/read',headers,payload:{read}});
    assert.equal((await flags(true)).statusCode,200);
    assert.equal((await alerts()).length,1);
    assert.equal((await flags(false)).statusCode,200);
    assert.equal((await alerts()).length,2);
    assert.equal((await api.inject({method:'POST',url:'/api/v1/notifications/read-all',headers,payload:{cutoff:now}})).statusCode,200);
    assert.equal((await alerts()).length,0);
  }finally{await api.close();await monitor.stop();store.close();}
});

test('a due search runs before engagement rechecking and only fresh rising posts alert',async()=>{
  const store=new Store(':memory:'),secrets=new Map<string,string>();
  let now=epoch;
  const calls:string[]=[];
  const low={likes:1,replies:0,reposts:0,views:40};
  const eligible=offlinePost('1',epoch,{metrics:low});
  const stale=offlinePost('2',epoch,{metrics:low,createdAt:epoch-20*minute,text:'Kernel storage design notes'});
  delete eligible.collector;
  delete stale.collector;
  const session=new WebsiteSession(store,vault(secrets,'scope'),{
    authorizationReference:'fixture',minPollMs:120_000,
    authorizeInteractively:async()=>({accountId:'74',handle:'fixture',opaqueGrant:'fixture',expiresAt:epoch+day}),
    async search(){calls.push('search');return Response.json({items:now===epoch?[eligible,stale]:[],next:null});},
    async lookup(_grant,posts){
      calls.push('lookup');
      assert.deepEqual(posts.map(post=>post.id),['1']);
      return Response.json({items:[{...eligible,observedAt:now,observation:'growth',
        metrics:{likes:2000,replies:150,reposts:200,views:90000}}],next:null});
    },
  },()=>now);
  const monitor=new Monitor(store,()=>now,async()=> 'unavailable',undefined,session);
  try{
    await session.connect(AbortSignal.timeout(2000));
    selectSession(store);
    store.set('preferences',{...defaults,nativeNotifications:false,quiet:{...defaults.quiet,enabled:false}});
    store.saveList({...localRule,standard:55,immediate:85,freshness:{mode:'duration',seconds:1800},quality:{...defaults.quality,level:'Off'}},now);
    monitor.pause(false);
    await monitor.tick();
    const initial=store.matches('x','1')[0];
    assert.equal(initial.classification,'silent');
    assert.equal(store.count('SELECT count(*) n FROM notifications'),0);
    now=epoch+13*minute;
    await monitor.tick();
    assert.deepEqual(calls,['search','search']);
    now=epoch+15*minute;
    store.set('next:session',now);
    await monitor.tick();
    assert.deepEqual(calls,['search','search','search','lookup']);
    const refreshed=store.matches('x','1')[0];
    assert.ok(refreshed.score>initial.score);
    assert.equal(refreshed.classification,'delayed');
    assert.deepEqual(store.all('SELECT post_id,kind FROM notifications'),[{post_id:'1',kind:'delayed'}]);
    now=epoch+60*minute;
    await monitor.tick();
    assert.equal(calls.filter(call=>call==='lookup').length,1);
    assert.equal(store.count('SELECT count(*) n FROM notifications'),1);
  }finally{await monitor.stop();store.close();}
});

test('retention drains an old backlog in bounded batches and cascades quality records',async()=>{
  const store=new Store(':memory:');
  let now=epoch;
  const monitor=new Monitor(store,()=>now),list=store.saveList(localRule,now);
  try {
    store.set('preferences',{...defaults,retentionDays:1,nativeNotifications:false});
    store.db.transaction(()=>{
      for(let id=1;id<=260;id++)monitor.ingest(offlinePost(String(id),epoch,{authorId:String(1000+id),text:`Kernel log ${id} https://example.test/logs/${id}`}),[list],epoch,false,true);
    })();
    assert.equal(store.count('SELECT count(*) n FROM post_quality'),260);
    now+=2*day;
    assert.equal(store.paused,true);
    monitor.start();
    const deadline=Date.now()+3000;
    while(store.count('SELECT count(*) n FROM posts')===260&&Date.now()<deadline)await delay(20);
    assert.equal(store.count('SELECT count(*) n FROM posts'),10);
    now+=minute;
    await monitor.tick();
    for(const table of ['posts','authors','author_quality','post_quality','quality_links'])
      assert.equal(store.count(`SELECT count(*) n FROM ${table}`),0,table);
  }finally{await monitor.stop();store.close();}
});

test('feed pagination, totals and visible rank ignore hidden, other-list and paused scores',async t=>{
  const store=new Store(':memory:');
  const monitor=new Monitor(store,()=>epoch);
  selectSession(store);
  const first=store.saveList(localRule,epoch);
  const second=store.saveList({...localRule,name:'Other'},epoch);
  const third=store.saveList({...localRule,name:'Paused'},epoch);
  for(const id of ['11','12','13'])monitor.ingest(offlinePost(id,epoch,{text:id==='13'?'Different subject':'Kernel release '+id}),store.lists,epoch,false,true);
  store.run('UPDATE watchlists SET enabled=0 WHERE id=?',third.id);
  store.run("UPDATE scores SET score=CASE WHEN post_id='11' THEN 20 ELSE 80 END");
  store.run("UPDATE scores SET score=100 WHERE post_id='11' AND list_id<>?",first.id);
  const {api,headers}=await authenticated(monitor);
  t.after(async()=>{await api.close();store.close();});
  const get=async(url:string)=>{
    const result=await api.inject({url:'/api/v1/'+url,headers});
    assert.equal(result.statusCode,200,result.body);
    return result.json();
  };
  assert.equal((await get('posts?sort=score&listId='+first.id)).items[0].id,'12');
  store.run("UPDATE scores SET explanation=json_set(explanation,'$.quality.filtered','Spam') WHERE post_id='11' AND list_id=?",second.id);
  const page=await get('posts?sort=score&limit=1&view=recommended');
  assert.equal(page.items[0].id,'12');
  assert.equal(page.total,2);
  assert.equal((await get('overview')).recommended,page.total);
  assert.equal((await get('posts?sort=score&limit=1&view=recommended&cursor='+page.cursor)).items[0].id,'11');
  const collected=await get('posts?view=collected');
  assert.equal(collected.total,3);
  assert.ok(collected.items.find((p:Candidate)=>p.id==='13').filteredReason);
  assert.equal((await get('posts?visibility=filtered&sort=score&listId='+second.id)).items[0].id,'11');
  store.run("INSERT INTO feedback VALUES ('x','11','useful',1,?)",epoch-1);
  assert.equal((await api.inject({method:'POST',url:'/api/v1/learning/reset',headers,payload:{}})).statusCode,200);
  assert.equal(store.feedback('x','11').favorite,true);
  assert.equal(store.value('learning:reset',0),epoch);
});

test('incremental searches keep separate account and batch checkpoints through restart and partial results',async t=>{
  const {planSearch,startReport}=await import('../apps/service/discovery');
  const path=database(t);
  let store=new Store(path);
  try{
    const rule=store.saveList(localRule,epoch);
    const partial=planSearch(store,'default',[rule])!;
    partial.advance([offlinePost('40',epoch),offlinePost('20',epoch)],{...startReport(epoch,1),outcome:'Partial'});
    store.close();
    store=new Store(path);
    assert.equal(planSearch(store,'second',[rule])!.query,'kernel');
    const back=planSearch(store,'default',[rule])!;
    assert.match(back.query,/max_id:19/);
    back.advance([offlinePost('18',epoch)],{...startReport(epoch,1),outcome:'Exhausted'});
    assert.match(planSearch(store,'default',[rule])!.query,/since_id:40/);
    const next={...rule,revision:rule.revision+1};
    assert.equal(planSearch(store,'default',[next])!.query,'kernel');
    const many={...rule,terms:['remote internship','sql','python','agent','media','linux','ai'].map(text=>({direction:'include' as const,kind:'phrase' as const,important:false,text}))};
    const seen=new Set<string>();
    for(let turn=0;turn<30;turn++){
      const choice=planSearch(store,'default',[many])!;
      seen.add(choice.query);
      choice.advance([],{...startReport(epoch,choice.total),outcome:'Empty'});
    }
    assert.equal(seen.size,3);
    assert.ok(seen.has('"remote internship"'));
  }finally{store.close();}
});
