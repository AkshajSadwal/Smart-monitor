import {normalize,termKey,type Rule} from './index';

export function containsTerm(text:string,term:string){
  const literal=term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_#@])${literal}(?![\\p{L}\\p{N}\\p{M}_])`,'u').test(text);
}

const forms=[
  ['intern','interns','internship','internships'],
  ['release','releases','released','releasing'],
  ['announce','announces','announced','announcing','announcement','announcements'],
  ['software engineer','software engineers','software developer','software developers'],
  ['entry level','entry-level','early career'],
  ['opportunity','opportunities'],
  ['library','libraries'],
  ['tutorial','tutorials','walkthrough','walkthroughs'],
  ['launch','launches','launched','rollout','rollouts'],
  ['open source','open-source','oss'],
  ['machine learning','ml'],
  ['artificial intelligence','ai'],
  ['developer tools','developer tooling','devtools'],
  ['full stack','full-stack','fullstack'],
  ['preprint','preprints','working paper','working papers'],
];
const regularEnding=/^([a-z]*(?:tion|ment|ship|tool|guide|test|bug|log|job|opening|eer|report|model|paper))(s)?$/;
export function suggestedRelatedTerms(text:string){
  const original=normalize(text);
  const group=forms.find(group=>group.includes(original));
  const regular=regularEnding.exec(original);
  return group?group.filter(term=>term!==original):regular?[regular[2]?regular[1]:regular[1]+'s']:[];
}

export function termAlternatives(term:Rule['terms'][number]){
  const original=termKey(term);
  if(term.kind!=='related')return [{value:original,phrase:term.kind==='phrase',related:false}];
  const variants=term.relatedTerms?.length?term.relatedTerms:suggestedRelatedTerms(original);
  return [...new Set([original,...variants.map(normalize)])].map(value=>({value,phrase:true,related:value!==original}));
}

export function searchQueryTerms(lists:Pick<Rule,'terms'>[]){
  const terms=lists.flatMap(list=>list.terms.filter(term=>term.direction==='include').flatMap(termAlternatives));
  return new Set(terms.map(({value,phrase})=>phrase?`"${value.replace(/["\\]/g,' ')}"`:value));
}
