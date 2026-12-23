'use client';

import {useState} from 'react';
import {Bookmark,ExternalLink} from 'lucide-react';
import {jobRequirements,type Post,type Watchlist,type InternshipEligibility} from '../../../packages/contracts/index';
import {request,timestamp,label} from './client';
import type {Run} from './workspace';

function age(date:number|null){
  if(!date)return 'Date unknown';
  const minutes=Math.max(0,Math.floor((Date.now()-date)/60000));
  return minutes<60?minutes+'m ago':Math.floor(minutes/60)+'h ago';
}
export function QuickActions({post,run,busy}:{post:Post;run:Run;busy:boolean}){
  const {favorite,rating}=post.feedback;
  const change=(patch:Partial<Post['feedback']>)=>void run(()=>request('/posts/'+post.namespace+'/'+post.id+'/feedback','PUT',{...post.feedback,...patch}));
  return <>
    <button className="button" disabled={busy} aria-pressed={favorite} onClick={()=>change({favorite:!favorite})}><Bookmark size={15}/>{favorite?'Saved':'Save'}</button>
    <button className="text-link" disabled={busy} onClick={()=>change({rating:rating==='irrelevant'?null:'irrelevant'})}>{rating==='irrelevant'?'Undo dismissal':'Dismiss'}</button>
  </>;
}

export function Opportunity({post,job,open,run,busy,restore}:{post:Post;job:InternshipEligibility;open:(post:Post)=>void;run:Run;busy:boolean;restore?:()=>void}){
  const verified=job.state==='VERIFIED'&&!post.filteredReason;
  return <article className="opportunity">
    <div className="post-meta"><span className={'signal-label '+(verified?'verified':post.filteredReason?'excluded':'review')}>
      {post.filteredReason?'Filtered':verified?'Verified by you':job.lowConfidence?'Low confidence':'Needs verification'}</span>
      <span>{post.namespace==='ashby'?'Posted ':''}{age(post.createdAt)}</span>{post.namespace==='ashby'&&<span>{post.id.startsWith('gh_')?'Greenhouse':post.id.startsWith('lv_')?'Lever':'Ashby'} · {post.displayName} · First seen {age(post.firstSeenAt)}</span>}{post.simulated&&<span>Simulated</span>}{post.preview==='manual-import'&&<span>Manual import</span>}</div>
    <h3>{job.multiple&&!verified?'Multiple openings':job.role||job.employment||'Vacancy'}{job.employer&&<span> · {job.employer}</span>}</h3>
    <div className="facts"><strong>{job.pay}</strong><span>{[job.mode,job.region||job.location].filter(Boolean).join(' · ')||'Location unknown'}</span>{job.deadline&&<span>Apply by {job.deadline}</span>}</div>
    {post.filteredReason?<p className="warning">{post.filteredReason}</p>:<p className="subtle">{job.lowConfidence??(job.skills.length?'Skills in common · '+job.skills.slice(0,5).join(', '):post.matches[0]?.matched.join(' · '))}{job.hours&&' · Check hours '+job.hours}</p>}
    <div className="actions"><button className="button primary" onClick={()=>open(post)}>{verified||post.filteredReason?'View opportunity':'View & verify'}</button>
      {post.originalUrl&&<a className="button" href={post.originalUrl} target="_blank" rel="noreferrer">{post.namespace==='ashby'?'Open application':'Open on X'} <ExternalLink size={14}/></a>}
      <QuickActions post={post} run={run} busy={busy}/>
      {restore&&job.state!=='REJECTED'&&<button className="button" onClick={restore}>Restore to feed</button>}
    </div>
  </article>;
}

