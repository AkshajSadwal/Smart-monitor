import {normalize,defaultJobs,type Candidate,type EligibilityCheck,type InternshipEligibility,type IntentMatch,type JobPreferences} from '../../packages/contracts/index';
import {containsTerm} from '../../packages/contracts/related-terms';
import {deadlineDate,recruitmentRisk,currentOpening} from './quality';

const day=86_400_000;
export type ListingReview={hash:string;checkedAt:number;source:string;decision:'verified'|'office'|'country'|'closed'|'pay'|'experience'|'education';
  monthly?:number;fixedBase?:number;deadline?:number;role?:string;employer?:string;listId?:string;revision?:number};
const rejection={office:'Work arrangement does not match',country:'Listing excludes your location',closed:'Official listing closed',
  pay:'Guaranteed pay below minimum',experience:'Experience requirements not met',education:'Academic requirements not met'};

export function listingAddress(raw:string){
  try{
    const u=new URL(raw);
    if(u.protocol!=='https:'||u.username||u.password||u.port||!/\.[a-z]{2,}$/i.test(u.hostname)||
      /(^|\.)(?:localhost|local|internal|home|lan|x\.com|t\.co|twitter\.com|bit\.ly|tinyurl\.com)$/i.test(u.hostname))return;
    return u.origin+u.pathname;
  }catch{return;}
}
const regions=[
  ['us','usa','united states','u.s.','u.s','american'],['uk','united kingdom','british'],['canada','canadian'],
  ['india','indian'],['australia','australian'],['singapore'],['germany'],['france'],['brazil'],['japan'],
  ['eu','europe','european'],['emea'],['apac','asia'],['north america'],['latam']
];
const regionalMembership:Record<string,string[]>={india:['asia','apac'],japan:['asia','apac'],singapore:['asia','apac'],
  australia:['apac'],us:['north america'],canada:['north america'],france:['eu','europe','european','emea'],
  germany:['eu','europe','european','emea'],uk:['europe','european','emea'],brazil:['latam']};
