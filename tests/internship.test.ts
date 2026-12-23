import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultJobs,defaultQuality,defaults,normalize,watchlist,type Candidate} from '../packages/contracts/index';
import {Monitor} from '../apps/service/monitor';
import {Store,hash} from '../apps/service/storage';
import {scorePost} from '../apps/service/rank';
import {createApi} from '../apps/service/api';

const now=Date.parse('2026-12-10T12:00:00Z');
const rule=watchlist.parse({name:'Engineering',terms:[{direction:'include',kind:'related',text:'internship'}],jobs:{...defaultJobs,employment:'Internship',roles:['software','SDE','frontend'],skills:['React','REST APIs'],country:'India',mode:'Remote',minimum:20000,currency:'INR',beginner:true,noDegree:true,noEnrollment:true},
  quality:{...defaultQuality,level:'Strict',profile:'Jobs and internships',minimum:60},cooldownSeconds:0,freshness:{mode:'duration',seconds:172800}});
const good='Hiring a software engineer intern. Remote worldwide. ₹35,000/month. Freshers welcome.';
const post=(text:string,id='1'):Candidate=>({text,id,namespace:'x',collector:'session',authorId:id,canonicalId:id,
  createdAt:now-60_000,observedAt:now,observation:'website:twscrape:'+id,handle:null,displayName:null,language:'en',kind:'original',
  metrics:{likes:0,views:0,replies:0,reposts:0}});
const evaluate=(text:string)=>scorePost(post(text),rule,defaults,{now}).result!;
const check=(text:string)=>evaluate(text).eligibility!;

test('linked role shares distinguish informal vacancies from personal milestones',()=>{
  const card='@team Full-Stack SDE Intern at @project\nWork with the founder, remote, React. https://example.org/apply';
  assert.equal(check(card).state,'NEEDS VERIFICATION');
  assert.equal(check(card+' Repost to get the application link.').state,'REJECTED');
  assert.equal(check(card+' Registration fee ₹300.').state,'REJECTED');
  for(const text of [
    'I’ve successfully completed a 3-month remote internship with Example. https://example.org/certificate',
    'I previously worked as a backend software intern at @studio. https://example.org/portfolio',
    'My year in review. Nine weeks as a web intern at @team. https://example.org/blog',
    'Background: Software Engineer Intern at Example, ex-Developer Intern at Other. https://example.org/profile',
    'Background: Engineer at Example, ex-Software Engineer Intern at Other. https://example.org/profile',
    'Started a new position as a frontend intern at Example. https://example.org/photo',
    'I joined Example as a remote software intern. https://example.org/post'
  ])assert.equal(check(text).state,'REJECTED',text);
  assert.equal(check('I finished my internship. We are hiring a new software intern. Apply now.').state,'NEEDS VERIFICATION');
  const discussion=watchlist.parse({name:'Experience',terms:rule.terms,intent:'Any relevant discussion'});
  assert.equal(scorePost(post('I completed a remote internship with Example.'),discussion,defaults).intent.status,'match');
});

test('pay ranges respect currency and explicit frequency without guessing hours or contract length',()=>{
  const pay=(amount:string,period:'year'|'month'|'hour'|'total'='month',currency='INR',minimum=20000)=>
    scorePost(post('Hiring a software intern. Stipend: '+amount),{...rule,jobs:{...rule.jobs!,currency,period,minimum}},defaults,{now}).result!.eligibility!;
  const low=pay('₹1L – ₹2L (annual)');
  assert.equal(low.checks.stipend,'incompatible');
  assert.equal(low.monthly,8333);
  assert.equal(low.frequency,'annual');
  assert.equal(pay('INR 2.4 lakh per annum').monthly,20000);
  assert.equal(pay('Annual stipend: ₹1L – ₹2L').checks.stipend,'incompatible');
  assert.equal(pay('Monthly salary: ₹20–30k').monthly,20000);
  assert.equal(pay('Total stipend: INR 90000').monthly,undefined);
  assert.equal(pay('Hourly pay: CAD 22','hour','CAD',20).checks.stipend,'confirmed');
  assert.equal(pay('₹1–3 lakh/year').checks.stipend,'unknown');
  assert.equal(pay('₹2–3L/year','year','INR',200000).checks.stipend,'confirmed');
  assert.equal(pay('₹20,000 – ₹30,000/month').monthly,20000);
  assert.equal(pay('USD 18 to USD 25/hour','hour','USD',18).checks.stipend,'confirmed');
  assert.equal(pay('€3000 total','total','EUR',3500).checks.stipend,'incompatible');
  for(const amount of ['not disclosed','₹30K','₹1,000/hour','₹90k total','USD 30–40k/year','₹25K–USD 30K/month',
    'estimated ₹4L/year','PPO ₹6L/year','up to ₹40k/month','₹40k–₹20k/month']){
    assert.equal(pay(amount).checks.stipend,'unknown',amount);
    assert.equal(pay(amount).monthly,undefined,amount);
  }
});