export function ListingReview({post,lists,path,run,load}:{post:Post;lists:Watchlist[];path:string;run:Run;load:()=>Promise<void>}){
  const [decision,setDecision]=useState('verified'),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [sample,setSample]=useState(''),[parsed,setParsed]=useState<InternshipEligibility>();
  const matches=post.matches.filter(m=>m.eligibility);
  const [selected,setSelected]=useState('');
  const match=matches.find(m=>m.listId===selected)??matches.find(m=>!m.quality?.filtered)??matches[0];
  const job=match?.eligibility;
  const list=lists.find(l=>l.id===match?.listId),prefs=list?.jobs;
  if(!job)return null;
  async function work(task:()=>Promise<void>){
    setBusy(true);setError('');
    try{await task();}catch(e){setError((e as Error).message);}finally{setBusy(false);}
  }
  const save=(payload:object)=>void work(async()=>{
    const ok=await run(async()=>{await request(path+'/listing-review','PUT',payload);await load();});
    if(!ok)throw Error('Check the official URL, compensation and eligibility. Reload if the post changed.');
    setSample('');setParsed(undefined);
  });
  const facts={role:job.role,employer:job.employer,employment:job.employment,location:job.location,region:job.region,mode:job.mode,
    experience:job.experience,education:job.education,required:job.required,preferred:job.preferred,base:job.pay,variable:job.variable,deadline:job.deadline};
  return <section className="stack review-panel">
    {matches.length>1&&<label>Review for<select value={match.listId} onChange={e=>{setSelected(e.target.value);setParsed(undefined);setSample('');}}>
      {matches.map(m=><option key={m.listId} value={m.listId}>{m.listName}</option>)}</select></label>}
    <h3>{job.state==='VERIFIED'?'Verified by you':job.state==='REJECTED'?'Rejected':'Needs verification'} · {job.pay}</h3>
    {job.reasons.length>0&&<p>{job.reasons.join(' · ')}</p>}
    {job.hours&&<p className="warning">Check working hours · {job.hours}</p>}
    {job.checkedAt&&<p className="subtle">Reviewed {timestamp(job.checkedAt)} · {job.source}</p>}
    {job.reviewed&&<button disabled={busy} className="button" onClick={()=>save({clear:true})}>Clear listing review</button>}
    <details className="explain"><summary>Extracted details and checks</summary>
      <p>Inferred from the post, with your corrections where provided. Only an official review confirms eligibility.</p>
      <dl className="fields">{Object.entries(facts).map(([k,v])=><div key={k}><dt>{label(k)}</dt><dd>{v||'Unknown'}</dd></div>)}</dl>
      <dl className="fields">{Object.entries(job.checks).map(([k,v])=><div key={k}><dt>{k==='remote'?'Work mode':label(k)}</dt><dd>{v==='confirmed'&&job.state!=='VERIFIED'?'Indicated':v}</dd></div>)}</dl>
      {job.url&&<p className="subtle">Unverified link from post · {job.url}</p>}
    </details>
    {error&&<p role="alert" className="warning">{error}</p>}
    {prefs&&post.namespace!=='mock'&&post.text&&!match.quality?.filtered&&job.state!=='REJECTED'&&
      <details className="explain" key={match.listId+job.state} open={job.state!=='VERIFIED'}><summary>Record an official listing check</summary>
      <form className="form-stack" onSubmit={event=>{
        event.preventDefault();
        const data=new FormData(event.currentTarget);
        save({listId:list.id,revision:match.revision,text:post.text,confirmed:true,decision,source:data.get('source'),
          role:data.get('role')||undefined,employer:data.get('employer')||undefined,
          [prefs?.period&&prefs.period!=='month'?'fixedBase':'monthly']:data.get('pay')?Number(data.get('pay')):undefined,deadline:data.get('deadline')?Date.parse(String(data.get('deadline'))):undefined});
      }}>
        <p>{jobRequirements(prefs)||'Check your watchlist requirements'}</p>
        <p className="subtle">Check the employer page independently. One review per post, valid for up to 24 hours. A new review replaces the previous one.</p>
        <label>Official listing URL<input name="source" type="url" required defaultValue={job.source??(post.namespace==='ashby'?post.originalUrl??'':'')} placeholder="https://…"/></label>
        <details><summary>Extract from pasted listing</summary>
          <label>Public listing text only · processed locally<textarea maxLength={12000} value={sample} onChange={e=>{setSample(e.target.value);setParsed(undefined);}}/></label>
          <button type="button" className="button" disabled={busy||!sample.trim()} onClick={()=>void work(async()=>setParsed(await request<InternshipEligibility>('/listing-preview','POST',{text:sample,listId:list.id})))}>Extract details</button>
          {parsed&&<p role="status">{[parsed.role,parsed.employer,parsed.pay,parsed.mode,parsed.region,parsed.experience,parsed.education,parsed.deadline,...parsed.reasons].filter(Boolean).join(' · ')}</p>}
        </details>
        <label>Outcome<select value={decision} onChange={event=>setDecision(event.target.value)}>
          <option value="verified">Meets all requirements</option><option value="office">Work mode incompatible</option>
          <option value="country">Location ineligible</option><option value="closed">Closed</option>
          <option value="pay">Pay below minimum</option><option value="experience">Experience required</option><option value="education">Academic requirement</option>
        </select></label>
        {decision==='verified'&&<div className="form-grid" key={parsed?'extracted':'original'}>
          <label>Role<input name="role" required={job.multiple} maxLength={100} defaultValue={parsed?.role??(job.multiple?'':job.role)}/></label>
          <label>Employer<input name="employer" maxLength={100} defaultValue={parsed?.employer??job.employer}/></label>
          <label>Fixed pay in {prefs.currency} per {prefs.period??'month'}<input type="number" name="pay" min={prefs.minimum||1} step="0.01" required={prefs.minimum>0||prefs.paidOnly} defaultValue={(!prefs.period||prefs.period==='month')&&parsed?.currency===prefs.currency?parsed.monthly:undefined}/></label>
          <label>Deadline in local time, if stated<input type="datetime-local" name="deadline"/></label>
        </div>}
        <label className="check"><input key={decision+!!parsed} type="checkbox" required/>{decision==='verified'?
          'I checked the original date, role, open applications, location and work authorization, academic and experience requirements, guaranteed pay and absence of fees. Every requirement above is met.':
          'I confirmed this exclusion on the employer’s listing.'}</label>
        <button className="button primary" disabled={busy} type="submit">{busy?'Working…':'Save review'}</button>
      </form>
    </details>}
  </section>;
}
