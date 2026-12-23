'use client';

import {Database,Radio} from 'lucide-react';
import Link from 'next/link';
import {useEffect,useState,type FormEvent} from 'react';
import {defaultWeights,collectorLabel,DEFAULT_POLL_SECONDS,X_MIN_POLL_SECONDS,type EmployerBoard,type BrowserAction,type CollectionCoverage,type LocalAccount,type MonitorStatus,type RequestUsage,type Settings,type Source,type SourceInfo} from '../../../packages/contracts/index';
import {label,monitoringLabel,nextCollection,request,statusTone,timestamp} from './client';
import {Mascot} from './mascot/mascot';
import {Modal,type ProfileSettings,type Run} from './workspace';
import {FreshnessFields,QualityFields} from './quality-controls';

export function SourcesPage({sources,monitor,reduced,run,busy}:{sources:SourceInfo[];monitor:MonitorStatus;reduced:boolean;run:Run;busy:boolean}) {
  const [importOpen,setImportOpen]=useState(false),[share,setShare]=useState(false);
  const [acknowledged,setAcknowledged]=useState(false);
  const local=sources.find(source=>source.id==='session');
  const boards=sources.find(source=>source.id==='ashby');
  const scan=boards?.coverage?.boards;
  const entries=boards?.directory??[];
  const enabled=entries.filter(b=>b.enabled);
  const saveDirectory=(rows:EmployerBoard[])=>run(()=>request('/sources/ashby/directory','PUT',
    rows.map(({provider,slug,enabled})=>({provider,slug,enabled}))), 'Employer directory updated.');
  const simulated=sources.find(source=>source.id==='mock');
  const select=(source:SourceInfo)=>void run(()=>request(`/sources/${source.id}/active`,'PUT'),`Selected ${collectorLabel[source.id]}.`);
  return <div className="stack">
    <div className="source-grid">
      {local&&<section className="panel form-stack">
        <div className="panel-heading"><div><h2>Local X Account</h2><p>Sign in directly on X in a separate desktop window.</p></div><span className="stat-icon"><Database size={18}/></span></div>
        <dl className="fields">
          <div><dt>Automatic collection</dt><dd>{local.collectionPermission===false?'Off':local.status==='Unsupported'?'Unavailable':local.status}</dd></div>
          <div><dt>Monitoring state</dt><dd>{local.collectionPermission===false?'Not enabled':local.status==='Unsupported'?
            (local.browser?.available?'Collection unavailable':'Desktop app required'):!local.active?'Not selected':monitoringLabel(monitor)}</dd></div>
          <SourceStats source={local} collecting={local.active&&monitor.status==='Collecting'}/>
          <div><dt>Manually saved posts</dt><dd>{local.manualPosts??0}</dd></div>
        </dl>
        <details className="explain"><summary>Advanced · request usage and collection</summary>
          <dl className="fields"><RequestUsageFields usage={local.requestUsage}/>
            <div><dt>Collection engine</dt><dd>{local.pythonWorker??'Unavailable'}</dd></div>
          </dl>
          <CoverageFields coverage={local.coverage}/>
        </details>
        {local.status==='Unsupported'&&<p className="warning">Automatic X collection requires X authorization. You can still share or import posts manually.</p>}
        {local.collectionPermission!==undefined&&<div className="explain form-stack">
          {local.collectionPermission===false&&<>
            <p>Enable automatic collection only for accounts X has authorized for automated reads using this integration.</p>
            <label className="check"><input type="checkbox" checked={acknowledged} onChange={e=>setAcknowledged(e.target.checked)}/>
              I have permission from X to collect automatically from the accounts I connect.</label>
          </>}
          <div className="actions">
            <button type="button" className="button" disabled={busy||(!local.collectionPermission&&!acknowledged)} onClick={()=>void run(async()=>{
              await request('/sources/session/permission','PUT',{enabled:!local.collectionPermission});
              setAcknowledged(false);
            },local.collectionPermission?'Automatic X collection turned off.':'Permission saved. Connect an authorized account to continue.')}>
              {local.collectionPermission?'Turn off automatic collection':'Allow automatic collection'}
            </button>
          </div>
        </div>}
        {local.status==='Rate limited'&&<p className="warning">Collection is rate limited. See the next scheduled check.</p>}
        {local.error&&<p className="warning">Check the account status below before collecting again.</p>}
        {local.accounts&&local.browser?.available&&<AccountManager accounts={local.accounts} busy={busy} run={run}/>}
        {local.browser&&!local.browser.available&&<p className="subtle">Available in the desktop app</p>}
        <div className="actions">
          {local.configured && (
            <button
              className="button"
              disabled={busy || local.active}
              onClick={() => select(local)}
            >
              {local.active ? 'Selected' : 'Use Local X Account'}
            </button>
          )}

          <button className="button" disabled={busy} onClick={() => setShare(true)}>
            Share selected X post
          </button>

          <button className="button" disabled={busy} onClick={() => setImportOpen(true)}>
            Import posts
          </button>

          {!!local.manualPosts && (
            <Link className="button" href="/feed/?collector=manual">
              View manual posts
            </Link>
          )}
        </div>
      </section>}
      {boards&&<section className="panel form-stack">
        <div className="panel-heading"><div><h2>Employer boards</h2><p>Public employer listings · {boards.status}</p></div><span className="stat-icon"><Radio size={18}/></span></div>
        <p className="subtle">{enabled.length} enabled · {boards.capabilities.join(' · ')}</p>
        <p>Checks run on your monitoring schedule, at most every 45 minutes for Ashby, 90 for Greenhouse and 135 for Lever. Watchlist matching stays local.</p>
        <details className="explain"><summary>Manage employer boards ({entries.length})</summary>
          <form className="actions" onSubmit={async e=>{
            e.preventDefault();
            const form=e.currentTarget,data=new FormData(form);
            if(await saveDirectory([...entries,{provider:data.get('provider') as EmployerBoard['provider'],slug:String(data.get('slug')),enabled:true}]))form.reset();
          }}>
            <label>Provider<select name="provider">{boards.capabilities.map(p=><option key={p}>{p}</option>)}</select></label>
            <label>Board name<input name="slug" required maxLength={40} pattern="[a-zA-Z0-9\-]+" placeholder="e.g. supabase"/></label>
            <button className="button" disabled={busy||entries.length>=150}>Add board</button>
          </form>
          <p className="subtle">Use the exact board name from the public URL. Changes take effect on the next check. Removing a board keeps its history.</p>
          <div style={{maxHeight:350,overflowY:'auto'}}>{entries.map((b,i)=><div className="preference-row" key={b.provider+b.slug}>
            <label><input type="checkbox" checked={b.enabled} disabled={busy} onChange={()=>void saveDirectory(entries.map(row=>row===b?{...b,enabled:!b.enabled}:row))}/> {b.slug} · {b.provider}</label>
            <small>{b.error??(b.last?b.listed+' listed · '+timestamp(b.last):'Unchecked')}</small>
            <button className="text-link" disabled={busy} onClick={()=>void saveDirectory(entries.filter((_,j)=>i!==j))}>Remove</button>
          </div>)}</div>
        </details>
        <p className="subtle">No X account or API key is used.</p>
        <dl className="fields">
          <SourceStats source={boards} collecting={boards.active&&monitor.status==='Collecting'}/>
          {scan&&<>
            <div><dt>Last check</dt><dd>{scan.checked} boards · {scan.listed} listings</dd></div>
            <div><dt>Watchlist matches</dt><dd>{scan.matched} matched · {scan.added} new</dd></div>
            <div><dt>Listing changes</dt><dd>{scan.changed} updated · {scan.withdrawn} removed</dd></div>
          </>}
        </dl>
        <p className="subtle">Freshness uses the earliest posting date seen. Lever supplies creation time. Check pay and eligibility on the application page.</p>
        {boards.error&&<p className="warning">{boards.error}</p>}
        <div className="actions">
          <button className="button primary" disabled={busy||boards.active} onClick={()=>select(boards)}>{boards.active?'Selected':'Use employer boards'}</button>
          <Link className="button" href="/feed/?collector=ashby&view=collected">View listings</Link>
          <Link className="button" href="/feed/?collector=ashby&view=older">Older listings</Link>
        </div>
      </section>}
      {simulated&&<section className="panel form-stack">
        <div className="panel-heading"><div><h2>Simulated</h2><p>Test watchlists, ranking, and alerts with seeded example posts.</p></div><span className="stat-icon"><Radio size={18}/></span></div>
        <dl className="fields"><SourceStats source={simulated} collecting={simulated.active&&monitor.status==='Collecting'}/></dl>
        <div className="actions">
          <button className="button" disabled={busy||simulated.active} onClick={()=>select(simulated)}>{simulated.active?'Selected':'Use Simulated'}</button>
          <button className="button" disabled={busy||!simulated.active} onClick={()=>void run(()=>request('/sources/mock/replay','POST'),'Simulation queued.')}>Replay simulation</button>
        </div>
      </section>}
    </div>
    <section className="panel form-stack">
      <div className="panel-heading"><div><h2>Monitoring</h2><p>{collectorLabel[monitor.source]} · {monitoringLabel(monitor)}</p></div><Mascot mode={monitor.error?'ERROR':'IDLE'} reduced={reduced}/></div>
      {(monitor.error||monitor.gap)&&<p className="warning">{monitor.gap??monitor.error}</p>}
      <dl className="fields"><div><dt>Polling interval</dt><dd>{monitor.intervalSeconds} seconds</dd></div></dl>
      <Link className="text-link" href="/settings/">Change frequency</Link>
    </section>
    {share&&<SharePost busy={busy} close={()=>setShare(false)} run={run}/>}
    {importOpen&&<ImportPosts busy={busy} close={()=>setImportOpen(false)} run={run}/>}
  </div>;
}

