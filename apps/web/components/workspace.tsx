'use client';

import Link from 'next/link';
import {diverseHighlights} from '../../../packages/contracts/highlights';
import {Activity,ArrowRight,Bell,Bookmark,ChevronRight,CircleAlert,Database,ExternalLink,LayoutGrid,ListFilter,Menu,Pause,Play,Plus,Radar,Settings2,Signal,Target,X,Zap} from 'lucide-react';
import {useCallback,useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {collectorLabel,type Alert,type CollectorId,type HistoryCollectorId,type Overview,type Post,type Settings,type Source,type SourceInfo,type Watchlist} from '../../../packages/contracts/index';
import {authenticate,label,monitoringLabel,nextCollection,request,statusTone,timestamp,uiHidden,viewPath} from './client';
import {ListingReview,Opportunity,QuickActions} from './opportunities';
import {Mascot} from './mascot/mascot';
import {Watchlists} from './watchlists';
import {SettingsPage,SourcesPage} from './preferences';

export type Page='overview'|'watchlists'|'feed'|'notifications'|'sources'|'settings';
const nav=[
  {id:'overview',path:'/',title:'Overview',icon:LayoutGrid},
  {id:'watchlists',path:'/watchlists/',title:'Watchlists',icon:Target},
  {id:'feed',path:'/feed/',title:'Post feed',icon:Activity},
  {id:'notifications',path:'/notifications/',title:'Notifications',icon:Bell},
  {id:'sources',path:'/sources/',title:'Data sources',icon:Database},
  {id:'settings',path:'/settings/',title:'Settings',icon:Settings2},
] as const;
const title={
  overview:['Dashboard','Your latest matches and next steps.'],
  watchlists:['Watchlists','Choose what to track and when a match deserves an alert.'],
  feed:['Post feed','Review discoveries and return to saved posts.'],
  notifications:['Notifications','Important matches and daily summaries.'],
  sources:['Data sources','Manage account sign-in and collection connections.'],
  settings:['Settings','Set monitoring, attention, and local data preferences.'],
};
export type ProfileSettings=Settings & {revision:number};
type Base={overview:Overview;lists:Watchlist[];settings:ProfileSettings;sources:SourceInfo[]};
type PageData<T>={total?:number;items:T[];cursor?:string|null};
export function Workspace({page}:{page:Page}) {
  const [base,setBase]=useState<Base|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [updates,setUpdates]=useState(0),[connected,setConnected]=useState(true),[menu,setMenu]=useState(false);
  const [detail,setDetail]=useState<{source:Source;id:string}|null>(null);
  const [busy,setBusy]=useState(false),[celebrate,setCelebrate]=useState(false);
  const refreshing=useRef(0);
  const navId=useId();
  const refresh=useCallback(async()=>{
    const rank=++refreshing.current;
    const [overview,lists,settings,sources]=await Promise.all([
      request<Overview>('/overview'),request<Watchlist[]>('/watchlists'),request<ProfileSettings>('/settings'),request<SourceInfo[]>('/sources'),
    ]);
    if (rank===refreshing.current) setBase({overview,lists,settings,sources});
  },[]);
  useEffect(()=>{
    let disposed=false, stream:EventSource|undefined,debounce:ReturnType<typeof setTimeout>;
    const query=new URLSearchParams(location.search),post=query.get('post');
    if(post) setDetail({id:post,source:query.get('source')==='x'?'x':query.get('source')==='ashby'?'ashby':'mock'});
    void authenticate().then(async()=>{
      if(disposed) return;
      await refresh();
      if(disposed) return;
      stream=new EventSource(viewPath('/events'));
      stream.onopen=()=>setConnected(true);
      stream.onmessage=()=>{
        clearTimeout(debounce);
        if(!uiHidden())debounce=setTimeout(refreshVisible,160);
      };
      stream.onerror=()=>setConnected(false);
    }).catch(error=>{if(!disposed)setError(error.message);});
    function refreshVisible(){
      if(uiHidden()||disposed||!stream)return;
      setUpdates(n=>n+1);
      void refresh().catch(()=>setConnected(false));
    }
    document.addEventListener('visibilitychange',refreshVisible);
    return ()=>{disposed=true;stream?.close();clearTimeout(debounce);document.removeEventListener('visibilitychange',refreshVisible);};
  },[refresh]);
  useEffect(()=>{
    if(page!=='overview'&&page!=='sources')return;
    const timer=setInterval(()=>{if(!uiHidden())void refresh().catch(()=>{});},60_000);
    return ()=>clearInterval(timer);
  },[page,refresh]);
  const run=useCallback(async(work:()=>Promise<unknown>,message?:string)=>{
    setBusy(true);setError('');
    try {await work();await refresh();setUpdates(n=>n+1);if(message)setNotice(message);return true;}
    catch(error){setError(error instanceof Error?error.message:'The action failed.');return false;}
    finally{setBusy(false);}
  },[refresh]);
  const status=base?.overview.status;
  const toggle=async()=>{
    if(status&&await run(()=>request('/monitor','PUT',{paused:!status.paused}),status.paused?'Monitoring resumed.':'Monitoring paused.')&&status.paused)setCelebrate(true);
  };
  function open(post:{namespace:Source;id:string}) {
    setDetail({source:post.namespace,id:post.id});
    if (page==='feed') history.replaceState(history.state,'',`/feed/?post=${encodeURIComponent(post.id)}&source=${post.namespace}`);
  }
  function close() {setDetail(null);if(page==='feed')history.replaceState(history.state,'','/feed/');}
  return <div className="app-shell" data-motion={base?.settings.reduceMotion?'off':undefined}>
    <a className="skip" href="#main">Skip to content</a>
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><Radar size={23}/></div><span>Smart Monitor<small>LOCAL WORKSPACE</small></span></div>
      <button className="button menu" disabled={!base} aria-expanded={menu} aria-controls={navId} onClick={()=>setMenu(!menu)}><Menu size={18}/> Menu</button>
      <nav id={navId} aria-label="Workspace" className={menu?'nav expanded':'nav'}>
        {nav.map(({id,path,title,icon:Icon})=><Link key={id} href={path} aria-disabled={!base} aria-current={page===id?'page':undefined}
          onClick={event=>{if(!base)event.preventDefault();else setMenu(false);}}><Icon size={18}/><span>{title}</span>{id==='notifications'&&!!base?.overview.unread&&<b aria-label={`${base.overview.unread} unread`}>{base.overview.unread}</b>}</Link>)}
      </nav>
      <div className="sidebar-foot"><span className="dot"/> <span>On this device<small>Local storage</small></span></div>
    </aside>
    <main id="main" className="main" tabIndex={-1}>
      <header className="topbar"><span className="crumb">Workspace <ChevronRight size={15}/> {nav.find(n=>n.id===page)?.title}</span>
        {status&&base&&<div className="monitor-controls">
          <span className={`status-pill${statusTone(monitoringLabel(status))}`}><span className="dot"/>{collectorLabel[status.source]} · {monitoringLabel(status)}</span>
          <button className={`button${status.paused?' primary':''}`} disabled={busy||(status.paused&&!base.lists.some(l=>l.enabled))} onClick={toggle}>
            {status.paused?<Play size={17}/>:<Pause size={17}/>} {status.paused?'Start monitoring':'Pause monitoring'}
          </button>
        </div>}
      </header>
      <div className="content">
        <header className="heading"><div><h1>{title[page][0]}</h1><p>{title[page][1]}</p></div>
        </header>
        {!connected&&<div className="banner" role="status"><CircleAlert size={18}/> Live connection interrupted. Showing the last available data.</div>}
        {error&&<div className="banner error" role="alert"><CircleAlert size={18}/><span>{error}</span>{base&&<button className="icon-button" aria-label="Dismiss error" onClick={()=>setError('')}><X size={16}/></button>}</div>}
        {notice&&<div className="banner good" role="status"><span>{notice}</span><button className="icon-button" aria-label="Dismiss message" onClick={()=>setNotice('')}><X size={16}/></button></div>}
        {!base&&!error&&<div role="status" className="panel empty">Opening your workspace…</div>}
        {!base&&error&&<div className="panel empty"><Radar size={32}/><h2>Open your workspace</h2><p>Open Smart Monitor from the Start menu or the system tray.</p></div>}
        {base&&page==='overview'&&<Dashboard run={run} busy={busy} base={base} updates={updates} open={open} celebrate={celebrate}/>}
        {base&&page==='watchlists'&&<Watchlists lists={base.lists} accounts={base.sources.find(source=>source.id==='session')?.accounts??[]} settings={base.settings} run={run} busy={busy}/>}
        {base&&page==='feed'&&<Feed source={base.overview.status.source} lists={base.lists} updates={updates} open={open} run={run} busy={busy}/>}
        {base&&page==='notifications'&&<Notifications source={base.overview.status.source} updates={updates} run={run} open={open} busy={busy}/>}
        {base&&page==='sources'&&<SourcesPage sources={base.sources} monitor={base.overview.status} reduced={base.settings.reduceMotion} run={run} busy={busy}/>}
        {base&&page==='settings'&&<SettingsPage localSource={base.sources.find(s=>s.id==='session')} settings={base.settings} run={run} busy={busy} localX={base.overview.status.source==='session'}/>}
      </div>
    </main>
    {base&&detail&&<PostDetail lists={base.lists} key={detail.source+':'+detail.id} selection={detail} embeds={base.settings.officialEmbeds} onClose={close} run={run}/>}
  </div>;
}
export type Run=(work:()=>Promise<unknown>,message?:string)=>Promise<boolean>;
type Open=(post:{namespace:Source;id:string})=>void;

function Dashboard({base,updates,open,celebrate,run,busy}:{run:Run;busy:boolean;base:Base;updates:number;open:Open;celebrate:boolean}) {
  const [posts,setPosts]=useState<Post[]|null>(null),[recent,setRecent]=useState<Alert[]|null>(null);
  const [failure,setFailure]=useState('');
  const o=base.overview, status=o.status;
  const usage=base.sources.find(source=>source.id===status.source)?.requestUsage;
  useEffect(()=>{
    let active=true;
    void Promise.all([request<PageData<Post>>(`/posts?collector=${status.source}&sort=score&limit=18`),request<PageData<Alert>>(`/notifications?collector=${status.source}&limit=3`)])
      .then(([p,n])=>{if(active){setPosts(diverseHighlights(p.items));setRecent(n.items);setFailure('');}})
      .catch(error=>{if(active)setFailure(error.message);});
    return ()=>{active=false;};
  },[status.source,updates]);
  const jobs=base.lists.some(l=>l.jobs&&l.enabled);
  const stats=[{name:'Recommended',value:o.recommended,icon:Activity,path:'/feed/?view=recommended'},
    jobs?{name:'Verified',value:o.verified,icon:Zap,path:'/feed/?view=verified'}:{name:'High priority today',value:o.priority,icon:Zap,path:'/feed/?priority=immediate'},
    jobs?{name:'Needs verification',value:o.review,icon:Target,path:'/feed/?view=review'}:{name:'Active watchlists',value:o.lists,icon:Target,path:'/watchlists/'},
    {name:'Saved',value:o.saved,icon:Bookmark,path:'/feed/?view=saved'}];
  return <>
    <div className="stats">{stats.map(({name,value,icon:Icon,path})=><Link className="panel stat" key={name} href={path}><span className="stat-icon"><Icon size={18}/></span><span>{name}</span><strong>{value}</strong></Link>)}</div>
    {usage?.heldUntil&&<p className="banner">Collection is waiting for request capacity. {status.paused?'Monitoring paused.':'Next eligible check '+nextCollection(status.nextDue,false,usage.heldUntil)}</p>}
    <div className="dashboard-grid">
      <div className="stack">
        <section className="panel">
          <div className="panel-heading"><div><h2>Top matches</h2><p>{o.review?'Check the employer listing before applying.':'From your active watchlists.'}</p></div><Link className="text-link" href="/feed/">View feed <ArrowRight size={16}/></Link></div>
          {failure&&<div className="banner error">{failure}</div>}
          {posts===null?(failure?null:<p role="status" className="subtle">Loading top matches…</p>):posts.length?
            <div className="post-list">{posts.map(post=><PostRow run={run} busy={busy} key={post.namespace+post.id} post={post} open={open}/>)}</div>:
            <div className="empty inset"><span className="empty-icon"><ListFilter size={26}/></span><h3>{base.lists.length?'Waiting for matching posts':'Create your first watchlist'}</h3>
              <p>{base.lists.length?'New matches appear here after collection.':'Create a watchlist or try the simulated examples.'}</p>
              <Link className="button" href="/watchlists/">{base.lists.length?'Manage watchlists':<><Plus size={16}/> Create watchlist</>}</Link>
              {!base.lists.length&&<Link className="text-link" href="/sources/">Choose data source <ArrowRight size={15}/></Link>}
            </div>}
        </section>
      </div>
      <div className="stack">
        <section className="panel collector">
          <div className="panel-heading"><div><h2>Monitoring</h2></div><Signal size={18}/></div>
          <Mascot mode={status.error?'SAD':celebrate?'CELEBRATING':base.lists.length?'IDLE':'GREETING'} reduced={base.settings.reduceMotion}/>
          <p className="subtle">{status.paused?'Paused · start when you’re ready':status.status==='Collecting'?'Checking now…':'Next check · '+nextCollection(status.nextDue,false,usage?.heldUntil)}</p>
          {o.review>0&&<Link className="text-link" href="/feed/?view=review">Review opportunities <ArrowRight size={15}/></Link>}
          <details className="explain"><summary>Collection details</summary>
          <dl className="fields"><div><dt>State</dt><dd>{monitoringLabel(status)}</dd></div><div><dt>Last collection success</dt><dd>{timestamp(status.lastSuccess)}</dd></div>
            <div><dt>Next scheduled collection</dt><dd>{nextCollection(status.nextDue,status.status==='Collecting',usage?.heldUntil)}</dd></div>
            <div><dt>Interval</dt><dd>{status.intervalSeconds/60} min</dd></div>
          </dl>
          </details>
          {status.error&&<p className="warning">{status.error}</p>}{status.gap&&<p className="warning">{status.gap}</p>}
          <Link className="text-link" href="/sources/">Source details <ArrowRight size={15}/></Link>
        </section>
        <section className="panel"><div className="panel-heading"><div><h2>Recent alerts</h2></div><Bell size={17}/></div>
          {recent===null?(failure?null:<p className="subtle">Loading recent alerts…</p>):recent.length?
            <div className="compact-list">{recent.map(a=><Link key={a.id} href="/notifications/"><span>{a.reason}</span><small>{timestamp(a.decisionAt)} · {label(a.kind)}</small></Link>)}</div>:
            <p className="subtle">No alerts yet.</p>}
        </section>
      </div>
    </div>
  </>;
}
function PostRow({post,open,restore,run,busy}:{post:Post;run:Run;busy:boolean;open:Open;restore?:()=>void}) {
  const match=post.matches[0],author=post.displayName??(post.handle?`@${post.handle}`:post.simulated?'Simulated author':`X post · ID ${post.id}`);
  if(match?.eligibility&&post.preview!=='stale')return <Opportunity post={post} job={match.eligibility} open={open} run={run} busy={busy} restore={restore}/>;
  const metrics=Object.entries(post.metrics).filter(([,value])=>value!=null);
  const media=(['photo','video','gif'] as const).flatMap(kind=>{
    const count=post.media?.filter(item=>item.kind===kind).length??0;
    return count?[`${count} ${kind==='gif'?'GIF':kind}${count===1?'':'s'}`]:[];
  });
  return <article className="post-row">
    <div className="avatar" aria-hidden="true">{author.split(/\s+/).slice(0,2).map(v=>v[0]).join('')}</div>
    <button className="post-body" onClick={()=>open(post)}>
      <span className="post-meta"><strong>{author}</strong>{post.handle&&post.displayName&&<span>@{post.handle}</span>}
        <span>{post.createdAt===null?'Collected ':''}{timestamp(post.createdAt??post.observedAt)}</span>
        {post.simulated&&<span className="chip mini">Simulated</span>}{post.preview==='user-shared'&&<span className="chip mini">User-shared excerpt</span>}{post.preview==='manual-import'&&<span className="chip mini">Manual import</span>}
      </span>
      <span className="post-copy">{post.text??(post.preview==='stale'?'Cached X preview expired':'Post text unavailable')}</span>
      {!!media.length&&<span className="post-meta">{media.join(' · ')}</span>}
      {!!metrics.length&&<span className="post-counters">{metrics.map(([key,value])=><span key={key}><strong>{value?.toLocaleString()}</strong> {key}</span>)}</span>}
      {match&&!post.filteredReason&&<span className="subtle">{[
        match.signals.some(s=>s.key==='favorite'&&s.value===1)&&'Favorite author',
        match.signals.some(s=>s.key==='feedback'&&s.value>.5)&&'Your positive feedback',
        match.quality?.signals.some(s=>s.name==='Content usefulness'&&s.value>=80)&&'Useful detail',
        match.matched.length>1&&'Multiple matching terms'
      ].filter(Boolean).slice(0,2).join(' · ')}</span>}
      {post.filteredReason&&<span className="warning">{post.filteredReason}</span>}
      {post.collector&&post.collector!=='mock'&&<span className="subtle">{collectorLabel[post.collector]}</span>}
      <span className="post-reason">{match ? <><Target size={14}/> {match.listName}{post.matches.length>1?' +' + (post.matches.length-1):''} · {match.matched.join(', ')}</>:post.preview==='unresolved'?'Awaiting authorized content for matching':'No active match'}</span>
    </button>
    <div className="post-actions">
      <QuickActions post={post} run={run} busy={busy}/>
      {post.originalUrl&&<a className="button" href={post.originalUrl} target="_blank" rel="noreferrer">{post.namespace==='ashby'?'Open application':'Open on X'} <ExternalLink size={15}/></a>}
      {restore&&match?.eligibility?.state!=='REJECTED'&&<button className="button" onClick={restore}>Restore to feed</button>}
    </div>
  </article>;
}
const views={recommended:'Recommended',review:'Needs verification',low:'Low confidence',saved:'Saved',older:'Older listings',collected:'All collected posts',all:'All results',verified:'Verified',recent:'Last 24 hours'};
const blankFilters={view:'all',q:'',listId:'',priority:'',kind:'',sort:'score',visibility:'visible'};
function HistorySourceFilter({value,change,all}:{all?:boolean;value:HistoryCollectorId|'';change:(value:HistoryCollectorId|'')=>void}) {
  return <label>Source<select value={value} onChange={event=>change(event.target.value as HistoryCollectorId|'')}>
    <option value="">{all?'All sources':'Active source'}</option>{Object.entries(collectorLabel).map(([id,label])=><option key={id} value={id}>{label}</option>)}
  </select></label>;
}
function Feed({source,lists,updates,open,run,busy}:{source:CollectorId;lists:Watchlist[];updates:number;open:Open;run:Run;busy:boolean}) {
  const [filters,setFilters]=useState(blankFilters),[items,setItems]=useState<Post[]>([]),[cursor,setCursor]=useState<string|null>(null);
  const [sourceFilter,setSourceFilter]=useState<HistoryCollectorId|''>('');
  useEffect(()=>{
    const params=new URLSearchParams(window.location.search),view=params.get('view');
    if(params.get('collector')==='ashby')setSourceFilter('ashby');
    if(params.get('collector')==='manual')setSourceFilter('manual');
    if(view&&Object.hasOwn(views,view))setFilters({...blankFilters,view});
    if(params.get('priority')==='immediate')setFilters({...blankFilters,priority:'immediate'});
  },[]);
  const [total,setTotal]=useState(0);
  const [pending,setPending]=useState<PageData<Post>|null>(null),[error,setError]=useState(''),[generation,setGeneration]=useState(0);
  const [loading,setLoading]=useState(true);
  const selected=sourceFilter||source;
  const query=new URLSearchParams({...(filters.view==='saved'&&!sourceFilter?{}:{collector:selected}),...Object.fromEntries(Object.entries(filters).filter(([,v])=>v))}).toString();
  const queryRef=useRef('');
  const shown=useRef<Post[]>([]);
  useEffect(()=>{
    const interval=setInterval(()=>{if(!uiHidden())setGeneration(value=>value+1);},60_000);
    return ()=>clearInterval(interval);
  },[]);
  useEffect(()=>{
    let active=true;
    const changed=queryRef.current!==query;
    const timer=setTimeout(()=>{
      void request<PageData<Post>>('/posts?'+query+'&limit='+(changed?30:Math.min(100,Math.max(30,shown.current.length)))).then(result=>{
        if(!active)return;
        if(result.total!==undefined)setTotal(result.total);
        if(!changed&&shown.current.length>100){
          if(result.total!==shown.current.length||result.items.some((p,i)=>p.id!==shown.current[i]?.id))setPending(result);
          return;
        }
        queryRef.current=query;
        setError('');
        if(changed||!shown.current.length) {shown.current=result.items;setItems(result.items);setCursor(result.cursor??null);setPending(null);}
        else if(result.items.some(post=>!shown.current.some(old=>old.id===post.id))) {
          const displayed=new Set(shown.current.map(post=>post.id));
          shown.current=result.items.filter(post=>displayed.has(post.id));setItems(shown.current);setPending(result);
        }
        else {
          shown.current=result.items;setItems(result.items);setPending(null);
        }
        setCursor(result.cursor??null);
      }).catch(error=>{if(active)setError(error.message);}).finally(()=>{if(active)setLoading(false);});
    },180);
    return ()=>{active=false;clearTimeout(timer);};
  },[query,updates,generation]);
  const more=async()=>{
    try {
      const next=await request<PageData<Post>>('/posts?'+query+'&cursor='+encodeURIComponent(cursor??''));
      if(queryRef.current!==query)return;
      const merged=[...new Map([...shown.current,...next.items].map(p=>[p.namespace+p.id,p])).values()];
      shown.current=merged;setItems(merged);setCursor(next.cursor??null);
    } catch(error){setError((error as Error).message);setGeneration(n=>n+1);}
  };
  return <section className="panel">
    <div className="feed-tabs" role="group" aria-label="View results">
      {Object.entries(views).filter(([key])=>key!=='older'||selected==='ashby').map(([view,name])=><button key={view} aria-pressed={filters.view===view&&filters.visibility==='visible'} onClick={()=>{
        if(view!==filters.view||filters.visibility!=='visible')setLoading(true);
        setFilters({...blankFilters,view,sort:view==='collected'?'recent':'score'});
      }}>{name}</button>)}
    </div>
    <div className="toolbar">
      <label className="grow">Search<input value={filters.q} onChange={e=>setFilters({...filters,q:e.target.value})} maxLength={200} placeholder={selected==='mock'||selected==='ashby'?'Post text or author':'Post ID or saved excerpt'}/></label>
      <HistorySourceFilter all={filters.view==='saved'} value={sourceFilter} change={setSourceFilter}/>
      {filters.view!=='older'&&filters.view!=='collected'&&<label>Show<select value={filters.visibility} onChange={e=>{setFilters({...filters,view:'all',visibility:e.target.value});setLoading(true);}}>
        <option value="visible">Matching posts</option><option value="filtered">Filtered posts</option>
      </select></label>}
      <label>Watchlist<select value={filters.listId} onChange={e=>setFilters({...filters,listId:e.target.value})}><option value="">All watchlists</option>{lists.map(l=><option value={l.id} key={l.id}>{l.name}</option>)}</select></label>
      <details className="more-filters"><summary>More filters</summary><label>Priority<select value={filters.priority} onChange={e=>setFilters({...filters,priority:e.target.value})}><option value="">All priorities</option>{['immediate','standard','delayed','silent'].map(s=><option key={s} value={s}>{label(s)}</option>)}</select></label>
      <label>Post kind<select value={filters.kind} onChange={e=>setFilters({...filters,kind:e.target.value})}><option value="">All kinds</option>{['original','reply','repost','quote','unknown'].map(s=><option key={s} value={s}>{s}</option>)}</select></label>
      <label>Sort<select value={filters.sort} onChange={e=>setFilters({...filters,sort:e.target.value})}><option value="recent">Most recent</option><option value="score">Best match</option></select></label></details>
    </div>
    {error&&<div className="banner error">{error}</div>}
    {!loading&&!error&&<p className="subtle" role="status">{items.length} of {total} posts{filters.view==='older'?' · Last seen on a public board outside the publication window. Recheck availability before applying.':filters.view==='low'?' · Weak or conflicting evidence. Verify the role and terms before applying.':filters.view==='collected'?' · Includes filtered and unranked records. Expired previews stay hidden.':''}</p>}
    {pending&&<button className="button update" onClick={()=>{shown.current=pending.items;setItems(pending.items);setCursor(pending.cursor??null);setPending(null);}}>Refresh results ({total})</button>}
    {loading?<p role="status" className="subtle">Loading posts…</p>:items.length?<div className="post-list">{items.map(post=><PostRow run={run} busy={busy} key={post.namespace+post.id} post={post} open={open}
      restore={!busy&&filters.visibility==='filtered'&&post.feedback.rating!=='irrelevant'&&post.filteredReason&&!['Published time unavailable','Older than your selected date limit','Publication time is in the future','Matching watchlist is paused','Closed applications','Author muted','Collected under another X account'].includes(post.filteredReason)?
        ()=>void run(()=>request(`/posts/${post.namespace}/${post.id}/restore`,'PUT',{restored:true}),'Post restored to the feed.'):undefined}/>)}</div>:
      <div className="empty"><Activity size={26}/><h3>{error?'Posts could not be loaded':filters.visibility==='filtered'?'No filtered posts':filters.view==='saved'?'No saved posts':filters.view==='verified'?'No verified matches yet':'No matches to show'}</h3>
        {error?<button className="button" onClick={()=>{setLoading(true);setGeneration(n=>n+1);}}>Try again</button>:
          <p>{filters.visibility==='filtered'?'Posts hidden by watchlist or quality rules appear here.':filters.view==='saved'?'Use Save on a result to find it here.':filters.view==='verified'?'Review a listing under Needs verification first.':'Change the filters or wait for the next collection.'}</p>}</div>}
    {cursor&&!pending&&<button className="button update" onClick={()=>void more()}>Load more</button>}
  </section>;
}
function Notifications({source,updates,run,open,busy}:{source:CollectorId;updates:number;run:Run;open:Open;busy:boolean}) {
  const [sourceFilter,setSourceFilter]=useState<HistoryCollectorId|''>('');
  const selected=sourceFilter||source;
  const [unread,setUnread]=useState(false),[alerts,setAlerts]=useState<Alert[]>([]),[error,setError]=useState('');
  const [limit,setLimit]=useState(50);
  const [loaded,setLoaded]=useState(false);
  const [older,setOlder]=useState<{before:number;beforeId:string}|null>(null);
  type AlertPage={items:Alert[];cursor:{before:number;beforeId:string}|null};
  useEffect(()=>{
    let active=true;
    async function load() {
      const loaded:Alert[]=[];
      let page:AlertPage|undefined;
      while(active && loaded.length<limit) {
        const query=new URLSearchParams({collector:selected,unread:String(unread),limit:String(Math.min(100,limit-loaded.length))});
        if(page?.cursor) {
          query.set('before',String(page.cursor.before));
          query.set('beforeId',page.cursor.beforeId);
        }
        page=await request<AlertPage>('/notifications?'+query);
        loaded.push(...page.items);
        if(!page.cursor)break;
      }
      if(active){setAlerts(loaded);setOlder(page?.cursor??null);setError('');setLoaded(true);}
    }
    void load().catch(e=>{if(active)setError(e.message);});
    return ()=>{active=false;};
  },[selected,updates,unread,limit]);
  const mark=(alert:Alert,read:boolean)=>request(`/notifications/${alert.id}/read`,'PUT',{read});
  return <section className="panel">
    <div className="toolbar"><div className="segmented"><button aria-pressed={!unread} onClick={()=>setUnread(false)}>All</button><button aria-pressed={unread} onClick={()=>setUnread(true)}>Unread</button></div>
      <HistorySourceFilter value={sourceFilter} change={value=>{setSourceFilter(value);setLimit(50);}}/>
      <button className="button" disabled={busy||!alerts.some(a=>a.readAt===null)} onClick={()=>void run(()=>request('/notifications/read-all','POST',{collector:selected,cutoff:Math.max(...alerts.map(a=>a.decisionAt))}))}>Mark all read</button>
    </div>
    {error&&<div className="banner error">{error}</div>}
    {!loaded?(error?null:<p role="status" className="subtle">Loading notifications…</p>):alerts.length?alerts.map(a=><article className="alert-row" key={a.id}><span className={`alert-icon ${a.readAt===null?'unread':''}`}><Bell size={18}/></span>
      <div><strong>{a.reason}</strong><div className="subtle">{a.reason.startsWith('Obsolete')?'Archived alert':<>{label(a.kind)}</>} · {timestamp(a.decisionAt)}{a.namespace==='mock'?' · Simulated':''}</div>
        {a.kind==='digest'?<div className="actions">{a.entries?.map(entry=><button className="button" key={entry.id} onClick={()=>{void run(()=>mark(a,true));open(entry);}}>{entry.title}</button>)}</div>:<small>{label(a.dispatchState)}</small>}
      </div>
      <div className="actions">{a.originalUrl?<a className="button" href={a.originalUrl} target="_blank" rel="noreferrer" onClick={()=>void run(()=>mark(a,true))}>{a.namespace==='ashby'?'Open application':'Open on X'} <ExternalLink size={15}/></a>:
        a.postId&&<button className="button" onClick={()=>{void run(()=>mark(a,true));open({namespace:a.namespace,id:a.postId!});}}>View match</button>}
        <button className="button" onClick={()=>void run(()=>mark(a,a.readAt===null))}>{a.readAt===null?'Mark read':'Mark unread'}</button></div>
    </article>):<div className="empty"><Bell size={27}/><h3>{unread?'You’re caught up':'No notifications yet'}</h3><p>Matches below your thresholds remain in the feed.</p></div>}
    {older&&<button className="button update" onClick={()=>setLimit(value=>value+50)}>Load older alerts</button>}
  </section>;
}

export function Modal({title,children,close}:{title:string;children:ReactNode;close:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const node=dialog.current;
    const trigger=document.activeElement;
    node?.showModal();
    return ()=>{
      node?.close();
      if(trigger instanceof HTMLElement&&trigger.isConnected)trigger.focus({preventScroll:true});
    };
  },[]);
  return <dialog ref={dialog} className="dialog" aria-label={title} onCancel={event=>{event.preventDefault();close();}}>
    <div className="dialog-content"><header><h2>{title}</h2><button className="icon-button" onClick={close} aria-label="Close dialog"><X size={22}/></button></header>{children}</div>
  </dialog>;
}
function PostDetail({selection,embeds,onClose,run,lists}:{lists:Watchlist[];selection:{source:Source;id:string};embeds:boolean;onClose:()=>void;run:Run}) {
  const [post,setPost]=useState<Post|null>(null),[error,setError]=useState('');
  const [showEmbed,setShowEmbed]=useState(false);
  const path=`/posts/${selection.source}/${encodeURIComponent(selection.id)}`;
  const load=useCallback(async()=>setPost(await request<Post>(path)),[path]);
  useEffect(()=>{void load().catch(e=>setError(e.message));},[load]);
  return <Modal title="Post details" close={onClose}>
    {error&&<p className="banner error">{error}</p>}
    {!post&&!error&&<p>Loading match…</p>}
    {post&&<>
      <div className="post-meta"><strong>{post.displayName??(post.handle?`@${post.handle}`:post.simulated?'Simulated author':`X post · ID ${post.id}`)}</strong>{post.handle&&post.displayName&&<span>@{post.handle}</span>}{post.simulated&&<span className="chip">Simulated</span>}</div>
      {post.preview==='user-shared'&&<p className="subtle">User-shared excerpt</p>}
      {post.preview==='manual-import'&&<p className="subtle">Manual import</p>}
      {post.preview!=='stale'&&<ListingReview post={post} lists={lists} path={path} run={run} load={load}/>}
      {!!post.otherSources?.length&&<details className="explain"><summary>Other posts about this opportunity ({post.otherSources.length})</summary>
        {post.otherSources.map(({id,url})=><p key={id}><a href={url} target="_blank" rel="noreferrer" className="text-link">Open post {id} on X</a></p>)}</details>}
      <p className="detail-copy">{post.text??'Post text unavailable here.'}</p>
      {post.preview==='unresolved'&&!post.matches.length&&<p className="subtle">The monitor is awaiting authorized post content before evaluating watchlist rules.</p>}
      {post.preview==='stale'&&<p className="subtle">Cached X metadata has expired. Open the original for the current post.</p>}
      <p className="subtle">{post.createdAt!==null&&<>Posted {timestamp(post.createdAt)} · </>}Collected {timestamp(post.observedAt)}{post.kind!=='unknown'&&` · ${post.kind}`}{post.language&&` · ${post.language}`}</p>
      {!!post.provenance?.length&&<p className="subtle">Sources · {post.provenance.map(id=>collectorLabel[id]).join(', ')}</p>}
      {post.originalUrl&&<a className="button" href={post.originalUrl} target="_blank" rel="noreferrer">{post.namespace==='ashby'?'Open application':'Open on X'} <ExternalLink size={16}/></a>}
      {!!post.media?.length&&<details className="explain"><summary>Media ({post.media.length})</summary>
        {post.media.map(({kind,width,height,alt,durationMs},index)=><p key={index}>{kind==='gif'?'GIF':kind}
          {width!==null&&height!==null&&` · ${width} × ${height}`}{durationMs!==null&&` · ${durationMs/1000} s`}{alt&&` · ${alt}`}
        </p>)}
      </details>}
      {embeds&&post.namespace==='x'&&post.originalUrl&&<details className="explain"><summary>Official X embed</summary>
        <p>Loading the embed connects to X. X may receive viewing and device information for its own services, personalization, or advertising. Manage those uses in your X privacy settings.</p>
        {showEmbed?<iframe title="Official X post" src={viewPath('/embed/x/'+encodeURIComponent(post.id))} sandbox="allow-scripts" referrerPolicy="no-referrer" width="100%" height="380"/>:
          <button className="button" onClick={()=>setShowEmbed(true)}>Agree and load X embed</button>}
      </details>}
      <div className="metrics">{Object.entries(post.metrics).map(([key,value])=><div key={key}><small>{key}</small><strong>{value===null?'Unknown':value.toLocaleString()}</strong></div>)}</div>
      {post.matches.map(match=><details key={match.listId} className="explain" open={!match.eligibility}><summary>{match.score} · {label(match.classification)} · {match.listName}</summary>
        <p>Matched {match.matched.join(', ')}</p>{match.previousScore!==undefined&&<p>Previous score {match.previousScore}</p>}{match.suppression&&<p className="warning">{match.suppression}</p>}
        <dl className="fields">{match.signals.map(signal=><div key={signal.key}><dt>{label(signal.key)}{signal.detail&&<small>{signal.detail}</small>}</dt><dd>{signal.value.toFixed(2)} × {signal.weight}</dd></div>)}</dl>
        {match.quality&&<><p className="subtle">Quality score {match.quality.score}/100{match.quality.restored?' · Restored by you':''}</p>
          <dl className="fields">{match.quality.signals.map(signal=><div key={signal.name}><dt>{signal.name}<small>{signal.detail}</small></dt><dd>{signal.value}/100</dd></div>)}</dl></>}
        <p className="subtle">Available weight {match.availableWeight}{match.unavailable.length?' · Unavailable: '+match.unavailable.map(label).join(', '):''}</p>
        {match.penalties.map(p=>{
          const warning=match.quality?.warnings?.find(warning=>warning.reason===p.reason);
          return <div key={p.reason}>{p.reason}{p.points>0&&` (−${p.points})`}{warning&&<p className="subtle">{warning.detail}</p>}</div>;
        })}
      </details>)}
      {!!post.snapshots?.length&&<details className="explain"><summary>Engagement history ({post.snapshots.length})</summary>
        {post.snapshots.map(s=><p key={s.collectedAt}>{timestamp(s.collectedAt)} · {Object.entries(s.metrics).filter(([,v])=>v!==null).map(([k,v])=>`${v} ${k}`).join(', ')||'Counters unavailable'}</p>)}
      </details>}
      <section className="stack"><h3>Personalize future matches</h3><div className="actions">
        {(['useful','irrelevant','spam','duplicate','misleading'] as const).map(rating=><button className="button" key={rating} aria-pressed={post.feedback.rating===rating} onClick={()=>void run(async()=>{await request(path+'/feedback','PUT',{...post.feedback,rating:post.feedback.rating===rating?null:rating});await load();})}>
          {{useful:'Useful',irrelevant:'Not relevant',spam:'Spam',duplicate:'Duplicate content',misleading:'Misleading content'}[rating]}
        </button>)}
        <button className="button" aria-pressed={post.feedback.favorite} onClick={()=>void run(async()=>{await request(path+'/feedback','PUT',{...post.feedback,favorite:!post.feedback.favorite});await load();})}><Bookmark size={16}/> Save post</button>
        {post.authorId&&(['favorite','muted','trusted'] as const).map(key=><button className="button" aria-pressed={!!post.preferences[key]} key={key} onClick={()=>void run(async()=>{await request(`/authors/${post.namespace}/${post.authorId}/preferences`,'PUT',{...post.preferences,[key]:!post.preferences[key]});await load();})}>
          {key==='favorite'?'Favorite author':key==='trusted'?post.preferences.trusted?'Remove author trust':'Trust this author':post.preferences.muted?'Unmute author':'Mute author'}
        </button>)}
      </div></section>
    </>}
  </Modal>;
}
