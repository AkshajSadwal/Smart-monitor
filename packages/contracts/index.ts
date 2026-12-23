import { z } from 'zod';

export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\u200b\u00ad\ufeff\u2060\u202a-\u202e\u2066-\u2069]/gu,'').replace(/\s+/gu, ' ').trim();
export const handle = z.string().trim().regex(/^@?[\p{L}\p{N}_]{1,30}$/u).transform(v => normalize(v).replace(/^@/, ''));
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const threshold = z.number().int().min(0).max(100);
export const freshnessSchema=z.discriminatedUnion('mode',[
  z.strictObject({mode:z.literal('duration'),seconds:z.number().int().min(60).max(365*86_400)}),
  z.strictObject({mode:z.literal('after'),at:z.number().int().min(0).max(8_640_000_000_000_000)}),
  z.strictObject({mode:z.literal('none')}),
]);
export type Freshness=z.infer<typeof freshnessSchema>;
export const defaultFreshness:Freshness={mode:'duration',seconds:86_400};
export function freshnessCutoff(freshness:Freshness,now:number){
  return freshness.mode==='none'?null:freshness.mode==='after'?freshness.at:Math.max(0,now-freshness.seconds*1000);
}
export function isFresh(createdAt:number|null,freshness:Freshness,now:number){
  const cutoff=freshnessCutoff(freshness,now);
  return cutoff===null||createdAt!==null&&createdAt>=cutoff&&createdAt<=now+60_000;
}
export const qualityProfiles=['General monitoring','Jobs and internships','Technology and software','News and announcements','Product launches','Research and education','Custom'] as const;
export const qualitySchema=z.strictObject({
  level:z.enum(['Off','Relaxed','Balanced','Strict','Custom']),
  profile:z.enum(qualityProfiles),
  minimum:threshold,
  similarity:z.number().min(.45).max(1),
  repetitiveAuthors:z.boolean(),
  engagement:z.boolean(),
  promotion:z.boolean(),
  usefulTerms:z.array(z.string().trim().min(1).max(100)).max(15).optional(),
});
export type QualityPolicy=z.infer<typeof qualitySchema>;
export const defaultQuality:QualityPolicy={level:'Balanced',profile:'General monitoring',minimum:40,similarity:.75,repetitiveAuthors:true,engagement:true,promotion:true};
export const searchIntents=['Any relevant discussion','Opportunities and hiring','News and announcements','Technical insights and educational content','Product releases','Research and discoveries','Custom'] as const;
export type SearchIntent=typeof searchIntents[number];
const profileIntents:Partial<Record<QualityPolicy['profile'],SearchIntent>>={
  'Jobs and internships':'Opportunities and hiring','Technology and software':'Technical insights and educational content',
  'News and announcements':'News and announcements','Product launches':'Product releases','Research and education':'Research and discoveries',
};
export const defaultIntent=(profile:QualityPolicy['profile']):SearchIntent=>profileIntents[profile]??'Any relevant discussion';
export const accountSlot=z.union([z.literal('default'),z.uuid()]);
const relatedText=z.string().trim().min(1).max(100).refine(v=>/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'’\-]*$/u.test(normalize(v)),'Use words or short phrases for related terms.');
export const term = z.strictObject({
  direction: z.enum(['include', 'exclude']),
  kind: z.enum(['word', 'phrase', 'hashtag','related']),
  text: z.string().trim().min(1).refine(v => [...v].length <= 100),
  important: z.boolean().default(false),
  relatedTerms:z.array(relatedText).max(5).optional(),
}).refine(t=>t.kind==='related'?relatedText.safeParse(t.text).success:t.kind==='phrase'||
  (t.kind==='hashtag'?/^#?[\p{L}\p{M}\p{N}_]+$/u:/^@?[\p{L}\p{M}\p{N}_]+$/u).test(normalize(t.text)),
  {path:['text'],message:'Enter a valid term for this match type.'});
const phrases=z.array(z.string().trim().min(1).max(64)).max(32);
export const jobSchema=z.strictObject({
  roles:phrases,skills:phrases,employment:z.enum(['Any','Internship','Job']),
  mode:z.enum(['Any','Remote','On-site','Hybrid']),country:z.string().trim().max(64),
  currency:z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),minimum:counter.max(100_000_000),
  period:z.enum(['month','hour','year','total']).optional(),includeUnknown:z.boolean().optional(),paidOnly:z.boolean().optional(),
  city:z.string().trim().max(64).optional(),maxExperience:z.number().int().min(0).max(50).optional(),
  beginner:z.boolean(),noDegree:z.boolean(),noEnrollment:z.boolean()
});
export type JobPreferences=z.infer<typeof jobSchema>;
export const defaultJobs:JobPreferences={roles:[],skills:[],employment:'Any',mode:'Any',country:'',currency:'USD',minimum:0,beginner:false,noDegree:false,noEnrollment:false};
export function jobRequirements(j:JobPreferences){
  return [j.employment==='Any'?null:j.employment,j.roles.join(' / '),j.mode==='Any'?null:j.mode,j.country&&('Eligible in '+j.country),
    j.minimum?j.currency+' '+j.minimum+'/'+(j.period??'month')+' fixed':j.paidOnly?'Paid only':null,j.city,j.includeUnknown===false?'Published pay required':null,j.maxExperience!==undefined?'Up to '+j.maxExperience+' years required':null,j.beginner?'No experience required':null,
    j.noDegree?'No degree required':null,j.noEnrollment?'No enrolment required':null].filter(Boolean).join(' · ');
}
export const watchlist = z.strictObject({
  name: z.string().trim().min(1).max(80), enabled: z.boolean().default(true),
  mode: z.enum(['ANY', 'ALL']).default('ANY'),
  terms: z.array(term).min(1).max(32),
  allowedAuthors: z.array(handle).max(100).default([]),
  favoriteAuthors: z.array(handle).max(100).default([]),
  language: z.string().regex(/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i).toLowerCase().nullable().default(null),
  minEngagement: counter.default(0), standard: threshold.default(70), immediate: threshold.default(85),
  cooldownSeconds: z.number().int().min(0).max(86400).default(300),
  freshness:freshnessSchema.optional(),
  quality:qualitySchema.optional(),
  intent:z.enum(searchIntents).optional(),
  customIntentTerms:z.array(z.string().trim().min(1).max(100)).max(10).optional(),
  dailyAlertCap:z.number().int().min(0).max(1000).optional(),
  authorCooldownSeconds:z.number().int().min(0).max(86_400).optional(),
  accountSlot:accountSlot.optional(),
  jobs:jobSchema.optional(),
  remoteInternship:z.boolean().optional(),
}).superRefine((v, ctx) => {
  if(v.jobs&&v.intent&&v.intent!=='Opportunities and hiring')ctx.addIssue({code:'custom',path:['intent'],message:'Use hiring intent with vacancy checks.'});
  if(v.terms.some(t=>t.direction==='include'&&v.terms.some(x=>x.direction==='exclude'&&termKey(x)===termKey(t)&&x.kind===t.kind)))ctx.addIssue({code:'custom',path:['terms'],message:'A term cannot be both included and excluded.'});
  if (!v.terms.some(t => t.direction === 'include')) ctx.addIssue({ code:'custom', path:['terms'], message:'Add at least one included term.' });
  if (v.standard > v.immediate) ctx.addIssue({ code:'custom', path:['immediate'], message:'Immediate must be at least the standard threshold.' });
  if (v.intent==='Custom'&&!v.customIntentTerms?.length) ctx.addIssue({code:'custom',path:['customIntentTerms'],message:'Add at least one custom intent cue.'});
}).transform(v => ({
  ...v, terms: [...new Map(v.terms.map(t => [`${t.direction}/${t.kind}/${termKey(t)}`, t])).values()],
  allowedAuthors: [...new Set(v.allowedAuthors)], favoriteAuthors: [...new Set(v.favoriteAuthors)],
}));
export function termKey(t: {kind:string; text:string}) {
  const value = normalize(t.text);
  return t.kind === 'hashtag' ? '#' + value.replace(/^#/, '') : value;
}
export type Rule = z.output<typeof watchlist>;
export type Watchlist = Rule & {id:string; revision:number; createdAt:number; updatedAt:number; matches:number};
export type TermMatch={original:string;matched:string;related:boolean};
export type IntentMatch={intent:SearchIntent;status:'match'|'unclear'|'mismatch';reason:string;details:number};
export type QualityWarning={reason:string;detail:string};
export type WatchlistPreview={
  keywords:{matched:boolean;terms:TermMatch[]};intent:IntentMatch;contentQuality:number|null;
  result:Score|null;reason:string|null;filters:string[];notification:'immediate'|'standard'|'ineligible';unavailable:string[];
  warnings:QualityWarning[];metrics:Metrics;
};
export const defaultWeights = {term:35, popularity:20, velocity:15, following:10, likedAuthor:5, favorite:10, feedback:5};
export const DEFAULT_POLL_SECONDS=300;
export const X_MIN_POLL_SECONDS=120;
export type Signal = keyof typeof defaultWeights;
const wallTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const zone = z.string().max(80).refine(value => {
  try { new Intl.DateTimeFormat('en', {timeZone:value}); return true; } catch { return false; }
}, 'Use a valid IANA time zone.');
export const settingsSchema = z.strictObject({
  intervalSeconds: z.number().int().min(60).max(3600),
  dailyCap: z.number().int().min(0).max(1000),
  quiet: z.strictObject({enabled:z.boolean(), start:wallTime, end:wallTime, zone}).refine(v => !v.enabled || v.start !== v.end, 'Choose distinct quiet-hour endpoints.'),
  weights: z.strictObject({...Object.fromEntries(Object.keys(defaultWeights).map(key => [key, threshold])) as Record<Signal, typeof threshold>, term:threshold.min(1)}),
  importantTerms:z.array(z.string().trim().min(1).max(100)).max(32),
  retentionDays:z.number().int().min(1).max(90),
  reduceMotion:z.boolean(), nativeNotifications:z.boolean(),
  simulatedNotifications:z.boolean().default(false),
  officialEmbeds:z.boolean().default(false),
  freshness:freshnessSchema.default(defaultFreshness),
  quality:qualitySchema.default(defaultQuality),
  alerts:z.enum(['all','important','summary','off']).optional(),
  contextualRanking:z.boolean().optional(),
  followingSync:z.boolean().nullish(),engagementRefresh:z.boolean().nullish(),
  digest:z.boolean().default(false),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaults: Settings = {
  intervalSeconds:DEFAULT_POLL_SECONDS, dailyCap:20, quiet:{enabled:false,start:'22:00',end:'08:00',zone:Intl.DateTimeFormat().resolvedOptions().timeZone},
  weights:defaultWeights, importantTerms:[], retentionDays:30, reduceMotion:false, nativeNotifications:true,
  simulatedNotifications:false,officialEmbeds:false,
  freshness:defaultFreshness,quality:defaultQuality,digest:false,
};
export const feedbackSchema = z.strictObject({rating:z.enum(['useful','irrelevant','spam','duplicate','misleading']).nullable(),favorite:z.boolean()});
export const preferencesSchema = z.strictObject({muted:z.boolean(),favorite:z.boolean(),trusted:z.boolean().optional()});
export type Feedback = z.infer<typeof feedbackSchema>;
export type Preferences = z.infer<typeof preferencesSchema>;
export const metricsSchema = z.strictObject({likes:counter.nullable(),reposts:counter.nullable(),replies:counter.nullable(),views:counter.nullable(),quotes:counter.nullable().optional()});
export type Metrics = z.infer<typeof metricsSchema>;
export const unknownMetrics: Metrics = {likes:null,reposts:null,replies:null,views:null};
export const postMediaSchema=z.strictObject({
  kind:z.enum(['photo','video','gif']),url:z.string().max(512).regex(/^https:\/\/pbs\.twimg\.com\//).nullable(),
  width:counter.nullable(),height:counter.nullable(),alt:z.string().max(1000).nullable(),durationMs:counter.nullable(),
});
export const kindSchema = z.enum(['original','reply','repost','quote','unknown']);
export const namespaceSchema = z.enum(['mock','x','ashby']);
export type Source = z.infer<typeof namespaceSchema>;
export const collectorSchema = z.enum(['mock','session','ashby']);
export type CollectorId = z.infer<typeof collectorSchema>;
export const historyCollectorSchema = z.enum(['mock','session','ashby','manual','hosted','x']);
export type HistoryCollectorId = z.infer<typeof historyCollectorSchema>;
export const collectorLabel:Record<HistoryCollectorId,string> = {
  mock:'Simulated',ashby:'Employer boards',session:'Local X Account',manual:'Manual X imports',hosted:'Earlier remote collection',x:'Earlier X collection',
};
export type Candidate = {
  namespace: Source; id:string; canonicalId:string; text:string; authorId:string|null; handle:string|null;
  displayName:string|null; language:string|null; createdAt:number|null; kind:z.infer<typeof kindSchema>;
  metrics:Metrics; observedAt:number; observation:string;
  media?:z.infer<typeof postMediaSchema>[]|null;
  collector?:CollectorId|'manual';
  collectionAccount?:string;
  authorCreatedAt?:number|null;
  authorPostCount?:number|null;
};
export type Classification = 'silent'|'standard'|'immediate'|'delayed';
export type EligibilityCheck='confirmed'|'incompatible'|'unknown';
export type InternshipEligibility={
  lowConfidence?:string;
  state:'VERIFIED'|'NEEDS VERIFICATION'|'REJECTED';
  kind:string; reasons:string[]; skills:string[]; pay:string; hours?:string; validUntil?:number;
  checks:Record<'remote'|'country'|'education'|'stipend'|'experience'|'open'|'fit',EligibilityCheck>;
  reviewed?:boolean;monthly?:number;minimum?:number;currency?:string;frequency?:string;variable?:string;
  role?:string;employer?:string;employment?:string;location?:string;region?:string;mode?:string;
  experience?:string;education?:string;required?:string;preferred?:string;deadline?:string;url?:string;
  checkedAt?:number;source?:string;multiple?:boolean;
};
export type Score = {
  eligibility?:InternshipEligibility;
  score:number; modelVersion:1|2|3; availableWeight:number; matched:string[];
  signals:{key:Signal;value:number;weight:number;detail?:string}[];
  unavailable:Signal[]; penalties:{reason:string;points:number}[];
  classification:Classification; previousScore?:number;
  quality?:{score:number;signals:{name:string;value:number;detail:string}[];warnings?:QualityWarning[];group?:string;filtered?:string;restored?:boolean};
};
export type Match = Score & {listId:string;listName:string;revision:number;suppression:string|null};
export type Post = Omit<Candidate,'observation'|'text'|'collector'|'media'> & {
  text:string|null; originalUrl:string|null; firstSeenAt:number; simulated:boolean; matches:Match[];
  feedback:Feedback; preferences:Preferences; snapshots?:{collectedAt:number;metrics:Metrics}[];
  preview?:'job-listing'|'simulation'|'user-shared'|'manual-import'|'local-collection'|'metadata'|'unresolved'|'stale';
  collector?:HistoryCollectorId;
  provenance?:HistoryCollectorId[];
  media?:z.infer<typeof postMediaSchema>[];
  filteredReason?:string;otherSources?:{id:string;url:string}[];
};
export type Alert = {
  id:string; namespace:Source; postId:string|null; listName:string|null; decisionAt:number;
  kind:Exclude<Classification,'silent'>|'digest'; score:number; readAt:number|null; dispatchState:string;
  reason:string; originalUrl:string|null;
  entries?:{namespace:Source;id:string;title:string}[];
};
export type MonitorStatus = {
  paused:boolean; source:CollectorId; status:string; lastSuccess:number|null; nextDue:number|null;
  error:string|null; gap:string|null; intervalSeconds:number;
  coverage?:CollectionCoverage;
};
export type SearchReport={
  at:number;outcome:'Failed'|'Partial'|'Repeated'|'Empty'|'Exhausted';total:number;covered:number;
  attempts:number;pages:number;requests:number;raw:number;invalid:number;repeated:number;known:number;newPosts:number;
  updated:number;unmatched:number;spam:number;grouped:number;ineligible:number;lowConfidence?:number;review:number;recommended:number;
  matches:number;relevantNew:number;newRecommendations:number;operations?:Record<string,number>;list?:string;
};
export type CollectionCoverage = {
  boards?:{checked:number;listed:number;matched:number;added:number;changed:number;withdrawn:number};
  report?:SearchReport;efficiency?:{cycles:number;requests:number;unique:number;recommended:number};
  lastAttempt:number|null; pages:number; posts:number; oldest:number|null; newest:number|null;
};
export type Overview = {recommended:number;today:number;verified:number;review:number;saved:number;priority:number;lists:number;unread:number;status:MonitorStatus};
export const browserAccountSchema = z.discriminatedUnion('status',[
  z.strictObject({status:z.literal('Connected'),persistent:z.boolean(),handle:z.string().regex(/^[a-z0-9_]{1,15}$/i)}),
  z.strictObject({
    status:z.enum(['Check required','Profile confirmation required','Authentication required','Verification required','Session expired',
      'Restricted','Rate limited','Temporarily unavailable','Disconnected']),
    persistent:z.boolean(),
  }),
]);
export type BrowserAccount = z.infer<typeof browserAccountSchema>;
export const browserActionSchema = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('open'),remember:z.boolean()}),
  z.strictObject({action:z.enum(['check','confirm','disconnect'])}),
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;
export const employerBoard=z.strictObject({
  provider:z.enum(['Ashby','Greenhouse','Lever']),slug:z.string().regex(/^[a-zA-Z0-9-]{1,40}$/),enabled:z.boolean()
});
export type EmployerBoard=z.infer<typeof employerBoard>;
export type SourceInfo = {
  directory?:(EmployerBoard&{error?:string;last?:number;listed?:number})[];
  id:CollectorId; active:boolean; configured:boolean; status:string; capabilities:string[];
  error:string|null; lastSuccess:number|null; gap?:string|null;
  nextDue:number|null; postCount:number;
  browser?:BrowserAccount&{available:boolean};
  account?:string|null;
  coverage?:CollectionCoverage;
  manualPosts?:number;
  pythonWorker?:string;
  collectionPermission?:boolean;
  requestUsage?:RequestUsage;
  accounts?:LocalAccount[];
};
export type RequestUsage = {
  hour:{used:number;limit:number};day:{used:number;limit:number};heldUntil:number|null;operations?:Record<string,number>;
};
export type LocalAccount = {id:string;enabled:boolean;browser:BrowserAccount;collection:string;available:boolean;issue?:string;retryAt?:number;authorized?:boolean;lastSuccess?:number};
