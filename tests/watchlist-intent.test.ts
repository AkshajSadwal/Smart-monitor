import assert from 'node:assert/strict';
import test from 'node:test';
import {defaultQuality,defaults,unknownMetrics,watchlist,type Candidate,type Rule,type WatchlistPreview} from '../packages/contracts/index';
import {searchQueryTerms} from '../packages/contracts/related-terms';
import {createApi} from '../apps/service/api';
import {Monitor} from '../apps/service/monitor';
import {assessQuality} from '../apps/service/quality';
import {scorePost} from '../apps/service/rank';
import {Store} from '../apps/service/storage';

const now=Date.parse('2026-11-27T12:00:00Z');
const strictJobs={...defaultQuality,profile:'Jobs and internships' as const,level:'Strict' as const,minimum:60};
const settings={...defaults,quality:strictJobs};
const rule=watchlist.parse({name:'Internships',terms:[{direction:'include',kind:'related',text:'Internship'}]});
const metrics={likes:0,reposts:0,replies:0,views:0};
const wayfair='Wayfair is hiring a Machine Learning Intern in Bangalore. Skills required: Python, SQL and machine learning. Apply through our official careers page.';
const personal='My friend went for an internship and had a terrible experience.';
const bait="URGENT INTERNSHIP!!! Like, follow and repost to get the application link. Don't miss this opportunity!";
const frontend='We are looking for a frontend internship candidate with React experience. Remote, three months. Applications close December 10.';
const post=(text:string,extra:Partial<Candidate>={}):Candidate=>({
  id:'1',canonicalId:'1',namespace:'x',text,handle:'recruiting',authorId:'50',displayName:null,language:'en',kind:'original',
  createdAt:now-60_000,observedAt:now,metrics,observation:'offline',collector:'session',...extra,
});
function evaluate(text:string,watch:Rule=rule,extra:Partial<Candidate>={},history:Parameters<typeof assessQuality>[4]={}){
  const candidate=post(text,extra);
  return scorePost(candidate,watch,settings,{quality:intent=>assessQuality(undefined,candidate,watch.quality??settings.quality,now,history,intent)});
}

test('the four manual samples distinguish actionable hiring from discussion and bait',()=>{
  const first=evaluate(wayfair),second=evaluate(personal),third=evaluate(bait),fourth=evaluate(frontend);
  assert.deepEqual(first.keywords.terms,[{original:'Internship',matched:'intern',related:true}]);
  for(const value of [first,fourth]){
    assert.ok(value.keywords.matched);
    assert.equal(value.intent.status,'match');
    assert.ok(value.result!.score>=80);
    assert.equal(value.result!.quality?.filtered,undefined);
  }
  for(const value of [second,third]){
    assert.ok(value.keywords.matched);
    assert.equal(value.intent.status,'mismatch');
    assert.equal(value.result!.classification,'silent');
    assert.ok(value.result!.score<rule.standard);
  }
  assert.ok(third.result!.penalties.some(item=>item.reason==='Engagement bait'));
});

test('zero-engagement and short opportunities outrank viral discussion, old openings and job seekers',()=>{
  const short=evaluate('Hiring ML intern.',rule,{authorPostCount:2,authorCreatedAt:now-86_400_000});
  assert.equal(short.intent.status,'match');
  assert.ok(short.result!.score>=rule.standard);
  assert.equal(short.result!.quality?.filtered,undefined);
  assert.equal(short.result!.score,evaluate('Hiring ML intern.',rule,{metrics:unknownMetrics}).result!.score);
  assert.equal(evaluate('Hiring interns. Share this with a colleague.').intent.status,'match');
  const viral={likes:100_000,views:1_000_000,reposts:2000,replies:500};
  for(const text of [
    personal,"I'm actively looking for an internship. Any leads?",
    'We are looking for an internship this summer.',
    'Does anyone know if Acme is hiring interns this summer?',
    'We were hiring for an internship last year. Applications are closed.',
    'Internship interview prep and career tips for students.',
    'Hiring managers prefer internship experience to a list of skills.',
    'An argument about whether an internship should be required.',
  ]){
    const value=evaluate(text,{...rule,standard:0,immediate:0},{metrics:viral});
    assert.notEqual(value.intent.status,'match',text);
    assert.equal(value.result!.classification,'silent',text);
    assert.ok(value.result!.score<50,text);
  }
  assert.equal(evaluate(personal,{...rule,intent:'Any relevant discussion'}).intent.status,'match');
});