test('a posted internship fee excludes the vacancy even if it separately advertises a stipend',()=>{
  const offer='Hiring software interns. Remote worldwide. Stipend ₹30,000/month. Apply here.';
  const payToWork=evaluate(offer+' Fees: ₹5,000 (Internship Fee) + ₹500 membership.');
  assert.equal(payToWork.eligibility?.kind,'Recruitment risk');
  assert.equal(payToWork.eligibility?.state,'REJECTED');
  assert.equal(payToWork.classification,'silent');
  assert.equal(check(offer+' No internship fee.').state,'NEEDS VERIFICATION');
});

test('an employer and intern role with a standalone link enter review without triggering an alert',()=>{
  const heading='Company - Example Labs\nRole-Software Intern';
  const result=evaluate(heading+'\n\nhttps://example.org/vacancy');
  assert.equal(result.eligibility?.state,'NEEDS VERIFICATION');
  assert.equal(result.classification,'silent');
  assert.equal(check(heading).state,'REJECTED');
  assert.equal(check('My portfolio\n'+heading+'\n\nhttps://example.org/about').state,'REJECTED');
});

test('referrals and application links merit review without treating applicants or placement news as vacancies',()=>{
  for(const text of [
    'Referring for software intern. Remote. Reply with your portfolio and best project.',
    'Example Ltd. Software engineer intern. Application link: https://example.org/job',
    'Example is hiring a software intern. Apply here. I am not hiring. I just share jobs from others.'
  ]){
    const result=evaluate(text);
    assert.equal(result.eligibility?.state,'NEEDS VERIFICATION',text);
    assert.equal(result.classification,'silent');
  }
  assert.equal(check('Find me someone hiring for software intern roles.').kind,'Job seeker');
  assert.equal(check('Congratulations to our student on her role as a software intern at Example https://example.org/photo').state,'REJECTED');
  assert.equal(check('Hiring software interns. Open to only those currently in the UK.').checks.country,'incompatible');
  assert.equal(check('Hiring software interns. Open only to candidates in India.').checks.country,'confirmed');
  assert.equal(check('We are not hiring software interns.').state,'REJECTED');
  assert.equal(check('Hiring software interns. Applications are open until 18th December.').deadline,'18/12 (year unknown)');
  assert.equal(check('Hiring software interns. Applications open until December 8, 2026.').state,'REJECTED');
  assert.equal(check('Hiring software interns. Follow us on Telegram. I am not hiring. I only share jobs posted by others.').kind,'Promotion');
  assert.equal(check('Referring for software intern. Submit your resume. Registration fee required.').state,'REJECTED');
});
const approve=(text:string)=>({decision:'verified' as const,source:'https://careers.example/jobs/42',monthly:35000,checkedAt:now,hash:hash(normalize(text))});

