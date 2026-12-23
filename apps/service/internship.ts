import {normalize,defaultJobs,type Candidate,type EligibilityCheck,type InternshipEligibility,type IntentMatch,type JobPreferences} from '../../packages/contracts/index';
import {containsTerm} from '../../packages/contracts/related-terms';
import {deadlineDate,recruitmentRisk,currentOpening,vacancyEmployer} from './quality';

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
const office=/\b(?:hybrid|on[ -]?site|in[ -]office|work from (?:the )?office|wfo|office attendance|relocation (?:is )?(?:mandatory|required)|(?:must|need to|required to) (?:be willing to )?(?:relocate|commute|attend (?:the )?office|report to (?:the )?office)|on campus at|in person only|in person[.!]|no remote|not (?:fully )?remote)\b/;
const fresher=/\b(?:freshers?|no (?:prior |professional |work )*experience (?:needed|required|necessary)|zero experience|0(?:\s*[-–]\s*\d+)? (?:years?|yrs?)|entry[ -]level with no experience)\b/;
const experienced=/\b(?:(?:minimum(?: of)?|at least|requires?|must have|experience required[: ]+|experience:)\s*[1-9]\d*\+?\s*(?:years?|yrs?|months?)(?= (?:of )?(?:(?:prior|professional|work|industry|commercial|relevant) )*experience|[.,!]|$)|[1-9]\d*\+?\s*(?:years?|yrs?|months?) (?:of )?(?:(?:prior|professional|work|industry|commercial|relevant) )*experience (?:is )?(?:mandatory|needed|required)|[1-9]\d*\+?\s*(?:years?|yrs?) (?:of )?(?:professional|industry|work) experience(?! (?:preferred|optional)))\b/;
const check=(good:boolean,bad=false):EligibilityCheck=>bad?'incompatible':good?'confirmed':'unknown';

const moneyUnit='(₹|inr\\b|rs\\.?|usd|eur|gbp|cad|aud|sgd|[$€£])';
const moneyAmount='(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k|lakhs?|l)?';
const payPeriod='monthly|months?|mo|pm|hours?|hr|hourly|annual(?:ly)?|yearly|year|annum|week|total|fixed|base';
const range=moneyAmount+'(?:\\s*(?:[-–—]|to)\\s*'+moneyUnit+'?\\s*'+moneyAmount+')?';
const labelledRate=new RegExp('\\b(monthly|annual|yearly|hourly|total) (?:base |fixed )?(?:pay|stipend|salary|compensation)\\s*[:=-]?\\s*('+
  moneyUnit+'\\s*'+range+')(?![\\w,]|\\.\\d|\\s*(?:to\\b|[-–—]|/|per |\\(?(?:'+payPeriod+')\\b))','g');
