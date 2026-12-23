import {isFresh,normalize,termKey,type Candidate,type IntentMatch,type Metrics,type Rule,type Score,type Settings,type Signal,type WatchlistPreview} from '../../packages/contracts/index';
import {containsTerm,termAlternatives} from '../../packages/contracts/related-terms';
import {contextualFit} from './context';
import {assessIntent,type QualityEvidence} from './quality';

import {assessInternship,internshipRank,type ListingReview} from './internship';

const references = {likes:500,reposts:100,replies:100,views:50000};
const growthWeights = {likes:1,reposts:2,replies:1};
const engagementSignal=(key:Signal)=>key==='popularity'||key==='velocity';
const hour = 3_600_000;
type Factors = {review?:ListingReview;now?:number;muted?:boolean;favorite?:boolean;feedback?:number;following?:number;likedAuthor?:number;repeated?:boolean;authorMedianLikes?:number;previous?:{collectedAt:number;metrics:Metrics};quality?:(intent:IntentMatch)=>QualityEvidence|undefined};

export function freshnessFilter(post:Candidate,rule:Rule,settings:Settings,now:number){
  return isFresh(post.createdAt,rule.freshness??settings.freshness,now)?undefined:
    post.createdAt===null?'Published time unavailable':'Older than your selected date limit';
}

type Evaluation=Pick<WatchlistPreview,'keywords'|'intent'|'result'|'reason'>&{unresolved:boolean;requiredFilter?:string};
export function keywordEvidence(post:Candidate,rule:Rule){
  const text = normalize(post.text).replace(/https?:\/\/\S+/gu,' ');
  const included = rule.terms.filter(t => t.direction === 'include');
  const find=(term:Rule['terms'][number])=>termAlternatives(term).find(alternative=>containsTerm(text,alternative.value));
  const hits=included.flatMap(term=>{
    const hit=find(term);
    return hit?[{term,evidence:{original:term.text,matched:hit.related?hit.value:term.text,related:hit.related}}]:[];
  });
  const keywords={matched:!!hits.length&&(rule.mode==='ANY'||hits.length===included.length),terms:hits.map(hit=>hit.evidence)};
  return {keywords,hits,find,included};
}

