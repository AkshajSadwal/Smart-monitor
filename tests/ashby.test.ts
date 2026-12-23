import {strict as assert} from 'node:assert';
import test from 'node:test';
import {defaultJobs,defaultQuality,normalize,watchlist} from '../packages/contracts/index';
import {feedSchema,feedScope} from '../apps/service/feed';
import {ashbyCollector} from '../apps/service/ashby';
import {Monitor} from '../apps/service/monitor';
import {hash,Store} from '../apps/service/storage';

const now=Date.UTC(2026,11,21,6);
const uuid='bf2a4802-4180-440b-b5bf-5f8058e69846',id='interview-kickstart_'+uuid;
const vacancy={id:uuid,title:'Intern - Software Development Engineer (Backend)',isListed:true,
  workplaceType:'Remote',location:'India',publishedAt:new Date(now-60_000).toISOString(),
  applyUrl:'https://jobs.ashbyhq.com/interview-kickstart/'+uuid+'/application',
  compensation:{compensationTierSummary:'₹35,000/month'},descriptionPlain:'Build REST APIs in Python. Freshers welcome. No degree required.'};
const rule=watchlist.parse({name:'Engineering',terms:[{direction:'include',kind:'phrase',text:'SDE intern'}],
  jobs:{...defaultJobs,employment:'Internship',roles:['SDE','software'],mode:'Remote',country:'India',minimum:20000,currency:'INR',beginner:true,noDegree:true,noEnrollment:true},
  quality:{...defaultQuality,profile:'Jobs and internships',level:'Strict'},freshness:{mode:'duration',seconds:172800}});
function setup(t:{after:(fn:()=>void)=>void},response:()=>Response|Promise<Response>){
  const store=new Store(':memory:',now);
  t.after(()=>store.close());
  let time=now;
  const calls:string[]=[];
  store.set('boards:directory',['interview-kickstart','emergence','outmarket','realmalliance','cohere','supabase'].map(slug=>({slug,provider:'Ashby',enabled:true})));
  const collector=ashbyCollector(store,async(url,options)=>{
    calls.push(String(url));
    assert.equal(options?.credentials,'omit');
    assert.equal(options?.redirect,'error');
    return String(url).includes('interview-kickstart')?response():Response.json({jobs:[]});
  },0);
  const monitor=new Monitor(store,()=>time,undefined,undefined,collector);
  const list=store.saveList(rule,now);
  store.set('preferences',{intervalSeconds:2700,nativeNotifications:false});
  store.set('twscrape:hold',now+86400000);
  store.set('twscrape:requests',[now-3000]);
  store.run('UPDATE data_sources SET active=0 WHERE active=1');
  store.run("UPDATE data_sources SET active=1 WHERE id='ashby'");
  monitor.pause(false);
  return {monitor,store,list,calls,async next(){time+=2700000;await monitor.tick();}};
}

test('Ashby filters locally, ranks, reviews and reconciles updates and withdrawals without touching X',async t=>{
  let jobs:unknown[]=[vacancy,{isListed:false},{...vacancy,id:'b9704200-8fd5-429a-856c-000000000000',
    title:'Operations',applyUrl:vacancy.applyUrl.replace(uuid,'b9704200-8fd5-429a-856c-000000000000')}];
  const {monitor,store,list,calls,next}=setup(t,()=>Response.json({jobs}));
  await monitor.tick();
  assert.equal(monitor.status.error,null);
  assert.equal(calls.length,6);
  assert.ok(calls.every(url=>url.startsWith('https://api.ashbyhq.com/posting-api/job-board/')));
  assert.equal(monitor.status.nextDue,now+2700000);
  assert.equal(store.count('SELECT count(*) n FROM posts'),1);
  const post=()=>store.post(store.row('ashby',id)!,true);
  const match=()=>post().matches[0];
  assert.equal(post().originalUrl,vacancy.applyUrl);
  assert.equal(post().createdAt,now-60000);
  assert.equal(post().simulated,false);
  assert.equal(match().eligibility?.state,'NEEDS VERIFICATION');
  assert.equal(match().eligibility?.checks.remote,'confirmed');
  assert.equal(match().eligibility?.checks.country,'confirmed');
  assert.equal(match().eligibility?.checks.stipend,'confirmed');
  monitor.reviewListing(id,{decision:'verified',source:vacancy.applyUrl,monthly:35000,hash:hash(normalize(post().text!)),checkedAt:now,
    listId:list.id,revision:list.revision},'ashby');
  assert.equal(match().eligibility?.state,'VERIFIED');
  await next();
  assert.equal(store.coverage('ashby').boards?.added,0);
  assert.equal(store.count('SELECT count(*) n FROM engagement_snapshots'),1);
  assert.equal(match().eligibility?.state,'VERIFIED');
  jobs=[{...vacancy,compensation:{compensationTierSummary:'₹12,000/month'}}];
  await next();
  assert.equal(match().eligibility?.state,'REJECTED');
  assert.equal(match().eligibility?.reviewed,false);
  jobs=[];
  await next();
  assert.equal(post().originalUrl,null);
  assert.match(match().quality?.filtered??'',/No longer listed/);
  jobs=[vacancy];
  await next();
  assert.equal(post().originalUrl,vacancy.applyUrl);
  assert.equal(match().eligibility?.state,'NEEDS VERIFICATION');
  assert.ok(store.count('SELECT count(*) n FROM notifications')<=1);
  assert.equal(store.value('twscrape:hold',0),now+86400000);
  assert.deepEqual(store.value('twscrape:requests',[]),[now-3000]);
});