function AccountManager({accounts,busy,run}:{accounts:LocalAccount[];busy:boolean;run:Run}){
  const [remove,setRemove]=useState<LocalAccount|null>(null);
  return <section className="stack" aria-label="X accounts">
    <div className="actions"><h3>X accounts ({accounts.length}/5)</h3>
      <button className="button" disabled={busy||accounts.length>=5} onClick={()=>void run(()=>request('/accounts','POST'))}>Add account</button>
    </div>
    {accounts.map((account,index)=><AccountCard key={account.id} account={account} index={index} busy={busy} run={run} remove={()=>setRemove(account)}/>)}
    {remove&&<Modal title="Remove X account" close={()=>setRemove(null)}>
      <p>This clears the selected browser session and pauses its assigned watchlists. Collected posts and alerts stay in your local history.</p>
      <div className="actions"><button type="button" className="button" onClick={()=>setRemove(null)}>Cancel</button>
        <button type="button" className="button danger" disabled={busy}
          onClick={async()=>{if(await run(()=>request('/accounts/'+remove.id,'DELETE',{confirm:true}),'X account removed.'))setRemove(null);}}>Remove account</button>
      </div>
    </Modal>}
  </section>;
}

function collectionDescription(account:LocalAccount){
  if(!account.enabled)return 'Disabled';
  if(account.collection==='Unsupported')return 'Live collection unavailable';
  if(account.collection==='Rate limited'){
    if(account.issue==='capacity-exhausted')return 'Waiting for request capacity';
    if(account.issue==='upstream-rate-limited')return 'Upstream rate limit';
    return 'Rate limited';
  }
  if(account.collection==='Temporarily unavailable'){
    if(account.issue==='worker-timeout'||account.issue==='collection-timeout')return 'Worker timed out';
    if(account.issue==='worker-output-limit')return 'Worker response too large';
    if(account.issue==='upstream-network-failure')return 'Network unavailable';
    if(account.issue?.startsWith('worker-'))return 'Temporary worker failure';
  }
  if(account.collection==='Connected')return account.lastSuccess?'Last search succeeded':'Awaiting first successful search';
  return account.collection;
}
function AccountCard({account,index,busy,run,remove}:{account:LocalAccount;index:number;busy:boolean;run:Run;remove:()=>void}){
  const [remember,setRemember]=useState(false);
  const browser=account.browser,path='/accounts/'+account.id;
  const legacy=account.id==='default';
  const action=(input:BrowserAction)=>void run(()=>request(legacy?'/sources/session/browser':path+'/browser','POST',input));
  return <section className="explain form-stack" aria-label={browser.status==='Connected'?'@'+browser.handle:'X account '+(index+1)}>
    <h4>{browser.status==='Connected'?'@'+browser.handle:'X account '+(index+1)}</h4>
    <dl className="fields">
      <div><dt>Browser sign-in</dt><dd>{browser.status==='Connected'?'Confirmed by you':browser.status}</dd></div>
      <div><dt>Collection health</dt><dd><span className={`status-pill${statusTone(account.enabled?account.collection:'Disabled')}`}>
        <span className="dot"/>{collectionDescription(account)}
      </span></dd></div>
      <div><dt>Local collection grant</dt><dd>{account.authorized?'Authorized locally':'Unavailable'}</dd></div>
      {account.lastSuccess&&<div><dt>Last successful search</dt><dd>{new Date(account.lastSuccess).toLocaleString()}</dd></div>}
    </dl>
    {account.enabled&&account.collection==='Temporarily unavailable'&&<p className="warning">Check your network and worker status. The next scheduled check can retry with the existing grant.</p>}
    {browser.status==='Profile confirmation required'&&<p>Open <strong>Profile</strong> in the X window. Confirm when you see <strong>Edit profile</strong>.</p>}
    {browser.status==='Verification required'&&<p className="warning">Complete verification directly in the X window.</p>}
    {browser.status==='Connected'&&account.collection==='Reconnect required'&&<p className="warning">Reconnect collection using your saved X sign-in.</p>}
    {browser.persistent?<p className="subtle">Browser session saved on this device.</p>:
      <label className="check"><input type="checkbox" checked={remember} onChange={event=>setRemember(event.target.checked)}/> Remember my sign-in on this device</label>}
    <div className="actions">
      <button className="button primary" disabled={busy} onClick={()=>action({action:'open',remember})}>{browser.status==='Disconnected'?'Open X sign-in':'Open X account window'}</button>
      <button className="button" disabled={busy} onClick={()=>action({action:'check'})}>Check browser session</button>
      {browser.status==='Profile confirmation required'&&<button className="button" disabled={busy} onClick={()=>action({action:'confirm'})}>Confirm my X profile</button>}
      {browser.status==='Connected'&&account.collection!=='Unsupported'&&account.enabled&&<button className="button" disabled={busy}
        onClick={()=>void run(()=>request(legacy?'/sources/session/connect':path+'/connect','POST'),'X collection session configured.')}>
        {account.collection==='Connected'?'Verify collection again':['Session expired','Reconnect required'].includes(account.collection)?'Reconnect collection':'Enable collection'}
      </button>}
      <button className="button" disabled={busy||browser.status==='Disconnected'} onClick={()=>action({action:'disconnect'})}>Disconnect browser</button>
      <button className="button" disabled={busy} onClick={()=>void run(()=>request(path,'PATCH',{enabled:!account.enabled}))}>{account.enabled?'Disable account':'Enable account'}</button>
      <button className="button danger" disabled={busy} onClick={remove}>Remove account</button>
    </div>
  </section>;
}

