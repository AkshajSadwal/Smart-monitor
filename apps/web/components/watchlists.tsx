'use client';

import {Copy,Pause,Play,Plus,Target,Trash2,X} from 'lucide-react';
import {useState,type FormEvent} from 'react';
import {defaultJobs,qualityProfiles,jobRequirements,type JobPreferences,defaultIntent,searchIntents,unknownMetrics,type LocalAccount,type Metrics,type Rule,type Settings,type Watchlist,type WatchlistPreview} from '../../../packages/contracts/index';
import {internshipRoles,starterRule,templates} from '../../../packages/contracts/templates';
import {suggestedRelatedTerms} from '../../../packages/contracts/related-terms';
import {request} from './client';
import {Modal,type Run} from './workspace';
import {FreshnessFields,QualityFields} from './quality-controls';

const sampleCounters=['likes','views','replies','reposts'] as const;
const fresh=():Rule=>({name:'',mode:'ANY',enabled:true,terms:[{kind:'word',direction:'include',text:'',important:false}],allowedAuthors:[],favoriteAuthors:[],language:null,minEngagement:0,standard:70,immediate:85,cooldownSeconds:300});
const example=():Rule=>({...fresh(),name:'SQLite releases',mode:'ALL',language:'en',terms:[{kind:'word',direction:'include',text:'SQLite',important:true},{kind:'phrase',direction:'include',text:'release candidate',important:false},{kind:'word',direction:'exclude',text:'hiring',important:false}]});
function draftFrom(list:Watchlist):Rule {
  const {name,mode,enabled,terms,allowedAuthors,favoriteAuthors,language,minEngagement,standard,immediate,cooldownSeconds,freshness,quality,intent,customIntentTerms,dailyAlertCap,authorCooldownSeconds,accountSlot,remoteInternship,jobs}=list;
  return {name,mode,enabled,terms,allowedAuthors,favoriteAuthors,language,minEngagement,standard,immediate,cooldownSeconds,freshness,quality,intent,customIntentTerms,dailyAlertCap,authorCooldownSeconds,accountSlot,remoteInternship,jobs};
}
const accountLabel=(account:LocalAccount,index:number)=>account.browser.status==='Connected'?'@'+account.browser.handle:`X account ${index+1}`;
function watchlistAccount(accounts:LocalAccount[],list:Watchlist){
  const index=accounts.findIndex(account=>account.id===(list.accountSlot??'default'));
  return index<0?'Choose an X account in Edit watchlist':accountLabel(accounts[index],index);
}
export function Watchlists({lists,accounts,settings,run,busy}:{lists:Watchlist[];accounts:LocalAccount[];settings:Settings;run:Run;busy:boolean}) {
  const [library,setLibrary]=useState(false);
  const [guide,setGuide]=useState(false);
  const [editor,setEditor]=useState<{draft:Rule;guided?:boolean;list?:Watchlist}|null>(null),[remove,setRemove]=useState<Watchlist|null>(null);
  return <>
    <div className="actions section-actions">
      <button className="button primary" onClick={()=>setLibrary(true)}><Plus size={17}/> Browse templates</button>
      <button className="button" onClick={()=>setGuide(true)}><Plus size={17}/> Guided setup</button>
      <button className="button" onClick={()=>setEditor({draft:fresh()})}>New watchlist</button>
      <button className="button" onClick={()=>setEditor({draft:example()})}>Use SQLite example</button>
    </div>
    {library&&<TemplateLibrary close={()=>setLibrary(false)} choose={draft=>{setEditor({draft,guided:true});setLibrary(false);}}/>}
    {guide&&<Guide settings={settings} close={()=>setGuide(false)} next={draft=>{setGuide(false);setEditor({draft,guided:true});}}/>}
    {!lists.length?<section className="panel empty"><Target size={30}/><h2>Watch your first topic</h2><p>Start with the SQLite example to try monitoring with simulated posts.</p></section>:
      <div className="list-grid">{lists.map(list=><section className="panel watch-card" key={list.id}>
        <div className="panel-heading"><div><h2>{list.name}</h2><p>{list.matches} keyword matches · {list.mode==='ANY'?'Any included term':'All included terms'}</p></div><span className="chip">{list.enabled?'Enabled':'Paused'}</span></div>
        {list.jobs&&<p>{jobRequirements(list.jobs)}</p>}
        <details className="explain"><summary>{list.terms.length} search terms</summary><div className="actions">{list.terms.map(t=><span key={t.direction+t.kind+t.text} className="chip">{t.direction==='exclude'?'Exclude ':''}{t.text}</span>)}</div>
        </details>
        {!list.matches&&list.enabled&&<p className="subtle">No matches yet. Try fewer required terms or check your date limit.</p>}
        {accounts.length>0&&<p className="subtle">{watchlistAccount(accounts,list)}</p>}
        <div className="actions">
          <button className="button" onClick={()=>setEditor({draft:draftFrom(list),list})}>Edit</button>
          <button className="button" disabled={busy} onClick={()=>void run(()=>request('/watchlists/'+list.id,'PATCH',{enabled:!list.enabled},list.revision))}>{list.enabled?<Pause size={15}/>:<Play size={15}/>} {list.enabled?'Pause':'Resume'}</button>
          <button className="button" onClick={()=>setEditor({draft:{...draftFrom(list),name:(list.name+' copy').slice(0,80)}})}><Copy size={15}/> Duplicate</button>
          <button className="icon-button" aria-label={'Delete '+list.name} onClick={()=>setRemove(list)}><Trash2 size={17}/></button>
        </div>
      </section>)}</div>}
    {editor&&<Editor guided={editor.guided} initial={editor.draft} existing={editor.list} accounts={accounts} settings={settings} close={()=>setEditor(null)} done={()=>setEditor(null)} run={run} busy={busy}/>}
    {remove&&<Modal title="Delete watchlist" close={()=>setRemove(null)}><p>Delete “{remove.name}” and its rules? Other watchlists and alert history are retained.</p>
      <div className="actions"><button className="button" onClick={()=>setRemove(null)}>Cancel</button><button className="button danger" disabled={busy} onClick={async()=>{if(await run(()=>request('/watchlists/'+remove.id,'DELETE',undefined,remove.revision),'Watchlist deleted.'))setRemove(null);}}>Delete watchlist</button></div>
    </Modal>}
  </>;
}

