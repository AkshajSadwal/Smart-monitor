import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {createApi} from '../apps/service/api';
import {Monitor} from '../apps/service/monitor';
import {fingerprint,normalizeLink,similarity} from '../apps/service/quality';
import {Store} from '../apps/service/storage';
import {defaultQuality,defaults,unknownMetrics,watchlist,type Candidate,type Match,type Rule} from '../packages/contracts/index';
import type {Collector} from '../packages/collection-core/collector';

const noon=Date.parse('2026-11-27T12:00:00Z'),minute=60_000,day=24*60*minute;
const metrics={likes:0,views:0,replies:0,reposts:0};
const announcement='Paid frontend internship at Acme. Remote for six months. Open to final-year students. Submit your resume and portfolio by December 15. Apply via https://careers.acme.example/jobs/frontend';
const generic='Hiring interns. Apply now for a great opportunity.';
const rule=watchlist.parse({name:'Internships',terms:[{direction:'include',kind:'related',text:'internship'}],cooldownSeconds:0,
  quality:{...defaultQuality,profile:'Jobs and internships',level:'Strict',minimum:60,similarity:.75}});

function fixture(t:TestContext,overrides:Partial<Rule>={}){
  const directory=mkdtempSync(join(tmpdir(),'x-monitor-duplicates-'));
  const store=new Store(join(directory,'monitor.sqlite'),noon);
  let now=noon,batch:Candidate[]|undefined;
  const clock=()=>now;
  const fixtureCollector:Collector={id:'session',capabilities:[],async collect(_lists,_now,_signal,commit){
    assert.ok(batch,'Collection must come from a fixture');
    commit(batch,false,'offline-fixture:cursor',null);
    batch=undefined;
    return true;
  }};
  const monitor=new Monitor(store,clock,async()=>assert.fail('Native delivery must stay disabled'),undefined,fixtureCollector);
  store.set('preferences',{...defaults,nativeNotifications:false,quiet:{...defaults.quiet,enabled:false,zone:'UTC'}});
  store.run("UPDATE data_sources SET active=0 WHERE id='mock'");
  store.run("UPDATE data_sources SET active=1,configured=1 WHERE id='session'");
  monitor.pause(false);
  store.saveList({...rule,...overrides},now);
  t.after(async()=>{await monitor.stop();store.close();rmSync(directory,{recursive:true,force:true});});
  const post=(id:string,text=announcement,extra:Partial<Candidate>={}):Candidate=>({
    namespace:'x',id,canonicalId:id,text,handle:'fixture_company',authorId:'50',displayName:null,language:'en',kind:'original',
    createdAt:clock()-30*minute,observedAt:clock(),metrics,observation:'fixture:'+id,...extra,
  });
  async function collect(...items:Candidate[]){
    batch=items;
    store.set('next:session',now);
    await monitor.tick();
    assert.equal(batch,undefined,'The fixture collector ran');
    now+=minute;
    await monitor.tick();
    return items.map(item=>match(item.id));
  }
  const match=(id:string)=>store.matches('x',id)[0];
  const counts=()=>({
    posts:store.count('SELECT count(*) n FROM posts'),
    notifications:store.count('SELECT count(*) n FROM notifications'),
  });
  const summary=(match:Match)=>({
    rank:match.score,quality:match.quality?.signals.length?match.quality.score:null,reason:match.suppression??match.quality?.filtered??null,
    classification:match.classification,
    warnings:match.quality?.warnings?.map(warning=>warning.reason)??[],
    authorQuality:match.quality?.signals.find(signal=>signal.name==='Author quality')?.value??null,
  });
  const report=(matches:Match[])=>t.diagnostic(JSON.stringify({scores:matches.map(summary),...counts()}));
  return {store,monitor,post,collect,match,counts,report,advance:(ms:number)=>{now+=ms;}};
}

test('1. collecting the same ID again keeps a single post and notification',async t=>{
  const env=fixture(t),item=env.post('1');
  const first=(await env.collect(item))[0];
  const again=(await env.collect(item))[0];
  const refreshed=(await env.collect({...item,metrics:{...metrics,likes:6,views:42},
    observedAt:item.observedAt+2*minute,observation:'refreshed'}))[0];
  env.report([first,again,refreshed]);
  assert.deepEqual(env.counts(),{posts:1,notifications:1});
  assert.equal(env.store.count('SELECT count(*) n FROM engagement_snapshots'),2);
});