test('bounded alternatives use whole terms in local matching and search query input',()=>{
  const original=rule.terms[0];
  assert.deepEqual([...searchQueryTerms([rule,rule])],['"internship"','"intern"','"interns"','"internships"']);
  assert.equal(evaluate('We are hiring interns.').keywords.terms[0]?.matched,'interns');
  assert.equal(evaluate('Internships available now.').keywords.terms[0]?.matched,'internships');
  for(const text of ['internal medicine openings','international shipping jobs','@intern and #internship updates']){
    assert.equal(evaluate(text).keywords.matched,false,text);
  }
  const exact={...rule,terms:[{...original,kind:'word' as const}]};
  assert.equal(evaluate(wayfair,exact).reason,'Required terms did not match');
  assert.equal(evaluate(frontend,exact).keywords.terms[0]?.related,false);
  assert.deepEqual([...searchQueryTerms([exact])],['internship']);
  const custom={...rule,terms:[{...original,relatedTerms:['graduate placement','Graduate placement']},
    {kind:'related' as const,direction:'exclude' as const,important:false,text:'unpaid',relatedTerms:['uncompensated']}]};
  assert.deepEqual([...searchQueryTerms([custom])],['"internship"','"graduate placement"']);
  assert.equal(evaluate(wayfair,custom).keywords.matched,false);
  assert.equal(evaluate('A graduate placement is currently available.',custom).keywords.terms[0]?.related,true);
  assert.equal(evaluate('Uncompensated graduate placement.',custom).reason,'Excluded term');
  assert.equal(evaluate('Learn about memory allocations.',{...rule,terms:[{...original,text:'allocation'}]}).keywords.matched,true);
});

test('topic defaults and explicit intents require evidence beyond the keyword',()=>{
  const examples=[
    ['Technology and software','Python','How to use async functions in Python with a code example and benchmark.'],
    ['News and announcements','rail','The ministry announced a new rail policy today and published the official statement.'],
    ['Product launches','editor','Our editor update is now available. Download version 2.1 for the new export feature.'],
    ['Research and education','fusion','A new fusion study reports measured results and publishes the dataset and method.'],
  ] as const;
  for(const [profile,keyword,text] of examples){
    const watch={...rule,quality:{...strictJobs,profile},terms:[{...rule.terms[0],text:keyword,kind:'word' as const}]};
    assert.equal(evaluate(text,watch).intent.status,'match',profile);
    assert.equal(evaluate(`${keyword} is fun! Everyone is talking about it.`,watch).result?.classification,'silent',profile);
  }
  const custom={...rule,intent:'Custom' as const,customIntentTerms:['machine learning']};
  assert.equal(evaluate(wayfair,custom).intent.status,'match');
  assert.equal(evaluate(frontend,custom).intent.status,'mismatch');
  assert.equal(evaluate('Internship in machine learningish topics.',custom).intent.status,'mismatch');
});