function SourceStats({source,collecting}:{source:SourceInfo;collecting:boolean}) {
  return <>
    <div><dt>Last successful collection</dt><dd>{timestamp(source.lastSuccess)}</dd></div>
    <div><dt>Next scheduled collection</dt><dd>{nextCollection(source.nextDue,collecting,source.requestUsage?.heldUntil)}</dd></div>
    <div><dt>Collected posts</dt><dd>{source.postCount} retained</dd></div>
    {source.coverage?.report&&<div><dt>Last search</dt><dd>{source.coverage.report.outcome} · {source.coverage.report.newPosts} new</dd></div>}
  </>;
}

export function RequestUsageFields({usage}:{usage?:RequestUsage}) {
  if(!usage)return null;
  const names:Record<string,string>={search:'Search pages',support:'Supporting requests',lookup:'Engagement refresh',following:'Following sync',profile:'Session checks',retry:'Repeated requests',other:'Other',earlier:'Before breakdown'};
  return <>
    <div><dt>Requests in the last hour</dt><dd>{usage.hour.used} / {usage.hour.limit}</dd></div>
    <div><dt>Requests in the last 24 hours</dt><dd>{usage.day.used} / {usage.day.limit}</dd></div>
    {Object.entries(usage.operations??{}).map(([key,count])=><div key={key}><dt>{names[key]??'Other'} · 24h</dt><dd>{count}</dd></div>)}
    {usage.heldUntil!==null&&<div><dt>Request hold until</dt><dd>{timestamp(usage.heldUntil)}</dd></div>}
  </>;
}

