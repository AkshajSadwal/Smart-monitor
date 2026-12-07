import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {compileFunction} from 'node:vm';
import {defaultQuality,defaults,freshnessCutoff,isFresh,unknownMetrics,watchlist,type Candidate} from '../packages/contracts/index';
import {createApi} from '../apps/service/api';
import type {Vault} from '../apps/service/credential-store';
import {LocalAccounts} from '../apps/service/local-accounts';
import {Monitor} from '../apps/service/monitor';
import {assessQuality,cacheQuality,normalizeLink} from '../apps/service/quality';
import {scorePost} from '../apps/service/rank';
import {Store} from '../apps/service/storage';
import {WebsiteSession} from '../apps/service/website-session';

const now=Date.parse('2026-11-26T18:15:00+05:30');
const day=86_400_000;
const rule=watchlist.parse({name:'Internships',terms:[{kind:'word',direction:'include',text:'internship'}],standard:25,immediate:30,cooldownSeconds:0});
const jobs={...defaultQuality,profile:'Jobs and internships' as const};
function candidate(id:string,text:string,patch:Partial<Candidate>={}):Candidate{
  return {namespace:'x',id,canonicalId:id,text,authorId:'99',handle:'fixture',displayName:null,language:'en',
    createdAt:now-50_000,kind:'original',metrics:unknownMetrics,observedAt:now,observation:'website:twscrape:'+id,collector:'session',...patch};
}

test('freshness uses publication time and inclusive offset-aware boundaries',()=>{
  assert.equal(defaults.freshness.mode,'duration');
  assert.equal(freshnessCutoff(defaults.freshness,now),now-day);
  assert.ok(isFresh(now-day,defaults.freshness,now));
  assert.ok(!isFresh(now-day-1,defaults.freshness,now));
  assert.ok(!isFresh(null,defaults.freshness,now));
  assert.ok(isFresh(null,{mode:'none'},now));
  const after={mode:'after' as const,at:Date.parse('2026-11-26T05:00:00-05:00')};
  assert.equal(after.at,Date.parse('2026-11-26T15:30:00+05:30'));
  assert.ok(isFresh(after.at,after,now));
  assert.ok(!isFresh(after.at-1,after,now));
});