test('invalid or incomplete responses never withdraw old jobs or open untrusted links',async t=>{
  let response=()=>Response.json({jobs:[vacancy]});
  const {monitor,store,next}=setup(t,()=>response());
  await monitor.tick();
  for(const invalid of [()=>Response.json({jobs:[{...vacancy,applyUrl:'https://example.org/apply'}]}),
    ()=>Response.json({jobs:[]},{status:206}),()=>Response.json({jobs:[vacancy,vacancy]}),()=>Response.json({})]){
    response=invalid;
    await next();
    assert.ok(monitor.status.error);
    assert.equal(store.post(store.row('ashby',id)!).originalUrl,vacancy.applyUrl);
  }
});

test('Ashby preserves publication freshness, observes Retry-After and stops on access denial',async t=>{
  let response=()=>Response.json({jobs:[{...vacancy,publishedAt:new Date(now-180000000).toISOString()}]});
  const {monitor,store,calls,next}=setup(t,()=>response());
  await monitor.tick();
  assert.match(store.matches('ashby',id)[0].quality?.filtered??'',/Older/);
  response=()=>new Response(null,{status:429,headers:{'Retry-After':'5400'}});
  await next();
  assert.equal(monitor.status.nextDue,now+8100000);
  await next();
  assert.equal(calls.length,7);
  response=()=>new Response(null,{status:403});
  await next();
  assert.equal(monitor.status.nextDue,null);
  await next();
  assert.equal(calls.length,8);
});

test('global pause cancels the in-flight board snapshot and remaining requests',async t=>{
  let release!:(r:Response)=>void;
  const {monitor,calls,store}=setup(t,()=>new Promise(resolve=>{release=resolve;}));
  const flight=monitor.tick();
  monitor.pause(true);
  release(Response.json({jobs:[vacancy]}));
  await flight;
  assert.equal(calls.length,1);
  assert.equal(store.count('SELECT count(*) n FROM posts'),0);
  assert.equal(monitor.status.nextDue,null);
});

test('public boards isolate provider IDs, reuse validators, retain first publication and skip disabled employers',async t=>{
  const store=new Store(':memory:',now);
  t.after(()=>store.close());
  const entries=['Greenhouse','Lever','Ashby'].map(provider=>({provider,slug:'example',enabled:provider!=='Ashby'}));
  store.set('boards:directory',entries);
  store.set('preferences',{intervalSeconds:2700,nativeNotifications:false});
  store.saveList(rule,now);
  store.run('UPDATE data_sources SET active=0 WHERE active=1');
  store.run("UPDATE data_sources SET active=1 WHERE id='ashby'");
  let time=now,requests=0;
  const initial=now-200000000;
  const source=ashbyCollector(store,async(url,init)=>{
    requests++;
    assert.ok(!String(url).includes('ashby'));
    const headers={etag:'"sample"'};
    if(time>now){
      assert.equal(new Headers(init?.headers).get('if-none-match'),headers.etag);
      if(time===now+5400000)return new Response(null,{status:304});
    }
    const created=time===now?initial:now;
    if(String(url).includes('greenhouse'))return Response.json({meta:{total:1},jobs:[{
      id:45,title:'SDE Intern',location:{name:'Remote India'},first_published:new Date(created).toISOString(),
      absolute_url:'https://job-boards.greenhouse.io/example/jobs/45',content:'&lt;p&gt;Freshers welcome. ₹35,000/month.&lt;/p&gt;'
    }]},{headers});
    return Response.json([{text:'SDE Intern',id:uuid,createdAt:created,categories:{location:'Remote India'},lists:[],
      descriptionPlain:'Freshers welcome.',applyUrl:'https://jobs.lever.co/example/'+uuid+'/apply'}],{headers});
  },0);
  const monitor=new Monitor(store,()=>time,undefined,undefined,source);
  monitor.pause(false);
  await monitor.tick();
  assert.equal(requests,2);
  assert.equal(monitor.status.error,null);
  const count=(view:string)=>{
    const {checks,values}=feedScope(store,time,feedSchema.parse({view,collector:'ashby'}));
    return store.count('SELECT count(*) n FROM posts p WHERE '+checks.join(' AND '),...values);
  };
  assert.equal(count('older'),2);
  assert.equal(count('recommended'),0);
  assert.equal(store.post(store.row('ashby','gh_example_45')!).originalUrl,'https://job-boards.greenhouse.io/example/jobs/45');
  time+=2700000;await monitor.tick();assert.equal(requests,2);
  time+=2700000;await monitor.tick();assert.equal(requests,3);
  assert.equal(store.coverage('ashby').boards?.withdrawn,0);
  time+=2700000;await monitor.tick();assert.equal(requests,4);
  assert.equal(store.row('ashby','lv_example_'+uuid)?.created_at,initial);
  assert.equal(count('older'),2);
});