export function scorePost(post:Candidate, rule:Rule, settings:Settings, factors:Factors = {}):Evaluation {
  const {keywords,hits,find,included}=keywordEvidence(post,rule);
  const intent=assessIntent(post.text,rule,rule.quality??settings.quality);
  const reject = (reason:string, unresolved=false):Evaluation => ({result:null,reason,unresolved,keywords,intent});
  const account = post.handle ? normalize(post.handle).replace(/^@/, '') : null;
  if (!rule.enabled) return reject('Watchlist paused');
  if (factors.muted) return reject('Author muted');
  if (rule.allowedAuthors.length && (!account || !rule.allowedAuthors.includes(account))) return reject('Author filter');
  if (rule.language && post.language?.toLowerCase() !== rule.language) return reject('Language filter');
  if(rule.terms.some(t=>t.direction==='exclude'&&find(t)))return reject('Excluded term');
  if(!keywords.matched)return reject('Required terms did not match');
  const eligibility=rule.jobs||rule.remoteInternship?assessInternship(post,intent,factors.now??post.observedAt,rule.jobs?factors.review:undefined,rule.jobs):undefined;
  if(eligibility){
    if(!rule.jobs){eligibility.state='REJECTED';eligibility.reasons.unshift('Set your vacancy requirements to resume reviews');}
    if(/Disputed or misleading/.test(intent.reason)){eligibility.state='REJECTED';eligibility.reasons.unshift(intent.reason);}
    if(eligibility.state==='REJECTED')Object.assign(intent,{status:'mismatch',reason:eligibility.reasons[0]});
    else if(intent.status!=='match')Object.assign(intent,{status:'match',reason:'Vacancy details found',details:1});
  }
  const matched=hits.map(hit=>hit.term);
  const counters = Object.keys(growthWeights) as (keyof typeof growthWeights)[];
  const available=counters.flatMap(key=>{
    const count=post.metrics[key];
    return count===null?[]:[{key,count}];
  });
  const incomplete=available.length<counters.length;
  const engagement=available.reduce((sum,{count})=>sum+count,0);
  if (rule.minEngagement > engagement) {
    return reject(incomplete?'Minimum engagement cannot be confirmed':'Below minimum engagement',incomplete||engagement>=rule.minEngagement/2);
  }
  const coverage=rule.mode==='ANY'&&included.length>1?Math.min(1,.75+(matched.length-1)*.125):matched.length/included.length;
  const relevance = .4 + .4 * coverage
    + (matched.some(t => t.kind === 'phrase') ? .1 : 0)
    + (matched.some(t => t.important || settings.importantTerms.some(x => normalize(x) === termKey(t))) ? .1 : 0);
  const popularity = (Object.keys(references) as (keyof typeof references)[]).flatMap(key => {
    const count = post.metrics[key];
    return count === null ? [] : [Math.min(1,Math.log1p(count)/Math.log1p(references[key]))];
  });
  const baseline=factors.authorMedianLikes;
  const relative=baseline===undefined||post.metrics.likes===null?undefined:Math.min(1,(post.metrics.likes+1)/(2*(baseline+1)));
  const absolute=popularity.length?popularity.reduce((a,b)=>a+b,0)/popularity.length:undefined;
  let velocity: number | undefined;
  let detail: string | undefined;
  const previous = factors.previous;
  const age = post.createdAt === null ? -1 : (post.observedAt - post.createdAt) / hour;
  if (previous && post.observedAt - previous.collectedAt >= 300_000) {
    const changes = counters.flatMap(key => {
      const start = previous.metrics[key], end = post.metrics[key];
      return start === null || end === null || end < start ? [] : [(end-start)*growthWeights[key]];
    });
    if (changes.length) {
      velocity = changes.reduce((a,b) => a+b,0) * hour / (post.observedAt-previous.collectedAt);
      detail = 'Measured growth per hour';
    }
  } else if (!previous && age >= 0 && available.length) {
    velocity = available.reduce((sum,{key,count})=>sum+count*growthWeights[key],0) / Math.max(age,.5);
    detail = incomplete?'Estimated growth from available counts and post age':'Estimated growth from post age';
  }
  const purposeful=intent.intent!=='Any relevant discussion'&&intent.status==='match';
  const sparse=purposeful&&intent.intent==='Opportunities and hiring'&&intent.details===0;
  const values: Partial<Record<Signal,number>> = {
    term: Math.min(1,purposeful&&!sparse?Math.max(relevance,.94):relevance),
    popularity:absolute===undefined||relative===undefined?absolute:.75*absolute+.25*relative,
    velocity: velocity === undefined ? undefined : Math.min(1,Math.log1p(velocity)/Math.log(101)),
    following:factors.following,likedAuthor:factors.likedAuthor,
    favorite:factors.favorite || (account && rule.favoriteAuthors.includes(account)) ? 1 : undefined,
    feedback:factors.feedback,
  };
  const quality=factors.quality?.(intent);
  const signals:Score['signals'] = [];
  const unavailable:Signal[] = [];
  const news=intent.intent==='News and announcements'||intent.intent==='Product releases';
  const engagementWeight=(purposeful ? (news ? .22 : .16) : quality ? .55 : 1)*(quality?.engagementFactor??1);
  for (const key of Object.keys(values) as Signal[]) {
    const value = values[key];
    const weight=settings.weights[key]*(engagementSignal(key)?engagementWeight:1);
    if (!weight) continue;
    if (value === undefined) unavailable.push(key);
    else signals.push({key,value,weight,...(key === 'velocity' ? {detail} : key==='popularity'&&relative!==undefined?{detail:`Includes author-relative likes. Comparable median: ${baseline}.`}:{})});
  }
  const penalties:Score['penalties'] = quality?[...quality.penalties]:[];
  if(intent.status!=='match'){
    const existing=penalties.findIndex(item=>item.reason===intent.reason);
    const penalty={reason:intent.reason,points:intent.status==='mismatch'?60:52};
    if(existing<0)penalties.push(penalty);
    else penalties[existing]=penalty;
  }
  if (!quality&&new Set(post.text.match(/https?:\/\/[^\s]+/gi)).size >= 3) penalties.push({reason:'Three or more outbound links',points:10});
  if (!quality&&factors.repeated) penalties.push({reason:'Author repeated the same text',points:15});
  const fit=settings.contextualRanking&&purposeful&&!quality?.requiredFilter&&!quality?.quality.filtered?contextualFit(post.text,intent.intent):undefined;
  if(fit!==undefined)quality?.quality.signals.push({name:'Context',value:Math.round(fit*100),detail:'Local concept overlap with your selected intent.'});
  const qualitySignals=quality?.quality.signals.flatMap(signal=>{
    const weight=signal.name==='Content usefulness'?18:signal.name==='Author quality'?6:signal.name==='Freshness'?6:0;
    return weight?[{value:signal.value/100,weight:weight*quality.strength}]:[];
  })??[];
  const rankedSignals=purposeful?signals.filter(signal=>!engagementSignal(signal.key)):signals;
  const bonus=purposeful?Math.min(sparse?2:news?7:4,signals.reduce((sum,signal)=>sum+(engagementSignal(signal.key)?signal.value*signal.weight:0),0)):0;
  const weighted=[...rankedSignals,...(fit===undefined?[]:[{value:.65+.35*fit,weight:6}]),...qualitySignals,...(purposeful?[{value:sparse ? .62 : Math.min(1,.92+intent.details*.035),weight:22}]:[])];
  const availableWeight = weighted.reduce((a,s) => a+s.weight,0);
  const relevanceScore = Math.round(Math.max(0,Math.min(intent.status!=='match'?39:sparse?79:100,100*weighted.reduce((a,s) => a+s.value*s.weight,0)/availableWeight + bonus - penalties.reduce((a,p) => a+p.points,0))));
  const score=eligibility?internshipRank(relevanceScore,eligibility):relevanceScore;
  const requiredFilter=eligibility?.state==='REJECTED'?eligibility.reasons[0]:quality?.requiredFilter;
  return {reason:null,unresolved:false,keywords,intent,requiredFilter,result:{score,eligibility,modelVersion:eligibility?3:quality||intent.intent!=='Any relevant discussion'?2:1,availableWeight,matched:matched.map(t=>t.text),signals,unavailable,penalties,
    ...(quality?{quality:quality.quality}:{}),
    classification:intent.status!=='match'||requiredFilter||eligibility&&eligibility.state!=='VERIFIED'?'silent':score>=rule.immediate?'immediate':score>=rule.standard?'standard':'silent'}};
}

let lastZone:string|undefined;
let timeFormatter:Intl.DateTimeFormat|undefined;
export function localTime(now:number, zone:string) {
  if(!timeFormatter||lastZone!==zone){
    timeFormatter=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
    lastZone=zone;
  }
  const parts = timeFormatter.formatToParts(now);
  const get = (type:string) => parts.find(part=>part.type===type)?.value;
  return {day:`${get('year')}-${get('month')}-${get('day')}`,time:`${get('hour')}:${get('minute')}`};
}
export function quietNow(now:number, quiet:Settings['quiet']) {
  if (!quiet.enabled) return false;
  const {time} = localTime(now,quiet.zone);
  return quiet.start < quiet.end ? time>=quiet.start && time<quiet.end : time>=quiet.start || time<quiet.end;
}
