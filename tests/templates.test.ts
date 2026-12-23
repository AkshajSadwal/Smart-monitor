import assert from 'node:assert/strict';
import test from 'node:test';
import {templates,starterRule} from '../packages/contracts/templates';
import {diverseHighlights} from '../packages/contracts/highlights';
import {type Candidate,type Post,watchlist,defaults,unknownMetrics} from '../packages/contracts/index';
import {scorePost} from '../apps/service/rank';
import {evaluateRecommendations} from './recommendation-evaluation';

test('templates are independent paused drafts with neutral defaults',()=>{
  for(const template of templates){
    const rule=starterRule(template,template.terms.length?[]:['databases']);
    assert.equal(watchlist.parse(rule).enabled,false);
    assert.equal(rule.jobs?.country??'','');
    assert.equal(rule.jobs?.minimum??0,0);
    assert.equal(!!rule.jobs,template.profile==='Jobs and internships');
  }
  const internship=starterRule(templates[0],['Backend']);
  assert.equal(internship.jobs?.beginner,true);
  assert.deepEqual(starterRule(templates[0]).jobs?.roles,[]);
});

test('synthetic intent and top-three ordering with popular distractors',()=>{
  const report=evaluateRecommendations();
  console.log(report);
  for(const group of report){
    assert.ok(group.tp>=3&&group.fp===0&&group.top3===3,group.term);
  }
});

test('dashboard spreads close matches across authors and topics without losing updates',()=>{
  const card=(authorId:string,listId:string,score:number)=>({authorId,matches:[{listId,score}]} as Post);
  const items=[card('1','A',95),card('1','A',94),card('2','B',92),card('3','C',60)];
  assert.deepEqual(diverseHighlights(items),[items[0],items[2],items[1],items[3]]);
});

test('pay periods, third-party estimates, optional experience and applicant posts',()=>{
  const draft=starterRule(templates[0]);
  const check=(text:string)=>scorePost({text,metrics:unknownMetrics,handle:null,language:null,displayName:null,authorId:null,
    id:'1',canonicalId:'1',kind:'original',namespace:'mock',createdAt:0,observedAt:60000,observation:'fixture'},
    {...draft,enabled:true,jobs:{...draft.jobs!,minimum:25,period:'hour'}},defaults).result?.eligibility;
  assert.equal(check('Hiring software intern. USD 20/hour. Apply now.')?.state,'REJECTED');
  assert.equal(check('Hiring software intern. USD 30/hour. 2 years of professional experience preferred.')?.checks.stipend,'confirmed');
  assert.equal(check('Hiring software intern. Estimated salary USD 30/hour.')?.checks.stipend,'unknown');
  assert.equal(check('I applied for an intern role. Hiring team assigned a task.')?.state,'REJECTED');
  assert.equal(check('Apply now for a paid fellowship. USD 30/hour.')?.state,'NEEDS VERIFICATION');
});

test('held-out editorial negatives cannot be rescued by context or popularity',()=>{
  const samples=[
    [3,'Machine learning: fake announcement about a benchmark release with example code'],
    [4,'Cloud provider has not announced a policy change today'],
    [5,'GitHub tutorial with code and guide: misleading headline'],
    [6,'We have not released our public beta with new features'],
    [8,'False claim that the research paper published new accuracy results'],
  ] as const;
  for(const [index,text] of samples){
    const list={...starterRule(templates[index]),enabled:true};
    const p:Candidate={namespace:'mock',id:'1',canonicalId:'1',text,createdAt:0,observedAt:1000,kind:'quote',
      language:null,handle:null,displayName:null,authorId:null,observation:'example',metrics:{...unknownMetrics,likes:100000}};
    for(const contextualRanking of [false,true]){
      const result=scorePost(p,list,{...defaults,contextualRanking},{feedback:1});
      assert.equal(result.keywords.matched,true,text);
      assert.equal(result.intent.status,'mismatch',text);
      assert.equal(result.result?.classification,'silent');
    }
  }
});