export function CoverageFields({coverage}:{coverage?:CollectionCoverage}) {
  if(!coverage)return null;
  const {report:r,efficiency:e}=coverage;
  return <dl className="fields">
    <div><dt>Last attempt</dt><dd>{timestamp(coverage.lastAttempt)}</dd></div>
    {r?<><div><dt>Search outcome</dt><dd>{r.outcome} · {r.pages}/{r.attempts} pages received</dd></div>
      <div><dt>Search cost</dt><dd>{r.requests} requests · {Object.entries(r.operations??{}).map(([k,v])=>v+' '+k).join(' · ')}</dd></div>
      <div><dt>Raw results</dt><dd>{r.raw} · {r.repeated} repeats · {r.invalid} expired, invalid or discarded</dd></div>
      <div><dt>Unique records</dt><dd>{r.newPosts} new · {r.known} known ({r.updated} updated)</dd></div>
      <div><dt>Watchlist matches</dt><dd>{r.matches} across {r.known+r.newPosts-r.unmatched} posts</dd></div>
      <div><dt>Outside results</dt><dd>{r.unmatched} unmatched · {r.spam} spam or promotional · {r.grouped} grouped · {r.ineligible} ineligible or filtered</dd></div>
      <div><dt>Eligible in batch</dt><dd>{r.review} for review · {r.recommended} recommended · {r.lowConfidence??0} low confidence</dd></div>
      <div><dt>Account query coverage</dt><dd>{r.covered} of {r.total} batches checked</dd></div></>:
      <div><dt>Latest attempt</dt><dd>{coverage.posts} observations · {coverage.pages} batches</dd></div>}
    {!!e?.requests&&<div><dt>Last {e.cycles} searches</dt><dd>{(e.unique/e.requests).toFixed(2)} new · {(e.recommended/e.requests).toFixed(2)} new recommended per request</dd></div>}
    <div><dt>Oldest covered</dt><dd>{timestamp(coverage.oldest)}</dd></div>
    <div><dt>Newest covered</dt><dd>{timestamp(coverage.newest)}</dd></div>
  </dl>;
}