test('five saved accounts use isolated browser partitions and collect only assigned work',async()=>{
  const accountFile=new URL('../apps/desktop/account.cjs',import.meta.url);
  const require=createRequire(accountFile);
  const accountModule={exports:{} as {accountPartition:(id:string,saved:boolean)=>string}};
  // Loading the npm Electron entry point in a Node test can download the desktop runtime.
  const loadAccount=compileFunction(readFileSync(accountFile,'utf8'),['require','module'],{filename:fileURLToPath(accountFile)});
  loadAccount((name:string)=>name==='electron'?{}:require(name),accountModule);
  const {accountPartition}=accountModule.exports;
  const store=new Store(':memory:');
  const credentials=new Map<string,string>(),calls:{slot:string;lists:string[]}[]=[];
  const browserEvents:{slot:string;remembered:boolean;action:string}[]=[];
  let time=now;
  const signal=new AbortController().signal;
  const result=candidate('100','Paid internship at Acme. Apply remotely with your resume.');
  const accounts=new LocalAccounts(store,slot=>{
    const vault:Vault={get:async key=>credentials.get(slot+key)??null,set:async (key,value)=>{credentials.set(slot+key,value);},
      remove:async key=>{credentials.delete(slot+key);}};
    return new WebsiteSession(store,vault,{
      authorizationReference:'offline-fixture',
      authorizeInteractively:async()=>({handle:slot==='default'?'first':'second',opaqueGrant:'grant-'+slot,expiresAt:now+day,accountId:slot==='default'?'1':'2'}),
      async search(grant,lists,_cursor,_signal,since){
        assert.equal(grant,'grant-'+slot);
        assert.ok(since);
        calls.push({slot,lists:lists.map(list=>list.name)});
        const {collector, ...post}=result;
        assert.equal(collector,'session');
        return Response.json({items:[post],next:null});
      },
    },()=>time,slot,true);
  },async(action,remembered,slot)=>{
    browserEvents.push({slot,remembered,action:action.action});
    return action.action==='disconnect'?{status:'Disconnected',persistent:false}:{status:'Connected',persistent:true,handle:slot==='default'?'first':'second'};
  },()=>{},()=>time);
  const monitor=new Monitor(store,()=>time,async()=>'unavailable',undefined,accounts);
  try{
    const second=accounts.add(now).id;
    for(let i=0;i<3;i++)accounts.add(now+i+1);
    assert.equal(accounts.accounts.length,5);
    assert.throws(()=>accounts.add(now),/five X accounts/);
    assert.equal(accountPartition('default',true),'persist:smart-monitor-x-account');
    assert.equal(new Set(accounts.accounts.flatMap(account=>[accountPartition(account.id,true),accountPartition(account.id,false)])).size,10);
    store.saveList({...rule,name:'Account One'},now);
    store.saveList({...rule,name:'Account Two',accountSlot:second},now);
    for(const slot of ['default',second]){
      await accounts.browser(slot,{action:'check'});
      await accounts.connect(slot,signal);
    }
    store.run("INSERT INTO account_relationships VALUES ('session','1','99','following',1,?)",now+day);
    const commit=(posts:Candidate[])=>{for(const post of posts)monitor.ingest({...post,collector:'session'},store.lists,time,false,true);};
    assert.ok(await accounts.collect(store.lists,time,signal,commit));
    time+=300_000;
    assert.ok(await accounts.collect(store.lists,time,signal,commit));
    assert.deepEqual(calls,[{slot:'default',lists:['Account One']},{slot:second,lists:['Account Two']}]);
    assert.equal(store.count('SELECT count(*) n FROM posts'),1);
    assert.equal(store.count('SELECT count(*) n FROM account_posts'),2);
    assert.equal(store.matches('x','100').length,2);
    const byList=store.matches('x','100');
    assert.ok(byList.find(match=>match.listName==='Account One')?.signals.some(signal=>signal.key==='following'&&signal.value===1));
    assert.ok(byList.find(match=>match.listName==='Account Two')?.unavailable.includes('following'));
    accounts.setBrowser({status:'Restricted',persistent:true},'default');
    time+=300_000;
    assert.ok(await accounts.collect(store.lists,time,signal,commit));
    assert.deepEqual(calls.at(-1),{slot:second,lists:['Account Two']});
    await accounts.browser('default',{action:'check'});
    accounts.enable('default',false);
    await accounts.remove(second);
    assert.equal(browserEvents.at(-1)?.slot,second);
    assert.equal(browserEvents.at(-1)?.remembered,true);
    assert.equal(accounts.accounts.find(account=>account.id==='default')?.browser.status,'Connected');
    assert.equal(store.lists.find(list=>list.accountSlot===second)?.enabled,false);
    assert.equal(store.count('SELECT count(*) n FROM posts'),1);
    assert.equal(await accounts.collect(store.lists,time,signal,commit),false);
  }finally{await monitor.stop();store.close();}
});

