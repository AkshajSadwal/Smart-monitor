import {defaultIntent,normalize,type Candidate,type IntentMatch,type Metrics,type QualityPolicy,type QualityWarning,type Rule,type Score} from '../../packages/contracts/index';
import {containsTerm} from '../../packages/contracts/related-terms';
import type {Store} from './storage';
import {hash,json} from './storage';

const day=86_400_000;
const words=(text:string)=>normalize(text).match(/[\p{L}\p{N}]+/gu)??[];
const stopWords=new Set(['the','a','an','at','to','and','for','of','with','in','is','are','on','from','now','apply','hiring']);
const gatedEngagement=/\b(?:like|repost|retweet|share|comment|reply|follow(?= (?:us|me|to|for|@)))\b[^.!?\n]{0,70}\b(?:to (?:get|receive|unlock|access)|for)\s+(?:(?:the|a|an|your) )?(?:(?:application|job|download|full) )?(?:link|details|access|code|repository|dataset)\b/i;
const noise=/\b(?:like|repost|retweet|follow) (?:this|me|us|and)\b|\b(?:comment|reply) [“"']?\w+[”"']? (?:for|to)\b|\bdm (?:me|us) for (?:the )?(?:link|details)\b/i;
const urgent=/\b(?:act now|last chance|limited time|today only|don't miss out)\b/i;
const recruitment=/\b(?:hiring|recruit(?:er|ing|ment)|jobs?|employment|intern(?:s|ships?)?|work placement)\b/;
const fee=/\b(?:(?:upfront|registration|security|application|processing|placement|onboarding|verification|training|equipment) (?:fees?|deposits?|charges?|payments?)|pay to apply)\b|\b(?:pay|send|transfer)\s+(?:[₹$€£]|(?:inr|usd|rs\.?|gbp)\s*)\s*\d[\d,]*\s+(?:upfront|in advance|to register|for registration)\b/;
const jobPayment=/\b(?:pay|send|transfer|payment)\b[^.!?]{0,48}\bto (?:apply for|secure|confirm|unlock|reserve|accept) (?:your |the |an? )?(?:jobs?|roles?|employment|positions?|internships?|selection|offer)\b/;
const guarantee=/\b(?:guaranteed? (?:jobs?|employment|internships?|selection|placement|income|salary)|(?:job|employment|internship|selection|placement) (?:is )?guaranteed)\b/;
const chargedGuarantee=/\bguaranteed (?:jobs?|employment|internships?) requiring\b[^.!?]{0,50}\b(?:fees?|deposit|payment)\b/;
const unrealistic=/\b(?:instant (?:income|salary)|(?:earn|make)\b[^.!?]{0,45}\b(?:without work|with no work|for doing nothing)|unlimited (?:income|earnings) with no experience)\b/;
const waivedScreening=/\b(?:no (?:interviews?|qualifications?|experience|screening)(?: (?:or|and) (?:interviews?|qualifications?|experience|screening))? (?:is |are )?(?:required|needed|necessary)|(?:without|no) (?:an? )?(?:interviews?|screening)(?=[.!?,]|$| (?:and|or)\b))\b/;
const payPressure=/\b(?:pay|send|transfer)\b[^.!?]{0,35}\b(?:now|immediately|today|within \d+ (?:minutes?|hours?))\b/;
const financialRequest=/\b(?:send|share|provide|enter|submit|dm|text|upload|verify)\b[^.!?]{0,50}?\b(?:(?<secret>cvv|card pin|bank pin|bank(?:ing)? password|bank login|one.time password|otp)|(?<financial>bank account (?:number|details)|bank details|(?:credit|debit) card (?:number|details)))\b/g;
const noCharge=/\b(?:no |without )(?:any |an? )?(?:(?:upfront|registration|security|application|processing|placement|onboarding|verification|training|equipment) )?(?:fees?|deposits?|payments?|charges?)\b|\b(?:fees?|deposits?|payments?|charges?) (?:is |are )?(?:waived|not (?:required|needed|charged))\b/g;
const denial=/\b(?:do not|don't|don’t|never) (?:pay|send|share|provide)\b[^.!?]{0,60}|\b(?:no|without a) (?:job|employment|internship|placement) guarantee\b|\b(?:beware of|watch out for|avoid paying)\b[^.!?]{0,120}/g;
const promo=/\b(?:affiliate|use (?:my )?(?:promo )?code|sponsored|subscribe|sign up with my link)\b/i;
const linkPattern=/https?:\/\/[^\s<>"']+/giu;
const clamp=(value:number)=>Math.min(100,Math.max(0,Math.round(value)));
const scamReason='Potential recruitment scam';
const engagementReason='Unusual engagement pattern';

export function recruitmentRisk(text:string):{high:boolean;warning:QualityWarning}|undefined{
  const claims=normalize(text).replace(noCharge,' ').replace(denial,' ');
  if(!recruitment.test(claims))return;
  const payment=jobPayment.test(claims),charged=fee.test(claims),promised=guarantee.test(claims);
  const unrealisticOffer=unrealistic.test(claims),noScreening=waivedScreening.test(claims),urgentPayment=payPressure.test(claims);
  const financial=claims.split(/[.!?]/).flatMap(clause=>[...clause.matchAll(financialRequest)].map(match=>({clause,secret:!!match.groups?.secret})));
  const secret=financial.some(request=>request.secret);
  const upfrontFinancial=financial.some(({clause})=>
    /\b(?:to apply|before (?:an? |the )?(?:interview|offer|selection)|to secure|by (?:dm|text|whatsapp))\b/.test(clause));
  const educational=/\b(?:tuition|course|bootcamp|workshop|scholarship|educational program|training program)\b/.test(claims);
  // An educational fee and a reference to careers or internships do not establish a pay-to-work offer.
  const employmentCharge=charged&&(!educational||chargedGuarantee.test(claims));
  const high=payment||secret||upfrontFinancial||employmentCharge&&(promised||noScreening||urgentPayment||unrealisticOffer||financial.length>0);
  if(!high&&!employmentCharge&&!(promised&&unrealisticOffer&&!educational))return;
  const cues=[
    payment?'payment tied to securing or applying for a role':employmentCharge?'an applicant fee or deposit':undefined,
    promised?'guaranteed employment or selection':undefined,unrealisticOffer?'unrealistic earnings claims':undefined,
    noScreening?'no interview or qualifications required':undefined,urgentPayment?'pressure to pay immediately':undefined,
    financial.length?'a request for sensitive financial information':undefined,
  ].filter(Boolean);
  return {high,warning:{reason:scamReason,detail:`Indicators include ${cues.join(', ')}. These cues cannot verify fraud.`}};
}

export function normalizeLink(input:string){
  try{
    const url=new URL(input.replace(/[),.!;?]+$/u,''));
    const host=url.hostname.replace(/^www\./,'').toLowerCase();
    if(['x.com','twitter.com','t.co'].includes(host)||url.username||url.password)return null;
    const path=url.pathname.replace(/\/+$/,'');
    for(const name of [...url.searchParams.keys()])if(/^(?:utm_|fbclid$|gclid$|ref$|source$)/i.test(name))url.searchParams.delete(name);
    url.searchParams.sort();
    return path||url.search?host+path+url.search:null;
  }catch{return null;}
}

const months=['january','february','march','april','may','june','july','august','september','october','november','december'];
export function currentOpening(text:string){
  // A third-party sharer can disclaim being the recruiter for an active vacancy.
  text=text.replace(/\bi(?: am|['’]m) not hiring[.!;,]?\s+(?=i (?:only |just )?(?:share|repost) (?:[\w-]+ ){0,4}(?:jobs|vacancies|openings) (?:posted by|from) others\b)/gi,'');
  return text.split(/\b(?:applications?|hiring|position|vacancy|role|but|since|and) (?:are |has |have |now |been |is |just |recently )*(?:re-?opened|open again)\b/i).at(-1)!;
}
export function deadlineDate(text:string){
  const cue=/\b(?:deadline|closing(?: date)?|apply by|applications? (?:closes?|(?:are |is )?open until))\b[\s:–-]*(?:(?:is|now|on|extended to)\s+)*/g;
  const values=[...text.matchAll(cue)].reverse();
  for(const match of values){
    const value=text.slice(match.index+match[0].length,match.index+match[0].length+60)
      .replace(/^extended from\s+.{1,35}?\s+to\s+/,'');
    const iso=/^(\d{4})-(\d{2})-(\d{2})\b/.exec(value);
    if(iso&&+iso[2]>=1&&+iso[2]<=12&&+iso[3]>=1&&+iso[3]<=31)return {year:+iso[1],month:+iso[2],day:+iso[3]};
    const monthFirst=/^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?\b(?:,? (\d{4})\b)?/.exec(value);
    const dayFirst=/^(\d{1,2})(?:st|nd|rd|th)? ([a-z]{3,9})\b(?:,? (\d{4})\b)?/.exec(value);
    if(!monthFirst&&!dayFirst)continue;
    const name=monthFirst?.[1]??dayFirst![2];
    const month=months.findIndex(month=>month===name||month.slice(0,3)===name||name==='sept'&&month==='september')+1;
    const day=+(monthFirst?.[2]??dayFirst![1]);
    const year=monthFirst?.[3]??dayFirst?.[3];
    if(month&&day>=1&&day<=31)return {month,day,...(year?{year:+year}:{})};
  }
}

function opportunityDetails(text:string){
  const normalized=normalize(text);
  const lead=normalized.split(/[.!?]\s/,1)[0].slice(0,140)
    .replace(/\b(front|back)[ -]end\b/g,'$1end').replace(/\bmachine learning\b/g,'ml');
  const role=/\b((?:[a-z][\w+-]* ){1,4})(?:intern(?:s|ships?)?|engineers?|developers?|analysts?|designers?|researchers?|managers?)\b/.exec(lead);
  const words=role?.[1].trim().split(' ')??[];
  const title=words.slice(words.findLastIndex(word=>genericRoleWords.has(word)||stopWords.has(word))+1).map(word=>hash(word).slice(0,16));
  return {title,deadline:deadlineDate(currentOpening(normalized))};
}

function changesOpportunity(current:ReturnType<typeof opportunityDetails>,previous:ReturnType<typeof opportunityDetails>|undefined){
  if(!previous)return false;
  const {title,deadline}=current;
  const {title:otherTitle,deadline:otherDeadline}=previous;
  // A more specific title may describe the same role. Require distinct qualifiers on both sides.
  if(title.some(word=>!otherTitle.includes(word))&&otherTitle.some(word=>!title.includes(word)))return true;
  return !!deadline&&!!otherDeadline&&(deadline.month!==otherDeadline.month||deadline.day!==otherDeadline.day||
    deadline.year!==undefined&&otherDeadline.year!==undefined&&deadline.year!==otherDeadline.year);
}

export function vacancyEmployer(text:string){
  // Match labels independently of the case of the employer's name. Keep line boundaries.
  return /\bcompany(?:[ \t]+name)?[ \t]*[:–-][ \t]*([\w.-]+(?:[ \t]+(?!is\b|role\b|location\b|hiring\b)[\w.-]+){0,3})/i.exec(text)?.[1]
    ??/(?:^|\n|[^\w ]\s*)([A-Z][\w.-]*(?: [A-Z][\w.-]*){0,3}) is (?:now )?[Hh]iring\b/.exec(text)?.[1]
    ??/\bat (@?[\w.-]*[A-Z][\w.-]*(?: [A-Z][\w.-]*){0,3})/.exec(text)?.[1];
}

// Strong vacancy evidence can survive different wording, authors and shortened links.
function vacancy(text:string){
  const clean=normalize(text).replace(/\bbengaluru\b/g,'bangalore');
  if(!/\bintern(?:s|ships?)?\b/.test(clean)&&!(/\b(?:hiring|vacancy|opening)\b/.test(clean)&&/\b(?:engineer|developer|designer|analyst)\b/.test(clean)))return;
  const name=vacancyEmployer(text);
  const role=/\b(front[ -]?end|back[ -]?end|full[ -]?stack|android|ios|devops|data engineering|data science|machine learning|security|mobile)\b(?=.{0,40}\b(?:intern|developer|engineer))/.exec(clean)?.[1]
    ??/\bintern\s*[(–-]\s*(backend|frontend|full stack|android|ios)/.exec(clean)?.[1];
  const id=/\b(?:job|req(?:uisition)?|opening) (?:id|number|code)\s*[:#-]?\s*([a-z0-9-]+)/.exec(clean)?.[1];
  const city=/\b(bangalore|pune|hyderabad|delhi|mumbai|gurugram|noida|chennai|new york|san francisco|london|singapore)\b/.exec(clean)?.[1]
    ??/\blocation\s*:\s*([a-z]+)/.exec(clean)?.[1];
  const batch=/\b((?:summer |winter |fall |spring )?20\d\d) (?:batch|cohort)\b|\b((?:summer|winter|spring|fall) 20\d\d)\b|\bbatch:\s*(20\d\d)/.exec(clean)?.slice(1).find(Boolean);
  const discipline=role?.replace(/[ -]/g,'')??(/\b(?:sde|swe|software (?:development )?engineer(?:ing)?|software developer)\b/.test(clean)?'software':undefined);
  return {intern:/\bintern(?:s|ships?)?\b/.test(clean),company:name?hash(normalize(name).replace(/[.,]+$/,'')):undefined,role:discipline,id:id?hash(id):undefined,
    city:city?hash(city):undefined,batch,reopened:/\bre-?opened\b/.test(clean)};
}

const fingerprintVersion=4;
export function fingerprint(text:string){
  const urls=[...new Set([...text.matchAll(linkPattern)].flatMap(match=>normalizeLink(match[0])??[]).filter(link=>!/^([^/]+)\/(?:careers|jobs|openings|apply)$/i.test(link)))].slice(0,8).map(hash);
  const cleaned=text.replace(linkPattern,' ').replace(/[#@]/g,'');
  const tokens=words(cleaned).slice(0,250);
  const unique=[...new Set(tokens.filter(token=>token.length>1&&!stopWords.has(token)))];
  const hashtags=(text.match(/#[\p{L}\p{N}_]+/gu)??[]).length;
  const organization=text.match(/\bat\s+([A-Z][\w.-]{1,40})(?=\s|[,.!]|$)/)?.[1]?.toLowerCase();
  const tokenHash=(token:string)=>hash(token).slice(0,16);
  return {signature:hash(tokens.join(' ')),tokens:unique.map(tokenHash),urls,information:unique.length,organization:organization?tokenHash(organization):undefined,
    dateTerms:unique.filter(token=>/^\d{1,4}$/.test(token)).map(tokenHash),opportunity:opportunityDetails(cleaned),vacancy:vacancy(cleaned),version:fingerprintVersion,
    stuffed:hashtags>=7||(tokens.length>=12&&new Set(tokens).size/tokens.length<.45)};
}

type Fingerprint=ReturnType<typeof fingerprint>;
type Similar={id:string;author_id:string|null;signature:string;features:string;group_key:string|null;created_at:number|null;first_seen_at:number;text:string|null};
export function similarity(a:string[],b:string[]){
  if(!a.length||!b.length)return 0;
  const right=new Set(b),overlap=a.reduce((total,token)=>total+Number(right.has(token)),0);
  return overlap/(a.length+b.length-overlap);
}

export function cacheQuality(store:Store,post:Candidate,now:number){
  const old=store.get<{content_hash:string;version:number|null}>(`SELECT content_hash,json_extract(features,'$.version') version FROM post_quality WHERE namespace=? AND post_id=?`,post.namespace,post.id);
  const content=hash(post.text);
  if(old?.content_hash===content&&old.version===fingerprintVersion)return;
  const features=fingerprint(post.text);
  const history=(filter:string,limit:number,...params:unknown[])=>store.all<Similar>(`SELECT q.post_id id,q.author_id,q.signature,q.features,q.group_key,p.created_at,p.first_seen_at,p.text
    FROM post_quality q JOIN posts p ON p.namespace=q.namespace AND p.id=q.post_id
    WHERE q.namespace=? AND q.seen_at>=? AND q.post_id<>? AND ${filter} ORDER BY q.seen_at DESC LIMIT ?`,
    post.namespace,now-30*day,post.id,...params,limit);
  const links=features.urls.flatMap(link=>store.all<{post_id:string}>(`SELECT post_id FROM quality_links
    WHERE namespace=? AND link_hash=? AND seen_at>=? ORDER BY seen_at DESC LIMIT 6`,post.namespace,link,now-30*day).map(row=>row.post_id));
  const v=features.vacancy;
  const matches=[...new Map([
    ...(v?.company?history("json_extract(q.features,'$.vacancy.company')=?",24,v.company):[]),
    ...history('1=1',48),...history('q.signature=?',16,features.signature),...history('q.author_id=?',24,post.authorId),
    ...(links.length?history(`q.post_id IN (${links.map(()=>'?').join(',')})`,32,...links):[]),
  ].map(row=>[row.id,row])).values()];
  const conflicting=new Set<string>();
  const neighbors=matches.flatMap(row=>{
    const other=json<Fingerprint>(row.features);
    // During a cache upgrade only compare against already rebuilt records.
    if(old&&old.version!==fingerprintVersion&&other.version!==fingerprintVersion)return [];
    const overlap=similarity(features.tokens,other.tokens);
    const link=features.urls.some(url=>other.urls.includes(url));
    const exact=row.signature===features.signature&&features.information>=3;
    const peer=other.vacancy;
    if(v&&peer){
      const differs=(['company','role','city','batch','id','reopened','intern'] as const).some(k=>v[k]!=null&&peer[k]!=null&&v[k]!==peer[k]);
      if(differs||!link&&features.urls.length&&other.urls.length&&(!v.id||v.id!==peer.id)){
        conflicting.add(row.group_key??row.id);
        return [];
      }
    }
    const sameVacancy=!!(v&&peer&&(link&&features.urls.length===1&&other.urls.length===1||v.company&&v.company===peer.company&&
      (v.id&&v.id===peer.id||v.role&&v.role===peer.role&&v.city&&v.city===peer.city)));
    if(!sameVacancy&&features.organization&&other.organization&&features.organization!==other.organization)return [];
    if(!sameVacancy&&!exact&&overlap<.45&&!(link&&overlap>=.3))return [];
    const previous=other.opportunity??(row.text?opportunityDetails(row.text):undefined);
    if(changesOpportunity(sameVacancy&&v?.role&&v.role===peer?.role?{...features.opportunity,title:[]}:features.opportunity,previous)){
      if(v&&peer)conflicting.add(row.group_key??row.id);
      return [];
    }
    if((!features.opportunity.deadline||!previous?.deadline)&&!exact&&/\b(?:deadline|closing|apply by|applications close)\b/i.test(post.text)&&
      features.dateTerms.some(token=>!other.dateTerms?.includes(token)))return [];
    return [{id:row.id,sameAuthor:!!post.authorId&&row.author_id===post.authorId,overlap,link,exact,sameVacancy,
      group:row.group_key??row.id,information:other.information,age:Math.max(0,(post.createdAt??now)-(row.created_at??row.first_seen_at))}];
  }).filter(row=>!conflicting.has(row.group)).sort((a,b)=>Number(b.exact)-Number(a.exact)||b.overlap-a.overlap||a.id.localeCompare(b.id));
  const group=neighbors.find(row=>row.sameVacancy||row.exact||row.overlap>=.75||row.link&&row.overlap>=.45);
  const groupKey=group?.group??post.id;
  store.run(`INSERT INTO post_quality VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(namespace,post_id) DO UPDATE SET content_hash=excluded.content_hash,signature=excluded.signature,features=excluded.features,neighbors=excluded.neighbors,group_key=excluded.group_key,seen_at=excluded.seen_at,author_id=excluded.author_id`,
    post.namespace,post.id,post.authorId,content,features.signature,JSON.stringify(features),JSON.stringify(neighbors.slice(0,24)),groupKey,now);
  if(old)store.run('DELETE FROM quality_links WHERE namespace=? AND post_id=?',post.namespace,post.id);
  for(const link of features.urls)store.run('INSERT INTO quality_links VALUES(?,?,?,?)',post.namespace,link,post.id,now);
  if(post.authorId)refreshAuthorQuality(store,post.namespace,post.authorId,now,post.authorCreatedAt,post.authorPostCount);
}

export function refreshAuthorQuality(store:Store,namespace:string,id:string,now:number,createdAt?:number|null,postCount?:number|null){
  const rows=store.all<{signature:string;neighbors:string;text:string|null;rating:string|null;relevant:number}>(`SELECT q.signature,q.neighbors,p.text,CASE WHEN f.updated_at>? THEN f.rating END rating,
    EXISTS(SELECT 1 FROM scores s WHERE s.namespace=p.namespace AND s.post_id=p.id AND json_extract(s.explanation,'$.quality.filtered') IS NULL AND coalesce(json_extract(s.explanation,'$.eligibility.state'),'')!='REJECTED') relevant
    FROM post_quality q JOIN posts p ON p.namespace=q.namespace AND p.id=q.post_id
    LEFT JOIN feedback f ON f.namespace=p.namespace AND f.post_id=p.id
    WHERE q.namespace=? AND q.author_id=? AND q.seen_at>=? ORDER BY q.seen_at DESC LIMIT 32`,store.value('learning:reset',0),namespace,id,now-30*day);
  const stats={posts:rows.length,diversity:new Set(rows.map(row=>row.signature)).size,
    repeated:rows.filter(row=>json<Neighbor[]>(row.neighbors).some(other=>other.sameAuthor&&(other.exact||other.overlap>=.85))).length,
    promotional:rows.filter(({text})=>!!text&&(promo.test(text)||gatedEngagement.test(text)||noise.test(text))).length,
    useful:rows.filter(row=>row.rating==='useful').length,reported:rows.filter(row=>row.rating==='spam'||row.rating==='misleading'||row.rating==='duplicate').length,
    relevant:rows.filter(row=>row.relevant).length,
    suspicious:store.count(`SELECT count(DISTINCT q.post_id) n FROM post_quality q JOIN scores s ON s.namespace=q.namespace AND s.post_id=q.post_id
      WHERE q.namespace=? AND q.author_id=? AND q.seen_at>=? AND EXISTS(SELECT 1 FROM json_each(s.explanation,'$.penalties')
        WHERE json_extract(value,'$.reason') IN ('Suspicious engagement pattern',?))`,namespace,id,now-30*day,engagementReason)};
  store.run(`INSERT INTO author_quality VALUES(?,?,?,?,?,?) ON CONFLICT(namespace,author_id) DO UPDATE SET
    stats=excluded.stats,updated_at=excluded.updated_at,created_at=coalesce(excluded.created_at,created_at),post_count=coalesce(excluded.post_count,post_count)`,
    namespace,id,JSON.stringify(stats),now,createdAt??null,postCount??null);
}

type Neighbor={id:string;sameAuthor:boolean;overlap:number;link:boolean;exact:boolean;group:string;information:number;age:number};
type AuthorStats={posts:number;diversity:number;repeated:number;promotional:number;useful:number;reported:number;relevant:number;suspicious:number};
const role=/\b(?:intern(?:s|ships?)?|jobs?|roles?|positions?|vacanc(?:y|ies)|engineers?|developers?|analysts?|designers?|managers?|researchers?|recruiting|apprenticeships?)\b/;
const shortHiring=/(?:^|[.!?]\s+)hiring\b(?!\s+(?:process|trends?|discussions?|is|was|tips|advice|managers? (?:prefer|recommend|say|want to see|review)))|\bhiring\s*[:–-]/;
const opening=/\b(?:(?:is|are|we're|we’re|now|currently) hiring|hiring (?:a|an|for|interns?)|(?:we're|we’re|we are|our team is) looking for|job openings?|open (?:role|position)|(?:role|position|internship|applications?) (?:is |are )?(?:now )?(?:open|available)|applications? (?:close|due))\b/;
const application=/\b(?:apply(?:\s+(?:now|at|by|via|through|here|with|online|for))|(?:submit|email|send)\s+(?:[\w'-]+\s+){0,4}(?:resume|cv|application|portfolio|transcript|work samples)|careers (?:page|site)|\bdm\s+(?:us\s+|me\s+)?to apply)\b/;
const jobContext=[/\b(?:at|with|join)\s+[A-Z][\w.-]+|\b(?![Ww]e\b)[A-Z][\w.-]+ is hiring\b/,
  /\b(?:remote|hybrid|on.site|location|based in)\b/i,
  /\b(?:skills? required|requirements?:\s*\w|experience (?:with|in)|proficiency in|portfolio|transcript)\b/i,
  /\b(?:deadline|closes?|apply by|applications due)\b/i, /\b(?:paid|salary|stipend|full.time|part.time|months?)\b/i];
const genericRoleWords=new Set(['a','an','the','new','great','urgent','hiring','for','of','more','some','many','several','talented',
  'motivated','seeking','looking','find','apply','available','offering','wanted','paid','unpaid','remote','hybrid','summer','winter','spring','fall']);
const concreteApplication=/\b(?:apply (?:at|via|through|here|with)|(?:submit|email|send)\b[^.!?]{0,30}\b(?:resume|cv|application|portfolio|transcript|work samples)|dm (?:us |me )?to apply|careers (?:page|site))\b/;
const limitedOpportunity='Insufficient opportunity details';
const closedApplications='Closed applications';
const closed=/\b(?:no longer (?:hiring|accepting)|not (?:currently )?hiring|hiring (?:is |has )?(?:closed|ended)|applications? (?:are |have )?(?:closed|ended)|(?:role|position|vacancy) (?:is |has been )?filled|(?:was|were) hiring|hiring last (?:year|month))\b/;
const jobSeeker=/\b(?:i am|i['’]m|i’ve been|i've been) (?:currently |actively )?(?:looking|searching|seeking) (?:for |an? )|\b(?:seeking|looking for) (?:an? )?internship (?:myself|opportunit(?:y|ies))|\b(?:open to work|hire me|please refer me|any leads|anyone hiring)\b/;
const seekingOpening=/\blooking for (?:[\w-]+ ){0,5}(?:internships?|jobs?|roles?|positions?)(?=$|[.,!?]| (?:for myself|for ourselves|in|near|this|next|please)\b)/;
const hiringInquiry=/\b(?:anyone know|do you know|how to tell if|wonder(?:ing)?|are there|is anyone)\b[^.!?]{0,70}\b(?:hiring|internships?|open roles?)\b/;
const jobAdvice=/\b(?:interview (?:prep(?:aration)?|questions?|tips)|career (?:advice|tips)|internship advice|how to (?:get|find|land|ace) (?:an? |your )?internship|debate|argument)\b/;
const experience=/\b(?:my|our|his|her|their) (?:first |last |summer )?internship\b|\b(?:went for|finished|completed|worked as|during) (?:an? |my |their )?(?:internship|intern)\b|\b(?:internship|interning) (?:experience|story)\b/;
const employmentUpdate=/\b(?:completed|finished|wrapped up|worked as|(?:weeks?|months?|years?) as|started (?:a )?new (?:position|role) as|joined .{1,45} as|formerly)\s+(?:[\w-]+ ){0,7}intern(?:ship)?\b/;
const resumeHistory=/\b(?:background|past experience):[^.!?]{0,130}\bintern(?:ship)? at\b/;

const editorialIntents={
  'Technical insights and educational content':{
    activity:/\b(?:deep dive|postmortem|root cause|profiling|open[- ]sourced?|how to|tutorial|walkthrough|guide|example|explains?|learn|debugg?ing|implement(?:ing|ation)?|released?|introduc(?:e|es|ing)|benchmark(?:s|ing)?|fixed|supports?|compare)\b/,
    specifics:[/\b(?:code|function|class|syntax|script|query|algorithm|async|api|library|framework|github|repo(?:sitory)?|changelog|dataset)\b/,
      /\b(?:performance|latency|memory|dependency|package|version|docs|pip install|docker|examples?|v\d+(?:\.\d+)+)\b/],
    reason:'Look for an explanation, implementation, tutorial, or release with technical details.',
  },
  'News and announcements':{
    activity:/\b(?:announc(?:e|es|ed)|reports?|reported|published|confirms?|confirmed|unveils?|unveiled|issues|disclosed|approved|passed|issued|according to)\b/,
    specifics:[/\b(?:report|statement|announcement|source|data|results?|policy|change|ruling|investigation|agreement|findings|update)\b/,
      /\b(?:today|yesterday|official|agency|ministry|court|university|company|government)\b/],
    reason:'Look for a reported event, confirmed announcement, or identifiable source.',
  },
  'Product releases':{
    activity:/\b(?:launch(?:es|ed)?|releases?|released|roll(?:s|ed)? out|now (?:available|live)|ships?|shipped|shipping|drops?)\b/,
    specifics:[/\b(?:download|app|product|service|feature|model|version|pricing|price|beta|changelog|demo|store|available)\b/,
      /\bv?\d+\.\d+(?:\.\d+)?\b/],
    reason:'Look for a release announcement with a product detail, version, or way to get it.',
  },
  'Research and discoveries':{
    activity:/\b(?:replication|ablation|paper|study|preprint|research(?:ers?)?|experiment|discovery|findings|investigation)\b/,
    specifics:[/\b(?:finds?|found|results?|dataset|method(?:s|ology)?|sample|peer.reviewed|doi|measured|published|evidence|authors?)\b/,
      /\b(?:arxiv|journal|university|conference|trial|observations)\b/],
    reason:'Look for a study or discovery with a finding, method, data, or publication.',
  },
} as const;

export function assessIntent(text:string,rule:Rule,policy:QualityPolicy):IntentMatch{
  const intent=rule.intent??defaultIntent(policy.profile);
  const report=(status:IntentMatch['status'],reason:string,details=0):IntentMatch=>({intent,status,reason,details});
  if(intent==='Any relevant discussion')return report('match','Any relevant discussion is allowed.');
  const normalized=normalize(text).replace(/https?:\/\/\S+/g,'https://link');
  if(/\b(?:fake|false|misleading|debunked|parody|satirical) (?:claim|post|rumou?r|announcement|headline)|\b(?:quote|repost).{0,120}\b(?:fake|not true|false|misleading)\b/.test(normalized))
    return report('mismatch','Disputed or misleading quotation.');
  if(intent==='Custom'){
    const details=(rule.customIntentTerms??[]).filter(term=>containsTerm(normalized,normalize(term))).length;
    return details?report('match','Found a custom intent cue.',details):report('mismatch','No custom intent cue was found.');
  }
  if(gatedEngagement.test(text))return report('mismatch','Engagement bait');
  if(intent==='Opportunities and hiring'){
    if(recruitmentRisk(text)?.high)return report('mismatch',scamReason);
    if(closed.test(currentOpening(normalized)))return report('mismatch',closedApplications);
    if(/\bfind me (?:someone|a company|a team) hiring\b/.test(normalized))
      return report('mismatch','The author is seeking an opportunity.');
    const referral=/\breferring for (?:[\w-]+ ){0,4}intern(?:ship)?s?\b/.test(normalized)&&
      /\b(?:reply with|send|submit) (?:your |a )?(?:resume|cv|portfolio)\b/.test(normalized);
    const vacancyCard=/^company[ \t]*[:–-][ \t]*[^\r\n]+\r?\nrole[ \t]*[:–-][ \t]*[^\r\n]*\bintern(?:ship)?\b[^\r\n]*\r?\n\s*https:\/\/\S+$/i.test(text.trim());
    const direct=shortHiring.test(normalized)||opening.test(normalized)||referral;
    if(!direct&&(employmentUpdate.test(normalized)||resumeHistory.test(normalized)))
      return report('mismatch','Personal experience without a current opening.');
    const linkedRole=/\b[\w-]+ intern(?:ship)?(?: \([^)]{1,48}\))? at @\w+\b.{0,420}https:\/\/link/.test(normalized);
    const apply=application.test(normalized)||linkedRole||/\bapplication link\s*:\s*https?:\/\//.test(normalized)||vacancyCard;
    if(!direct&&!apply&&/\bcongratulations to\b.{0,110}\b(?:role|position) as\b/.test(normalized))
      return report('mismatch','Personal experience without a current opening.');
    if(seekingOpening.test(normalized)||hiringInquiry.test(normalized)&&!apply||jobSeeker.test(normalized)&&!direct)
      return report('mismatch','The author is seeking an opportunity.');
    const namedRole=[...normalized.matchAll(/\b([a-z][\w+.-]*) (?:intern(?:s|ships?)?|engineers?|developers?|analysts?|designers?|researchers?|managers?)\b/g)]
      .some(match=>!genericRoleWords.has(match[1]));
    const context=jobContext.filter(pattern=>pattern.test(text)).length;
    const action=concreteApplication.test(normalized)||apply&&/https?:\/\//.test(normalized);
    const details=context+Number(namedRole)+Number(action);
    if(role.test(normalized)&&(direct||apply&&(details>0||/\b(?:apply now|submit (?:your |a )?(?:resume|cv|application))\b/.test(normalized))))
      return report('match',details?(direct?'Found an opening with specific opportunity details.':'Found a role and an actionable way to apply.'):limitedOpportunity,details);
    if(noise.test(text))return report('mismatch','Engagement bait without an actionable opening.');
    if(jobAdvice.test(normalized))return report('mismatch','Career advice, interview preparation, or discussion without an opening.');
    if(experience.test(normalized))return report('mismatch','Personal experience without a current opening.');
    return report('unclear',limitedOpportunity);
  }
  if(/\b(?:i (?:wish|need)|please (?:launch|release|ship)|hoping (?:for|that)|when will|anyone have|looking for (?:an? |some )?(?:guide|tutorial))\b/.test(normalized)&&!/(?:^|[.!?]\s+)(?:we|i) (?:have )?(?:launched|published|released|built|wrote)\b/.test(normalized))
    return report('unclear','A request or wish, without evidence of an announcement.');
  if(/\b(?:never|not|hasn['’]t|haven['’]t|didn['’]t|won['’]t|no plans to|yet to) (?:yet |actually )?(?:launch|ship|announce|publish|release|confirm|discover|prove)(?:d|ed|ing)?\b|\b(?:rumou?r|unconfirmed|speculation) (?:only|has it)\b/.test(normalized))
    return report('mismatch','Negated or unconfirmed announcement.');
  // A requested, hypothetical or deferred event is not evidence that it happened.
  const evidence=/\b(?:we|i) (?:have )?(?:published|launched|released|wrote|shipped|measured|found)\b/.test(normalized);
  if(!evidence&&(/\b(?:can|could|would|will) (?:you|anyone|somebody|someone|they) (?:please )?(?:share|show|write|release|launch|recommend|publish|explain|send|ship)\b/.test(normalized)||
     /\b(?:postponed|cancelled|canceled|delayed indefinitely|predictions?|wishlist|wish list|has yet to|no results yet|not yet available)\b/.test(normalized)&&intent!=='News and announcements'))
    return report('unclear','Request, prediction or postponed event without a confirmed result.');
  if(!evidence&&/\b(?:hiring|seeking (?:participants|volunteers)|(?:assistant|writer|developer|engineer) wanted|recruiting (?:participants|volunteers))\b/.test(normalized)&&
      (intent==='Research and discoveries'||intent==='Technical insights and educational content'))
    return report('mismatch','Recruitment request without published results or technical guidance.');
  const {activity,specifics,reason}=editorialIntents[intent];
  const details=specifics.filter(pattern=>pattern.test(normalized)).length;
  return activity.test(normalized)&&(details||/https?:\/\//.test(normalized))
    ?report('match','Found content and supporting details for this intent.',1+details)
    :report('unclear',reason);
}

const topic:Partial<Record<QualityPolicy['profile'],RegExp[]>>={
  'Jobs and internships':[/\b(intern(ship)?|engineer|developer|analyst|designer|manager|researcher)\b/i,/\b(at|team at|organization|company)\s+[A-Z][\w.-]+/,/\b(apply|application|send (?:your )?(?:cv|resume)|submit)\b/i,/\b(remote|hybrid|on.site|location|based in)\b/i,/\b(eligible|students|experience|required|deadline|apply by|closes)\b/i,/\b(paid|stipend|salary|full.time|part.time|months)\b/i],
  'Technology and software':[/\b(version|release|v\d|changelog)\b/i,/\b(github|repository|api|docs|code|benchmark)\b/i,/\b(fix|support|improvement|example|feature)\b/i],
  'News and announcements':[/\b(announced|reported|published|confirmed)\b/i,/\b(today|yesterday|source|statement|according to)\b/i],
  'Product launches':[/\b(launch|released|available|shipping)\b/i,/\b(price|features|demo|download|version)\b/i],
  'Research and education':[/\b(paper|study|course|research|lecture|preprint)\b/i,/\b(method|result|dataset|authors|curriculum|syllabus)\b/i],
};
export type QualityEvidence={quality:NonNullable<Score['quality']>;penalties:Score['penalties'];engagementFactor:number;strength:number;requiredFilter?:string};
type QualityContext={authorMedianLikes?:number;previous?:{collectedAt:number;metrics:Metrics};trusted?:boolean};
function unusualEngagement(post:Candidate,evidence:QualityContext,priorWarnings?:number){
  const {likes,views,replies,reposts}=post.metrics;
  if(likes===null||likes<100)return;
  const ratio=views!==null&&views>=200?likes/views:undefined;
  const age=post.createdAt===null?undefined:post.observedAt-post.createdAt;
  // Very recent counters can be out of sync. A single ratio needs more separation then.
  const extreme=likes>=500&&views!==null&&views>=1000&&ratio!==undefined&&ratio>=(age!==undefined&&age<15*60_000 ? .9 : .8);
  const highRatio=ratio!==undefined&&ratio>=.5;
  const imbalance=replies!==null&&reposts!==null&&likes>=250&&likes>=(replies+reposts+1)*90;
  const median=evidence.authorMedianLikes;
  const outlier=median!==undefined&&likes>(median+1)*15;
  const previous=evidence.previous;
  const interval=previous?post.observedAt-previous.collectedAt:0;
  const before=previous?.metrics.likes;
  const growth=before!=null&&interval>=300_000&&interval<=6*3_600_000&&likes-before>=150&&likes>(before+1)*10;
  const history=(priorWarnings??0)>=2;
  const cues=[
    highRatio?`Likes are ${Math.round(ratio*100)}% of reported views`:undefined,
    imbalance?'Likes are high relative to observed replies and reposts':undefined,
    outlier?'Likes are far above the author’s comparable local median':undefined,
    growth?'Likes rose sharply between two local observations':undefined,
    history?'Similar warnings appear in the author’s local history':undefined,
  ].filter(Boolean);
  if(!extreme&&!(cues.length>=2&&(highRatio||imbalance)))return;
  return {factor:extreme ? .2 : .4,warning:{reason:engagementReason,
    detail:`${cues.join('. ')}. Popularity and growth receive less weight. Counts can lag or update at different times.`}};
}

export function assessQuality(store:Store|undefined,post:Candidate,policy:QualityPolicy,now:number,
  evidence:QualityContext={},intent?:IntentMatch):QualityEvidence|undefined{
  if(policy.level==='Off')return;
  const saved=store?.get<{features:string;neighbors:string;group_key:string}>('SELECT features,neighbors,group_key FROM post_quality WHERE namespace=? AND post_id=?',post.namespace,post.id);
  const features=saved?json<Fingerprint>(saved.features):fingerprint(post.text);
  const author=post.authorId?store?.get<{stats:string;created_at:number|null;post_count:number|null}>('SELECT stats,created_at,post_count FROM author_quality WHERE namespace=? AND author_id=?',post.namespace,post.authorId):undefined;
  const stats=author?json<AuthorStats>(author.stats):undefined;
  const strength=policy.level==='Relaxed'?.45:policy.level==='Strict'?1.25:1;
  const threshold=policy.minimum;
  const similar=(saved?json<Neighbor[]>(saved.neighbors):[]).filter(other=>other.exact||other.overlap>=policy.similarity||other.link&&other.overlap>=Math.max(.35,policy.similarity-.25));
  const direct=/\b(?:we(?: are|['’]re) hiring|join our team|our team is hiring)\b/i.test(post.text);
  // Let a stronger primary source compete with an older share for the same group.
  const duplicate=similar.some(other=>other.information>=features.information-2&&
    !(direct&&post.kind==='original'&&!other.sameAuthor&&!other.exact&&features.information>=other.information));
  const gated=gatedEngagement.test(post.text),bait=gated||noise.test(post.text),offerRisk=recruitmentRisk(post.text),promotional=policy.promotion&&promo.test(post.text);
  const matching=topic[policy.profile]?.filter(pattern=>pattern.test(post.text)).length??0;
  const custom=policy.profile==='Custom'?(policy.usefulTerms??[]).filter(term=>normalize(post.text).includes(normalize(term))).length:0;
  const thin=features.information<2||features.information<6&&(bait||promotional||duplicate||features.stuffed);
  const hiring=intent?.intent==='Opportunities and hiring';
  const deadline=policy.profile==='Jobs and internships'||hiring?currentOpening(post.text).match(/\b(?:deadline|apply by|closes?)[: ]+(\d{4}-\d{2}-\d{2})\b/i)?.[1]:undefined;
  const expiredDeadline=deadline!==undefined&&Date.parse(deadline+'T23:59:59Z')<now;
  const details=hiring?intent.details:Math.max(matching+custom,intent?.details??0);
  const sparse=hiring&&intent.status==='match'&&details===0;
  const useful=clamp(Math.min(sparse?68:100,Math.max(intent?.status==='match'&&details&&intent.intent!=='Any relevant discussion'?72:0,
    52+Math.min(features.information,22)*1.4+Math.min(5,details)*5+(features.urls.length&&details?5:0))));
  const authorQuality=stats&&stats.posts>=4?clamp(65+(evidence.trusted?12:0)+Math.min(15,stats.useful*4)+Math.min(8,stats.relevant*2)-
    (policy.repetitiveAuthors?(stats.repeated/Math.max(1,stats.posts)*24+(1-stats.diversity/stats.posts)*12):0)-
    (policy.promotion?stats.promotional/Math.max(1,stats.posts)*15:0)-Math.min(25,stats.reported*8)):evidence.trusted?78:undefined;
  const authorDetail=stats?`${stats.posts} locally observed posts, ${stats.diversity} distinct texts, ${stats.repeated} repeat announcements${author?.created_at!=null?`, account created ${new Date(author.created_at).toISOString().slice(0,10)}`:''}${author?.post_count!=null?`, ${author.post_count} lifetime posts reported by X`:''}.`:'Trusted by you.';
  const anomaly=policy.engagement?unusualEngagement(post,evidence,stats?.suspicious):undefined;
  const penalties:Score['penalties']=[];
  const penalize=(reason:string,points:number)=>penalties.push({reason,points:Math.round(points*strength)});
  if(offerRisk)penalize(scamReason,offerRisk.high?32:14);
  if(bait)penalize('Engagement bait',23);
  else if(promotional)penalize('Promotional content',14);
  if(expiredDeadline)penalize(closedApplications,25);
  if(duplicate)penalize(similar.some(other=>other.link&&!other.sameAuthor)?'Duplicate opportunity':`Similar to ${similar.length} previously collected post${similar.length===1?'':'s'}`,24);
  if(features.stuffed)penalize('Excessive repeated keywords or hashtags',10);
  if(sparse)penalize(limitedOpportunity,12);
  else if(thin)penalize('Low information value',18);
  if(urgent.test(post.text)&&!matching&&!bait&&!offerRisk)penalize('Urgency with few actionable details',6);
  const contentPenalties=penalties.reduce((sum,item)=>sum+item.points,0);
  if(anomaly)penalties.push({reason:engagementReason,points:0});
  const score=clamp(useful-contentPenalties);
  const filtered=(score<threshold||policy.level!=='Relaxed'&&offerRisk?.high||policy.level==='Strict'&&gated||policy.level!=='Relaxed'&&bait&&matching<2||
    expiredDeadline||duplicate&&(policy.level==='Strict'||policy.level==='Balanced'&&similar.some(row=>row.exact&&row.age>=day)))?
    (penalties.find(item=>item.points>0)?.reason??'Below minimum quality score'):undefined;
  const age=post.createdAt===null?null:Math.max(0,now-post.createdAt);
  return {quality:{score,signals:[
    {name:'Content usefulness',value:useful,detail:details?`${details} topic-specific details.`:'Based on the amount of substantive text.'},
    ...(authorQuality===undefined?[]:[{name:'Author quality',value:authorQuality,detail:authorDetail}]),
    ...(store?[{name:'Originality',value:duplicate?25:100,detail:similar.length?`${similar.length} similar local records.`:'No similar post found in recent local history.'}]:[]),
    ...(age===null?[]:[{name:'Freshness',value:clamp(100-age/day*10),detail:'Based on the published timestamp.'}]),
  ],warnings:[...(offerRisk?[offerRisk.warning]:[]),...(anomaly?[anomaly.warning]:[])],group:saved?.group_key,filtered},
  penalties,engagementFactor:anomaly?.factor??1,strength,requiredFilter:expiredDeadline?closedApplications:undefined};
}
