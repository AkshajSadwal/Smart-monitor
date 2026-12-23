import {z} from 'zod';
import type {EmployerBoard} from '../../packages/contracts/index';
import {canonicalUrl,type Store} from './storage';
import {ashbyNames} from './employer-list';

const defaults:EmployerBoard[]=[
  ...ashbyNames.map(slug=>({provider:'Ashby' as const,slug,enabled:true})),
  ...['grafanalabs','gitlab'].map(slug=>({provider:'Greenhouse' as const,slug,enabled:true})),
  ...['palantir','zoox'].map(slug=>({provider:'Lever' as const,slug,enabled:true}))
];
export function directory(store:Store){return store.value('boards:directory',defaults);}
export function boardId(b:EmployerBoard){
  return (b.provider==='Ashby'?'':b.provider==='Lever'?'lv_':'gh_')+b.slug;
}
export type Scan={last?:number;listed?:number;matched?:number;etag?:string;modified?:string;error?:string;due?:number};
export function scan(store:Store,b:EmployerBoard){return store.value<Scan>('board:'+boardId(b),{});}
export function endpoint({provider,slug}:EmployerBoard){
  if(provider==='Greenhouse')return 'https://boards-api.greenhouse.io/v1/boards/'+slug+'/jobs?content=true';
  if(provider==='Lever')return 'https://api.lever.co/v0/postings/'+slug+'?mode=json';
  return 'https://api.ashbyhq.com/posting-api/job-board/'+slug+'?includeCompensation=true';
}
function plain(html:string){
  return html.replaceAll('&lt;','<').replaceAll('&gt;','>').replace(/<[^>]{1,1000}>/g,' ')
    .replaceAll('&amp;','&').replaceAll('&nbsp;',' ').replaceAll('&#39;',"'").replaceAll('&quot;','"').replace(/\s+/g,' ').trim();
}
const green=z.object({jobs:z.array(z.object({id:z.number().int().positive(),title:z.string(),location:z.object({name:z.string()}),
  content:z.string(),absolute_url:z.url(),first_published:z.iso.datetime({offset:true}).nullish(),application_deadline:z.string().nullish()})),
  meta:z.object({total:z.number()})});
const lever=z.array(z.object({id:z.uuid(),text:z.string(),createdAt:z.number().int().positive().nullish(),
  applyUrl:z.string(),categories:z.object({location:z.string().optional()}),workplaceType:z.string().optional(),
  descriptionPlain:z.string(),additionalPlain:z.string().nullish(),lists:z.array(z.object({text:z.string(),content:z.string()})),
  salaryDescriptionPlain:z.string().nullish(),salaryRange:z.object({currency:z.string(),min:z.number(),max:z.number(),interval:z.string()}).nullish()}));
export function normalizeBoard(b:EmployerBoard,data:unknown){
  if(b.provider==='Greenhouse'){
    const {meta,jobs}=green.parse(data);
    if(meta.total!==jobs.length)throw Error('Partial board');
    return jobs.map(j=>({
      id:String(j.id),title:j.title,location:j.location.name,publishedAt:j.first_published,
      applyUrl:canonicalUrl('ashby',boardId(b)+'_'+j.id),
      descriptionPlain:[j.application_deadline?'Application deadline: '+j.application_deadline:'',plain(j.content)].join('\n')
    }));
  }
  return lever.parse(data).map(j=>{
    const pay=j.salaryRange;
    return {id:j.id,title:j.text,location:j.categories.location,workplaceType:j.workplaceType,
      publishedAt:j.createdAt?new Date(j.createdAt).toISOString():null,applyUrl:j.applyUrl,
      descriptionPlain:[pay?[pay.currency,pay.min+'–'+pay.max,pay.interval].join(' '):'',j.salaryDescriptionPlain,
        j.descriptionPlain,...j.lists.map(l=>l.text+' '+plain(l.content)),j.additionalPlain].filter(Boolean).join('\n')};
  });
}