function SharePost({busy,close,run}:{busy:boolean;close:()=>void;run:Run}) {
  const [url,setUrl]=useState(''),[excerpt,setExcerpt]=useState(''),[consent,setConsent]=useState(false),[postId,setPostId]=useState('');
  const [language,setLanguage]=useState('');
  return <Modal title="Share a selected X post" close={close}>
    <p>Paste a permalink and excerpt to match it against your watchlists. Manual posts are saved on this device and never trigger alerts.</p>
    {postId?<Link className="button primary" href={`/feed/?collector=manual&post=${encodeURIComponent(postId)}&source=x`}>View saved post</Link>:
      <form className="form-stack" onSubmit={e=>{e.preventDefault();void run(async()=>{
        const post=await request<{id:string}>('/posts/share','POST',{url,excerpt,language:language.trim()||undefined,consent});
        setPostId(post.id);
      },'Selected post saved locally.');}}>
        <label>X post permalink<input type="url" required maxLength={600} value={url} onChange={e=>setUrl(e.target.value)}/></label>
        <label>Selected excerpt<textarea required maxLength={5000} value={excerpt} onChange={e=>setExcerpt(e.target.value)}/></label>
        <label>Language code (optional)<input placeholder="en" maxLength={3} pattern="[A-Za-z]{2,3}" value={language} onChange={e=>setLanguage(e.target.value)}/></label>
        <label className="check"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/> I choose to store this excerpt locally.</label>
        <button className="button primary" disabled={busy||!consent}>Save selected post</button>
      </form>}
  </Modal>;
}

const examplePosts=encodeURIComponent(JSON.stringify([
  {url:'https://x.com/i/web/status/1234',text:'SQLite release candidate',author:'example',language:'en',metrics:{likes:10}},
],null,2));

