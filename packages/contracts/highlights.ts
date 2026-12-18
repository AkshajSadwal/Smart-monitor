import type {Post} from './index';

// Diversify only close scores on the dashboard. Keep the paginated feed order stable.
export function diverseHighlights(posts:Post[]){
  const remaining=[...posts];
  const selected:Post[]=[];
  const counts=new Map<string,number>();
  while(remaining.length&&selected.length<6){
    let best=0,bestScore=-Infinity;
    for(const [index,post] of remaining.entries()){
      const match=post.matches[0];
      const author=post.authorId?counts.get('author:'+post.authorId)??0:0;
      const topic=match?counts.get('topic:'+match.listId)??0:0;
      const score=(match?.score??-1)-Math.min(8,author*4+topic*2);
      if(score>bestScore){best=index;bestScore=score;}
    }
    const [post]=remaining.splice(best,1);
    selected.push(post);
    const keys=[];
    if(post.authorId)keys.push('author:'+post.authorId);
    if(post.matches[0])keys.push('topic:'+post.matches[0].listId);
    for(const key of keys)counts.set(key,(counts.get(key)??0)+1);
  }
  return selected;
}