test('sanitized feed failures cannot trigger immediate or delayed alerts, even with approval or engagement',()=>{
  for(const text of [
    'If any startup is hiring for SDE Intern / Full Stack Developer roles, I’d love to connect. Here is my work',
    'If anyone is hiring a software engineer intern, please contact me',
    'Here are my projects. Looking for an SDE internship',
    'Hiring: Software Engineer Intern. Internship | Hybrid. Backend and REST APIs. Apply now',
    'Acme is hiring interns: Software Engineering Intern! Apply & last 24 hour hiring I cover in this video',
    'A free AI agent that finds internships. Tracking 26,357 open roles. Software engineering intern. Applications close Dec 14.',
    'Join my WhatsApp group for daily internships', 'Hiring software intern. Must be authorized to work in the US',
    ...['Remote US only','Mandatory office attendance','₹19k/month','INR 10,000 per month plus incentives','unpaid probation',
      'commission only','registration fee ₹999','2 years of professional experience required','position filled','US based applicants only','Application Closes: 4th November, 2026','Performance-based stipend ₹10k/month. Unpaid probation',
      'internship cancelled','applications closed','apply by December 9, 2026','Deadline 2026-12-09'].map(x=>'Hiring software intern. '+x)
  ]){
    const result=scorePost({...post(text),metrics:{views:100000,likes:9999,replies:222,reposts:333}},rule,defaults,{now,review:approve(text)});
    assert.equal(result.result?.eligibility?.state,'REJECTED',text);
    assert.equal(result.result?.classification,'silent',text);
    assert.ok(result.requiredFilter,text);
  }
});

test('unknown evidence stays separate, and a strongly matching post still needs a listing check',()=>{
  const city=check('Acme is hiring a software engineering intern in New York. Salary not disclosed. Apply now.');
  assert.equal(city.checks.remote,'unknown');
  assert.equal(city.state,'NEEDS VERIFICATION');
  const remote=check('Hiring remote software engineer intern, AI Enablement. Build internal tools.');
  assert.equal(remote.checks.country,'unknown');
  assert.equal(remote.checks.stipend,'unknown');
  const ad=check('Hiring alert! Software engineer intern at Acme. Remote. Join WhatsApp for daily job alerts. Apply now');
  assert.equal(ad.kind,'Aggregator vacancy');
  assert.equal(ad.state,'NEEDS VERIFICATION');
  for(const pay of ['30–40k monthly','USD 30/hour','€3000/month','₹30k','PPO ₹50k/month','₹15–30k/month','up to ₹35K/month','₹25k/month performance-based','Performance-based stipend ₹30k/month']){
    assert.equal(check('Hiring software intern. '+pay).checks.stipend,'unknown',pay);
  }
  for(const pay of ['₹20k/month','INR 30,000 per month','₹30–40k monthly','₹20k/month + bonus']){
    assert.equal(check('Hiring software intern. '+pay).checks.stipend,'confirmed',pay);
  }
  assert.equal(check('Hiring a software intern. Minimum 3 months commitment.').checks.experience,'unknown');
  assert.equal(check('Hiring a software intern. Must attend daily standups.').checks.remote,'unknown');
  assert.equal(check(good).checks.country,'confirmed');
  assert.equal(check(good).state,'NEEDS VERIFICATION');
  assert.ok(evaluate(good).score>evaluate('Hiring software intern.').score);
  assert.ok(check(good+' 9am-5pm PST').hours);
  assert.equal(check(good+' Applications closed. Applications reopened.').state,'NEEDS VERIFICATION');
  assert.equal(check(good+' No registration fee.').state,'NEEDS VERIFICATION');
  assert.equal(check(good+' No registration fee.').checks.experience,'confirmed');
  assert.ok(evaluate(good+' React, Node.js and PostgreSQL').score>evaluate(good).score);
});

function fixture(){
  const store=new Store(':memory:',now);
  let time=now;
  store.set('preferences',{...defaults,nativeNotifications:false,quiet:{...defaults.quiet,enabled:false},intervalSeconds:900});
  store.run("UPDATE data_sources SET active=0 WHERE id='mock'");
  store.run("UPDATE data_sources SET active=1,configured=1 WHERE id='session'");
  store.saveList(rule,now);
  const monitor=new Monitor(store,()=>time,async()=>assert.fail('No native delivery'));
  monitor.pause(false);
  const add=(text:string,id:string)=>{
    monitor.ingest(post(text,id),store.lists,time,false,false);
    return store.matches('x',id)[0];
  };
  return {store,monitor,add,advance:(n:number)=>time+=n};
}