function ImportPosts({busy,close,run}:{busy:boolean;close:()=>void;run:Run}) {
  const [file,setFile]=useState<File|null>(null),[consent,setConsent]=useState(false);
  const [result,setResult]=useState<{saved:number;skipped:number}|null>(null);
  return <Modal title="Import X posts" close={close}>
    <p>Choose a Smart Monitor JSON file or a twscrape JSONL export with up to 50 posts and a maximum size of 60 KB. Imports are matched locally and never trigger alerts.</p>
    <p><a href={`data:application/json;charset=utf-8,${examplePosts}`} download="smart-monitor-posts.example.json">Download JSON example</a></p>
    <form className="form-stack" onSubmit={event=>{event.preventDefault();void run(async()=>{
      if(!file||file.size>60*1024)throw new Error('Choose a JSON or JSONL file up to 60 KB.');
      const text=await file.text();
      if(file.name.toLowerCase().endsWith('.jsonl')){
        setResult(await request('/posts/import','POST',{twscrape:text,consent}));
      }else{
        let posts:unknown;
        try {posts=JSON.parse(text);}
        catch {throw new Error('The selected JSON file must contain a valid array.');}
        setResult(await request('/posts/import','POST',{posts,consent}));
      }
    });}}>
      <label>Post file<input type="file" accept=".json,.jsonl,application/json,application/x-ndjson" required onChange={event=>{
        setFile(event.target.files?.[0]??null);
        setResult(null);
      }}/></label>
      <label className="check"><input type="checkbox" checked={consent} onChange={event=>setConsent(event.target.checked)}/> I choose to store these posts on this device.</label>
      <button className="button primary" disabled={busy||!consent||!file}>Import selected file</button>
    </form>
    {result&&<p role="status">{result.saved} saved{result.skipped? ` · ${result.skipped} skipped because they were removed`:''}</p>}
    {!!result?.saved&&<Link className="button" href="/feed/?collector=manual">View manual posts</Link>}
  </Modal>;
}