function geography(text:string,home:string){
  const country=normalize(home);
  const own=regions.find(group=>group.includes(country))??[country];
  const global=/\b(?:world[ -]?wide|work from anywhere|any country|global(?:ly)? remote|remote globally|all countries)\b/.test(text);
  const exclusions=[...text.matchAll(/\b(?:except(?: for)?|excluding|outside|not (?:open|available) (?:to|in)|cannot hire (?:in|from)|ineligible countries:?)\s+([^.;!\n]{1,80})/g)];
  const denied=!!country&&exclusions.some(m=>own.some(alias=>containsTerm(m[1],alias)));
  const codes=regions.flat().join('|').replaceAll('.','\\.');
  const limit=new RegExp('\\b(?:('+codes+')(?:[ -]based)?(?: (?:citizens?|residents?|candidates?|applicants?))?[ -]only|(?:must|need to|required to) (?:be (?:currently )?(?:legally )?(?:based|located|resident|authori[sz]ed to work)|reside|live|work legally) (?:in|within) (?:the )?('+codes+')|('+codes+') (?:citizenship|residency|work (?:permit|authori[sz]ation)) (?:is )?required|remote (?:within|only in) (?:the )?('+codes+'))\\b');
  const restricted=text.replace(/\bopen (?:only to|to only) (?:those|applicants|candidates) (?:currently |already )?in (?:the )?/g,'must reside in ');
  const region=limit.exec(restricted)?.slice(1).find(Boolean);
  const local=!!country&&own.some(alias=>containsTerm(text,alias)&&(
    text.includes('remote '+alias)||text.includes(alias+' remote')||text.includes('remote - '+alias)||text.includes('remote ('+alias+')')||
    ['open to ','eligible in ','work from ','hiring in ','applicants from ','remote in '].some(prefix=>text.includes(prefix+alias))));
  const incompatible=!!country&&!!region&&!own.includes(region)&&
    (!['eu','europe','european','emea','apac','asia','north america','latam'].includes(region)||!!regionalMembership[own[0]]&&!regionalMembership[own[0]].includes(region));
  return {status:check(global||local||!!region&&own.includes(region),denied||incompatible),
    region:denied?'Excludes '+home:region?region.toUpperCase()+' restriction':global?(exclusions.length?'Worldwide with exceptions':'Worldwide'):local?home:undefined};
}
const candidate=/\b(?:if (?:any(?:one|body)?|your|a) [^.!?]{0,50}hiring|(?:i['’]?m|i am|i have been|student|graduate|undergrad) (?:actively |currently )?(?:looking for|seeking|searching for)|hire me|open to (?:immediate |new )?(?:work|opportunities|internships)|please refer me|any leads|anyone hiring|here (?:is|are) my (?:work|projects|resume|portfolio)|my portfolio|please contact me if)\b/;
const promotion=/\b(?:join (?:my |our )?(?:whatsapp|telegram)|daily (?:job|internship) alerts?|more jobs|job board|(?:in|watch) (?:this|my|the) video|(?:agent|platform|tool) that finds|tracking [\d,]+ open|subscribe|jobs? roundup)\b/;
const office=/\b(?:hybrid|on[ -]?site|in[ -]office|work from (?:the )?office|wfo|office attendance|relocation (?:is )?(?:mandatory|required)|(?:must|need to|required to) (?:be willing to )?(?:relocate|commute|attend (?:the )?office|report to (?:the )?office)|no remote|not remote)\b/;
const fresher=/\b(?:freshers?|no (?:prior |professional |work )*experience (?:needed|required|necessary)|zero experience|0(?:\s*[-–]\s*\d+)? (?:years?|yrs?)|entry[ -]level with no experience)\b/;
const experienced=/\b(?:(?:minimum(?: of)?|at least|requires?|must have|experience required[: ]+|experience:)\s*[1-9]\d*\+?\s*(?:years?|yrs?|months?)(?= (?:of )?(?:(?:prior|professional|work|industry|commercial|relevant) )*experience|[.,!]|$)|[1-9]\d*\+?\s*(?:years?|yrs?|months?) (?:of )?(?:(?:prior|professional|work|industry|commercial|relevant) )*experience (?:is )?(?:mandatory|needed|required)|[1-9]\d*\+?\s*(?:years?|yrs?) (?:of )?(?:professional|industry|work) experience(?! (?:preferred|optional)))\b/;
const check=(good:boolean,bad=false):EligibilityCheck=>bad?'incompatible':good?'confirmed':'unknown';

function compensation(text:string,j:JobPreferences):Pick<InternshipEligibility,'pay'|'monthly'|'currency'|'variable'|'frequency'>&{status:EligibilityCheck}{
  const variable=text.match(/(?:up to )?(?:[₹$£€]\s?[\d,.]+k?\s*)?(?:performance[- ](?:based )?)?(?:commission|incentives?|bonus(?:es)?|ppo|variable pay)\b[^;.!]{0,32}/)?.[0];
  const unknown=(pay:string)=>({status:check(false),pay,variable});
  if(/\b(?:unpaid|commission[ -]only|no (?:fixed )?(?:stipend|base pay)|without pay|incentives? only|performance[ -]only)\b/.test(text.replace(/\b(?:not unpaid|no unpaid (?:work|probation|trial|period|training))\b/g,'')))
    return {status:check(false,true),pay:'Unpaid or no guaranteed base',variable};
  // A monthly label can introduce the amount instead of following it.
  text=text.replace(/\bmonthly (?:base |fixed )?(?:pay|stipend|salary|compensation)\s*[:=-]?\s*((?:inr|rs\.?|usd|eur|gbp|[₹$€£])\s*\d[\d,.]*k?)(?![\d,k.])(?!(?:\s*(?:to|[-–—]|\/|per |monthly)))/g,'$1 monthly');
  const rates=/(₹|inr\b|rs\.?|usd|eur|gbp|cad|aud|sgd|[$€£])?\s*(\d[\d,]*(?:\.\d+)?)\s*(k)?(?:\s*(?:[-–—]|to)\s*(?:₹|inr|rs\.?|[$€£])?\s*(\d[\d,]*(?:\.\d+)?)\s*(k)?)?\s*(?:fixed |guaranteed )?(?:\/\s*|per\s+)?(monthly|months?|mo|pm|hours?|hr|hourly|annual|yearly|year|week|total|fixed|base)\b/g;
  for(const m of text.matchAll(rates)){
    const clause=text.slice(Math.max(0,m.index-60),m.index).split(/[;.!|+\n]/).at(-1)!;
    const prefix=clause.split(/\b(?:stipend|base pay|fixed pay)\b/).at(-1)!;
    const suffix=text.slice(m.index+m[0].length,m.index+m[0].length+45);
    if(/\b(?:ppo|bonus|incentives?|ctc|after conversion|post[- ]internship)\b/.test(prefix)||/^\s*(?:ppo|bonus|incentives?|after conversion)\b/.test(suffix))continue;
    if(!m[1]&&!m[3]&&!m[5]&&+m[2]<100)continue;
    const raw=m[0].trim(),currency=/^(₹|inr|rs\.?)$/.test(m[1])?'INR':m[1]==='€'?'EUR':m[1]==='£'?'GBP':m[1]?.toUpperCase();
    const frequency=/^(?:mo|pm)/.test(m[6])||/\bmonthly\b/.test(clause)?'monthly':m[6];
    const info={currency,frequency,variable};
    if(/\b(?:estimat(?:e|ed)|expected|approximate(?:ly)?|up to|upto|potential|performance[- ]based|variable|including incentives)\b/.test(clause)||/^\s*[,(-]?\s*(?:based on performance|performance[- ]based|including (?:bonus|incentives)|variable)/.test(suffix))
      return {...unknown(raw+' · guaranteed base unclear'),...info};
    const period=frequency==='monthly'?'month':frequency.startsWith('h')?'hour':/^(year|annual)/.test(frequency)?'year':frequency;
    if(currency!==j.currency||period!==(j.period??'month')&&!(/fixed|base/.test(frequency)&&/\s*(?:\+|plus).{0,32}(?:incentive|bonus)/.test(suffix)))
      return {...unknown(raw+' · check currency or pay period'),...info};
    const amount=(n:string,k:boolean)=>Number(n.replaceAll(',',''))*(k?1000:1);
    const base=amount(m[2],!!m[3]||!!m[5]&&+m[2]<1000),upper=m[4]?amount(m[4],!!m[5]):base;
    if(base<j.minimum&&upper>=j.minimum)return {...unknown(raw+' · negotiate or confirm the minimum'),...info};
    if(period!==(j.period??'month')&&base>=j.minimum)return {...unknown(raw+' · check payment frequency'),...info};
    return {status:check(base>=j.minimum,base<j.minimum),pay:raw,monthly:frequency==='monthly'?base:undefined,...info};
  }
  return unknown(j.period&&j.period!=='month'?'Fixed pay unknown':'Monthly base unknown');
}

function extract(raw:string){
  const lines=raw.replace(/https?:\/\/\S+/g,'').trim();
  const employer=/(?:^|\n|[.!|:]\s*)([A-Z][\w.-]*(?: [A-Z][\w.-]*){0,3}) is (?:now )?[Hh]iring\b/.exec(lines)?.[1]
    ??/(?:\b[Cc]ompany(?: name)?\s*[:–-]\s*|\bat )([A-Z][\w.-]*(?: [A-Z][\w.-]*){0,3})/.exec(lines)?.[1];
  const role=/(?:\b(?:role|position|title)\s*[:–-]\s*|\bhiring\s*:?\s*(?:for )?(?:an? )?(?:fully )?(?:remote )?)((?:[\w.+#-]+ ){0,5}(?:intern(?:ship)?s?|engineers?|developers?|analysts?|researchers?|managers?|designers?))\b/i.exec(lines)?.[1]
    ??/\b((?:software|front[ -]?end|back[ -]?end|full[ -]?stack|web|data|marketing|sde|swe|machine learning|design)(?: [\w-]+){0,2} intern(?:ship)?s?)\b/i.exec(lines)?.[1];
  const location=/\blocation\s*[:–-]\s*([^;|\n.!]{2,64})/i.exec(lines)?.[1];
  const required=/\b(?:skills(?: required)?|requirements|required(?: skills)?|must know)\s*[:–-]\s*([^;|\n!]{2,100})/i.exec(lines)?.[1];
  const preferred=/\b(?:preferred(?: skills)?|nice to have|bonus points for)\s*[:–-]?\s*([^;|\n!]{2,100})/i.exec(lines)?.[1];
  const url=raw.match(/https:\/\/[^\s<>"']{1,1500}/gi)?.map(x=>listingAddress(x.replace(/[).,]+$/,''))).find(Boolean);
  return {role,employer,location,required,preferred,url};
}

export function assessInternship(post:Candidate,intent:IntentMatch,now:number,review?:ListingReview,j:JobPreferences=defaultJobs):InternshipEligibility{
  const text=normalize(post.text).replace(/https?:\/\/\S+/g,'').replace(/&amp;/g,'&');
  const terms=text.replaceAll('#','').replaceAll('.js','js').replaceAll('-',' ');
  const inPost=(v:string)=>containsTerm(terms,normalize(v).replaceAll('.js','js').replaceAll('-',' '));
  const skills=j.skills.filter(inPost);
  const fields=extract(post.text);
  const {status:payCheck,...pay}=compensation(text,j);
  const fellowship=/\bpaid fellowships?\b/.test(text);
  const intern=fellowship||/\bintern(?:s|ships?)?\b/.test(text);
  const multiple=/\b(?:multiple (?:vacancies|roles|openings)|(?:[a-z]+ intern(?:ship)?s?)\s*(?:,|and|&|\/|\|)\s*(?:\w+ ){1,3}intern(?:ship)?s?|(?:frontend|backend|design|marketing) (?:and|&|\/) (?:frontend|backend|design|marketing) interns?)\b/.test(text);
  const seeking=/\bi (?:just |recently )?(?:applied|interviewed) for\b/.test(text)&&!/(?:we are|we['’]re) hiring/.test(text)||candidate.test(text)||intent.reason.includes('seeking an opportunity')||
    /\b(?:seeking|looking for|searching for|looking to land) (?:an? |my )?(?:\w+ ){0,4}internship\b(?! candidate)/.test(text)&&!/\bwe (?:are )?looking/.test(text)||
    /\b(?:does anyone|anyone know|let me know if|is anyone|can someone|i['’]d love to|please dm me if|if you(?: are|['’]re)|if (?:your )?(?:team|company|startup))\b.{0,50}\b(?:hiring|refer|openings?)\b/.test(text);
  const promo=promotion.test(text)||/\bfollow (?:me|us) on (?:telegram|whatsapp)\b/.test(text);
  const course=/\b(?:enrol+l?|register|apply|join|buy)\b[^.!?]{0,80}\b(?:bootcamp|course|coaching|webinar|workshop)\b/.test(text)&&!/\b(?:hiring|recruiting) (?:an? |for )?(?:[\w.-]+ ){0,3}intern\b/.test(text);
  const roundup=course||/\b(?:tracking [\d,]+ open|few (?:top|worth)|roundup|internship discovery|(?:agent|platform|tool) that finds)\b/.test(text);
  const opening=/\b(?:interns?|developers?|engineers?) wanted\b.{0,100}\b(?:dm|send|apply|email)\b/.test(text)||
    fellowship&&/\b(?:apply|accepting applications|open)\b/.test(text)||intent.intent==='Opportunities and hiring'&&intent.status==='match'||
    /\b(?:hiring|openings?|apply|accepting applications|applications? (?:are |have )?(?:open|reopened)|internship vacancy|recruiting|join our team|we(?: are|['’]re) (?:seeking|looking for))\b|\brole:\s*\w/.test(text)||
    /\bintern(?:ship)? (?:at|with) \w/.test(text)&&/https?:\/\//.test(post.text);
  const claims=text.replace(/\b(?:no|without|zero|never pay|do not pay|not) (?:an? |any )?(?:(?:registration|application|internship) fee|security deposit|paid training|guaranteed selection|payment|fees?)s?\b/g,'');
  const risk=!!recruitmentRisk(text)||/\b(?:paid training (?:is )?(?:required|mandatory)|(?:mandatory|required) paid training|pay to work|pay for training|guaranteed (?:selection|placement)|security deposit|(?:registration|application|joining|processing|internship) fees?|(?:pay|send|transfer) .{0,32}(?:to (?:secure|apply)|deposit|upi))\b/.test(claims);
  const status=currentOpening(text);
  const closed=/\b(?:applications? (?:are |have |now |been |is |has |were )*(?:closed|ended|cancelled|canceled)|no longer (?:hiring|accepting|open)|(?:role|position|vacancy) (?:is |has been |already )*filled|(?:internship|hiring) (?:has been |is |was )?(?:cancelled|canceled|closed|completed|ended)|deadline (?:has )?passed|not (?:currently )?hiring|(?:nobody|no one) is hiring|(?:all )?roles? (?:are )?filled|hiring (?:is )?(?:over|on hold|paused))\b/.test(status);
  const date=deadlineDate(status);
  const end=date?.year?Date.UTC(date.year,date.month-1,date.day+1):undefined;
  const ended=/\b(?:applications?|submissions?|hiring|recruitment|positions?)\b[^.!?;]{0,85}\b(?:have |has |is |are |now |been )+(?:closed|ended|filled|cancelled|canceled)\b/.test(status.replace(/\b(?:previously|once|formerly) (?:closed|filled)\b/g,''));
  const expired=closed||ended||end!==undefined&&now>=end||review?.deadline!==undefined&&review.deadline<=now;
  const mode=text.replace(/\b(?:no|not|without) (?:mandatory )?(?:hybrid|on[ -]?site|in[ -]office|relocation|office attendance)(?: required)?\b|\b(?:optional (?:office|on-site)|office (?:attendance|visits) (?:is |are )?optional)\b/g,'');
  const remote=/\b(?:remote|work from home|wfh|work from anywhere)\b/.test(mode);
  const onsite=office.test(mode)||/\b(?:mandatory|required|compulsory) (?:weekly |monthly |regular )?(?:campus|office|on[ -]?site) (?:visits?|days?|attendance|meetings?)\b/.test(mode)||/\b(?:office|campus) (?:visits?|days?) (?:are |is )?(?:mandatory|required)|\b\d+ days? (?:a |per )?week (?:in|at) (?:the )?office\b/.test(mode);
  const choice=/\b(?:hybrid|on[ -]?site) or (?:fully )?remote\b|\bremote or (?:hybrid|on[ -]?site)\b/.test(mode);
  const geo=geography(text.replace(/\bexclusively\b/g,'only'),j.country);
  const expText=text.replace(/\b(?:preferred|nice to have|optional)(?: qualifications?)?\s*[:–-][^.!;]*/g,'')
    .replace(/\b\d+\+? (?:years?|months?) (?:of )?(?:(?:work|professional|industry) )?experience (?:is )?(?:preferred|optional|a plus)\b/g,'').replace(/\b(?:no|without) (?:prior |professional |work |industry )*(?:experience|internships?) (?:is )?(?:needed|required|necessary)\b|\b0\s*[-–]\s*\d+\s*(?:years?|yrs?|months?)/g,'');
  const exp=expText.match(experienced)?.[0]??expText.match(/\b(?:prior|previous|professional|commercial|industry|work) (?:work )?(?:experience|internship) (?:is )?(?:mandatory|required|a must)|\b(?:must have|requires?) (?:prior |previous )?(?:work |professional )?experience|\b[1-9]\d*\+?\s*(?:years?|yrs?|months?) (?:of )?experience (?:is )?(?:required|mandatory)/)?.[0];
  const education=text.replace(/\b(?:no|without) (?:college |university |bachelor['’]?s? )?(?:degree|enroll?ment|student status|college)(?: (?:needed|required))?|\b(?:degree|enroll?ment) (?:is )?(?:not required|optional|preferred)|\b(?:degree|bachelor['’]?s?) or equivalent (?:experience|projects?)\b/g,'');
  const degree=education.match(/\b(?:(?:a )?(?:bachelor['’]?s?|master['’]?s?|college|university|cs|engineering|graduate)?\s*(?:degree|b\.?tech|b\.?sc|graduate)s? (?:is )?(?:required|mandatory|only)|(?:must (?:hold|have)|requires?|minimum(?: qualification)?[: ]+|degree required) (?:an? )?(?:bachelor|master|degree|b\.?tech|graduate|college degree))/)?.[0];
  const enrollment=education.match(/\b(?:(?:must be |only |open (?:only )?to |for |requires? )?(?:currently enrolled|pursuing (?:an? )?(?:bachelor|master|degree|b\.?tech))|(?:college |university |current |final.year |full.time )*students? only|(?:must be|only|open only to) (?:an? )?(?:college |university |current |full.time )*student|(?:active |current )?enroll?ment (?:is )?(?:mandatory|required)|returning to (?:college|school|university))\b/)?.[0];
  const roleMatch=j.roles.some(inPost);
  const unrelated=j.roles.length>0&&!roleMatch&&!skills.length&&/\b(?:sales|marketing|finance|hr|content writer|graphic design|business development|software|legal|accounting|operations) intern\b/.test(text);
  const hybrid=/\bhybrid\b/.test(mode);
  const years=exp?.match(/(\d+)\+?\s*(years?|yrs?|months?)/);
  const overLimit=j.maxExperience!==undefined&&years&&Number(years[1])>j.maxExperience*(years[2].startsWith('month')?12:1);
  const checks:InternshipEligibility['checks']={
    remote:check(j.mode==='Hybrid'?hybrid:j.mode==='On-site'?onsite&&!hybrid:remote&&!onsite,!choice&&(j.mode==='Hybrid'&&!hybrid&&(remote||onsite)||j.mode==='On-site'&&hybrid||j.mode==='Remote'&&onsite||j.mode==='On-site'&&remote&&!onsite)),
    country:geo.status,stipend:payCheck,experience:check(fresher.test(text),j.beginner&&!!exp||!!overLimit),
    education:check(/\bno (?:college )?degree required\b/.test(text),j.noDegree&&!!degree||j.noEnrollment&&!!enrollment),
    open:check(false,expired),fit:check(roleMatch||!!skills.length,unrelated||j.employment==='Internship'&&!intern||j.employment==='Job'&&intern&&!multiple)
  };
  const reasons:string[]=[];
  let kind=/\b(?:recruiter|my client|our client)\b/.test(text)?'Recruiter vacancy':/\b(?:we are|we['’]re|our team|we)\b/.test(text)?'Employer announcement':'Shared vacancy';
  if(seeking){kind='Job seeker';reasons.push('Candidate seeking work or promoting a portfolio');}
  else if(risk){kind='Recruitment risk';reasons.push('Potential recruitment scam or applicant fee');}
  else if(roundup||promo&&(!opening||!/\bapply (?:now|here|via|at)\b/.test(text))){kind='Promotion';reasons.push('Promotion without a single actionable vacancy');}
  else if(expired){kind='Closed vacancy';reasons.push('Closed or expired applications');}
  else if(!opening||/Engagement bait|Personal experience|Career advice/.test(intent.reason)||/\b(?:if we (?:were|are)|might be|may be|wish we were|planning (?:on|to start)) hiring\b/.test(text)){
    kind='Discussion';reasons.push(intent.status==='mismatch'?intent.reason:'No actionable hiring announcement');
  }else if(promo)kind='Aggregator vacancy';
  if(checks.remote==='incompatible')reasons.push('Work arrangement does not match');
  if(checks.country==='incompatible')reasons.push('Residency or work authorization excludes '+j.country);
  if(j.includeUnknown===false&&payCheck==='unknown'&&/unknown$/.test(pay.pay)&&!review?.monthly&&!review?.fixedBase)reasons.push('Compensation not disclosed');
  if(checks.stipend==='incompatible')reasons.push('Unpaid or guaranteed base below minimum');
  if(checks.experience==='incompatible')reasons.push('Prior experience required');
  if(checks.education==='incompatible')reasons.push('Degree or enrolment required');
  if(checks.fit==='incompatible')reasons.push('Role or employment type does not match');
  const hours=text.match(/\b(?:[a-z]+ (?:working hours|business hours|shift)|(?:\d{1,2}(?::\d\d)?\s*(?:am|pm)?\s*[-–to]+\s*)?\d{1,2}(?::\d\d)?\s*(?:am|pm)?\s*(?:pst|pdt|est|edt|et|pt|gmt|utc|cet|cest)|(?:us|uk|pacific|eastern|est|pst|cet) hours)\b/)?.[0];
  const validUntil=Math.min(end??Infinity,review?.deadline??Infinity,(review?.checkedAt??now)+day);
  if(review&&review.decision!=='verified'){
    reasons.push(rejection[review.decision]);
    const field=({office:'remote',country:'country',closed:'open',pay:'stipend',experience:'experience',education:'education'} as const)[review.decision];
    checks[field]='incompatible';
  }
  const period=j.period??'month';
  const reviewedBase=period==='month'?review?.monthly:review?.fixedBase;
  const verified=review?.decision==='verified'&&review.checkedAt<=now&&now<validUntil&&(reviewedBase??0)>=Math.max(j.minimum,j.paidOnly?1:0)&&post.createdAt!==null&&(!multiple||!!review.role);
  const state=reasons.length?'REJECTED':verified?'VERIFIED':'NEEDS VERIFICATION';
  if(state==='VERIFIED'){
    checks.open='confirmed';
    if(j.mode!=='Any')checks.remote='confirmed';
    if(j.country)checks.country='confirmed';
    if(j.beginner)checks.experience='confirmed';
    if(j.noDegree||j.noEnrollment)checks.education='confirmed';
    if(j.roles.length)checks.fit='confirmed';
    if(reviewedBase)Object.assign(pay,{pay:j.currency+' '+reviewedBase.toLocaleString('en-US')+'/'+period,monthly:period==='month'?reviewedBase:undefined,currency:j.currency,frequency:period==='month'?'monthly':period});
    if(j.minimum||j.paidOnly)checks.stipend='confirmed';
  }
  if(state==='NEEDS VERIFICATION'){
    if(j.city&&!inPost(j.city))reasons.push('Check location · '+j.city);
    if(review)reasons.push('Review out of date or incomplete');
    if(multiple)reasons.push('Multiple roles · verify one role and its terms together');
    if(promo)reasons.push('Promoted alongside a group or service');
    if(post.kind==='repost'||post.kind==='quote'||post.createdAt===null)reasons.push('Confirm the original posting and dates');
    if(/\b(?:batch|graduate|degree|enrolled|students only)\b/.test(text))reasons.push('Check academic eligibility');
    reasons.push('Check the official listing and current application status');
  }
  return {state,kind,checks,skills,reasons,hours,reviewed:!!review,validUntil:state==='VERIFIED'?validUntil:end,
    ...fields,...pay,minimum:j.minimum,role:review?.role||fields.role,employer:review?.employer||fields.employer,
    employment:fellowship?'Fellowship':intern?'Internship':text.match(/\b(?:full[- ]time|part[- ]time|contract)\b/)?.[0],multiple,
    region:geo.region,mode:state==='VERIFIED'&&j.mode!=='Any'?j.mode:choice?'Remote option':hybrid?'Hybrid':onsite?'Office required':remote?'Remote':undefined,
    education:degree||enrollment,experience:exp||text.match(fresher)?.[0],
    deadline:review?.deadline?new Date(review.deadline).toISOString().slice(0,10):end?new Date(end-day).toISOString().slice(0,10):date?date.day+'/'+date.month+' (year unknown)':undefined,
    source:review?.source,checkedAt:review?.checkedAt};
}

export function internshipRank(score:number,e:InternshipEligibility){
  if(e.state==='REJECTED')return 0;
  const fit=Math.min(8,e.skills.length*2);
  const evidence=Object.values(e.checks).filter(v=>v==='confirmed').length;
  const bonus=e.minimum&&e.monthly?Math.min(5,Math.floor(5*Math.max(0,e.monthly/e.minimum-1))):0;
  const context=(e.kind==='Employer announcement'?3:0)+(e.employer?3:0)+(e.url?3:0)+(e.deadline?2:0)-(e.kind==='Aggregator vacancy'?14:0);
  return e.state==='VERIFIED'?Math.min(99,Math.round(score*.55)+33+fit+bonus+context):
    Math.max(0,Math.min(79,Math.round(score*.43)+evidence*5+fit+bonus+context));
}