test('verified zero-engagement listing alerts once, reprocessing is silent, feedback survives, reviews expire',async t=>{
  const {store,monitor,add,advance}=fixture();
  const {api,setOrigin}=createApi(monitor,{profile:'offline',controlToken:'offline-test',stop:()=>{},erase:async()=>{}});
  t.after(async()=>{await api.close();await monitor.stop();store.close();});
  const host='127.0.0.1:43123',origin='http://'+host;
  setOrigin(origin);
  const boot=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'offline-test'},payload:{}});
  const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(boot.json().url).hash.slice(6)}});
  const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
  const review=(changes:object)=>api.inject({method:'PUT',url:'/api/v1/posts/x/1/listing-review',headers,payload:{
    decision:'verified',confirmed:true,source:'https://careers.example/jobs/42',monthly:35000,text:good,...changes}});
  assert.equal(add(good,'1').classification,'silent');
  await monitor.tick();
  assert.equal(store.count('SELECT count(*) n FROM monitoring_jobs'),0);
  assert.equal((await review({source:'https://127.0.0.1/jobs'})).statusCode,400);
  assert.equal((await review({monthly:19000})).statusCode,400);
  assert.equal((await review({text:'changed'})).statusCode,409);
  assert.equal((await review({})).statusCode,200);
  const match=()=>store.matches('x','1')[0];
  assert.equal(match().eligibility?.state,'VERIFIED');
  assert.equal(match().classification,'immediate');
  await monitor.tick();
  assert.equal(store.count('SELECT count(*) n FROM notifications'),1);
  store.run("INSERT INTO feedback VALUES ('x','1','useful',1,?)",now);
  advance(86_400_000);
  monitor.expireReviews(now+86_400_000);
  assert.equal(match().eligibility?.state,'NEEDS VERIFICATION');
  monitor.reprocessInternships();
  monitor.reprocessInternships();
  assert.equal(store.count('SELECT count(*) n FROM monitoring_jobs'),0);
  assert.equal(store.count("SELECT count(*) n FROM notifications WHERE reason LIKE 'Obsolete%' AND read_at IS NOT NULL"),1);
  assert.equal(store.feedback('x','1').rating,'useful');
  assert.equal(store.row('x','1')?.text,good);
});

test('verified paraphrases produce one alert, while a distinct role and a reopened vacancy remain actionable',async t=>{
  const {store,monitor,add}=fixture();
  t.after(async()=>{await monitor.stop();store.close();});
  const texts=[
    'Example Data is hiring an SDE intern. Bangalore. Remote worldwide. ₹35k/month. No experience required.',
    'Example Data is hiring! Role: Software Engineering Intern. Bengaluru. Apply now. REST APIs.',
    'Example Data is hiring a frontend intern. Bangalore. React, TypeScript. Apply now.',
    'Example Data is hiring an SDE intern. Bangalore. Remote worldwide. ₹35k/month. Applications reopened.'
  ];
  for(const [index,text] of texts.entries()){
    const id=String(index+1);
    add(text,id);
    monitor.reviewListing(id,approve(text));
    await monitor.tick();
    assert.equal(store.count('SELECT count(*) n FROM notifications'),[1,1,2,3][index],text);
  }
  assert.match(store.matches('x','2')[0].suppression??'',/Duplicate opportunity/);
});

test('rejected posts stay silent on restore and a changed posting invalidates a prior review',async t=>{
  const {store,monitor,add}=fixture();
  t.after(async()=>{await monitor.stop();store.close();});
  add(good,'1');
  monitor.reviewListing('1',approve(good));
  store.run("INSERT INTO quality_overrides VALUES ('x','1')");
  const changed={...post(good+' Hybrid only.'),observation:'changed',observedAt:now+1};
  monitor.ingest(changed,store.lists,now+1,true,false);
  const match=store.matches('x','1')[0];
  assert.equal(match.eligibility?.state,'REJECTED');
  assert.equal(match.eligibility?.reviewed,false);
  assert.ok(match.quality?.filtered);
  await monitor.tick();
  assert.equal(store.count('SELECT count(*) n FROM notifications'),0);
});

