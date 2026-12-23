import {test} from 'node:test';
import assert from 'node:assert/strict';
import {defaultJobs,defaults,watchlist,unknownMetrics,type Candidate,type SearchIntent} from '../packages/contracts/index';
import {scorePost} from '../apps/service/rank';
import {assessQuality} from '../apps/service/quality';

// Fixed, synthetic out-of-sample set. Positive means worth reviewing, never confirmed eligibility.
// Each pair is a positive and a hard negative. Keep evaluation separate from regression fixtures.
const groups:[SearchIntent,string,string[][]][]=[
  ['Opportunities and hiring','internship',[
    ['Seeking a Go intern for the compiler team. Apply here: https://jobs.example/1','Seeking a Go internship. I can join immediately. Please refer me.'],
    ['We are hiring a remote frontend intern in India. Send your GitHub.','Can you share who is hiring a frontend intern in India?'],
    ['Backend intern wanted for a distributed team. Apply by March.','Working as a backend intern was great. Hiring was hard last year.'],
    ['Infra team is hiring a security intern, ₹32k/month. WFH.','Hiring a security intern. Remote for the first month then onsite.'],
    ['Apply for a Python internship. APAC remote, no degree required.','Python internship applications closed. Do not apply.'],
    ['We are looking for a compiler intern. Email team@sample.example','Our compiler intern position has been filled. Thanks for applying!'],
    ['Hiring a tools intern for 10 weeks. No prior experience required.','Hiring a tools intern for 10 weeks. Must have 2 years of work experience.'],
    ['Cloud intern at Rain Labs https://jobs.example/cloud','We are hiring a cloud intern for London. UK residents only.'],
    ['We are hiring a design systems intern. Home based, 25k/month.','Hiring a design systems intern. Apply and pay an application fee.'],
    ['Internship vacancy for an Android developer. Share a demo.','Interested in a remote Android internship? Buy our interview course.'],
    ['Hiring a software intern in India. Degree preferred. ₹21k per month.','Hiring a software intern in India. College degree mandatory.'],
    ['Our team is hiring a QA intern. Apply using your best personal project.','We are hiring a QA intern. This is an unpaid internship.'],
    ['Hiring a database intern. Remote worldwide. No degree or prior jobs needed.','Database intern wanted. Remote worldwide except India. Apply today.'],
    ['We are recruiting a systems intern. Send CV to team@sample.example','Our intern is recruiting volunteers to test a survey on student housing.'],
    ['Role: robotics intern. Apply online. No fee. Fully remote.','Role: robotics intern. Remote. Apply for guaranteed selection with a security deposit.'],
    ['We are hiring a Linux intern. Remote. 3 months. Fixed ₹24,000/month plus bonus.','We are hiring a Linux intern. Fixed ₹12k/month plus ₹25k bonus.'],
    ['Hiring for an ML intern. Remote. Freshers welcome. See https://careers.example/ml','Hiring for an ML intern. Applicants must be currently enrolled.'],
    ['We are hiring a part-time game intern. Apply via DM.','I applied for a game intern role. The hiring process took weeks.'],
    ['We are hiring an intern for network testing. No office attendance required.','Hiring an intern for network testing. Weekly office attendance required.'],
    ['Hiring a backend intern. Applications reopened today. Apply now.','We are not hiring a backend intern this semester. Beware of fake posts.']
  ]],
  ['Product releases','Comet',[
    ['Comet shipped version 8 for Linux','Comet version 8 launch postponed indefinitely'],
    ['We rolled out Comet today. Try the beta.','Can someone release Comet beta already?'],
    ['Comet is now available in the app store.','Comet beta release rumor only.'],
    ['Comet launches its public API, see pricing.','No plans to release Comet version 2.'],
    ['Comet 3.2 released with a faster editor.','Comet release pricing predictions?']
  ]],
  ['Technical insights and educational content','Rust',[
    ['Rust walkthrough with examples of ownership and borrowing.','Does anyone have a Rust code walkthrough?'],
    ['How to profile memory leaks in Rust.','Looking for a tutorial on Rust memory leaks.'],
    ['Rust profiling guide with a reproducible latency benchmark.','Rust guide giveaway. Repost to get the code.'],
    ['Rust postmortem with code for a deadlock fix.','I need a Rust code example by tonight.'],
    ['Benchmarking Rust async APIs using a trace replay.','Hiring Rust engineer to write a tutorial with code.']
  ]],
  ['Research and discoveries','Ocean',[
    ['Ocean study finds a link between pH and growth.','Seeking participants for an Ocean study. No results yet.'],
    ['Ocean preprint with an open dataset.','Can anyone share a dataset for my Ocean study?'],
    ['Ocean paper published in the journal of biology.','Ocean paper not published yet.'],
    ['New Ocean experiment measured dissolved carbon.','No evidence for this fake claim about the Ocean study.'],
    ['Ocean replication results challenge current models.','Ocean research assistant wanted. Submit a sample.']
  ]],
  ['News and announcements','Transit',[
    ['Transit authority confirms a change to fares.','Transit policy change unconfirmed.'],
    ['City issued a statement on Transit delays.','I wish Transit announced the policy change.'],
    ['Government approved the Transit budget today.','Transit company has not announced any change.'],
    ['Court ruling on Transit fares published yesterday.','Transit agency reports? When will it publish the results?'],
    ['Transit firm reported ridership results.','Parody headline: Transit company confirms a new policy.']
  ]]
];

test('independent watchlist examples measure the actionable feed with strict quality',()=>{
  let tp=0,fp=0,fn=0;
  for(const [intent,term,pairs] of groups){
    const jobs=intent==='Opportunities and hiring';
    const rule=watchlist.parse({name:term,intent,terms:[{kind:jobs?'related':'word',direction:'include',text:term}],
      jobs:jobs?{...defaultJobs,currency:'INR',mode:'Remote',country:'India',employment:'Internship',minimum:20000,beginner:true,noDegree:true,noEnrollment:true}:undefined,
      quality:{...defaults.quality,level:'Strict',profile:jobs?'Jobs and internships':'General monitoring',minimum:60}});
    const counts={tp:0,fp:0,tn:0,fn:0};
    for(const pair of pairs)for(const [i,text] of pair.entries()){
      const p:Candidate={id:'1',canonicalId:'1',namespace:'mock',kind:'original',authorId:null,displayName:null,handle:null,
        language:'en',text,metrics:unknownMetrics,createdAt:0,observedAt:60000,observation:'fixture'};
      const x=scorePost(p,rule,defaults,{quality:intent=>assessQuality(undefined,p,rule.quality!,p.observedAt,{},intent)});
      const hit=!!x.result&&!x.requiredFilter&&!x.result.quality?.filtered&&!x.result.eligibility?.lowConfidence&&x.intent.status==='match';
      counts[i===0?hit?'tp':'fn':hit?'fp':'tn']++;
    }
    tp+=counts.tp;fp+=counts.fp;fn+=counts.fn;
    console.log(term,counts);
    assert.ok(counts.tp>counts.fn&&counts.tn>counts.fp);
  }
  assert.ok(tp/(tp+fp)>=.8&&tp/(tp+fn)>=.9);
});
