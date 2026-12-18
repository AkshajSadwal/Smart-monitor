import {defaults,defaultJobs,watchlist,unknownMetrics,type Candidate,type SearchIntent} from '../packages/contracts/index';
import {scorePost} from '../apps/service/rank';

const groups:[SearchIntent,string,string[],string[]][]=[
  ['Technical insights and educational content','Python',[
    'Python tutorial with a code example for parsing logs','Python deep dive into async cancellation and queues',
    'Python postmortem: how we reduced API latency by 30%','Python benchmark results with dataset and code'
  ],['Python is neat','Looking for a Python tutorial','Python developer needed','I need a Python guide for async code']],
  ['News and announcements','Chip',[
    'Chip maker confirms policy change today','Chip maker issues a statement on supply delays','Chip maker announced results today','Chip maker unveils new data on demand'
  ],['Chip stock?','Chip fans assemble','I wish they announced a Chip update','Chip sales guesses']],
  ['Product releases','Studio',[
    'Studio released version 3.1 with pricing','Studio ships a new beta for mobile','Studio is now live. Download the app','Studio launch with demo and features'
  ],['Studio rumors','Please launch Studio beta','Studio is great','Studio product idea']],
  ['Research and discoveries','Vision',[
    'Vision study finds a gap in results','Vision arXiv preprint with a dataset','Vision ablation study measured results','Vision replication shows accuracy gains on a new dataset'
  ],['Vision board','Vision research job','Vision quote','Vision is cool']],
  ['Opportunities and hiring','intern',[
    'We are hiring a software intern. Apply today','Role: Design Intern. Remote. Apply here.',
    'Backend intern wanted. Send your CV to our team.','Hiring a data intern, remote, Python required.'
  ],['I applied for a software intern role. The hiring manager gave me a task.','Applying for an intern role. Please refer me.','Unpaid intern. Apply now','Hiring intern. Registration fee required.']],
  ['Custom','Database',[
    'Database migration checklist','Database migration with rollback','Database migration tips','Database migration case study'
  ],['Database joke','Database update','Database quote','Database memes']]
];

export function evaluateRecommendations(){
  return groups.map(([intent,term,yes,no])=>{
    const rule=watchlist.parse({name:term,intent,terms:[{kind:'word',direction:'include',text:term}],
      customIntentTerms:intent==='Custom'?['migration']:undefined,jobs:intent==='Opportunities and hiring'?defaultJobs:undefined});
    const rows=[...no,...yes].map(text=>{
      const post:Candidate={namespace:'mock',id:'1',canonicalId:'1',text,createdAt:0,observedAt:1000,kind:'original',
        language:null,handle:null,displayName:null,authorId:null,observation:'example',metrics:{...unknownMetrics,likes:no.includes(text)?10000:0}};
      const result=scorePost(post,rule,defaults);
      return {positive:yes.includes(text),match:result.intent.status==='match'&&!!result.result,score:result.result?.score??0};
    });
    return {term,tp:rows.filter(r=>r.positive&&r.match).length,fp:rows.filter(r=>!r.positive&&r.match).length,
      top3:rows.sort((a,b)=>b.score-a.score).slice(0,3).filter(r=>r.positive).length};
  });
}