test('different shares of a named vacancy group across heading formats and short links',t=>{
  const {store,add}=fixture();
  t.after(()=>store.close());
  const first=add('Company Name: Example AI\n- Role: Software Engineer Intern\nLocation: Bengaluru (Remote)\n₹30k to ₹50k per month','1');
  const second=add('🚀 Example AI is Hiring! Role: Software Engineer Intern. Bengaluru. Apply link in comments.','2');
  const third=add('COMPANY NAME: Example AI\nRole: Software Engineer Intern\nLocation: Bangalore\nApply: https://example.org/roles/123','3');
  assert.equal(first.eligibility?.employer,'Example AI');
  assert.ok(first.quality?.group);
  assert.equal(first.quality.group,second.quality?.group);
  assert.equal(first.quality.group,third.quality?.group);
  assert.notEqual(first.quality.group,add('Company Name: Other AI\nRole: Software Engineer Intern\nLocation: Bengaluru','4').quality?.group);
});

test('cross-author vacancy groups survive paraphrases and separate different roles, batches, dates and IDs',t=>{
  const {store,add}=fixture();
  t.after(()=>store.close());
  const group=(text:string,id:string)=>add(text,id).quality?.group;
  const base='Example Data is hiring! Role: SDE Intern. Bengaluru | 2027 batch. Apply now.';
  const first=group(base,'1');
  assert.ok(first);
  assert.equal(group('Example Data is hiring Associate Software Engineer Intern. Bengaluru, India. Java and REST APIs. Apply here','2'),first);
  assert.equal(group('Example Data is Hiring | SDE Intern! Company: Example Data. Location: Bangalore. Apply Link in Comments','3'),first);
  assert.notEqual(group(base.replace('SDE','Frontend'),'4'),group(base.replace('SDE','Backend'),'5'));
  assert.notEqual(group(base+' Job ID: 751','6'),group(base+' Job ID: 752','7'));
  assert.notEqual(group(base+' Applications reopened','8'),first);
  assert.notEqual(group(base+' Deadline: 2026-12-20','9'),group(base+' Deadline: 2026-12-29','10'));
  assert.notEqual(group(base.replace('2027','2028'),'11'),first);
});

test('context, intent and mandatory gates remain separate even with viral engagement',()=>{
  for(const text of [
    'Any opening for a software engineer intern?',
    'I have started my journey as a software intern at Example https://example.org/photo',
    'Hiring software interns, location on campus at Example University.',
    'Hiring software intern, US remote. Apply now.',
    'STOP SCROLLING! A company is hiring software interns. Let us know if interested.',
    'This false announcement claims we are hiring a software intern.',
  ]){
    const input=post(text);
    input.metrics.likes=50000;
    const result=scorePost(input,rule,{...defaults,contextualRanking:true},{favorite:true,feedback:1,now}).result!;
    assert.equal(result.eligibility?.state,'REJECTED',text);
    assert.equal(result.score,0);
  }
  assert.equal(check('Good internship opportunity as software intern, stipend ₹25k a month.').monthly,25000);
  assert.equal(check('We are hiring a software intern. No registration fee. Remote India.').state,'NEEDS VERIFICATION');
  assert.equal(check('Hiring software intern. Students and recent graduates preferred.').state,'NEEDS VERIFICATION');
});

test('numbered openings never borrow pay or remote status from adjacent roles',()=>{
  const result=check('2 openings. 1. Cedar: Software Intern | ₹12k/month | India. 2. Pine: Software Engineer | Remote India | ₹40k/month. Apply now.');
  assert.equal(result.state,'REJECTED');
  assert.equal(result.monthly,12000);
  assert.notEqual(result.mode,'Remote');
  const eligible=check('2 internships: 1. Cedar: Software Intern | Onsite | ₹12k/month. 2. Pine: Backend Intern | Remote India | ₹25k/month. Apply now.');
  assert.equal(eligible.state,'NEEDS VERIFICATION');
  assert.equal(eligible.monthly,25000);
  assert.equal(eligible.multiple,true);
});