test('local content evidence groups near duplicates and favors informative jobs over engagement bait',()=>{
  const store=new Store(':memory:');
  const original=candidate('101','Paid internship at Acme for engineering students. Remote role, apply with your resume and portfolio by December 15. https://acme.example/jobs/dev?utm_source=x');
  const duplicate=candidate('102','Paid internship at Acme for engineering students. Remote role, apply with your resume and portfolio by December 15, applications open. https://acme.example/jobs/dev', {authorId:'456'});
  const recurring=candidate('103','Paid internship at Beacon for engineering students. Remote role, apply with your resume and portfolio by December 15. https://beacon.example/jobs/dev');
  const spam=candidate('104','Internship internship! Like this and repost this. DM me for the link. https://market.example/deal',{
    metrics:{likes:100000,replies:1,reposts:2,views:120000},
  });
  try{
    for(const post of [original,duplicate,recurring,spam]){store.persist(post,now);cacheQuality(store,post,now);}
    assert.equal(normalizeLink('https://www.acme.example/jobs/dev?utm_source=x'),'acme.example/jobs/dev');
    assert.equal(assessQuality(store,original,jobs,now)?.quality.group,assessQuality(store,duplicate,jobs,now)?.quality.group);
    assert.notEqual(assessQuality(store,original,jobs,now)?.quality.group,assessQuality(store,recurring,jobs,now)?.quality.group);
    assert.ok(assessQuality(store,duplicate,jobs,now)?.penalties.some(p=>p.reason==='Duplicate opportunity'));
    const good=scorePost(original,rule,defaults,{quality:()=>assessQuality(store,original,jobs,now)}).result!;
    const bait=scorePost(spam,rule,defaults,{quality:()=>assessQuality(store,spam,jobs,now,{authorMedianLikes:40})}).result!;
    assert.ok(good.score>bait.score);
    assert.ok(!good.quality?.filtered);
    assert.ok(bait.penalties.some(p=>p.reason==='Unusual engagement pattern'));
    assert.ok(assessQuality(store,spam,jobs,now)?.quality.warnings?.some(item=>item.reason==='Unusual engagement pattern'));
    assert.ok(!assessQuality(undefined,candidate('105','Internship at Acme. Apply now.'),jobs,now)?.quality.filtered);
    assert.ok(!assessQuality(undefined,spam,{...jobs,level:'Off'},now));
  }finally{store.close();}
});

test('author profiles learn from observed repetition and explicit trust without penalizing new accounts',async()=>{
  const store=new Store(':memory:'),monitor=new Monitor(store,()=>now);
  const list=store.saveList({...rule,quality:jobs},now);
  try{
    for(let i=0;i<6;i++)monitor.ingest(candidate(String(200+i),'Internship affiliate promotion. Use my promo code to sign up with my link.',{authorId:'88'}),[list],now,false,true);
    const assess=(post:Candidate)=>assessQuality(store,post,jobs,now)?.quality.signals.find(signal=>signal.name==='Author quality')?.value;
    assert.ok(assess(candidate('999','Internship available',{authorId:'88'}))!<55);
    assert.equal(assess(candidate('998','Internship available',{authorId:'new'})),undefined);
    store.run("INSERT INTO author_preferences(namespace,author_id,muted,favorite,updated_at,trusted) VALUES ('x','88',0,0,?,1)",now);
    assert.equal(store.preferences('x','88').trusted,true);
    const trusted=assessQuality(store,candidate('999','Internship application instructions',{authorId:'88'}),jobs,now,{trusted:true});
    assert.ok(!trusted?.penalties.some(item=>item.reason==='Repeated announcements from this author'));
  }finally{await monitor.stop();store.close();}
});

test('filtered review restores explicit feedback, while dates and quality still govern alerts',async()=>{
  const store=new Store(':memory:');
  store.set('preferences',{...defaults,nativeNotifications:false});
  let time=now;
  const monitor=new Monitor(store,()=>time);
  const {api,setOrigin}=createApi(monitor,{profile:'test',controlToken:'control',stop:()=>{},erase:async()=>{}});
  const host='127.0.0.1:43123',origin='http://'+host;
  setOrigin(origin);
  const primary=store.saveList({...rule,quality:{...jobs,level:'Custom',minimum:55},dailyAlertCap:1},time);
  const match=candidate('861','Paid internship at Acme. Remote applications close soon. Submit your resume and work samples. https://acme.example/careers/861');
  const low=candidate('862','Internship internship internship. Like this and repost this. DM me for the link.');
  const stale=candidate('863','Internship open at Zenith. Paid remote role. Apply with a resume.',{createdAt:now-day-1});
  try{
    monitor.pause(false);
    store.set('next:mock',now+day);
    for(const post of [match,low,stale])monitor.ingest(post,[primary],now,false,false);
    await monitor.tick();
    assert.equal(store.count('SELECT count(*) n FROM notifications'),1);
    assert.equal(store.count("SELECT count(*) n FROM notifications WHERE dispatch_state='disabled'"),1);
    assert.equal(store.matches('x',stale.id)[0].quality?.filtered,'Older than your selected date limit');
    const boot=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'control'},payload:{}});
    const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(boot.json().url).hash.slice(6)}});
    const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
    const feed=async(visibility:string)=>(await api.inject({url:'/api/v1/posts?collector=session&listId='+primary.id+'&visibility='+visibility,headers})).json().items;
    assert.deepEqual((await feed('visible')).map((post:Candidate)=>post.id),[match.id]);
    assert.deepEqual(new Set((await feed('filtered')).map((post:Candidate)=>post.id)),new Set([low.id,stale.id]));
    const update=(path:string,payload:object)=>api.inject({method:'PUT',url:path,headers,payload});
    await update('/api/v1/posts/x/'+low.id+'/feedback',{rating:'misleading',favorite:false});
    await update('/api/v1/posts/x/'+low.id+'/restore',{restored:true});
    assert.equal(store.matches('x',low.id)[0].quality?.restored,true);
    assert.ok((await feed('visible')).some((post:Candidate)=>post.id===low.id));
    time+=day;
    assert.deepEqual(await feed('visible'),[]);
    assert.equal(store.count('SELECT count(*) n FROM posts'),3);
  }finally{await monitor.stop();await api.close();store.close();}
});