test('2. one author repeating an announcement under new IDs is suppressed',async t=>{
  const env=fixture(t);
  const scores=[...(await env.collect(env.post('1'))),...(await env.collect(env.post('2'))),...(await env.collect(env.post('3')))];
  env.report(scores);
  assert.equal(scores[1].quality?.group,scores[0].quality?.group);
  assert.equal(scores[2].quality?.group,scores[0].quality?.group);
  assert.match(scores[1].suppression??'',/previously collected post/);
  assert.deepEqual(env.counts(),{posts:3,notifications:1});
});

test('3. wording changes at 75% group, while wording below the threshold stays independent',async t=>{
  const env=fixture(t);
  const original='Paid frontend internship at Acme. Remote. React TypeScript CSS. Submit your resume and portfolio.';
  const boundary=original+' Accessibility testing design mentorship.';
  const below=original+' Deployment documentation debugging reviews collaboration.';
  const overlap=(other:string)=>similarity(fingerprint(original).tokens,fingerprint(other).tokens);
  assert.equal(overlap(boundary),.75);
  assert.ok(overlap(below)<.75);
  const scores=[...(await env.collect(env.post('1',original))),...(await env.collect(env.post('2',boundary))),...(await env.collect(env.post('3',below)))];
  env.report(scores);
  assert.equal(scores[0].quality?.group,scores[1].quality?.group);
  assert.notEqual(scores[0].quality?.group,scores[2].quality?.group);
  assert.deepEqual(env.counts(),{posts:3,notifications:2});
});

test('4. other authors reposting the same opportunity share one alert',async t=>{
  const env=fixture(t);
  const copy=announcement.replace('frontend internship','front-end internship');
  const scores=[...(await env.collect(env.post('1'))),...(await env.collect(env.post('2',copy,{authorId:'51',handle:'fixture_reposter'})))];
  env.report(scores);
  assert.equal(scores[0].quality?.group,scores[1].quality?.group);
  assert.equal(scores[1].suppression,'Duplicate opportunity');
  assert.deepEqual(env.counts(),{posts:2,notifications:1});
});

test('5. tracked URLs coalesce at the same destination without collapsing a different job ID',async t=>{
  const env=fixture(t);
  const firstUrl='https://careers.acme.example/jobs?job=81&utm_source=x&ref=timeline';
  const secondUrl='https://careers.acme.example/jobs?fbclid=sample&job=81&utm_campaign=campus';
  const first='Paid frontend internship at Acme. React TypeScript accessibility. Apply via '+firstUrl;
  const second='Frontend internship at Acme. React TypeScript mentorship. Apply via '+secondUrl;
  const overlap=similarity(fingerprint(first).tokens,fingerprint(second).tokens);
  assert.ok(overlap>=.5&&overlap<.75,overlap.toString());
  assert.equal(normalizeLink(firstUrl),normalizeLink(secondUrl));
  assert.notEqual(normalizeLink(firstUrl),normalizeLink(secondUrl.replace('job=81','job=82')));
  const scores=[...(await env.collect(env.post('1',first))),...(await env.collect(env.post('2',second,{authorId:'51'})))];
  env.report(scores);
  assert.equal(scores[0].quality?.group,scores[1].quality?.group);
  assert.deepEqual(env.counts(),{posts:2,notifications:1});
});

test('6. repetitive low-information ads lower author quality after several observations',async t=>{
  const env=fixture(t),scores:Match[]=[];
  for(let i=1;i<=6;i++)scores.push(...(await env.collect(env.post(String(i),generic))));
  env.report(scores);
  const author=(index:number)=>scores[index].quality?.signals.find(signal=>signal.name==='Author quality')?.value;
  assert.equal(author(2),undefined);
  assert.ok(author(5)!<author(3)!);
  assert.ok(scores[5].score<scores[0].score);
  assert.deepEqual(env.counts(),{posts:6,notifications:0});
});

test('7. distinct roles from one company remain separate even when they share a hiring template',async t=>{
  const env=fixture(t);
  const backend=announcement.replace('frontend internship','backend internship').replace('/jobs/frontend','/jobs/backend');
  const engineering=announcement.replace('frontend internship','data engineering internship');
  const scores=await env.collect(env.post('1'));
  env.store.run("UPDATE post_quality SET features=json_remove(features,'$.opportunity') WHERE post_id='1'");
  scores.push(...(await env.collect(env.post('2',backend))),...(await env.collect(env.post('3',engineering))));
  env.report(scores);
  assert.equal(new Set(scores.map(match=>match.quality?.group)).size,3);
  assert.deepEqual(env.counts(),{posts:3,notifications:3});
});

