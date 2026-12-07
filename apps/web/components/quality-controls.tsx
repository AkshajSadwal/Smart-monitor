'use client';

import {qualityProfiles,type Freshness,type QualityPolicy} from '../../../packages/contracts/index';

const presets=[
  [3600,'Last hour'],[21600,'Last 6 hours'],[43200,'Last 12 hours'],[86400,'Last 24 hours'],
  [259200,'Last 3 days'],[604800,'Last 7 days'],[1209600,'Last 14 days'],[2592000,'Last 30 days'],
] as const;
const deviceTime=(at:number)=>{
  const date=new Date(at);
  return new Date(at-date.getTimezoneOffset()*60_000).toISOString().slice(0,16);
};

export function FreshnessFields({value,change}:{value:Freshness;change:(value:Freshness)=>void}){
  const selected=value.mode==='duration'?presets.some(([seconds])=>seconds===value.seconds)?String(value.seconds):'custom':value.mode;
  return <div className="form-grid">
    <label>Post age<select value={selected} onChange={event=>{
      const mode=event.target.value;
      change(mode==='none'?{mode:'none'}:mode==='after'?{mode:'after',at:Math.floor(Date.now()/60_000)*60_000}:
        {mode:'duration',seconds:mode==='custom'?5400:Number(mode)});
    }}>
      {presets.map(([seconds,label])=><option key={seconds} value={seconds}>{label}</option>)}
      <option value="custom">Custom duration</option><option value="after">Published after a date</option><option value="none">No age restriction</option>
    </select></label>
    {selected==='custom'&&value.mode==='duration'&&<label>Duration (minutes)<input type="number" min={1} max={525600} required value={value.seconds/60} onChange={e=>change({mode:'duration',seconds:Number(e.target.value)*60})}/></label>}
    {value.mode==='after'&&<label>Published after ({Intl.DateTimeFormat().resolvedOptions().timeZone})
      <input type="datetime-local" required value={deviceTime(value.at)} onChange={e=>{
        const at=new Date(e.target.value).getTime();
        const valid=Number.isFinite(at)&&deviceTime(at)===e.target.value;
        e.target.setCustomValidity(valid?'':'Choose a valid time in your device time zone.');
        if(valid)change({mode:'after',at});
      }}/>
    </label>}
  </div>;
}

export function QualityFields({value,change}:{value:QualityPolicy;change:(value:QualityPolicy)=>void}){
  const set=<K extends keyof QualityPolicy>(key:K,setting:QualityPolicy[K])=>change({...value,[key]:setting});
  return <>
    <div className="form-grid">
      <label>Quality filter<select value={value.level} onChange={e=>{
        const level=e.target.value as QualityPolicy['level'];
        change({...value,level,minimum:level==='Relaxed'?30:level==='Balanced'?40:level==='Strict'?60:value.minimum});
      }}>
        {['Off','Relaxed','Balanced','Strict','Custom'].map(level=><option key={level}>{level}</option>)}
      </select></label>
      <label>Topic profile<select value={value.profile} onChange={e=>set('profile',e.target.value as QualityPolicy['profile'])}>
        {qualityProfiles.map(profile=><option key={profile}>{profile}</option>)}
      </select></label>
    </div>
    {value.profile==='Custom'&&<label>Useful details (comma-separated)<input defaultValue={value.usefulTerms?.join(', ')} maxLength={500}
      onChange={e=>set('usefulTerms',e.target.value.split(',').map(term=>term.trim().slice(0,100)).filter(Boolean).slice(0,15))}/></label>}
    {value.level!=='Off'&&<details className="explain"><summary>Advanced quality controls</summary>
      <div className="form-grid">
        <label>Minimum quality score<input required type="number" min={0} max={100} value={value.minimum} onChange={e=>set('minimum',Number(e.target.value))}/></label>
        <label>Duplicate similarity threshold (%)<input required type="number" min={45} max={100} value={Math.round(value.similarity*100)} onChange={e=>set('similarity',Number(e.target.value)/100)}/></label>
        <label className="check"><input type="checkbox" checked={value.repetitiveAuthors} onChange={e=>set('repetitiveAuthors',e.target.checked)}/> Filter repetitive authors</label>
        <label className="check"><input type="checkbox" checked={value.engagement} onChange={e=>set('engagement',e.target.checked)}/> Downweight unusual engagement</label>
        <label className="check"><input type="checkbox" checked={value.promotion} onChange={e=>set('promotion',e.target.checked)}/> Downrank promotional posts</label>
      </div>
    </details>}
  </>;
}