test('recruitment warnings explain combinations while leaving educational fees and payroll alone',()=>{
  const samples=[
    ['Guaranteed internship requiring a ₹999 registration fee. Apply now.',/applicant fee.*guaranteed employment/i],
    ['Guaranteed internship requiring a ₹999 registration fee. A training program is included.',/applicant fee.*guaranteed employment/i],
    ['Internship available. A security deposit is required. No qualifications or interview needed. Transfer ₹500 immediately.',/no interview or qualifications.*pressure to pay/i],
    ['Internship at Acme. Payment is required to secure your role. Training program included.',/payment tied to securing/i],
    ['Internship at Acme. Send your bank login and OTP by DM to apply.',/sensitive financial information/i],
    ['Internship available with guaranteed selection. Pay ₹999 to register.',/applicant fee.*guaranteed employment/i],
    ['Internship is open. Guaranteed salary. Earn thousands daily without work. Pay an application fee.',/unrealistic earnings claims/i],
  ] as const;
  for(const [text,expected] of samples){
    const value=evaluate(text);
    assert.equal(value.intent.reason,'Potential recruitment scam',text);
    assert.equal(value.result!.classification,'silent',text);
    const warning=value.result!.quality?.warnings?.find(warning=>warning.reason==='Potential recruitment scam');
    assert.match(warning?.detail??'',expected,text);
    assert.match(warning!.detail,/cannot verify fraud/);
    assert.ok(value.result!.quality!.score<strictJobs.minimum,text);
  }
  for(const text of [
    'Machine learning interns receive paid training. No application fee. Submit your resume through our careers page.',
    'Our educational program prepares students for an internship. The ₹999 registration fee covers coursework. Scholarships are available.',
    'Internship scholarship applications are open. Registration fees are waived.',
    'We are hiring a frontend intern. No interview is required. Apply via our careers page.',
    'We are hiring a frontend intern. Use our careers page to apply. After the offer, provide bank details for payroll.',
    'Beware of guaranteed internship ads asking for a ₹999 registration fee. Never pay a recruiter.',
  ]){
    assert.ok(!evaluate(text).result?.quality?.warnings?.some(warning=>warning.reason==='Potential recruitment scam'),text);
  }
  assert.equal(evaluate('Internship applications are closed.').intent.reason,'Closed applications');
  assert.match(evaluate(personal).intent.reason,/Personal experience/);
  assert.equal(evaluate(bait).intent.reason,'Engagement bait');
});

test('engagement warnings use known ratios, age and other evidence while leaving content quality independent',()=>{
  const healthy={likes:9000,views:180000,replies:300,reposts:450};
  const extreme={...unknownMetrics,likes:9000,views:10000};
  const sample={createdAt:now-30*60_000};
  const warning=(value:ReturnType<typeof evaluate>)=>value.result?.quality?.warnings?.find(item=>item.reason==='Unusual engagement pattern');
  const ordinary=evaluate(wayfair,rule,{...sample,metrics:healthy});
  const flagged=evaluate(wayfair,rule,{...sample,metrics:extreme});
  assert.match(warning(flagged)?.detail??'',/90% of reported views/);
  assert.equal(flagged.result!.quality?.score,ordinary.result!.quality?.score);
  assert.ok(flagged.result!.signals.find(signal=>signal.key==='popularity')!.weight<
    ordinary.result!.signals.find(signal=>signal.key==='popularity')!.weight);
  assert.equal(warning(ordinary),undefined);
  assert.equal(warning(evaluate(wayfair,rule,{metrics:{...extreme,likes:8400}})),undefined); // young counters can lag
  assert.ok(warning(evaluate(wayfair,rule,{metrics:extreme})));
  assert.ok(warning(evaluate(wayfair,rule,{metrics:extreme,createdAt:null})));
  assert.equal(warning(evaluate(wayfair,rule,{...sample,metrics:{...extreme,views:null}})),undefined);
  assert.equal(warning(evaluate(wayfair,rule,{...sample,metrics:{...extreme,likes:null}})),undefined);
  assert.equal(warning(evaluate(wayfair,rule,{...sample,metrics:{...metrics,likes:4,views:5}})),undefined);
  const moderate={...unknownMetrics,likes:540,views:900,replies:0};
  assert.equal(warning(evaluate(wayfair,rule,{...sample,metrics:moderate})),undefined);
  assert.match(warning(evaluate(wayfair,rule,{...sample,metrics:{...moderate,reposts:0}}))?.detail??'',/replies and reposts/);
  assert.match(warning(evaluate(wayfair,rule,{...sample,metrics:moderate},{authorMedianLikes:15,
    previous:{collectedAt:now-300_000,metrics:{...unknownMetrics,likes:30}}}))?.detail??'',/local median.*two local observations/);
  const disabled={...rule,quality:{...strictJobs,engagement:false}};
  assert.equal(warning(evaluate(wayfair,disabled,{...sample,metrics:extreme})),undefined);
  assert.notEqual(ordinary.result!.classification,'silent');
  assert.notEqual(flagged.result!.classification,'silent');
});