test('8. a previously grouped announcement is actionable after a deadline extension',async t=>{
  const env=fixture(t);
  const original=announcement.replace('by December 15','before the deadline: December 15');
  const extended=original.replace('December 15','extended from December 15 to January 15');
  const scores=await env.collect(env.post('1',original));
  env.store.run("UPDATE post_quality SET features=json_remove(features,'$.opportunity') WHERE post_id='1'");
  const repeated=env.post('2',original);
  scores.push(...(await env.collect(repeated)));
  scores.push(...(await env.collect(env.post('2',extended,{createdAt:repeated.createdAt,observation:'extended'}))),
    ...(await env.collect(env.post('3',original.replace('December 15','15 Jan')))));
  env.report(scores);
  assert.equal(scores[0].quality?.group,scores[1].quality?.group);
  assert.notEqual(scores[0].quality?.group,scores[2].quality?.group);
  assert.equal(scores[2].quality?.group,scores[3].quality?.group);
  assert.deepEqual(env.counts(),{posts:3,notifications:2});
});

test('9. restoring a filtered post restores visibility while age and intent still govern alerts',async t=>{
  const env=fixture(t,{standard:55});
  const {api,setOrigin}=createApi(env.monitor,{profile:'duplicate-fixture',controlToken:'offline-test',stop:()=>{},erase:async()=>{}});
  t.after(async()=>{await api.close();});
  const host='127.0.0.1:43123',origin='http://'+host;
  setOrigin(origin);
  const boot=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'offline-test'},payload:{}});
  const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(boot.json().url).hash.slice(6)}});
  const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
  const restore=async(id:string)=>{
    const response=await api.inject({method:'PUT',url:'/api/v1/posts/x/'+id+'/restore',headers,payload:{restored:true}});
    assert.equal(response.statusCode,200,response.body);
    return env.match(id);
  };
  const visible=async()=>(await api.inject({url:'/api/v1/posts?collector=session',headers})).json().items.map((item:Candidate)=>item.id);
  const original=(await env.collect(env.post('1')))[0];
  const duplicate=(await env.collect(env.post('2')))[0];
  assert.ok(!(await visible()).includes('2'));
  const restored=await restore('2');
  assert.equal(restored.quality?.restored,true);
  assert.ok((await visible()).includes('2'));
  const closed=(await env.collect(env.post('3','Applications are closed for the frontend internship at Acme.')))[0];
  const closedRestored=await restore('3');
  assert.equal(closedRestored.classification,'silent');
  const expired=env.post('4',announcement.replace('Submit your resume and portfolio by December 15','Apply by 2026-11-25'));
  const expiredInitial=(await env.collect(expired))[0];
  assert.equal(expiredInitial.quality?.filtered,'Closed applications');
  const expiredRestored=await restore('4');
  assert.equal(expiredRestored.quality?.filtered,'Closed applications');
  const expiredRefreshed=(await env.collect({...expired,observedAt:expired.observedAt+minute,observation:'expired-with-new-counters',
    metrics:{...metrics,likes:7,views:50}}))[0];
  env.advance(day);
  const stale=await restore('2');
  assert.equal(stale.quality?.filtered,'Older than your selected date limit');
  assert.deepEqual(await visible(),[]);
  env.report([original,duplicate,restored,closed,closedRestored,expiredInitial,expiredRestored,expiredRefreshed,stale]);
  assert.equal(expiredRefreshed.classification,'silent');
  assert.deepEqual(env.counts(),{posts:4,notifications:1});
});

test('10. the same generic post cannot outrank a useful zero-engagement opportunity',async t=>{
  const env=fixture(t),item=env.post('1',generic);
  const scores=[...(await env.collect(item))];
  scores.push(...(await env.collect({...item,metrics:{...unknownMetrics,likes:9000,views:180000},observedAt:item.observedAt+minute,observation:'ordinary'})));
  scores.push(...(await env.collect({...item,metrics:{...unknownMetrics,likes:9000,views:10000},observedAt:item.observedAt+2*minute,observation:'unusual'})));
  scores.push(...(await env.collect(env.post('2'))));
  env.report(scores);
  assert.equal(scores[0].quality?.score,scores[2].quality?.score);
  assert.ok(scores[2].quality?.warnings?.some(warning=>warning.reason==='Unusual engagement pattern'));
  assert.ok(scores[2].score<=scores[1].score&&scores[1].score-scores[0].score<=2);
  assert.ok(scores[3].score>scores[1].score);
  assert.deepEqual(env.counts(),{posts:2,notifications:1});
});