type Preference = {namespace:Source;id:string;handle:string|null;muted:boolean;favorite:boolean;trusted:boolean};
export function SettingsPage({settings,run,busy,localX,localSource}:{localSource?:SourceInfo;settings:ProfileSettings;run:Run;busy:boolean;localX:boolean}) {
  const minimum=localX?X_MIN_POLL_SECONDS:60;
  const [draft,setDraft]=useState({...settings,intervalSeconds:Math.max(minimum,settings.intervalSeconds)}),[important,setImportant]=useState(settings.importantTerms.join(', '));
  const [authors,setAuthors]=useState<Preference[]>([]),[feedback,setFeedback]=useState(''),[confirmation,setConfirmation]=useState('');
  const [notificationTest,setNotificationTest]=useState('');
  const [erase,setErase]=useState<{nonce:string;profile:string;posts:number;lists:number}|null>(null),[erased,setErased]=useState(false);
  useEffect(()=>{void request<Preference[]>('/authors/preferences').then(setAuthors).catch(e=>setFeedback(e.message));},[]);
  const [clearing,setClearing]=useState(false);
  const exportData=()=>run(async()=>{
    const data=await request('/data/export');
    const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
    const a=document.createElement('a');a.href=url;a.download='smart-monitor-settings.json';a.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  });
  const set=<K extends keyof Settings>(key:K,value:Settings[K])=>setDraft({...draft,[key]:value});
  async function save(event:FormEvent) {
    event.preventDefault();
    const {revision,...state}=draft;
    await run(async()=>{
      const result=await request<ProfileSettings>('/settings','PATCH',{...state,importantTerms:important.split(',').map(v=>v.trim()).filter(Boolean)},revision);
      setDraft(result);
    },'Settings saved.');
  }
  if(erased)return <section className="panel empty"><h2>Local profile erased</h2><p>Reopen Smart Monitor to start a new session.</p></section>;
  return <div className="stack">
    <form className="stack" onSubmit={save}>
      <section className="panel form-stack"><h2>General</h2><div className="form-grid">
        <label>Alert delivery<select value={draft.alerts??'all'} onChange={e=>set('alerts',e.target.value as Settings['alerts'])}>
          <option value="all">All eligible matches</option><option value="important">Important matches only</option>
          <option value="summary">Daily summary in Notifications</option><option value="off">Off</option>
        </select></label>
        <label className="check"><input type="checkbox" checked={draft.reduceMotion} onChange={e=>set('reduceMotion',e.target.checked)}/> Reduce motion</label>
        <label className="check"><input type="checkbox" disabled={draft.alerts==='summary'||draft.alerts==='off'} checked={draft.nativeNotifications} onChange={e=>set('nativeNotifications',e.target.checked)}/> Desktop notifications</label>
        <label className="check"><input type="checkbox" disabled={draft.alerts==='off'} checked={draft.digest} onChange={e=>set('digest',e.target.checked)}/> Daily digest of feed-only matches, including unverified leads</label>
        <label className="check"><input type="checkbox" checked={draft.simulatedNotifications} onChange={e=>set('simulatedNotifications',e.target.checked)}/> Allow desktop notifications for simulated posts</label>
        <label className="check"><input type="checkbox" checked={draft.quiet.enabled} onChange={e=>set('quiet',{...draft.quiet,enabled:e.target.checked})}/> Enable quiet hours</label>
        {draft.quiet.enabled&&<><label>Quiet hours start<input type="time" required value={draft.quiet.start} onChange={e=>set('quiet',{...draft.quiet,start:e.target.value})}/></label>
        <label>Quiet hours end<input type="time" required value={draft.quiet.end} onChange={e=>set('quiet',{...draft.quiet,end:e.target.value})}/></label>
        <label>Alert time zone<input required value={draft.quiet.zone} onChange={e=>set('quiet',{...draft.quiet,zone:e.target.value})}/>
          <small>Use a region and city, such as Asia/Kolkata, or UTC.</small></label></>}
      </div><button type="button" className="button" disabled={busy} onClick={()=>void run(async()=>{
        setNotificationTest('');
        const {result}=await request<{result:string}>('/notifications/test','POST');
        setNotificationTest(result==='submitted'?'Submitted to the operating system. Check that the notification appeared.':'The operating system did not accept the test notification.');
      })}>Send test notification</button>
      {notificationTest&&<p role="status">{notificationTest}</p>}
      <p className="subtle">Closing the window keeps monitoring in the tray. Use Launch at login there to start automatically.</p></section>
      <section className="panel form-stack"><div className="panel-heading"><h2>Monitoring</h2><Link className="text-link" href="/sources/">Manage accounts</Link></div>
        <label>Polling interval (seconds)<input type="number" min={minimum} max={3600} required value={draft.intervalSeconds} onChange={e=>set('intervalSeconds',+e.target.value)}/>
          <small className="subtle">{+(draft.intervalSeconds/60).toFixed(1)} minutes · Default {DEFAULT_POLL_SECONDS} seconds · Minimum {minimum} seconds</small>
        </label>
        <FreshnessFields value={draft.freshness} change={value=>set('freshness',value)}/>
        <QualityFields value={draft.quality} change={value=>set('quality',value)}/>
      </section>
      <section className="panel form-stack"><div className="panel-heading"><h2>Preferences</h2><Link className="text-link" href="/watchlists/">Roles, skills and requirements</Link></div>
        <label>Important terms, separated by commas<input value={important} onChange={e=>setImportant(e.target.value)}/></label>
      </section>
      <details className="panel advanced"><summary>Advanced · ranking and optional requests</summary><div className="form-stack">
        <label>Daily notification cap<input type="number" min={0} max={1000} value={draft.dailyCap} onChange={e=>set('dailyCap',+e.target.value)}/></label>
        <p className="subtle">Automatic skips optional X requests when all active watchlists check vacancies. Older post previews can expire after 24 hours.</p>
        <div className="form-grid">{(['followingSync','engagementRefresh'] as const).map(key=><label key={key}>{key==='followingSync'?'Following sync':'Engagement refresh'}<select value={String(draft[key]??'auto')} onChange={e=>set(key,e.target.value==='auto'?null:e.target.value==='true')}>
          <option value="auto">Automatic</option><option value="true">On</option><option value="false">Off</option>
        </select></label>)}</div>
        <h3>Collection history</h3>
        <dl className="fields"><RequestUsageFields usage={localSource?.requestUsage}/></dl>
        <CoverageFields coverage={localSource?.coverage}/>
        <label className="check"><input type="checkbox" checked={!!draft.contextualRanking} onChange={e=>set('contextualRanking',e.target.checked)}/> Local context ranking</label>
        <p className="subtle">Compare topic cues on this device after eligibility checks. No model downloads.</p>
        <h3>Relevance weights</h3>
        <p className="subtle">Three or more ratings or saves influence similar posts from that author on the same watchlist. Set Feedback to zero to turn off that signal.</p>
        <button type="button" className="button" disabled={busy} onClick={()=>void run(()=>request('/learning/reset','POST',{}),'Learning reset. Saved posts, ratings and author choices kept.')}>Reset learned preferences</button>
        <button type="button" className="button" onClick={()=>set('weights',{...defaultWeights})}>Reset weights to defaults</button><div className="form-grid">{Object.entries(draft.weights).map(([key,value])=><label key={key}>{label(key)}<input type="number" min={key==='term'?1:0} max={100} value={value} onChange={e=>set('weights',{...draft.weights,[key]:+e.target.value})}/></label>)}</div>
      </div></details>
      <section className="panel form-stack"><h2>Privacy and data</h2><div className="form-grid">
        <label>Retention (days)<input type="number" min={1} max={90} value={draft.retentionDays} onChange={e=>set('retentionDays',+e.target.value)}/></label>
      </div>
        <label className="check"><input type="checkbox" checked={draft.officialEmbeds} onChange={e=>set('officialEmbeds',e.target.checked)}/> Offer official X embeds on request, where authorized</label>
        <div className="actions"><button type="button" className="button" disabled={busy} onClick={()=>void exportData()}>Export settings, lists and saved IDs</button>
          <button type="button" className="button" onClick={()=>setClearing(true)}>Clear unsaved history</button></div>
        <p className="subtle">Posts and watchlists are saved on this device. The local history database is not encrypted at rest.</p>
        <div><button className="button primary" type="submit" disabled={busy}>Save settings</button></div>
      </section>
    </form>
    {clearing&&<Modal title="Clear unsaved history" close={()=>{setClearing(false);setConfirmation('');}}>
      <p>Pause monitoring first. This permanently removes unsaved posts and their feedback. Saved posts, alert records, watchlists, accounts and request limits stay on this device.</p>
      <label>Type CLEAR<input value={confirmation} onChange={e=>setConfirmation(e.target.value)}/></label>
      <button className="button danger" disabled={busy||confirmation!=='CLEAR'} onClick={async()=>{
        setClearing(false);setConfirmation('');await run(()=>request('/data/clear-history','POST',{confirm:confirmation}),'Unsaved history cleared.');
      }}>Delete unsaved posts</button>
    </Modal>}
    <section className="panel form-stack"><h2>Author preferences</h2>{feedback&&<p className="warning">{feedback}</p>}
      {!authors.length?<p className="subtle">Trust, favorite, or mute an author from their post details.</p>:authors.map(author=><div className="preference-row" key={author.namespace+author.id}><strong>{author.handle?'@'+author.handle:author.id}</strong><span className="subtle">{author.namespace==='mock'?'Simulated':author.namespace==='ashby'?'Ashby':'X'}</span>
        <div className="actions">{(['favorite','muted','trusted'] as const).map(key=><button key={key} className="button" aria-pressed={author[key]} disabled={busy} onClick={()=>void run(async()=>{
          await request(`/authors/${author.namespace}/${author.id}/preferences`,'PUT',{favorite:author.favorite,muted:author.muted,trusted:author.trusted,[key]:!author[key]});
          setAuthors(await request('/authors/preferences'));
        })}>{key==='favorite'?(author.favorite?'Remove favorite':'Favorite'):key==='trusted'?(author.trusted?'Remove trust':'Trust'):(author.muted?'Unmute':'Mute')}</button>)}</div></div>)}
    </section>
    <section className="panel form-stack"><h2>Erase local profile</h2><p className="subtle">Remove this profile’s watchlists, posts, notifications, preferences, and saved X credentials.</p>
      <div><button className="button danger" onClick={()=>void run(async()=>setErase(await request('/data/erase-preview','POST')))}>Review erasure</button></div>
    </section>
    {erase&&<Modal title="Erase local profile" close={()=>{setErase(null);setConfirmation('');}}><p>{erase.posts} posts and {erase.lists} watchlists in <code>{erase.profile}</code>.</p>
      <p>Erasure also removes Smart Monitor’s migration recovery copies in this profile.</p>
      <label>Type ERASE to confirm<input value={confirmation} onChange={e=>setConfirmation(e.target.value)}/></label>
      <div className="actions section-actions"><button className="button danger" disabled={confirmation!=='ERASE'} onClick={async()=>{
        try {await request('/data/erase','POST',{nonce:erase.nonce,confirm:'ERASE'});setErase(null);setErased(true);}
        catch(error){setFeedback((error as Error).message);setErase(null);}
      }}>Erase profile</button></div>
    </Modal>}
  </div>;
}