test('high engagement cannot lift a generic announcement to the top ranking band',()=>{
  const generic='Hiring interns. Apply now for a great opportunity.';
  const viral={likes:9000,views:10000,replies:120,reposts:150};
  const matured={createdAt:now-40*60_000};
  const without=evaluate(generic,rule,{...matured,metrics});
  const withPopularity=evaluate(generic,rule,{...matured,metrics:viral});
  const detailed=evaluate(wayfair,rule,{...matured,metrics});
  assert.equal(withPopularity.intent.reason,'Insufficient opportunity details');
  assert.equal(without.result!.quality?.score,withPopularity.result!.quality?.score);
  assert.ok(withPopularity.result!.score-without.result!.score<=2);
  assert.ok(withPopularity.result!.score<rule.immediate);
  assert.ok(detailed.result!.score>withPopularity.result!.score);
  assert.ok(detailed.result!.score>=rule.standard);
});

test('sample preview inherits live ranking rules and never writes content or author history',async()=>{
  const store=new Store(':memory:'),monitor=new Monitor(store,()=>now);
  store.set('preferences',settings);
  const list=store.saveList(rule,now);
  const {api,setOrigin}=createApi(monitor,{profile:'test',controlToken:'fixture-control',stop:()=>{},erase:async()=>{}});
  const host='127.0.0.1:43123',origin='http://'+host;
  setOrigin(origin);
  try{
    const boot=await api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'fixture-control'},payload:{}});
    const session=await api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce:new URL(boot.json().url).hash.slice(6)}});
    const headers={host,origin,cookie:String(session.headers['set-cookie']).split(';')[0],'x-monitor-csrf':session.json().csrf};
    const preview=async(text:string,ageMinutes?:number,counts:Partial<Candidate['metrics']>=metrics):Promise<WatchlistPreview>=>{
      const response=await api.inject({method:'POST',url:'/api/v1/watchlists/preview',headers,
        payload:{rule,sample:{text,ageMinutes,metrics:counts}}});
      assert.equal(response.statusCode,200,response.body);
      return response.json();
    };
    const eligible=await preview(wayfair,1);
    assert.ok(eligible.contentQuality!>=strictJobs.minimum);
    assert.deepEqual(eligible.metrics,metrics);
    assert.ok(!eligible.unavailable.includes('Unentered engagement counts'));
    const mixed=await preview(wayfair,1,{likes:0,replies:0,reposts:0});
    assert.deepEqual(mixed.metrics,{...metrics,views:null});
    assert.ok(mixed.unavailable.includes('Unentered engagement counts'));
    assert.deepEqual((await preview(wayfair,1,{})).metrics,unknownMetrics);
    assert.equal(mixed.result!.signals.find(signal=>signal.key==='popularity')?.value,0);
    assert.ok((await preview(wayfair,1,{})).result!.unavailable.includes('popularity'));
    assert.notEqual(eligible.notification,'ineligible');
    assert.match(eligible.unavailable.join(' '),/Author history/);
    assert.match((await preview(wayfair)).unavailable.join(' '),/Publication age/);
    assert.equal((await preview(personal,1)).notification,'ineligible');
    assert.equal((await preview(bait,1)).notification,'ineligible');
    const warning=await preview('Guaranteed internship requiring a ₹999 registration fee.',1);
    assert.equal(warning.notification,'ineligible');
    assert.ok(warning.warnings.some(warning=>warning.reason==='Potential recruitment scam'));
    assert.match((await preview(wayfair,30,{likes:9000,views:10000})).warnings[0]?.detail??'',/90% of reported views/);
    assert.ok((await preview(frontend,1500)).filters.includes('Older than your selected date limit'));
    for(const table of ['posts','post_quality','author_quality','scores','notifications']){
      assert.equal(store.count(`SELECT count(*) n FROM ${table}`),0,table);
    }
    const first=post(wayfair);
    monitor.ingest(first,[list],now,false,false);
    const live=store.matches('x',first.id)[0];
    assert.equal(live.score,eligible.result?.score);
    assert.equal(live.quality?.score,eligible.contentQuality);
    assert.equal(live.classification,eligible.notification);
    const repost=post(wayfair,{id:'2',canonicalId:'2',observation:'repeat'});
    monitor.ingest(repost,[list],now,false,false);
    const repeat=store.matches('x',repost.id)[0];
    assert.equal(repeat.classification,'silent');
    assert.match(repeat.quality?.filtered??'',/previously collected post/);
  }finally{await api.close();await monitor.stop();store.close();}
});