test('low confidence is distinct from a rejection and from an actionable review',()=>{
  for(const text of [
    'Software intern at @company. Please reshare to help. https://example.org/1',
    'Hiring software intern in Toronto. Salary not disclosed. Apply now.',
    'Hiring a software intern. Remote. High school students on break. Send CV.',
    'Hiring a software intern. Recent graduates. More details in comments.',
    'Hiring a software intern | Master’s students | Apply online',
    'Hiring a software intern | 2027–28 batch. Apply now.',
    '1. Analyst | Pune 2. Frontend intern | Students &amp; recent grads. Apply links in reply.',
    '1. Analyst | Pune 2. Software intern | Location: Mumbai. Apply links in reply.',
    'Hiring in Pune. 1. Software intern ₹3–4.8 LPA 2. Developer in-office. Apply now.',
    'Ash is hiring a developer. Salary: 20 LPA\n\nOak is hiring a software intern. Expected stipend: 2-3 LPA'
  ]){
    const e=check(text);
    assert.equal(e.state,'NEEDS VERIFICATION',text);
    assert.ok(e.lowConfidence,text);
    assert.equal(evaluate(text).classification,'silent');
  }
  assert.equal(check('Off-campus hiring update! Multiple companies hiring: software intern. 🎥 Full details: https://t.co/clip').state,'REJECTED');
  assert.equal(check('Hiring a software intern at ₹3–4.8 LPA').monthly,25000);
  assert.equal(check('Hiring a software intern at 2-3 LPA').checks.stipend,'unknown');
  assert.equal(check('Hiring a software intern. Expected stipend: 4 LPA').monthly,undefined);
  assert.equal(check('Hiring a software intern. Recent graduates preferred. Apply by email.').lowConfidence,undefined);
  assert.equal(check('We are hiring a software intern. Send a project link.').lowConfidence,undefined);
  const roundup=Array.from({length:17},(_,i)=>(i+1)+'. Company: Software intern | '+(i===16?'Remote India ₹35K/month':'2028 batch ₹50K/month')).join('\n');
  const pick=check('Hiring now\n'+roundup);
  assert.equal(pick.lowConfidence,undefined);
  assert.equal(pick.monthly,35000);
});

test('batch analytics follow the feed across prior groups and separate weak leads without hiding them',async t=>{
  const {store,monitor,add}=fixture();
  t.after(async()=>{await monitor.stop();store.close();});
  const {startReport,classifyBatch}=await import('../apps/service/discovery');
  const {feedScope,feedSchema}=await import('../apps/service/feed');
  const visible=(view:string)=>{
    const {checks,values}=feedScope(store,now,feedSchema.parse({view}));
    return store.all<{id:string}>('SELECT p.id FROM posts p WHERE '+checks.join(' AND ')+' ORDER BY p.id',...values).map(row=>row.id);
  };
  const run=(text:string,id:string)=>{
    const report=startReport(now,1);
    classifyBatch(store,[post(text,id)],store.lists,report,()=>add(text,id));
    assert.equal(report.newPosts,1);
    return report;
  };
  assert.equal(run('Hiring software intern in Toronto. Salary not disclosed. Apply here: https://example.org/toronto','1').lowConfidence,1);
  assert.deepEqual(visible('low'),['1']);
  assert.deepEqual(visible('all'),[]);
  assert.deepEqual(visible('review'),[]);
  assert.deepEqual(visible('collected'),['1']);
  assert.equal(run('Company Name: Example AI\nRole: Software Engineer Intern\nLocation: Bengaluru (Remote)\n₹30k to ₹50k per month','2').review,1);
  const last=run('Example AI is Hiring! Role: Software Engineer Intern. Bengaluru. Apply at https://example.org/roles/123','3');
  assert.deepEqual(visible('review'),['2']);
  assert.equal(last.grouped,1);
  assert.equal(last.relevantNew,0);
  assert.deepEqual(visible('recommended'),[]);
  assert.equal(store.count('SELECT count(*) n FROM notifications'),0);
});
