import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaultJobs,defaults,watchlist,unknownMetrics, type Candidate} from '../packages/contracts/index';
import {scorePost} from '../apps/service/rank';
import {assessQuality} from '../apps/service/quality';
import {listingAddress} from '../apps/service/internship';
import {Store,hash} from '../apps/service/storage';
import {Monitor} from '../apps/service/monitor';
import {evaluation,holdout} from './opportunity-evaluation';

const now=Date.parse('2026-12-15T12:00Z');
const rule=watchlist.parse({name:'Evaluation',terms:[{direction:'include',kind:'related',text:'internship'}],
  jobs:{...defaultJobs,roles:['software','web','full stack','frontend','backend','sde','swe','developer'],skills:['React','Node.js','TypeScript','JavaScript','SQLite'],
    mode:'Remote',employment:'Internship',country:'India',currency:'INR',minimum:20000,beginner:true,noDegree:true,noEnrollment:true},
  quality:{...defaults.quality,level:'Strict',profile:'Jobs and internships',minimum:60},freshness:{mode:'duration',seconds:172800}});
function candidate(text:string,id='1',at=now):Candidate{
  return {id,canonicalId:id,namespace:'x',collector:'session',text,createdAt:at-60000,observedAt:at,observation:'website:twscrape:'+id,
    metrics:{...unknownMetrics,likes:0,reposts:0,replies:0},kind:'original',handle:null,authorId:null,displayName:null,language:'en'};
}
test('vacancy review benchmark uses full intent and strict quality with no automatic approvals',()=>{
  const counts={tp:0,fp:0,tn:0,fn:0};
  for(const [good,text] of [...evaluation,...holdout]){
    const post=candidate(text);
    const x=scorePost(post,rule,defaults,{now,quality:intent=>assessQuality(undefined,post,rule.quality!,now,{},intent)});
    const hit=!!x.result&&!x.requiredFilter&&x.intent.status==='match'&&!x.result.quality?.filtered&&x.result.eligibility?.state!=='REJECTED';
    counts[good?hit?'tp':'fn':hit?'fp':'tn']++;
    assert.notEqual(x.result?.eligibility?.state,'VERIFIED');
    if(x.result)assert.equal(x.result.classification,'silent');
  }
  console.log('Review benchmark',counts);
  assert.ok(counts.tp>counts.fn&&counts.fp<counts.tn);
});
test('withdrawals, conflicting terms and payments cannot be overridden by popularity',()=>{
  for(const cue of ['Remote worldwide except India','Not hiring','₹10,000 fixed plus up to ₹30,000 incentive',
    'Remote but weekly office attendance required','Degree mandatory','Applications for the development track are now closed','Requires professional experience','Commission-only']){
    const post=candidate('We are hiring a software intern. '+cue);
    const result=scorePost({...post,metrics:{likes:9000,views:10000,replies:800,reposts:100}},rule,defaults,{now});
    assert.equal(result.result?.score,0,cue);
    assert.equal(result.result?.eligibility?.state,'REJECTED',cue);
  }
  const other={...rule,jobs:{...defaultJobs,roles:['marketing'],country:'Canada',currency:'CAD',minimum:1000}};
  const post=candidate('Hiring a marketing intern. Canada only. CAD 1400/month. Degree required. Hybrid.');
  const match=scorePost(post,other,defaults,{now}).result?.eligibility;
  assert.equal(match?.state,'NEEDS VERIFICATION');
  assert.equal(match?.monthly,1400);
  assert.equal(match?.checks.country,'confirmed');
  assert.equal(listingAddress('https://example.org/apply?ref=1#fragment'),'https://example.org/apply');
  for(const input of ['file:///a','https://localhost','https://192.168.1.2/a','https://[::1]/','https://a:b@example.org','https://t.co/1'])assert.equal(listingAddress(input),undefined);
});
test('discovery defaults, independent optional calls, no overlapping work or requests while paused',async t=>{
  const store=new Store(':memory:',now);
  let time=now;
  const calls:string[]=[];
  const monitor=new Monitor(store,()=>time,async()=>'submitted',undefined,{id:'session',capabilities:[],
    collect:async()=>{calls.push('search');return true;},refreshSignals:async()=>{calls.push('following');},
    lookup:async posts=>{calls.push('refresh '+posts.length);return {posts:[],removed:[]};}});
  t.after(async()=>{await monitor.stop();store.close();});
  store.set('preferences',{...defaults,intervalSeconds:2700});
  store.run("UPDATE data_sources SET active=0");
  store.run("UPDATE data_sources SET active=1 WHERE id='session'");
  const list=store.saveList(rule,time);
  const old=time-83_000_000;
  for(const [i,text] of ['Flame is hiring a software intern. Java. Remote worldwide. Apply via careers.',
    'We are recruiting a frontend intern at Cloud. Apply via our careers site.','Hiring a React intern for the billing team. Apply now.',
    'Hiring an intern. Hybrid. Unpaid trial.'].entries())monitor.ingest(candidate(text,String(i+1),old),[list],old,false,true);
  monitor.pause(false);
  await Promise.all([monitor.tick(),monitor.tick()]);
  assert.deepEqual(calls.splice(0),['search']);
  store.set('preferences',{...store.settings,followingSync:true,engagementRefresh:false});
  time+=2700000;
  await monitor.tick();
  assert.deepEqual(calls.splice(0),['search','following']);
  store.set('preferences',{...store.settings,followingSync:false,engagementRefresh:true});
  time+=2700000;
  await monitor.tick();
  assert.deepEqual(calls.splice(0),['search','refresh 3']);
  monitor.pause(true);
  time+=2700000;
  await monitor.tick();
  assert.deepEqual(calls,[]);
});
test('shared accounting keeps the original ledger and hold independent of diagnostic history',()=>{
  const store=new Store(':memory:',now);
  try{
    const ledger=[now-86500000,now-4000000,now-3000,now-2000];
    store.set('twscrape:requests',ledger);store.set('twscrape:hold',now+120000);
    store.set('twscrape:operations',[[ledger[0],'lookup'],[ledger[2],'support'],[ledger[3],'search']]);
    const usage=store.requestUsage(now,{hour:60,day:600});
    assert.deepEqual(usage.operations,{support:1,search:1,earlier:1});
    assert.equal(usage.hour.used,2);assert.equal(usage.day.used,3);
    assert.equal(usage.heldUntil,now+120000);
    assert.deepEqual(store.value('twscrape:requests',[]),ledger);
  }finally{store.close();}
});
test('only the reviewed list and revision qualify and an off policy never dispatches',async t=>{
  const store=new Store(':memory:',now);
  const monitor=new Monitor(store,()=>now,async()=>assert.fail('unexpected notification'));
  t.after(async()=>{await monitor.stop();store.close();});
  store.set('preferences',{...defaults,alerts:'off',digest:true});
  store.run("UPDATE data_sources SET active=0");store.run("UPDATE data_sources SET active=1 WHERE id='session'");
  const first=store.saveList(rule,now);
  store.saveList({...rule,name:'Other requirements'},now);
  monitor.pause(false);
  const post=candidate('we are hiring a software intern. remote worldwide. no experience required.');
  monitor.ingest(post,store.lists,now,false,false);
  monitor.reviewListing(post.id,{decision:'verified',source:'https://careers.example/job',role:'Software Intern',monthly:30000,checkedAt:now,
    listId:first.id,revision:first.revision,hash:hash(post.text)});
  assert.equal(store.matches('x',post.id).filter(m=>m.eligibility?.state==='VERIFIED').length,1);
  await monitor.tick();
  assert.equal(store.count('SELECT count(*) n FROM notifications'),0);
  store.saveList({...rule,jobs:{...rule.jobs!,minimum:40000}},now,first);
  monitor.rerankStored();
  assert.ok(store.matches('x',post.id).every(m=>m.eligibility?.state==='NEEDS VERIFICATION'));
});
