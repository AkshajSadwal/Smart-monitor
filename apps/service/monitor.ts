import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {normalize,isFresh,X_MIN_POLL_SECONDS,type Candidate,type CollectorId,type Match,type Metrics,type MonitorStatus,type Settings,type Source,type Watchlist} from '../../packages/contracts/index';
import {SourceManager,type Collector,type CommitPage} from '../../packages/collection-core/collector';
import {ashbyCollector} from './ashby';
import {simulatedCollector} from './simulated';
import {freshnessFilter,localTime,quietNow,scorePost} from './rank';
import {canonicalUrl,hash,json,type Store} from './storage';
import {notifyNative,type Notify} from './notifier';
import {encodeBatch} from './context';
import {assessQuality,cacheQuality,refreshAuthorQuality} from './quality';

import type {ListingReview} from './internship';

const minute=60_000;
function optionalWork(source:CollectorId,lists:Watchlist[],enabled?:boolean|null){
  return source!=='session'||(enabled??lists.some(list=>!list.jobs&&!list.remoteInternship));
}
function alertAllowed(settings:Settings,match:Match){
  if(settings.alerts==='off'||settings.alerts==='summary'||match.classification==='silent')return false;
  return settings.alerts!=='important'||match.classification==='immediate'||match.classification==='delayed';
}
export class Monitor {
  readonly events = new EventEmitter();
  private timer?:NodeJS.Timeout;
  private flight?:Promise<void>;
  private controller?:AbortController;
  private collecting?:CollectorId;
  readonly sources:SourceManager;
  private running=false;
  private nextCleanupAt=0;
  constructor(readonly store:Store,readonly clock=Date.now,readonly notify:Notify=notifyNative,readonly activate?:(source:Source,id:string,original:string|null)=>void,...collectors:Collector[]) {
    if(!collectors.some(c=>c.id==='ashby'))collectors.push(ashbyCollector(store));
    this.sources=new SourceManager(simulatedCollector(store),...collectors);
    this.events.setMaxListeners(0);
  }
  get status():MonitorStatus {
    const row=this.store.active;
    const collector=this.sources.get(row.id);
    const due=this.pollDue(row.id);
    const collecting=this.collecting===row.id;
    const state=collecting?'Collecting':collector?.availabilityStatus??row.status;
    return {paused:this.store.paused,source:row.id,status:this.store.paused?'Paused':state,
      lastSuccess:row.last_success_at,nextDue:this.store.paused||collecting||!Number.isFinite(due)||due===Number.MAX_SAFE_INTEGER||!this.store.lists.some(l=>l.enabled)?null:Math.max(this.clock(),due),
      error:row.error_code,gap:row.gap,intervalSeconds:this.intervalSeconds(row.id),coverage:this.store.coverage(row.id)};
  }
  private intervalSeconds(source:CollectorId){return Math.max(source==='session'?X_MIN_POLL_SECONDS:source==='ashby'?900:60,this.store.settings.intervalSeconds);}
  private pollDue(source:CollectorId) {
    const collector=this.sources.get(source);
    return collector?Math.max(this.store.value(`next:${source}`,0),collector.nextAllowedAt??0,collector.nextPollAt??0):Infinity;
  }
  signal(...names:string[]) { for (const name of names) this.events.emit('change',name); }
  start() { this.running=true;this.wake(); }
  wake() {
    if (this.timer) clearTimeout(this.timer);
    this.timer=undefined;
    if (!this.running || this.flight) return;
    if(this.store.paused){
      this.timer=setTimeout(()=>void this.tick(),Math.max(100,this.nextCleanupAt-this.clock()));
      this.timer.unref();
      return;
    }
    const source=this.store.active.id;
    const collector=this.sources.get(source);
    const alert=this.store.get<{due:number|null}>("SELECT min(due_at) AS due FROM monitoring_jobs WHERE collector=? AND type='alert'",source)?.due;
    const recheck=this.store.get<{due:number|null}>("SELECT min(due_at) AS due FROM monitoring_jobs WHERE collector=? AND type='recheck'",source)?.due;
    const lists=this.store.lists.filter(l=>l.enabled);
    const poll=lists.length?this.pollDue(source):Infinity;
    const lookup=collector?.lookup&&lists.length&&optionalWork(source,lists,this.store.settings.engagementRefresh)?Math.max(recheck??Infinity,collector.nextAllowedAt??0,collector.nextLookupAt??0):Infinity;
    const due=Math.min(poll,alert??Infinity,lookup,this.nextCleanupAt);
    const timeout=Math.min(Math.max(100,due-this.clock()),60_000);
    this.timer=setTimeout(()=>void this.tick(),timeout);
    this.timer.unref();
  }
  invalidate() {
    this.controller?.abort();
    this.store.run('UPDATE data_sources SET generation=generation+1 WHERE active=1');
    this.wake();
  }
  pause(value:boolean) {
    if (this.store.paused!==value) {
      this.store.set('paused',value);
      if (value) {
        this.store.run("DELETE FROM monitoring_jobs WHERE type='alert'");
      }
      else this.store.set(`next:${this.store.active.id}`,this.clock());
      this.invalidate();
    }
    this.signal('overview.changed','source.changed');
    return this.status;
  }
  async stop() {
    this.running=false;
    if (this.timer) clearTimeout(this.timer);
    this.controller?.abort();
    await this.flight;
  }
  tick() {
    if (this.flight) return this.flight;
    const controller=new AbortController();
    this.controller=controller;
    this.flight=this.cycle(controller.signal).catch(()=>{
      if (!controller.signal.aborted) {
        this.store.run("UPDATE data_sources SET status='Backoff',error_code='COLLECTION_ERROR' WHERE active=1");
        this.store.set(`next:${this.store.active.id}`,this.clock()+minute);
        this.signal('source.changed');
      }
    }).finally(()=>{this.flight=undefined;this.controller=undefined;this.wake();});
    return this.flight;
  }
  private async cycle(signal:AbortSignal) {
    const now=this.clock(), source=this.store.active.id, settings=this.store.settings;
    const collector=this.sources.get(source);
    if (now>=this.nextCleanupAt) this.cleanup(now,settings);
    if (this.store.paused) return;
    this.expireReviews(now);
    const lists=this.store.lists.filter(l=>l.enabled);
    if(source==='session')this.backfillQuality(lists,now);
    if (lists.length && collector && now>=this.pollDue(source)) {
      const next=now+1000*this.intervalSeconds(source);
      this.store.changeCoverage(source,{lastAttempt:now,pages:0,posts:0,report:undefined});
      this.collecting=source;
      this.signal('overview.changed','source.changed');
      const success=await collector.collect(lists,now,signal,this.commit(source,lists,signal)).finally(()=>{this.collecting=undefined;});
      if (signal.aborted) return;
      if (success) this.success(source,now,next);
      else if (this.store.value(`next:${source}`,0)<=now) this.store.set(`next:${source}`,next);
      if(success&&!signal.aborted&&collector.refreshSignals&&optionalWork(source,lists,settings.followingSync)){
        const key=source+':signals',before=this.store.value(key,null);
        await collector.refreshSignals(now,signal);
        if(!signal.aborted&&JSON.stringify(before)!==JSON.stringify(this.store.value(key,null)))this.rerankStored(undefined,'x');
      }
      this.signal('posts.changed','overview.changed','source.changed');
    }
    if (signal.aborted) return;
    if(lists.length&&optionalWork(source,lists,settings.engagementRefresh)&&now>=Math.max(collector?.nextAllowedAt??0,collector?.nextLookupAt??0))await this.recheck(source,collector,lists,now,signal);
    if (signal.aborted) return;
    for (const job of this.store.jobs('alert',source,now)) {
      if (signal.aborted || this.store.paused) break;
      const alert=this.store.db.transaction(()=>this.decide(job.namespace,job.post_id,job.id,now,settings,lists,job.due_at))();
      if (alert) this.deliver(alert);
    }
    if(!signal.aborted)this.digest(source,lists,now,settings);
  }
  private commit(source:CollectorId,lists:Watchlist[],signal:AbortSignal):CommitPage {
    return (posts,historical,key,state)=>{
      if (signal.aborted||this.store.active.id!==source||this.store.paused)return;
      const now=this.clock();
      this.store.db.transaction(()=>{
        if(this.store.settings.contextualRanking)encodeBatch(posts.map(p=>p.text));
        for (const post of posts) this.ingest({...post,collector:source},lists,now,false,historical);
        if(key)this.store.set(key,state);
        if(posts.length||source==='mock'){
          const coverage=this.store.coverage(source);
          const times=posts.flatMap(post=>post.createdAt===null?[]:[post.createdAt]);
          this.store.changeCoverage(source,{pages:coverage.pages+1,posts:coverage.posts+posts.length,
            ...(times.length?{oldest:Math.min(coverage.oldest??Infinity,...times),newest:Math.max(coverage.newest??0,...times)}:{})});
        }
      })();
      if(posts.length) {
        this.store.run('UPDATE data_sources SET last_success_at=? WHERE id=?',now,source);
        this.signal('posts.changed','overview.changed','source.changed');
        this.wake();
      } else if(!key)this.signal('source.changed','overview.changed');
    };
  }
  private success(source:CollectorId,now:number,next:number) {
    this.store.set(`next:${source}`,next);
    this.store.run("UPDATE data_sources SET status=CASE WHEN status='Connected' THEN status ELSE 'Polling' END,last_success_at=?,error_code=NULL WHERE id=?",now,source);
  }
  ingest(post:Candidate,lists:Watchlist[],now:number,recheck:boolean,historical:boolean) {
    if(post.namespace==='x'){
      if(this.store.blockedX(post.id)||this.store.blockedX(post.canonicalId))return;
      const existing=this.store.get<{id:string}>('SELECT id FROM posts WHERE namespace=? AND canonical_id=? ORDER BY first_seen_at,id LIMIT 1',post.namespace,post.canonicalId);
      if(existing)post={...post,id:existing.id};
      if(post.collector==='manual'){
        const saved=this.store.row('x',post.id);
        if(saved?.text&&!saved.observation.startsWith('manual:')){
          this.store.provenance(post);
          return post.id;
        }
      }
    }
    const newAccount=post.collectionAccount&&!this.store.get('SELECT 1 FROM account_posts WHERE namespace=? AND post_id=? AND slot=?',post.namespace,post.id,post.collectionAccount);
    const persisted=this.store.persist(post,now);
    if(persisted||newAccount||post.collector==='manual'){
      this.rank(post.namespace,post.id,lists,now,recheck,historical,false,post);
    }
    return post.id;
  }
  rerank(namespace:Source,id:string,authorId:string|null,now=this.clock()) {
    const rows=authorId?this.store.all<{id:string}>('SELECT id FROM posts WHERE namespace=? AND author_id=?',namespace,authorId):[{id}];
    this.rerankRows(rows.map(row=>({...row,namespace})),now);
  }
  reprocessInternships(preserveAlerts=false){
    const now=this.clock(),lists=this.store.lists.filter(l=>l.enabled&&(l.jobs||l.remoteInternship));
    if(!lists.length)return;
    this.store.db.transaction(()=>{
      const posts=this.store.all<{id:string}>("SELECT id FROM posts WHERE namespace='x' AND text IS NOT NULL ORDER BY first_seen_at,id");
      for(const post of posts)this.rank('x',post.id,lists,now,false,true,false);
      if(preserveAlerts)return;
      for(const list of lists){
        this.store.run(`UPDATE notifications AS n SET read_at=coalesce(read_at,?),reason='Obsolete · eligibility was not verified'
          WHERE namespace='x' AND list_id=? AND post_id IS NOT NULL AND NOT EXISTS(
            SELECT 1 FROM scores s WHERE s.namespace=n.namespace AND s.post_id=n.post_id AND s.list_id=n.list_id
            AND json_extract(s.explanation,'$.eligibility.state')='VERIFIED' AND json_extract(s.explanation,'$.quality.filtered') IS NULL)`,now,list.id);
      }
    })();
  }
  expireReviews(now:number){
    if(!this.store.get("SELECT 1 FROM watchlists WHERE enabled=1 AND (json_extract(rule_json,'$.jobs') IS NOT NULL OR json_extract(rule_json,'$.remoteInternship')=1) LIMIT 1"))return;
    const rows=this.store.all<{namespace:Source;id:string;missing:number}>(`SELECT DISTINCT s.namespace,s.post_id id,p.text IS NULL missing FROM scores s
      JOIN watchlists w ON w.id=s.list_id AND w.enabled=1 JOIN posts p ON p.namespace=s.namespace AND p.id=s.post_id
      WHERE json_extract(s.explanation,'$.eligibility.validUntil')<=?
      AND json_extract(s.explanation,'$.eligibility.state')!='REJECTED'`,now);
    if(!rows.length)return;
    this.rerankRows(rows.filter(r=>!r.missing),now);
    if(!rows.some(r=>r.missing))return;
    // Text can expire before the review does. Never leave an expired approval in the shortlist.
    this.store.run(`UPDATE scores SET explanation=json_set(explanation,'$.eligibility.state','NEEDS VERIFICATION',
      '$.eligibility.reasons',json_array('Listing review expired'),'$.classification','silent',
      '$.suppression','Listing review expired','$.eligibility.validUntil',NULL) WHERE json_extract(explanation,'$.eligibility.state')!='REJECTED'
      AND json_extract(explanation,'$.eligibility.validUntil')<=? AND EXISTS(
        SELECT 1 FROM posts p WHERE p.namespace=scores.namespace AND p.id=scores.post_id AND p.text IS NULL)`,now);
  }
  reviewListing(id:string,review:ListingReview|null,namespace:'x'|'ashby'='x'){
    const collector=namespace==='x'?'session':'ashby';
    const now=this.clock();
    this.store.db.transaction(()=>{
      this.store.run("INSERT INTO post_display VALUES (?,?,?) ON CONFLICT(namespace,post_id) DO UPDATE SET metadata=json_patch(json_remove(post_display.metadata,'$.listingReview'),excluded.metadata)",namespace,id,JSON.stringify({listingReview:review}));
      this.rerank(namespace,id,null,now);
      if(review?.decision==='verified'&&!this.store.paused&&!quietNow(now,this.store.settings.quiet)){
        const match=this.store.matches(namespace,id).find(m=>m.eligibility?.state==='VERIFIED'&&m.classification!=='silent'&&!m.suppression);
        if(match&&alertAllowed(this.store.settings,match)&&this.store.active.id===collector&&this.store.get("SELECT 1 FROM post_sources WHERE namespace=? AND post_id=? AND collector=?",namespace,id,collector))
          this.store.schedule('alert:'+namespace+':'+id,'alert',namespace,id,now+(match.classification==='immediate'?0:minute),{});
      }
    })();
    this.signal('posts.changed','overview.changed');
    this.wake();
  }
  rerankStored(listId?:string,namespace?:Source) {
    const rows=this.store.all<{namespace:Source;id:string}>(`SELECT DISTINCT p.namespace,p.id FROM posts p JOIN scores s ON s.namespace=p.namespace AND s.post_id=p.id
      WHERE p.text IS NOT NULL ${listId?'AND s.list_id=?':''} ${namespace?'AND p.namespace=?':''}`,...[listId,namespace].filter(value=>value!==undefined));
    this.rerankRows(rows,this.clock());
  }
  private rerankRows(rows:{namespace:Source;id:string}[],now:number) {
    const lists=this.store.lists.filter(list=>list.enabled);
    this.store.db.transaction(()=>{
      for(const row of rows)this.rank(row.namespace,row.id,lists,now,false,false,true);
    })();
  }
  private backfillQuality(lists:Watchlist[],now:number){
    const rows=this.store.all<import('./storage').PostRow>(`SELECT p.*,a.handle,a.display_name FROM posts p
      LEFT JOIN authors a ON a.namespace=p.namespace AND a.id=p.author_id
      WHERE p.namespace='x' AND p.text IS NOT NULL AND NOT EXISTS(SELECT 1 FROM post_quality q WHERE q.namespace=p.namespace AND q.post_id=p.id)
      AND EXISTS(SELECT 1 FROM scores s WHERE s.namespace=p.namespace AND s.post_id=p.id)
      ORDER BY p.first_seen_at,p.id LIMIT 24`);
    if(!rows.length)return;
    this.store.db.transaction(()=>{
      for(const row of rows){
        cacheQuality(this.store,this.store.candidate(row),now);
        this.rank('x',row.id,lists,now,false,true,true);
      }
    })();
    this.signal('posts.changed');
  }
  private rank(namespace:Source,id:string,lists:Watchlist[],now:number,recheck:boolean,historical:boolean,feedbackOnly:boolean,
    metadata?:Pick<Candidate,'authorCreatedAt'|'authorPostCount'|'collectionAccount'>) {
    const row=this.store.row(namespace,id);
    if(!row?.text)return;
    const candidate={...this.store.candidate(row),authorCreatedAt:metadata?.authorCreatedAt,authorPostCount:metadata?.authorPostCount};
    const settings=this.store.settings;
    const {authorId}=candidate;
    const first=row.first_seen_at;
    const before=this.store.matches(namespace,id);
    const previous=this.store.get<{collected_at:number;metrics:string}>(
      'SELECT collected_at,metrics FROM engagement_snapshots WHERE namespace=? AND post_id=? AND collected_at BETWEEN ? AND ? ORDER BY collected_at DESC LIMIT 1',
      namespace,id,candidate.observedAt-6*60*minute,candidate.observedAt-5*minute);
    const prefs=this.store.preferences(namespace,authorId);
    const learned=authorId&&settings.weights.feedback?this.store.all<{value:number;list_id:string}>(`
      SELECT CASE WHEN f.rating IN ('irrelevant','spam','duplicate','misleading') THEN -1 ELSE 1 END value,s.list_id
      FROM feedback f JOIN posts p ON p.namespace=f.namespace AND p.id=f.post_id
      JOIN scores s ON s.namespace=p.namespace AND s.post_id=p.id
      WHERE p.namespace=? AND p.author_id=? AND p.id<>? AND (f.rating IS NOT NULL OR f.favorite=1)
      AND f.updated_at>? ORDER BY f.updated_at DESC LIMIT 96`,namespace,authorId,id,this.store.value('learning:reset',0)):[];
    const feedback=this.store.feedback(namespace,id);
    const imported=candidate.observation.startsWith('manual:');
    const relation=(kind:string,slot:string)=>imported||namespace==='ashby'?undefined:this.store.get<{value:number}>(`
      SELECT a.value FROM account_relationships a WHERE a.source_id=? AND a.account_id=? AND a.author_id=? AND a.kind=? AND a.expires_at>?`,
      namespace==='x'?'session':'mock',this.store.accountIdentity(slot),authorId,kind,now)?.value;
    const relationship=imported?undefined:storeFollowing(this.store,namespace,authorId,now);
    const authorLikes=namespace==='x'&&authorId&&candidate.metrics.likes!==null&&candidate.createdAt!==null?
      this.store.all<{likes:number}>(`SELECT json_extract(metrics_json,'$.likes') AS likes FROM posts
        WHERE namespace=? AND author_id=? AND canonical_id<>? AND json_type(metrics_json,'$.likes')='integer'
        AND created_at IS NOT NULL AND abs((last_seen_at-created_at)-?)<=3600000
        ORDER BY last_seen_at DESC LIMIT 20`,namespace,authorId,candidate.canonicalId,candidate.observedAt-candidate.createdAt).map(row=>row.likes).sort((a,b)=>a-b):[];
    const reported=feedback.rating==='spam'||feedback.rating==='duplicate'||feedback.rating==='misleading';
    const restored=!!this.store.get('SELECT 1 FROM quality_overrides WHERE namespace=? AND post_id=?',namespace,id);
    const accountSlots=namespace==='x'&&!imported?this.store.all<{slot:string}>('SELECT slot FROM account_posts WHERE namespace=? AND post_id=?',namespace,id):[];
    const saved=namespace!=='mock'&&lists.some(list=>list.jobs||list.remoteInternship)?this.store.get<{review:string|null}>(
      "SELECT json_extract(metadata,'$.listingReview') review FROM post_display WHERE namespace=? AND post_id=?",namespace,id):undefined;
    const review=saved?.review?json<ListingReview>(saved.review):undefined;
    const factors={...prefs,now,review:review&&review.hash===hash(normalize(candidate.text))?review:undefined,
      feedback:feedback.rating==='irrelevant'||reported?0:feedback.rating==='useful'||feedback.favorite?1:undefined,
      authorMedianLikes:authorLikes.length>=5?authorLikes[Math.floor(authorLikes.length/2)]:undefined,
      previous:previous?{collectedAt:previous.collected_at,metrics:json<Metrics>(previous.metrics)}:undefined,
      repeated:!!(authorId && this.store.get('SELECT 1 FROM posts WHERE namespace=? AND author_id=? AND content_hash=? AND id<>? AND first_seen_at BETWEEN ? AND ? LIMIT 1',
        namespace,authorId,hash(candidate.text.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim()),id,first-24*60*minute,first))};
    const isQuiet=quietNow(now,settings.quiet);
    let cached=false;
    let eligibleRecheck=false;
    const matches:Match[]=[];
    for (const list of lists) {
      const prior=before.find(m=>m.listId===list.id);
      if(feedbackOnly&&!prior)continue;
      const slot=list.accountSlot??'default';
      if(namespace==='x'&&!imported&&(accountSlots.length||list.accountSlot)&&!accountSlots.some(record=>record.slot===slot)){
        if(prior)this.store.run('UPDATE scores SET explanation=? WHERE namespace=? AND post_id=? AND list_id=?',
          JSON.stringify({...prior,classification:'silent',suppression:'Collected under another X account',
            quality:{score:100,signals:[],...prior.quality,filtered:'Collected under another X account'}}),namespace,id,list.id);
        continue;
      }
      const freshness=freshnessFilter(candidate,list,settings,now);
      const votes=learned.filter(v=>v.list_id===list.id).slice(0,12);
      const trend=votes.reduce((sum,v)=>sum+v.value,0);
      const affinity=votes.length>=3&&trend? .5+.35*trend/(votes.length+2):undefined;
      const policy=list.quality??settings.quality;
      const {result,unresolved,intent,requiredFilter}=scorePost(candidate,list,settings,{...factors,feedback:factors.feedback??affinity,review:factors.review?.listId&&(factors.review.listId!==list.id||factors.review.revision!==list.revision)?undefined:factors.review,following:relation('following',slot)??(slot==='default'?relationship:undefined),
        likedAuthor:relation('liked-author',slot),
        quality:!freshness&&policy.level!=='Off'&&(namespace!=='mock'||list.quality)?intent=>{
          if(!cached){cacheQuality(this.store,candidate,now);cached=true;}
          return assessQuality(this.store,candidate,policy,now,factors,intent);
        }:undefined});
      if (!result) {
        eligibleRecheck ||= unresolved&&!list.jobs&&!list.remoteInternship&&!freshness;
        if(feedbackOnly&&prior&&prefs.muted){
          this.store.run('UPDATE scores SET explanation=? WHERE namespace=? AND post_id=? AND list_id=?',
            JSON.stringify({...prior,classification:'silent',suppression:'Author muted',quality:{score:100,signals:[],...prior.quality,filtered:'Author muted'}}),namespace,id,list.id);
          continue;
        }
        this.store.run('DELETE FROM scores WHERE namespace=? AND post_id=? AND list_id=?',namespace,id,list.id);
        continue;
      }
      const withdrawn=namespace==='ashby'&&candidate.observation.startsWith('withdrawn:');
      if(withdrawn&&result.eligibility)result.eligibility={...result.eligibility,state:'REJECTED',reasons:['No longer listed on the employer board']};
      const filtered=withdrawn?'No longer listed on the employer board':freshness??requiredFilter??(feedback.rating==='irrelevant'?'Dismissed':restored?undefined:reported?'Marked '+feedback.rating:intent.status!=='match'?intent.reason:result.quality?.filtered);
      const verification='Official listing verification required';
      const previousSuppression=prior?.suppression===prior?.quality?.filtered||prior?.suppression==='Author muted'||prior?.suppression===verification?null:prior?.suppression??null;
      const match:Match={...result,listId:list.id,listName:list.name,revision:list.revision,
        suppression:filtered??(result.eligibility?.state==='NEEDS VERIFICATION'?verification:feedbackOnly?previousSuppression:
          historical?'Historical collection':isQuiet&&result.classification!=='silent'?'Quiet hours':null)};
      if(filtered||restored||result.quality)match.quality={score:100,signals:[],...result.quality,filtered,restored};
      if(filtered)match.classification='silent';
      if (recheck && prior?.classification==='silent' && match.classification!=='silent') {
        match.classification='delayed';
        match.previousScore=prior.score;
      }
      if(feedbackOnly&&prior?.classification==='delayed'&&match.classification!=='silent'){
        match.classification='delayed';
        match.previousScore=prior.previousScore;
      }
      eligibleRecheck ||= !filtered&&(!match.eligibility||match.eligibility.state==='VERIFIED')&&match.classification==='silent' && result.score>=list.standard-10;
      matches.push(match);
      this.store.run('INSERT INTO scores VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(namespace,post_id,list_id) DO UPDATE SET score=excluded.score,revision=excluded.revision,settings_revision=excluded.settings_revision,explanation=excluded.explanation,scored_at=excluded.scored_at',
        namespace,id,list.id,match.score,list.revision,this.store.revision('preferences'),JSON.stringify(match),now);
    }
    if(authorId&&(cached||feedbackOnly&&this.store.get('SELECT 1 FROM post_quality WHERE namespace=? AND post_id=?',namespace,id)))
      refreshAuthorQuality(this.store,namespace,authorId,now);
    if(feedbackOnly)return;
    if (!historical && !isQuiet && matches.some(m=>alertAllowed(settings,m))) {
      const immediate=matches.some(m=>m.classification==='immediate'||m.classification==='delayed');
      this.store.schedule(`alert:${namespace}:${id}`,'alert',namespace,id,now+(immediate?0:minute),{});
    }
    if (optionalWork(this.store.active.id,lists,settings.engagementRefresh)&&!recheck && !historical && eligibleRecheck && candidate.createdAt!==null && now-candidate.createdAt<6*60*minute) {
      if(this.sources.get(this.store.active.id)?.lookup)for (const [attempt,delay] of [[1,15],[2,60]])
        this.store.schedule(`recheck:${this.store.active.id}:${namespace}:${id}:${attempt}`,'recheck',namespace,id,now+delay*minute,{attempt,slot:metadata?.collectionAccount});
    }
  }
  private async recheck(source:CollectorId,collector:Collector|undefined,lists:Watchlist[],now:number,signal:AbortSignal) {
    if(!collector?.lookup)return;
    const jobs=this.store.jobs('recheck',source,now);
    const inputs=jobs.flatMap(job=>{
      const row=this.store.row(job.namespace,job.post_id);
      if (!row || row.created_at===null || now-row.created_at>=6*60*minute || !this.freshMatch(row,lists,now) ||
        this.store.get('SELECT 1 FROM notifications WHERE namespace=? AND canonical_id=?',job.namespace,row.canonical_id)) return [];
      const {slot}=json<{slot?:string}>(job.payload);
      return [{job,post:{...this.store.candidate(row),collectionAccount:slot}}];
    });
    const fresh=source==='session' ? this.store.all<import('./storage').PostRow>(
      "SELECT p.*,a.handle,a.display_name FROM posts p LEFT JOIN authors a ON p.namespace=a.namespace AND p.author_id=a.id WHERE p.namespace='x' AND p.verified_at<=? AND EXISTS(SELECT 1 FROM post_sources s WHERE s.post_id=p.id AND s.namespace=p.namespace AND s.collector=?) LIMIT 25",
      now-23*60*minute,source).filter(row=>this.freshMatch(row,lists,now)).map(row=>this.store.candidate(row)) : [];
    if(!inputs.length&&!fresh.length){
      for(const job of jobs)this.store.run('DELETE FROM monitoring_jobs WHERE id=?',job.id);
      return;
    }
    const inputsById=new Map(inputs.map(v=>[v.post.id,v]));
    const growth=await collector.lookup([...new Map([...inputs.map(v=>v.post),...fresh].map(p=>[p.id,p])).values()].slice(0,25),now,signal,
      new Map(inputs.map(({job,post})=>[post.id,json<{attempt:number}>(job.payload).attempt])));
    if (signal.aborted) return;
    this.store.db.transaction(()=>{
      for (const id of growth.removed) {
        if(source!=='session')continue;
        this.store.removeX(id);
      }
      for (const job of jobs) {
        const pending=inputs.some(input=>input.job.id===job.id);
        if (!pending || growth.posts.some(p=>p.id===job.post_id) || growth.removed.includes(job.post_id)) this.store.run('DELETE FROM monitoring_jobs WHERE id=?',job.id);
        else this.store.run('UPDATE monitoring_jobs SET due_at=? WHERE id=?',now+Math.max(minute,1000*this.store.settings.intervalSeconds),job.id);
      }
      for (const p of growth.posts) this.ingest({...p,collector:source},lists,now,true,!inputsById.has(p.id));
    })();
    this.signal('posts.changed','overview.changed');
  }
  private freshMatch(row:{namespace:Source;id:string;created_at:number|null},lists:Watchlist[],now:number){
    return this.store.matches(row.namespace,row.id).some(match=>{
      const list=lists.find(list=>list.id===match.listId);
      return list&&!match.quality?.filtered&&isFresh(row.created_at,list.freshness??this.store.settings.freshness,now);
    });
  }
  private decide(source:Source,id:string,jobId:string,now:number,settings:Settings,lists:Watchlist[],due:number) {
    const row=this.store.row(source,id);
    this.store.run('DELETE FROM monitoring_jobs WHERE id=?',jobId);
    if (!row?.text || this.store.get('SELECT 1 FROM notifications WHERE namespace=? AND canonical_id=?',source,row.canonical_id)) return;
    const priorities={silent:0,standard:1,delayed:2,immediate:3};
    const day=localTime(now,settings.quiet.zone).day;
    const prefs=this.store.preferences(source,row.author_id);
    const carry=this.store.get<{value:number}>('SELECT value FROM notification_limits WHERE key=?','cap:'+day)?.value??0;
    const count=carry+this.store.count('SELECT count(*) n FROM notifications WHERE local_day=?',day);
    const policy=this.store.paused?'Monitoring paused':prefs.muted?'Author muted':now-due>5*minute?'Alert freshness window elapsed':
      quietNow(now,settings.quiet)?'Quiet hours':count>=settings.dailyCap?'Daily alert limit':null;
    const matches=this.store.matches(source,id).sort((a,b)=>priorities[b.classification]-priorities[a.classification]||b.score-a.score||a.listId.localeCompare(b.listId));
    for (const match of matches) {
      if (!alertAllowed(settings,match)||match.classification==='silent') continue;
      const list=lists.find(l=>l.id===match.listId);
      if((list?.jobs||list?.remoteInternship)&&(match.eligibility?.state!=='VERIFIED'||(match.eligibility.validUntil??0)<=now))continue;
      const last=this.store.get<{value:number}>('SELECT value FROM notification_limits WHERE key=?',match.listId)?.value;
      const authorKey=row.author_id?`author:${source}:${match.listId}:${row.author_id}`:null;
      const authorLast=authorKey?this.store.get<{value:number}>('SELECT value FROM notification_limits WHERE key=?',authorKey)?.value:undefined;
      const group=match.quality?.group;
      const groupKey=group?`opportunity:${source}:${group}`:null;
      const suppression=policy??(!list?.enabled||list.revision!==match.revision?'Watchlist changed':
        !isFresh(row.created_at,list.freshness??settings.freshness,now)?'Older than your selected date limit':
        match.quality?.filtered??(groupKey&&this.store.get('SELECT 1 FROM notification_limits WHERE key=?',groupKey)?'Duplicate opportunity already notified':
        list.dailyAlertCap!==undefined&&this.store.count('SELECT count(*) n FROM notifications WHERE list_id=? AND local_day=?',list.id,day)>=list.dailyAlertCap?'Watchlist daily alert limit':
        authorLast!==undefined&&now-authorLast<(list.authorCooldownSeconds??0)*1000?'Author notification cooldown':
        last!==undefined&&now-last<list.cooldownSeconds*1000?'Watchlist cooldown':match.suppression));
      if (suppression) {
        this.store.run('UPDATE scores SET explanation=? WHERE namespace=? AND post_id=? AND list_id=?',JSON.stringify({...match,suppression}),source,id,match.listId);
        continue;
      }
      const key=randomUUID();
      const job=match.eligibility;
      const reason=job?[job.role||match.listName,job.employer,job.mode,job.monthly?job.pay:null,'Listing checked'].filter(Boolean).join(' · '):match.previousScore===undefined ? `Matched ${match.listName}` : `Popularity score rose from ${match.previousScore} to ${match.score}`;
      const native=settings.nativeNotifications&&(source!=='mock'||settings.simulatedNotifications);
      this.store.run('INSERT INTO notifications VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',key,source,row.canonical_id,id,match.listId,match.listName,now,day,match.classification,match.score,reason,null,native?'started':'disabled',this.store.active.id);
      this.store.run('INSERT INTO notification_limits VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',match.listId,now);
      for(const limitKey of [authorKey,groupKey])if(limitKey)
        this.store.run('INSERT INTO notification_limits VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',limitKey,now);
      return {key,source,id,reason,native};
    }
    this.signal('posts.changed');
  }
  private digest(source:CollectorId,lists:Watchlist[],now:number,settings:Settings){
    if(settings.alerts==='off'||(!settings.digest&&settings.alerts!=='summary')||quietNow(now,settings.quiet))return;
    const {day,time}=localTime(now,settings.quiet.zone);
    const key=`digest:${source}:${day}`;
    if(time<'18:00'||this.store.value(key,false)||this.store.count('SELECT count(*) n FROM notifications WHERE local_day=?',day)>=settings.dailyCap)return;
    const rows=this.store.all<{namespace:Source;id:string;created_at:number|null;group_key:string|null}>(`SELECT DISTINCT p.namespace,p.id,p.created_at,q.group_key
      FROM posts p JOIN scores s ON s.namespace=p.namespace AND s.post_id=p.id
      JOIN post_sources o ON o.namespace=p.namespace AND o.post_id=p.id
      LEFT JOIN post_quality q ON q.namespace=p.namespace AND q.post_id=p.id
      WHERE o.collector=? AND p.first_seen_at>=? AND (${settings.alerts==='summary'?1:0} OR json_extract(s.explanation,'$.classification')='silent')
      AND json_extract(s.explanation,'$.quality.filtered') IS NULL AND s.score>=50
      AND (${settings.digest?1:0} OR coalesce(json_extract(s.explanation,'$.eligibility.state'),'VERIFIED')='VERIFIED')
      AND coalesce(json_extract(s.explanation,'$.eligibility.state'),'')!='REJECTED'
      AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.namespace=p.namespace AND n.canonical_id=p.canonical_id)
      ORDER BY s.score DESC LIMIT 50`,source,now-24*60*minute).filter(row=>this.freshMatch(row,lists,now));
    const choices=new Map<string,typeof rows[number]>();
    for(const row of rows){
      const group=row.group_key??row.id;
      if(choices.has(group)||this.store.get('SELECT 1 FROM notification_limits WHERE key IN (?,?)',
        `opportunity:${row.namespace}:${group}`,`digest-item:${row.namespace}:${group}`))continue;
      choices.set(group,row);
    }
    const count=choices.size;
    if(!count)return;
    const namespace=source==='session'?'x':source,id=randomUUID();
    this.store.db.transaction(()=>{
      this.store.set(key,true);
      this.store.run('INSERT INTO notifications VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',id,namespace,key,null,null,'Daily digest',now,day,'digest',0,
        settings.alerts==='summary'?`${count} matches in your daily summary`:`${count} relevant feed-only post${count===1?'':'s'} from the last 24 hours`,null,'disabled',source);
      [...choices.entries()].slice(0,5).forEach(([group,post],position)=>{
        this.store.run('INSERT INTO digest_entries VALUES (?,?,?,?)',id,position,post.namespace,post.id);
        this.store.run('INSERT INTO notification_limits VALUES (?,?)',`digest-item:${post.namespace}:${group}`,now);
      });
    })();
    this.signal('notifications.changed','overview.changed');
  }
  private deliver(alert:{key:string;source:Source;id:string;reason:string;native:boolean}) {
    this.signal('notifications.changed','overview.changed');
    if (!alert.native) return;
    const open=()=>{
      if (!this.store.db.open || !this.store.run('UPDATE notifications SET read_at=coalesce(read_at,?) WHERE id=?',this.clock(),alert.key).changes) return;
      this.activate?.(alert.source,alert.id,canonicalUrl(alert.source,alert.id));
      this.signal('notifications.changed','overview.changed');
    };
    void this.notify({title:alert.source==='mock'?'Smart Monitor · Simulated':'Smart Monitor',message:alert.reason,onClick:open})
      .catch(()=> 'unknown').then(state=>{
        if (this.store.db.open) {
          this.store.run("UPDATE notifications SET dispatch_state=? WHERE id=? AND dispatch_state='started'",state,alert.key);
          this.signal('notifications.changed');
        }
      });
  }
  private cleanup(now:number,settings:Settings) {
    const cutoff=now-settings.retentionDays*24*60*minute;
    const batch=250;
    const full=this.store.db.transaction(()=>{
      const posts=this.store.run('DELETE FROM posts WHERE rowid IN (SELECT rowid FROM posts WHERE first_seen_at<? LIMIT ?)',cutoff,batch).changes;
      this.store.run("UPDATE notifications SET post_id=NULL,reason='Post unavailable' WHERE post_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM posts WHERE posts.namespace=notifications.namespace AND posts.id=notifications.post_id)");
      const notifications=this.store.run('DELETE FROM notifications WHERE rowid IN (SELECT rowid FROM notifications WHERE decision_at<? LIMIT ?)',cutoff,batch).changes;
      this.store.run('DELETE FROM monitoring_jobs WHERE post_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM posts WHERE posts.namespace=monitoring_jobs.namespace AND posts.id=monitoring_jobs.post_id)');
      const authors=this.store.run('DELETE FROM authors WHERE rowid IN (SELECT a.rowid FROM authors a WHERE last_seen_at<? AND NOT EXISTS(SELECT 1 FROM posts p WHERE p.author_id=a.id AND p.namespace=a.namespace) AND NOT EXISTS(SELECT 1 FROM author_preferences f WHERE f.author_id=a.id AND f.namespace=a.namespace) LIMIT ?)',cutoff,batch).changes;
      this.store.run('DELETE FROM account_relationships WHERE expires_at<?',now);
      const previews=this.store.run("UPDATE posts SET text=NULL,content_hash=NULL WHERE rowid IN (SELECT rowid FROM posts WHERE namespace='x' AND verified_at<? AND text IS NOT NULL LIMIT ?)",now-24*60*minute,batch).changes;
      const cutoffDate=new Date(cutoff).toISOString().slice(0,10);
      this.store.run("DELETE FROM notification_limits WHERE (key LIKE 'cap:%' AND key<?) OR (key NOT LIKE 'cap:%' AND value<?)",'cap:'+cutoffDate,cutoff);
      return [posts,notifications,authors,previews].includes(batch);
    })();
    this.nextCleanupAt=now+(full?minute:24*60*minute);
  }
}

function storeFollowing(store:Store,namespace:Source,author:string|null,now:number) {
  if(namespace!=='x'||!author)return undefined;
  const id='session';
  const state=store.value<{followingComplete:boolean;accountId:string;expires:number}|null>(id+':signals',null);
  return state?.followingComplete&&state.expires>now&&store.sources.find(row=>row.id===id)?.account_id===state.accountId?0:undefined;
}