const split=(value:string)=>[...new Set(value.split(',').map(v=>v.trim()).filter(Boolean))];
function TemplateLibrary({close,choose}:{close:()=>void;choose:(rule:Rule)=>void}){
  const [selected,setSelected]=useState(templates[0]);
  const [roles,setRoles]=useState<string[]>([]);
  const [custom,setCustom]=useState('');
  const internships=selected.name==='Internships';
  const choices=[...(internships?roles:[]),...split(custom)];
  const valid=(selected.terms.length>0||choices.length>0)&&choices.length<=32&&choices.every(v=>v.length<=64);
  return <Modal title="Watchlist templates" close={close}>
    <div className="form-stack">
      <label>Template<select value={selected.name} onChange={e=>{
        setSelected(templates.find(t=>t.name===e.target.value)!);
        setCustom('');
      }}>{templates.map(t=><option key={t.name}>{t.name}</option>)}</select></label>
      <p className="subtle">{selected.profile} · Last {selected.hours} hours · {defaultIntent(selected.profile)}</p>
      {!!selected.terms.length&&<p>Search for {selected.terms.join(' · ')}. Exclude {selected.exclude.join(', ')}.</p>}
      {internships&&<fieldset><legend>Preferred roles · leave empty for any internship</legend>
        <div className="form-grid">{internshipRoles.map(role=><label key={role} className="check">
          <input type="checkbox" checked={roles.includes(role)} onChange={e=>setRoles(e.target.checked?[...roles,role]:roles.filter(r=>r!==role))}/>{role}
        </label>)}</div>
      </fieldset>}
      {(internships||!selected.terms.length)&&<label>{internships?'Other roles':'Topics'} (comma-separated)
        <input value={custom} onChange={e=>setCustom(e.target.value)}/></label>}
      {!valid&&<p className="warning">Choose 1–32 terms of up to 64 characters.</p>}
      <p className="subtle">Edit requirements, test a sample and choose when to enable your watchlist.</p>
      <button type="button" className="button primary" disabled={!valid} onClick={()=>choose(starterRule(selected,choices))}>Customize template</button>
    </div>
  </Modal>;
}
function Guide({settings,next,close}:{settings:Settings;next:(rule:Rule)=>void;close:()=>void}){
  const [topic,setTopic]=useState(settings.quality.profile),[input,setInput]=useState('');
  const jobs=topic==='Jobs and internships',terms=split(input);
  const valid=terms.length>0&&terms.length<=32&&terms.every(t=>t.length<=64);
  return <Modal title="What would you like to find?" close={close}>
    <form className="form-stack" onSubmit={e=>{
      e.preventDefault();
      if(!valid)return;
      next({...fresh(),name:terms.slice(0,3).join(' · ').slice(0,80),quality:{...settings.quality,profile:topic},
        freshness:settings.freshness,intent:defaultIntent(topic),jobs:jobs?{...defaultJobs,roles:terms}:undefined,
        terms:terms.map(text=>({text,direction:'include',kind:suggestedRelatedTerms(text).length?'related':'phrase',important:false}))});
    }}>
      <label>Topic<select value={topic} onChange={e=>setTopic(e.target.value as typeof topic)}>{qualityProfiles.map(p=><option key={p}>{p}</option>)}</select></label>
      <label>{jobs?'Desired roles':'Topics to include'}<input required value={input} placeholder={jobs?'Backend, frontend, software engineer':'SQLite, PostgreSQL'} onChange={e=>setInput(e.target.value)}/></label>
      <p className="subtle">Separate alternatives with commas. {jobs?'Use broad role names. Work mode and salary can be checked later.':'A post can match any one of these terms.'}</p>
      {!!input&&!valid&&<p className="warning">Enter up to 32 terms of 64 characters each.</p>}
      <button disabled={!valid} className="button primary">Review watchlist</button>
    </form>
  </Modal>;
}
function Requirements({value:j,change}:{value:JobPreferences;change:(next:JobPreferences)=>void}){
  return <fieldset className="form-stack"><legend>Vacancy requirements</legend>
    <p className="subtle">Unclear details go to Needs verification. Alerts require your official listing check.</p>
    <div className="form-grid">
      <label>Employment<select value={j.employment} onChange={e=>change({...j,employment:e.target.value as JobPreferences['employment']})}>{['Any','Internship','Job'].map(mode=><option key={mode}>{mode}</option>)}</select></label>
      <label>Work mode<select value={j.mode} onChange={e=>change({...j,mode:e.target.value as JobPreferences['mode'],city:e.target.value==='Remote'?undefined:j.city})}>{['Any','Remote','Hybrid','On-site'].map(mode=><option key={mode}>{mode}</option>)}</select></label>
      <label>Roles for ranking<input defaultValue={j.roles.join(', ')} placeholder="Comma-separated" onChange={e=>change({...j,roles:split(e.target.value)})}/></label>
      <label>Preferred skills<input defaultValue={j.skills.join(', ')} placeholder="Comma-separated" onChange={e=>change({...j,skills:split(e.target.value)})}/></label>
      {j.mode!=='Remote'&&<label>Preferred city<input maxLength={64} value={j.city??''} onChange={e=>change({...j,city:e.target.value})}/></label>}
      <label>Country of residence<input maxLength={64} placeholder="No restriction" value={j.country} onChange={e=>change({...j,country:e.target.value})}/></label>
      <label>Currency<input required maxLength={3} pattern="[A-Za-z]{3}" value={j.currency} onChange={e=>change({...j,currency:e.target.value.toUpperCase()})}/></label>
      <label>Pay period<select value={j.period??'month'} onChange={e=>change({...j,period:e.target.value as JobPreferences['period'],minimum:0})}>
        <option value="month">Monthly</option><option value="hour">Hourly</option><option value="year">Yearly</option><option value="total">Total internship</option>
      </select></label>
      <label>Minimum fixed pay (optional)<input type="number" min={0} max={100000000} placeholder="No minimum" value={j.minimum||''} onChange={e=>change({...j,minimum:+e.target.value})}/></label>
    </div>
    <label className="check"><input type="checkbox" checked={j.includeUnknown!==false} onChange={e=>change({...j,includeUnknown:e.target.checked})}/> Include undisclosed pay for review</label>
    <label className="check"><input type="checkbox" checked={!!j.paidOnly||j.minimum>0} disabled={j.minimum>0} onChange={e=>change({...j,paidOnly:e.target.checked})}/> Require a confirmed positive base before approval</label>
    <p className="subtle">Leave country blank for worldwide results. The country check concerns applicant residency. Unpaid and commission-only roles are screened out.</p>
    {!j.beginner&&<label>Maximum required experience (years)<input type="number" min={0} max={50} placeholder="Any" value={j.maxExperience??''} onChange={e=>change({...j,maxExperience:e.target.value===''?undefined:+e.target.value})}/></label>}
    {(['beginner','noDegree','noEnrollment'] as const).map((key,i)=><label key={key} className="check"><input type="checkbox" checked={j[key]} onChange={e=>change({...j,[key]:e.target.checked,...(key==='beginner'?{maxExperience:undefined}:{})})}/>{['No prior professional experience required','No mandatory degree','No mandatory college enrolment'][i]}</label>)}
  </fieldset>;
}
function Editor({guided,initial,existing,accounts,settings,close,done,run,busy}:{guided?:boolean;initial:Rule;existing?:Watchlist;accounts:LocalAccount[];settings:Settings;close:()=>void;done:()=>void;run:Run;busy:boolean}) {
  const [draft,setDraft]=useState(initial),[sample,setSample]=useState(initial.name==='SQLite releases'?'SQLite release candidate is ready.':''),[sampleAuthor,setSampleAuthor]=useState('releasewatch');
  const [evaluated,setEvaluated]=useState<{key:string;result:WatchlistPreview}|null>(null),[error,setError]=useState('');
  const [previewing,setPreviewing]=useState(false),[age,setAge]=useState(''),[sampleLanguage,setSampleLanguage]=useState('en');
  const [metrics,setMetrics]=useState<Metrics>(unknownMetrics);
  const [allowed,setAllowed]=useState(initial.allowedAuthors.join(', ')),[favorites,setFavorites]=useState(initial.favoriteAuthors.join(', '));
  const [aliases,setAliases]=useState(initial.terms.map(term=>term.relatedTerms?.join(', ')??''));
  const [cues,setCues]=useState(initial.customIntentTerms?.join(', ')??'');
  const clean=split;
  const payload={...draft,allowedAuthors:clean(allowed),favoriteAuthors:clean(favorites),
    customIntentTerms:draft.intent==='Custom'?clean(cues):undefined,
    terms:draft.terms.map((term,index)=>({...term,relatedTerms:term.kind==='related'&&clean(aliases[index]).length?clean(aliases[index]):undefined})),
  };
  const samplePayload={rule:{...payload,enabled:true},sample:{text:sample,handle:sampleAuthor||null,language:sampleLanguage||null,
    ageMinutes:age===''?undefined:Number(age),metrics}};
  const previewKey=JSON.stringify(samplePayload);
  const result=evaluated?.key===previewKey?evaluated.result:null;
  const set=<K extends keyof Rule>(key:K,value:Rule[K])=>setDraft({...draft,[key]:value});
  const closeEditor=()=>{if(JSON.stringify(initial)===JSON.stringify(payload)||window.confirm('Discard your unsaved watchlist changes?'))close();};
  const changeTerm=(index:number,patch:Partial<Rule['terms'][number]>)=>set('terms',draft.terms.map((t,i)=>i===index?{...t,...patch}:t));
  const save=async(event:FormEvent)=>{
    event.preventDefault();setError('');
    const okay=await run(async()=>{
      try {await request(existing?'/watchlists/'+existing.id:'/watchlists',existing?'PATCH':'POST',existing?{...payload,
        jobs:payload.jobs??null,remoteInternship:payload.remoteInternship??null,freshness:payload.freshness??null,quality:payload.quality??null,dailyAlertCap:payload.dailyAlertCap??null,
        intent:payload.intent??null,customIntentTerms:payload.customIntentTerms??null,
        authorCooldownSeconds:payload.authorCooldownSeconds??null,accountSlot:payload.accountSlot??null}:payload,existing?.revision);}
      catch(e){setError((e as Error).message);throw e;}
    },existing?'Watchlist saved.':'Watchlist created.');
    if(okay)done();
  };
  const preview=async()=>{
    setError('');setEvaluated(null);setPreviewing(true);
    try {
      setEvaluated({key:previewKey,result:await request('/watchlists/preview','POST',samplePayload)});
    } catch(e){setError((e as Error).message);}
    finally{setPreviewing(false);}
  };
  return <Modal title={existing?'Edit watchlist':'New watchlist'} close={closeEditor}>
    <form className="form-stack" onSubmit={save}>
      <div className="form-grid"><label>Name<input required maxLength={80} value={draft.name} onChange={e=>set('name',e.target.value)}/></label>
        <label>Match mode<select value={draft.mode} onChange={e=>set('mode',e.target.value as Rule['mode'])}><option value="ANY">Any included term</option><option value="ALL">All included terms</option></select></label>
        {!!accounts.length&&<label>X account<select required value={accounts.some(account=>account.id===(draft.accountSlot??'default'))?draft.accountSlot??'default':''}
          onChange={e=>set('accountSlot',e.target.value||undefined)}>
          <option value="">Choose an account</option>
          {accounts.map((account,index)=><option key={account.id} value={account.id}>{accountLabel(account,index)}{account.enabled?'':' (disabled)'}</option>)}
        </select></label>}
      </div>
      <label className="check"><input type="checkbox" checked={!!draft.jobs} onChange={e=>setDraft({...draft,remoteInternship:undefined,
        intent:e.target.checked?'Opportunities and hiring':undefined,jobs:e.target.checked?defaultJobs:undefined,
        quality:e.target.checked?{...(draft.quality??settings.quality),profile:'Jobs and internships'}:draft.quality})}/> Check vacancy requirements before alerts</label>
      {draft.jobs&&<Requirements value={draft.jobs} change={j=>set('jobs',j)}/>}
      {draft.remoteInternship&&<p className="warning">Choose vacancy requirements to resume reviews on this older watchlist.</p>}
      {guided&&<p className="subtle">Search includes {draft.terms.filter(t=>t.direction==='include').map(t=>t.text).join(' · ')}</p>}
      {(guided||draft.jobs)&&<FreshnessFields value={draft.freshness??settings.freshness} change={v=>set('freshness',v)}/>}
      <details className="explain" open={!guided&&!existing}><summary>Advanced · search terms and alert rules</summary>
      <fieldset><legend>Keyword rules</legend>
        {draft.terms.map((term,index)=><div className="term-row" key={index}>
          <label>Action<select value={term.direction} onChange={e=>changeTerm(index,{direction:e.target.value as typeof term.direction})}><option value="include">Include</option><option value="exclude">Exclude</option></select></label>
          <label>Type<select value={term.kind} onChange={e=>changeTerm(index,{kind:e.target.value as typeof term.kind})}><option value="word">Word</option><option value="phrase">Phrase</option><option value="hashtag">Hashtag</option><option value="related">Related terms</option></select></label>
          <label>Term<input required maxLength={100} value={term.text} onChange={e=>changeTerm(index,{text:e.target.value})}/></label>
          <label className="check"><input type="checkbox" checked={term.important} disabled={term.direction==='exclude'} onChange={e=>changeTerm(index,{important:e.target.checked})}/> Important</label>
          <button type="button" className="icon-button" aria-label={'Remove term '+(index+1)} disabled={draft.terms.length===1} onClick={()=>{
            set('terms',draft.terms.filter((_,i)=>i!==index));setAliases(aliases.filter((_,i)=>i!==index));
          }}><X size={17}/></button>
          {term.kind==='related'&&<label className="related-terms">Related keywords (up to five, comma-separated)
            <input value={aliases[index]} maxLength={505} placeholder={suggestedRelatedTerms(term.text).join(', ')||'Enter related keywords'}
              onChange={e=>setAliases(aliases.map((value,i)=>i===index?e.target.value:value))}/>
            <small className="subtle">Your keywords replace the suggestions. The original term always matches.</small>
          </label>}
        </div>)}
        <button type="button" className="button" disabled={draft.terms.length>=32} onClick={()=>{
          set('terms',[...draft.terms,fresh().terms[0]]);setAliases([...aliases,'']);
        }}><Plus size={16}/> Add term</button>
      </fieldset>
      <label>Search intent<select disabled={!!draft.jobs} value={draft.intent??''} onChange={e=>set('intent',(e.target.value||undefined) as Rule['intent'])}>
        <option value="">Topic default · {defaultIntent((draft.quality??settings.quality).profile)}</option>
        {searchIntents.map(intent=><option key={intent}>{intent}</option>)}
      </select></label>
      {draft.intent==='Custom'&&<label>Custom intent cues (comma-separated)
        <input required value={cues} maxLength={1010} onChange={e=>setCues(e.target.value)}/>
        <small className="subtle">A post must contain at least one of these words or phrases.</small>
      </label>}
      <div className="form-grid"><label>Allowed authors<input placeholder="@account, @another" value={allowed} onChange={e=>setAllowed(e.target.value)}/></label>
        <label>Favorite authors<input placeholder="@account, @another" value={favorites} onChange={e=>setFavorites(e.target.value)}/></label>
        <label>Language code<input placeholder="Any language" value={draft.language??''} onChange={e=>set('language',e.target.value||null)}/></label>
        <label>Minimum engagement<input type="number" min={0} value={draft.minEngagement} onChange={e=>set('minEngagement',Number(e.target.value))}/></label>
        <label>Standard threshold<input type="number" min={0} max={100} value={draft.standard} onChange={e=>set('standard',Number(e.target.value))}/></label>
        <label>Immediate threshold<input type="number" min={0} max={100} value={draft.immediate} onChange={e=>set('immediate',Number(e.target.value))}/></label>
        <label>Cooldown (seconds)<input type="number" min={0} max={86400} value={draft.cooldownSeconds} onChange={e=>set('cooldownSeconds',Number(e.target.value))}/></label>
        </div>
      <details className="explain" open={!!draft.freshness||!!draft.quality||undefined}><summary>Freshness, quality, and alert limits</summary>
        <label className="check"><input type="checkbox" checked={!!draft.freshness} onChange={e=>set('freshness',e.target.checked?settings.freshness:undefined)}/> Override the global post age</label>
        {draft.freshness&&!guided&&!draft.jobs&&<FreshnessFields value={draft.freshness} change={value=>set('freshness',value)}/>}
        <label className="check"><input type="checkbox" checked={!!draft.quality} onChange={e=>set('quality',e.target.checked?settings.quality:undefined)}/> Override global quality settings</label>
        {draft.quality&&<QualityFields value={draft.quality} change={value=>set('quality',value)}/>}
        <div className="form-grid">
          <label>Daily alert limit<input type="number" min={0} max={1000} placeholder="Use global limit" value={draft.dailyAlertCap??''}
            onChange={e=>set('dailyAlertCap',e.target.value===''?undefined:Number(e.target.value))}/></label>
          <label>Author cooldown (seconds)<input type="number" min={0} max={86400} placeholder="No author cooldown" value={draft.authorCooldownSeconds??''}
            onChange={e=>set('authorCooldownSeconds',e.target.value===''?undefined:Number(e.target.value))}/></label>
        </div>
      </details>
      </details>
      {draft.jobs&&<p className="subtle" aria-live="polite">{jobRequirements(draft.jobs)||'Any eligible vacancy'}</p>}
      <label className="check"><input type="checkbox" checked={draft.enabled} onChange={e=>set('enabled',e.target.checked)}/> Watchlist enabled</label>
      {!draft.enabled&&<p className="subtle">Saved paused. The sample shows how this rule evaluates when enabled.</p>}
      <fieldset><legend>Preview a sample</legend><label>Sample text<textarea value={sample} onChange={e=>setSample(e.target.value)} maxLength={5000}/></label>
        <label>Sample author<input value={sampleAuthor} onChange={e=>setSampleAuthor(e.target.value)} maxLength={30}/></label>
        <details className="explain"><summary>Sample age, language, and engagement</summary>
          <div className="form-grid">
            <label>Sample age (minutes)<input type="number" min={0} value={age} onChange={e=>setAge(e.target.value)} placeholder="Unknown"/></label>
            <label>Sample language<input value={sampleLanguage} onChange={e=>setSampleLanguage(e.target.value)} maxLength={50}/></label>
            {sampleCounters.map(key=><label key={key}>{key[0].toUpperCase()+key.slice(1)}
              <input type="number" min={0} value={metrics[key]??''} placeholder="Unknown"
                onChange={e=>setMetrics({...metrics,[key]:e.target.value===''?null:Number(e.target.value)})}/>
            </label>)}
          </div>
        </details>
        <button type="button" className="button" disabled={previewing} onClick={preview}>{previewing?'Testing…':'Test watchlist'}</button>
        {result&&<div role="status">
          <dl className="fields">
            <div><dt>Keyword match</dt><dd>{result.keywords.matched?'Matched':'No match'}</dd></div>
            <div><dt>Matched terms</dt><dd>{result.keywords.terms.length?result.keywords.terms.map(term=>
              term.related?`${term.matched} (related to ${term.original})`:`${term.original} (original)`).join(', '):'None'}</dd></div>
            <div><dt>Intent match</dt><dd>{result.intent.status==='match'?'Matched':result.intent.status==='unclear'?'Unclear':'No match'} · {result.intent.reason}</dd></div>
            <div><dt>Content quality</dt><dd>{result.contentQuality===null?'Quality filter off':`${result.contentQuality} / 100`}</dd></div>
            {result.result?.eligibility&&<div><dt>Eligibility</dt><dd>{result.result.eligibility.state} · {result.result.eligibility.kind} · {result.result.eligibility.pay} · {result.result.eligibility.reasons.join(' · ')}</dd></div>}
            <div><dt>Final ranking</dt><dd>{result.result?`${result.result.score} / 100`:'No ranking'}</dd></div>
            <div><dt>Filtering reasons</dt><dd>{result.filters.join(' · ')||'None'}</dd></div>
            <div><dt>Engagement used</dt><dd>{sampleCounters.map(key=>`${key[0].toUpperCase()+key.slice(1)} ${result.metrics[key]?.toLocaleString()??'Unknown'}`).join(' · ')}</dd></div>
            <div><dt>Expected notification eligibility</dt><dd>{result.notification==='ineligible'?'Ineligible':result.notification==='immediate'?'Eligible for immediate alert':'Eligible for standard alert'}</dd></div>
          </dl>
          {result.warnings.map(warning=><p className="warning" key={warning.reason}><strong>{warning.reason}.</strong> {warning.detail}</p>)}
          <p className="subtle">Unavailable in this preview · {result.unavailable.join(' · ')}</p>
        </div>}
      </fieldset>
      {error&&<p className="banner error" role="alert">{error}</p>}
      <div className="actions"><button type="submit" disabled={busy} className="button primary">Save watchlist</button><button type="button" className="button" onClick={closeEditor}>Cancel</button></div>
    </form>
  </Modal>;
}