const rates=new RegExp(moneyUnit+'?\\s*'+range+'\\s*(?:fixed |guaranteed )?(?:\\/\\s*|per\\s+)?\\(?('+payPeriod+')\\b\\)?','g');
function payCurrency(unit:string|undefined){
  if(!unit)return;
  return /^(₹|inr|rs\.?)$/.test(unit)?'INR':unit==='€'?'EUR':unit==='£'?'GBP':unit.toUpperCase();
}
function compensation(text:string,j:JobPreferences):Pick<InternshipEligibility,'pay'|'monthly'|'currency'|'variable'|'frequency'>&{status:EligibilityCheck}{
  const variable=text.match(/(?:up to )?(?:[₹$£€]\s?[\d,.]+k?\s*)?(?:performance[- ](?:based )?)?(?:commission|incentives?|bonus(?:es)?|ppo|variable pay)\b[^;.!]{0,32}/)?.[0];
  const unknown=(pay:string)=>({status:check(false),pay,variable});
  if(/\b(?:unpaid|commission[ -]only|no (?:fixed )?(?:stipend|base pay)|without pay|incentives? only|performance[ -]only)\b/.test(text.replace(/\b(?:not unpaid|no unpaid (?:work|probation|trial|period|training))\b/g,'')))
    return {status:check(false,true),pay:'Unpaid or no guaranteed base',variable};
  // A period can label a whole range, e.g. "annual salary: INR 3–4 lakh".
  text=text.replace(/(?:\b(?:inr|rs\.?)|₹)?\s*(\d[\d,.]*(?:\s*[-–]\s*\d[\d,.]*)?)\s*lpa\b/g,' inr $1 lakh annual')
    .replace(/([₹$€£]\s*[\d,.]+k?) a month\b/g,'$1 per month')
    .replace(labelledRate,'$2 $1');
  for(const m of text.matchAll(rates)){
    const clause=text.slice(Math.max(0,m.index-60),m.index).split(/[;.!|+\n]/).at(-1)!;
    const prefix=clause.split(/\b(?:stipend|base pay|fixed pay)\b/).at(-1)!;
    const suffix=text.slice(m.index+m[0].length,m.index+m[0].length+45);
    if(/\b(?:ppo|bonus|incentives?|ctc|after conversion|post[- ]internship)\b/.test(prefix)||/^\s*(?:ppo|bonus|incentives?|after conversion)\b/.test(suffix))continue;
    const [,unit,low,scale,secondUnit,high,highScale,label]=m;
    if(!unit&&!scale&&!highScale&&+low<100)continue;
    const raw=m[0].trim(),currency=payCurrency(unit);
    const frequency=/^(?:mo|pm)/.test(label)?'monthly':label;
    const info={currency,frequency,variable};
    if(/\b(?:estimat(?:e|ed)|expected|approximate(?:ly)?|up to|upto|potential|performance[- ]based|variable|including incentives)\b/.test(clause)||/^\s*[,(-]?\s*(?:based on performance|performance[- ]based|including (?:bonus|incentives)|variable)/.test(suffix))
      return {...unknown(raw+' · guaranteed base unclear'),...info};
    const period=frequency==='monthly'?'month':frequency.startsWith('h')?'hour':/^(year|ann)/.test(frequency)?'year':frequency;
    const target=j.period??'month';
    const annualToMonth=period==='year'&&target==='month';
    if(currency!==j.currency||secondUnit&&payCurrency(secondUnit)!==currency||
      period!==target&&!annualToMonth&&!(/fixed|base/.test(frequency)&&/\s*(?:\+|plus).{0,32}(?:incentive|bonus)/.test(suffix)))
      return {...unknown(raw+' · check currency or pay period'),...info};
    // Compare explicit annual base rates over 12 months. Never infer paid hours or a total stipend's duration.
    const amount=(n:string,s?:string)=>Number(n.replaceAll(',',''))*(s==='k'?1000:s?100000:1)/(annualToMonth?12:1);
    const base=amount(low,scale||(+low<1000?highScale:undefined)),upper=high?amount(high,highScale):base;
    if(upper<base||!Number.isFinite(upper))return {...unknown(raw+' · check pay range'),...info};
    if(base<j.minimum&&upper>=j.minimum)return {...unknown(raw+' · negotiate or confirm the minimum'),...info};
    if(period!==target&&!annualToMonth&&base>=j.minimum)return {...unknown(raw+' · check payment frequency'),...info};
    return {status:check(base>=j.minimum,base<j.minimum),pay:raw,monthly:frequency==='monthly'||annualToMonth?Math.floor(base):undefined,...info};
  }
  return unknown(j.period&&j.period!=='month'?'Fixed pay unknown':'Monthly base unknown');
}

function extract(raw:string){
  const lines=raw.replace(/https?:\/\/\S+/g,'').trim();
  const employer=vacancyEmployer(lines)??/(?:^|\n)([A-Z][\w.-]*(?: [A-Z][\w.-]*){0,3})\s*[:–—-]\s*[^\n]{0,48}\bintern\b/i.exec(lines)?.[1];
  const role=/(?:\b(?:role|position|title)\s*[:–-]\s*|\bhiring\s*:?\s*(?:for )?(?:an? )?(?:fully )?(?:remote )?)((?:[\w.+#-]+ ){0,5}(?:intern(?:ship)?s?|engineers?|developers?|analysts?|researchers?|managers?|designers?))\b/i.exec(lines)?.[1]
    ??/\b((?:ai|software|front[ -]?end|back[ -]?end|full[ -]?stack|web|data|marketing|sde|swe|machine learning|design)(?: [\w-]+){0,2} intern(?:ship)?s?)\b/i.exec(lines)?.[1];
  const location=/\blocation\s*[:–-]\s*([^;|\n.!]{2,64})/i.exec(lines)?.[1];
  const required=/\b(?:skills(?: required)?|requirements|required(?: skills)?|must know)\s*[:–-]\s*([^;|\n!]{2,100})/i.exec(lines)?.[1];
  const preferred=/\b(?:preferred(?: skills)?|nice to have|bonus points for)\s*[:–-]?\s*([^;|\n!]{2,100})/i.exec(lines)?.[1];
  const url=raw.match(/https:\/\/[^\s<>"']{1,1500}/gi)?.map(x=>listingAddress(x.replace(/[).,]+$/,''))).find(Boolean);
  return {role,employer,location,required,preferred,url};
}

export function assessInternship(post:Candidate,intent:IntentMatch,now:number,review?:ListingReview,j:JobPreferences=defaultJobs):InternshipEligibility{
  // Isolate numbered listings before comparing location or pay. Never borrow
  // another employer's salary, and keep global safety statements in force.
  const blocks=post.text.split(/\n\s*\n(?=[^\n]{1,64}\bis hiring\b)/i);
  const sections=blocks.length>1&&/\bis hiring\b/i.test(blocks[0])?['',...blocks]:
    post.text.split(/(?:^|\s+)\d{1,2}(?:[.)]|️?⃣)\s+/u);
  const header=sections.shift()!;
  const cards=sections.filter(s=>/\b(?:intern(?:ship)?s?|engineers?|developers?|analysts?|designers?|sde|swe|apprentice)\b/i.test(s));
  if(cards.length>1&&cards.length<=32&&!recruitmentRisk(post.text)&&!candidate.test(normalize(post.text))&&
    !/bait|misleading|seeking|personal experience|closed applications/i.test(intent.reason)&&
    /https?:\/\/|\b(?:apply|openings?|hiring|internships|vacancies|applications)\b/i.test(post.text)&&
    !/\b(?:fees?|deposits?|paid training|applications? (?:are )?closed|guaranteed selection|commission.only)\b/i.test(post.text)){
    const openings=cards.filter(s=>j.employment==='Any'||(j.employment==='Internship')===/\bintern(?:ship)?s?\b/i.test(s));
    const role=review?.role;
    const selected=role?openings.filter(s=>normalize(s).includes(normalize(role))):openings;
    if(selected.length){
      const candidates=selected.map(card=>{
        const scoped={...post,text:header+'\n'+card};
        const localIntent:IntentMatch={...intent,status:'match',details:1,reason:'Role in a list of vacancies'};
        const decision=review?.decision==='verified'&&(!role||selected.length!==1)?undefined:review;
        const result=assessSingle(scoped,localIntent,now,decision,j,false);
        if(result.state==='NEEDS VERIFICATION'&&j.mode==='Remote'&&!result.mode&&
          office.test(normalize(sections.at(-1)!))&&!result.lowConfidence){
          result.lowConfidence='Another listing mentions office work. Check the mode for this role.';
        }
        return result;
      });
      const priority=(e:InternshipEligibility)=>e.state==='VERIFIED'?3:e.state==='REJECTED'?0:e.lowConfidence?1:2;
      const best=candidates.sort((a,b)=>priority(b)-priority(a)||internshipRank(60,b)-internshipRank(60,a))[0];
      best.multiple=true;
      if(best.state==='NEEDS VERIFICATION')best.reasons.unshift('Multiple roles · verify one role and its terms together');
      if(best.state!=='REJECTED')best.kind='Aggregator vacancy';
      return best;
    }
  }
  return assessSingle(post,intent,now,review,j,sections.length>=2);
}

function assessSingle(post:Candidate,intent:IntentMatch,now:number,review:ListingReview|undefined,j:JobPreferences,numbered:boolean):InternshipEligibility{
  const text=normalize(post.text).replace(/https?:\/\/\S+/g,'').replace(/&amp;/g,'&');
  const terms=text.replaceAll('#','').replaceAll('.js','js').replaceAll('-',' ');
  const inPost=(v:string)=>containsTerm(terms,normalize(v).replaceAll('.js','js').replaceAll('-',' '));
  const skills=j.skills.filter(inPost);
  const fields=extract(post.text);
  const {status:payCheck,...pay}=compensation(text,j);
  const fellowship=/\bpaid fellowships?\b/.test(text);
  const intern=fellowship||/\bintern(?:s|ships?)?\b/.test(text);
  const multiple=numbered||/\b(?:multiple (?:vacancies|roles|openings)|(?:[a-z]+ intern(?:ship)?s?)\s*(?:,|and|&|\/|\|)\s*(?:\w+ ){1,3}intern(?:ship)?s?|(?:frontend|backend|design|marketing) (?:and|&|\/) (?:frontend|backend|design|marketing) interns?)\b/.test(text);
  const firstPerson=/\b(?:we(?: are|['’]re)|our (?:company|team)|my company) (?:actively )?(?:hiring|is hiring|seeking|recruiting)\b/.test(text);
  const question=!firstPerson&&/\b(?:who(?:['’]s| is) hiring|(?:can|could|would) (?:someone|you|anyone) (?:share|recommend|suggest|refer)|any (?:openings?|vacancies)|do you (?:have|offer)|am i eligible|does attending|rounds? of interview|how (?:can|do) i apply)\b/.test(text);
  const joined=!firstPerson&&/\b(?:i(?:['’]ve| have)? (?:just )?(?:started|joined|landed|accepted)|started my journey|congrats on|congratulations on|will be joining)\b/.test(text);
  const seeking=question||/\bi (?:just |recently )?(?:applied|interviewed) for\b/.test(text)&&!/(?:we are|we['’]re) hiring/.test(text)||candidate.test(text)||intent.reason.includes('seeking an opportunity')||
    /\b(?:seeking|looking for|searching for|looking to land) (?:an? |my )?(?:\w+ ){0,4}internship\b(?! candidate)/.test(text)&&!/\bwe (?:are )?looking/.test(text)||
    /\b(?:does anyone|anyone know|let me know if|is anyone|can someone|i['’]d love to|please dm me if|if you(?: are|['’]re)|if (?:your )?(?:team|company|startup))\b.{0,50}\b(?:hiring|refer|openings?)\b/.test(text);
  const promo=promotion.test(text)||/\bfollow (?:me|us) on (?:telegram|whatsapp)\b/.test(text);
  const course=/\b(?:enrol+l?|register|apply|join|buy)\b[^.!?]{0,80}\b(?:bootcamp|course|coaching|webinar|workshop)\b/.test(text)&&!/\b(?:hiring|recruiting) (?:an? |for )?(?:[\w.-]+ ){0,3}intern\b/.test(text);
  const teaser=/\b(?:companies (?:are )?hiring|off.campus hiring|hiring update)\b/.test(text)&&
    /(?:🎥|\b(?:watch|video|youtube|full details:))/.test(text)&&!/\b(?:apply (?:here|now|via|at)|send (?:a |your )?(?:cv|resume))\b/.test(text)&&!fields.url;
  const roundup=course||teaser||/\b(?:companies (?:are )?hiring|off.campus hiring)\b.{0,350}\b(?:watch (?:here|now)|youtube|subscribe|full details:)\b/.test(text)||
    /\b(?:stop scrolling|a company is hiring)\b.{0,450}\b(?:let us know|comment|reply|drop)\b/.test(text)&&!/(?:https:\/\/|[\w.]+@[\w.]+)/.test(post.text)||/\b(?:tracking [\d,]+ open|few (?:top|worth)|roundup|internship discovery|(?:agent|platform|tool) that finds)\b/.test(text);
  const listings=numbered&&intern;
  const linkedListing=intern&&/https:\/\//.test(post.text)&&/\b(?:[a-z]+ (?:labs|ai|technologies) [-–]|[a-z]+ [—–]|intern(?:ship)? (?:at|[|]))/.test(text);
  const opening=linkedListing||listings&&/https:\/\//.test(post.text)||/\binternship opportunity as\b.{0,100}\bstipend\b/.test(text)||/\b(?:interns?|developers?|engineers?) wanted\b.{0,100}\b(?:dm|send|apply|email)\b/.test(text)||
    fellowship&&/\b(?:apply|accepting applications|open)\b/.test(text)||intent.intent==='Opportunities and hiring'&&intent.status==='match'||
    /\b(?:hiring|openings?|apply|accepting applications|applications? (?:are |have )?(?:open|reopened)|internship vacancy|recruiting|join our team|we(?: are|['’]re) (?:seeking|looking for))\b|\brole:\s*\w/.test(text)||
    /\bintern(?:ship)? (?:at|with) \w/.test(text)&&/https?:\/\//.test(post.text);
  const claims=text.replace(/\b(?:registration|application|joining|processing|internship) fees? (?:is |are )?not (?:required|charged)\b/g,'').replace(/\b(?:no|without|zero|never pay|do not pay|not) (?:an? |any )?(?:(?:registration|application|internship) fee|security deposit|paid training|guaranteed selection|payment|fees?)s?\b/g,'');
  const risk=!!recruitmentRisk(claims)||/\b(?:paid training (?:is )?(?:required|mandatory)|(?:mandatory|required) paid training|pay to work|pay for training|guaranteed (?:selection|placement)|security deposit|(?:registration|application|joining|processing|internship) fees?|(?:pay|send|transfer) .{0,32}(?:to (?:secure|apply)|deposit|upi))\b/.test(claims);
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
  const geo=geography(text.replace(/\b(us|uk|eu|canada|australia) remote\b(?! (?:team|company|employer|hours|time zone|or))/g,'remote within $1').replace(/\bexclusively\b/g,'only'),j.country);
  const expText=text.replace(/\b(?:preferred|nice to have|optional)(?: qualifications?)?\s*[:–-][^.!;]*/g,'')
    .replace(/\b\d+\+? (?:years?|months?) (?:of )?(?:(?:work|professional|industry) )?experience (?:is )?(?:preferred|optional|a plus)\b/g,'').replace(/\b(?:no|without) (?:prior |professional |work |industry )*(?:experience|internships?) (?:is )?(?:needed|required|necessary)\b|\b0\s*[-–]\s*\d+\s*(?:years?|yrs?|months?)/g,'');
  const exp=expText.match(experienced)?.[0]??expText.match(/\b(?:prior|previous|professional|commercial|industry|work) (?:work )?(?:experience|internship) (?:is )?(?:mandatory|required|a must)|\b(?:must have|requires?) (?:prior |previous )?(?:work |professional )?experience|\b[1-9]\d*\+?\s*(?:years?|yrs?|months?) (?:of )?experience (?:is )?(?:required|mandatory)/)?.[0];
  const education=text.replace(/\b(?:no|without) (?:college |university |bachelor['’]?s? )?(?:degree|enroll?ment|student status|college)(?: (?:needed|required))?|\b(?:degree|enroll?ment) (?:is )?(?:not required|optional|preferred)|\b(?:degree|bachelor['’]?s?) or equivalent (?:experience|projects?)\b/g,'');
  const degree=education.match(/\b(?:(?:a )?(?:bachelor['’]?s?|master['’]?s?|college|university|cs|engineering|graduate)?\s*(?:degree|b\.?tech|b\.?sc|graduate)s? (?:is )?(?:required|mandatory|only)|(?:must (?:hold|have)|requires?|minimum(?: qualification)?[: ]+|degree required) (?:an? )?(?:bachelor|master|degree|b\.?tech|graduate|college degree))/)?.[0];
  const enrollment=education.match(/\b(?:(?:must be |only |open (?:only )?to |for |requires? )?(?:currently enrolled|pursuing (?:an? )?(?:bachelor|master|degree|b\.?tech))|(?:college |university |current |final.year |full.time )*students? only|(?:must be|only|open only to) (?:an? )?(?:college |university |current |full.time )*student|(?:active |current )?enroll?ment (?:is )?(?:mandatory|required)|returning to (?:college|school|university))\b/)?.[0];
  const cohort=multiple?undefined:education.match(/\b(?:for |open to |🎓 )?(?:college |university |current )?students (?:and|or|&) recent (?:[a-z]+ (?:\/ )?){0,3}(?:graduates|grads)\b(?! (?:preferred|welcome|encouraged))/)?.[0];
  const restrictedCohort=cohort&&!/\b(?:preferred|or equivalent|or self.taught|also welcome|others (?:may|can) apply)\b/.test(text)&&
    /(?:🎓|\b(?:only|for students|must be|open only to|eligibility))/.test(text);
  const academicBatch=education.match(/\b(?:20\d{2}\s*[-–/]\s*(?:20)?\d{2} batch|(?:b\.?tech|college|university) (?:students|graduates) only)\b/)?.[0];
  const roleMatch=j.roles.some(inPost);
  const unrelated=j.roles.length>0&&!roleMatch&&!skills.length&&/\b(?:sales|marketing|finance|hr|content writer|graphic design|business development|software|legal|accounting|operations) intern\b/.test(text);
  const hybrid=/\bhybrid\b/.test(mode);
  const years=exp?.match(/(\d+)\+?\s*(years?|yrs?|months?)/);
  const overLimit=j.maxExperience!==undefined&&years&&Number(years[1])>j.maxExperience*(years[2].startsWith('month')?12:1);
  const checks:InternshipEligibility['checks']={
    remote:check(j.mode==='Hybrid'?hybrid:j.mode==='On-site'?onsite&&!hybrid:remote&&!onsite,!choice&&(j.mode==='Hybrid'&&!hybrid&&(remote||onsite)||j.mode==='On-site'&&hybrid||j.mode==='Remote'&&onsite||j.mode==='On-site'&&remote&&!onsite)),
    country:geo.status,stipend:payCheck,experience:check(fresher.test(text),j.beginner&&!!exp||!!overLimit),
    education:check(/\bno (?:college )?degree required\b/.test(text),j.noDegree&&!!degree||j.noEnrollment&&!!enrollment||j.noEnrollment&&j.noDegree&&!!restrictedCohort),
    open:check(false,expired),fit:check(roleMatch||!!skills.length,unrelated||j.employment==='Internship'&&!intern||j.employment==='Job'&&intern&&!multiple)
  };
  const reasons:string[]=[];
  let kind=/\b(?:recruiter|my client|our client)\b/.test(text)?'Recruiter vacancy':/\b(?:we are|we['’]re|our team|we)\b/.test(text)?'Employer announcement':'Shared vacancy';
  if(joined){kind='Discussion';reasons.push('Personal experience without a current opening');}
  else if(seeking){kind='Job seeker';reasons.push('Candidate seeking work or promoting a portfolio');}
  else if(risk){kind='Recruitment risk';reasons.push('Potential recruitment scam or applicant fee');}
  else if(roundup||promo&&(!opening||!/\bapply (?:now|here|via|at)\b/.test(text))){kind='Promotion';reasons.push('Promotion without a single actionable vacancy');}
  else if(expired){kind='Closed vacancy';reasons.push('Closed or expired applications');}
  else if(!opening||/\b(?:our|the|my) (?:\w+ ){0,3}intern (?:is|was) (?:hiring|recruiting)\b/.test(text)||/Engagement bait|Personal experience|Career advice/.test(intent.reason)||/\b(?:if we (?:were|are)|might be|may be|wish we were|planning (?:on|to start)) hiring\b/.test(text)){
    kind='Discussion';reasons.push(intent.status==='mismatch'?intent.reason:'No actionable hiring announcement');
  }else if(promo||listings)kind='Aggregator vacancy';
  else if(firstPerson)kind='Employer announcement';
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
    if(academicBatch)reasons.push('Check graduating batch · '+academicBatch);
    if(promo)reasons.push('Promoted alongside a group or service');
    if(post.kind==='repost'||post.kind==='quote'||post.createdAt===null)reasons.push('Confirm the original posting and dates');
    if(/\b(?:batch|graduate|degree|enrolled|students only)\b/.test(text))reasons.push('Check academic eligibility');
    reasons.push('Check the official listing and current application status');
  }
  // A credible role with absent pay or location still merits review. Demote
  // conflicting or indirect evidence without inventing a hard exclusion.
  let lowConfidence:string|undefined;
  if(state==='NEEDS VERIFICATION'){
    const cohortCue=academicBatch||/\b(?:recent (?:graduates?|grads?)|(?:high school|college|university|master['’]?s|bachelor['’]?s) students?|students on (?:winter|summer) break)\b(?! (?:preferred|welcome|encouraged))/.test(education);
    const alternative=/\b(?:or equivalent|self[- ]taught|also welcome|others (?:may|can) apply|no (?:degree|enrollment) required)\b/.test(text);
    const reshare=/\b(?:repost or quote|please (?:repost|reshare)|help (?:us |me )?spread)\b/.test(text);
    const indirect=/\b(?:links? in (?:the )?(?:repl(?:y|ies)|comments)|details (?:in|below))\b/.test(text);
    const city=fields.location||/\bin [A-Z][a-z]+(?: [A-Z][a-z]+)?[.,!|]/.test(post.text);
    if((j.noDegree||j.noEnrollment)&&cohortCue&&!alternative)
      lowConfidence='Check whether this student or graduate cohort is mandatory.';
    else if(j.mode==='Remote'&&!remote&&payCheck!=='confirmed'&&!firstPerson&&
      (indirect||city&&/\b(?:not disclosed|undisclosed|not stated)\b/.test(text)||/\b(?:expected|estimated) (?:stipend|salary|pay)\b/.test(text)))
      lowConfidence='Remote work and pay are unclear. Check the original terms.';
    else if(reshare&&!firstPerson&&payCheck==='unknown'&&!remote&&!/\b(?:apply|submit|send your)\b/.test(text))
      lowConfidence='Reshare request without clear application instructions or terms.';
    else if(j.roles.length&&!roleMatch&&!skills.length&&!firstPerson&&!fields.url&&payCheck!=='confirmed')
      lowConfidence='No clear match to the requested role or skills.';
    if(lowConfidence)reasons.unshift(lowConfidence);
  }
  return {state,kind,checks,skills,reasons,hours,lowConfidence,reviewed:!!review,validUntil:state==='VERIFIED'?validUntil:end,
    ...fields,...pay,minimum:j.minimum,role:review?.role||fields.role,employer:review?.employer||fields.employer,
    employment:fellowship?'Fellowship':intern?'Internship':text.match(/\b(?:full[- ]time|part[- ]time|contract)\b/)?.[0],multiple,
    region:geo.region,mode:state==='VERIFIED'&&j.mode!=='Any'?j.mode:choice?'Remote option':hybrid?'Hybrid':onsite?'Office required':remote?'Remote':undefined,
    education:degree||enrollment||cohort||academicBatch,experience:exp||text.match(fresher)?.[0],
    deadline:review?.deadline?new Date(review.deadline).toISOString().slice(0,10):end?new Date(end-day).toISOString().slice(0,10):date?date.day+'/'+date.month+' (year unknown)':undefined,
    source:review?.source,checkedAt:review?.checkedAt};
}

export function internshipRank(score:number,e:InternshipEligibility){
  if(e.state==='REJECTED')return 0;
  const fit=Math.min(8,e.skills.length*2);
  const evidence=Object.values(e.checks).filter(v=>v==='confirmed').length;
  const bonus=e.minimum&&e.monthly?Math.min(5,Math.floor(5*Math.max(0,e.monthly/e.minimum-1))):0;
  const context=(e.checks.remote==='confirmed'&&e.checks.country==='confirmed'?5:0)-
    (e.education&&e.checks.education==='unknown'?8:0)+(e.kind==='Employer announcement'?6:e.kind==='Recruiter vacancy'?3:0)+(e.employer?3:0)+(e.url?3:0)+(e.deadline?2:0)-(e.kind==='Aggregator vacancy'?10:0);
  return e.state==='VERIFIED'?Math.min(99,Math.round(score*.55)+33+fit+bonus+context):
    Math.max(0,Math.min(e.lowConfidence?24:79,Math.round(score*.43)+evidence*5+fit+bonus+context));
}
