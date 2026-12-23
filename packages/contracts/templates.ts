import {defaultIntent,defaultJobs,defaultQuality,watchlist,type QualityPolicy,type Rule,type SearchIntent} from './index';
import {suggestedRelatedTerms} from './related-terms';

type Starter={name:string;profile:QualityPolicy['profile'];terms:string[];exclude:string[];hours:number;intent?:SearchIntent};
export const templates:Starter[]=[
  {name:'Internships',profile:'Jobs and internships',terms:['internship','paid fellowship','intern opening'],exclude:['interview prep'],hours:48},
  {name:'Software Engineering Jobs',profile:'Jobs and internships',terms:['software engineer','SWE','SDE','backend engineer','frontend engineer','full stack engineer','platform engineer'],exclude:['interview prep'],hours:72},
  {name:'Remote Jobs',profile:'Jobs and internships',terms:['remote','work from home','distributed team','work from anywhere'],exclude:['office only'],hours:72},
  {name:'AI and Machine Learning',profile:'Technology and software',terms:['artificial intelligence','machine learning','LLM','inference','fine-tuning','model evaluation'],exclude:['prompt pack'],hours:48},
  {name:'Technology News',profile:'News and announcements',terms:['semiconductor','cloud','cybersecurity','software','data center','chipmaker'],exclude:['sponsored'],hours:24},
  {name:'Open Source',profile:'Technology and software',terms:['open source','GitHub','maintainer','contributor','release notes'],exclude:['star for star'],hours:72},
  {name:'Startup and Product Launches',profile:'Product launches',terms:['launch','shipped','now live','public beta','general availability','early access'],exclude:['giveaway'],hours:48},
  {name:'Developer Tools',profile:'Technology and software',terms:['developer tools','CLI','SDK','debugger','IDE'],exclude:['coupon'],hours:72},
  {name:'Research',profile:'Research and education',terms:['preprint','study','research','paper','replication','arXiv'],exclude:['essay writing service'],hours:168},
  {name:'Custom Watchlist',profile:'General monitoring',terms:[],exclude:[],hours:24}
];
export const internshipRoles=['Software engineering','Frontend','Backend','Full stack','AI','Machine learning','DevOps','Infrastructure','Data science'];
export function starterRule(template:Starter,choices:string[]=[]):Rule{
  const {name,profile,terms,exclude,hours}=template;
  const internships=name==='Internships';
  const keywords=terms.length?terms:choices;
  const hiring=profile==='Jobs and internships';
  const jobs=hiring?{...defaultJobs,employment:internships?'Internship':'Job',mode:name==='Remote Jobs'?'Remote':'Any',
    roles:choices,beginner:internships,includeUnknown:true}:undefined;
  return watchlist.parse({
    name:terms.length?name:keywords.join(' · ').slice(0,80),jobs,enabled:false,
    quality:{...defaultQuality,profile,level:hiring?'Strict':'Balanced'},
    intent:template.intent??defaultIntent(profile),freshness:{mode:'duration',seconds:hours*3600},
    authorCooldownSeconds:hiring?900:300,standard:hiring?70:65,immediate:85,
    terms:[...keywords.map(text=>({direction:'include',text,kind:suggestedRelatedTerms(text).length?'related':'phrase'})),
      ...exclude.map(text=>({direction:'exclude',text,kind:'phrase'}))]
  });
}
