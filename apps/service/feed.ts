import {z} from 'zod';
import {freshnessCutoff,historyCollectorSchema,kindSchema,namespaceSchema} from '../../packages/contracts/index';
import {boardId,directory} from './employers';
import type {Store} from './storage';

export function freshSql(post:string,now:number,defaultCutoff:number|null,alias='w'){
  const cutoff=`CASE json_extract(${alias}.rule_json,'$.freshness.mode') WHEN 'none' THEN NULL
    WHEN 'after' THEN json_extract(${alias}.rule_json,'$.freshness.at')
    WHEN 'duration' THEN max(0,${now}-1000*json_extract(${alias}.rule_json,'$.freshness.seconds')) ELSE ${defaultCutoff??'NULL'} END`;
  return `((${cutoff}) IS NULL OR ${post}.created_at BETWEEN (${cutoff}) AND ${now+60_000})`;
}

export const feedSchema=z.strictObject({q:z.string().max(200).default(''),source:namespaceSchema.optional(),collector:historyCollectorSchema.optional(),listId:z.uuid().optional(),
    priority:z.enum(['silent','standard','immediate','delayed']).optional(),kind:kindSchema.optional(),sort:z.enum(['recent','score']).default('recent'),
    view:z.enum(['recommended','older','collected','all','verified','review','low','saved','recent']).default('all'),
    visibility:z.enum(['visible','filtered']).default('visible'),limit:z.coerce.number().int().min(1).max(100).default(30),cursor:z.string().max(500).optional()});