test('the alert policy coalesces opportunities and applies watchlist and author limits',async()=>{
  const store=new Store(':memory:');
  let time=now;
  const monitor=new Monitor(store,()=>time);
  const list=store.saveList({...rule,quality:{...jobs,level:'Relaxed',minimum:20},dailyAlertCap:2,authorCooldownSeconds:300},time);
  store.set('preferences',{...defaults,nativeNotifications:false,quiet:{...defaults.quiet,zone:'Asia/Kolkata'}});
  const original='Internship at Acme for engineering students. Paid remote role, apply with your resume and portfolio. https://acme.example/jobs/dev';
  const initial=candidate('901',original);
  const duplicate=candidate('902',original+'?utm_source=x',{authorId:'910'});
  const sameAuthor=candidate('903','Internship at Zenith for undergraduate researchers. Submit your transcript for an on-site lab position.');
  const independent=candidate('904','Internship with Beacon for finance analysts. Email an application for a paid three-month placement.',{authorId:'930'});
  const last=candidate('905','Internship at Gamma for mechanical design. Submit a project portfolio for a hybrid training position.',{authorId:'940'});
  try{
    monitor.pause(false);
    store.set('next:mock',now+day);
    for(const post of [initial,duplicate,sameAuthor,independent,last]){
      monitor.ingest({...post,observedAt:time},[list],time,false,false);
      await monitor.tick();
      time++;
    }
    assert.equal(store.count('SELECT count(*) n FROM notifications'),2);
    assert.equal(store.matches('x',duplicate.id)[0].suppression,'Duplicate opportunity already notified');
    assert.equal(store.matches('x',sameAuthor.id)[0].suppression,'Author notification cooldown');
    assert.equal(store.matches('x',last.id)[0].suppression,'Watchlist daily alert limit');
  }finally{await monitor.stop();store.close();}
});

test('an enabled digest appears once for eligible feed-only posts in the alert time zone',async()=>{
  const store=new Store(':memory:'),monitor=new Monitor(store,()=>now);
  const list=store.saveList({...rule,standard:100,immediate:100},now);
  store.set('preferences',{...defaults,digest:true,quiet:{...defaults.quiet,zone:'Asia/Kolkata'}});
  try{
    monitor.pause(false);
    store.set('next:mock',now+day);
    monitor.ingest(candidate('digest-fixture','Internship application details',{namespace:'mock',collector:'mock'}),[list],now,false,false);
    await monitor.tick();
    await monitor.tick();
    assert.equal(store.count("SELECT count(*) n FROM notifications WHERE list_name='Daily digest'"),1);
    const digest=store.alert(store.get<Parameters<typeof store.alert>[0]>("SELECT * FROM notifications WHERE list_name='Daily digest'")!,now);
    assert.equal(digest.reason,'1 relevant feed-only post from the last 24 hours');
    assert.deepEqual(digest.entries,[{namespace:'mock',id:'digest-fixture',title:'Internship application details'}]);
  }finally{await monitor.stop();store.close();}
});