export function feedScope(store:Store,now:number,query:z.infer<typeof feedSchema>){
  const collector=query.collector??(query.source||query.view==='saved'?undefined:store.active.id);

  const checks:string[]=[],values:unknown[]=[];
  if(query.source){checks.push('p.namespace=?');values.push(query.source);}
  if(collector){checks.push('EXISTS(SELECT 1 FROM post_sources o WHERE o.namespace=p.namespace AND o.post_id=p.id AND o.collector=?)');values.push(collector);}
  if (query.q.trim()) {
    checks.push("(instr(p.id,?)>0 OR (p.namespace IN ('mock','ashby') AND (instr(lower(p.text),lower(?))>0 OR instr(lower(a.handle),lower(?))>0)) OR EXISTS(SELECT 1 FROM post_display d WHERE d.namespace=p.namespace AND d.post_id=p.id AND instr(lower(json_extract(d.metadata,'$.shared')),lower(?))>0))");
    const term=query.q.trim(); values.push(term,term,term,term);
  }
  if (query.kind) {checks.push('p.kind=?');values.push(query.kind);}
  if(query.view==='recent'){checks.push('p.created_at BETWEEN ? AND ?');values.push(now-86400000,now+60000);}
  const matchChecks=['s.namespace=p.namespace','s.post_id=p.id'];
  if (query.listId) {matchChecks.push('s.list_id=?');values.push(query.listId);}
  if (query.priority) {matchChecks.push("json_extract(s.explanation,'$.classification')=?");values.push(query.priority);}
  if(query.view==='low')matchChecks.push("json_extract(s.explanation,'$.eligibility.lowConfidence') IS NOT NULL");
  else if(query.visibility==='visible'&&!['saved','older','collected'].includes(query.view))
    matchChecks.push("json_extract(s.explanation,'$.eligibility.lowConfidence') IS NULL");
  if(query.view==='recommended')matchChecks.push("coalesce(json_extract(s.explanation,'$.eligibility.state'),'VERIFIED')='VERIFIED'");
  if(query.view==='verified'||query.view==='review')matchChecks.push("json_extract(s.explanation,'$.eligibility.state')='"+(query.view==='verified'?'VERIFIED':'NEEDS VERIFICATION')+"'");
  const matches=`EXISTS(SELECT 1 FROM scores s WHERE ${matchChecks.join(' AND ')})`;
  const settings=store.settings,lists=store.lists.filter(list=>list.enabled);
  // This expression reads the effective policy at request time, so ageing never depends on a new collection.
  const defaultCutoff=freshnessCutoff(settings.freshness,now);
  const qualified=`FROM scores s JOIN watchlists w ON w.id=s.list_id AND w.enabled=1 WHERE ${matchChecks.join(' AND ')}
    AND ${freshSql('p',now,defaultCutoff)} AND json_extract(s.explanation,'$.quality.filtered') IS NULL`;
  const eligible=`EXISTS(SELECT 1 ${qualified})`;
  const scopeValues=[...(query.listId?[query.listId]:[]),...(query.priority?[query.priority]:[])];
  const duplicateParameters=[...(query.listId?[query.listId]:[]),...(collector?[collector]:[])];
  const duplicateScope=['own','ranked'].flatMap(alias=>matchChecks.slice(2).map(c=>c.replaceAll('s.',alias+'.'))).join(' AND ');
  const duplicate=`EXISTS(SELECT 1 FROM post_quality q JOIN post_quality other ON other.namespace=q.namespace AND other.group_key=q.group_key
    JOIN posts peer ON peer.namespace=other.namespace AND peer.id=other.post_id
    JOIN scores ranked ON ranked.namespace=peer.namespace AND ranked.post_id=peer.id
    JOIN scores own ON own.namespace=q.namespace AND own.post_id=q.post_id
    JOIN watchlists w ON w.id=own.list_id AND w.enabled=1
    JOIN watchlists related ON related.id=ranked.list_id AND related.enabled=1
    WHERE q.namespace=p.namespace AND q.post_id=p.id AND peer.id<>p.id
    ${query.listId?'AND own.list_id=? AND ranked.list_id=own.list_id':''}
    AND (ranked.list_id=own.list_id OR (json_extract(ranked.explanation,'$.eligibility') IS NOT NULL AND json_extract(own.explanation,'$.eligibility') IS NOT NULL))
    ${collector?'AND EXISTS(SELECT 1 FROM post_sources h WHERE h.namespace=peer.namespace AND h.post_id=peer.id AND h.collector=?)':''}
    AND json_extract(ranked.explanation,'$.quality.filtered') IS NULL AND json_extract(own.explanation,'$.quality.filtered') IS NULL
    AND json_extract(own.explanation,'$.quality.group') IS NOT NULL
    AND ${freshSql('peer',now,defaultCutoff,'related')} AND ${freshSql('p',now,defaultCutoff)} AND json_extract(own.explanation,'$.quality.restored') IS NOT 1
    AND (coalesce(json_extract(ranked.explanation,'$.eligibility.state')='VERIFIED',0),ranked.score,-peer.first_seen_at,peer.id)>
        (coalesce(json_extract(own.explanation,'$.eligibility.state')='VERIFIED',0),own.score,-p.first_seen_at,p.id)
    ${duplicateScope?'AND '+duplicateScope:''}
    AND own.score=(SELECT max(s.score) ${qualified}))`;
  duplicateParameters.push(...scopeValues,...scopeValues,...scopeValues);
  const supplemental=collector==='manual'?'1':collector==='hosted'?
    "p.namespace='x' AND p.text IS NULL":null;
  if(query.view==='older'){
    const monitored=directory(store).filter(b=>b.enabled).map(boardId);
    checks.push('p.author_id IN (SELECT value FROM json_each(?))');
    values.splice(values.length-scopeValues.length,0,JSON.stringify(monitored));
    checks.push("p.namespace='ashby' AND p.observation NOT LIKE 'withdrawn:%' AND p.created_at IS NOT NULL",
      `EXISTS(SELECT 1 FROM scores s JOIN watchlists w ON w.id=s.list_id WHERE w.enabled=1 AND ${matchChecks.join(' AND ')}
        AND NOT ${freshSql('p',now,defaultCutoff)} AND p.created_at<=${now})`);
  }else if(query.view==='collected'){
    if(scopeValues.length)checks.push(matches);
  }else if(query.view==='saved'){
    checks.push('EXISTS(SELECT 1 FROM feedback f WHERE f.namespace=p.namespace AND f.post_id=p.id AND f.favorite=1)');
    if(query.listId||query.priority)checks.push(matches);
  }else if(query.visibility==='filtered'){
    checks.push(matches,`(NOT (${eligible}) OR ${duplicate})`);
    if(query.listId)values.push(query.listId);
    if(query.priority)values.push(query.priority);
    values.push(...duplicateParameters);
  }else if(supplemental&&query.view==='all'&&!query.listId&&!query.priority){
    checks.push(`(${eligible} OR ((${supplemental}) AND NOT (${matches}) AND (p.created_at IS NULL OR ${defaultCutoff===null?'1':`p.created_at BETWEEN ${defaultCutoff} AND ${now+60_000}`})) OR
      (${collector==='manual'?1:0} AND p.created_at IS NULL AND NOT EXISTS(SELECT 1 FROM scores m WHERE m.namespace=p.namespace AND m.post_id=p.id AND json_extract(m.explanation,'$.quality.filtered') NOT IN ('Published time unavailable'))))`);
  }else checks.push(eligible);
  if(query.visibility==='visible'&&query.view!=='saved'&&query.view!=='collected'&&query.view!=='older'&&collector!=='manual'){
    checks.push(`NOT (${duplicate})`);
    values.push(...duplicateParameters);
  }
  const sort=query.sort==='score'?`coalesce((SELECT max(s.score) ${qualified}),-1)`:'coalesce(p.created_at,p.first_seen_at)';
  return {sort,sortValues:query.sort==='score'?scopeValues:[],checks,values,collector,now,lists,settings};
}
