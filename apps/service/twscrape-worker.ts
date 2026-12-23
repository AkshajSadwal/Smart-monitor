import {WorkerPool} from './worker-pool';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {z} from 'zod';
import {postMediaSchema} from '../../packages/contracts/index';
import {collectedPost} from '../../packages/collection-core/collector';
import {workerFailureReason} from './collection-diagnostics';

const workerPost=collectedPost.safeExtend({namespace:z.literal('x'),media:z.array(postMediaSchema).max(10).nullable()});
const postBatch=z.array(workerPost).min(1).max(50);
const statusReply=z.discriminatedUnion('status',[
  z.object({status:z.literal('Ready'),version:z.string(),limits:z.object({hour:z.number().int().positive(),day:z.number().int().positive()})}),
  z.object({status:z.enum(['Package missing','Package version mismatch','Unavailable'])}),
]);
const envelope=z.union([z.strictObject({result:z.unknown()}),z.strictObject({error:z.enum(['Invalid request','Worker unavailable'])})]);
const xId=z.string().regex(/^\d{1,25}$/);
export const pageStats=z.strictObject({attempted:z.number().int().min(0).max(2),received:z.number().int().min(0).max(2),
  raw:z.number().int().nonnegative(),repeated:z.number().int().nonnegative(),limited:z.boolean(),samePage:z.boolean().optional()});
const liveReply=z.strictObject({status:z.union([z.literal(200),z.literal(204),z.literal(401),z.literal(403),z.literal(428),z.literal(429),z.literal(503)]),
  pages:pageStats.optional(),retryAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),id:xId.optional(),handle:z.string().max(15).optional(),
  following:z.array(xId).max(100).optional(),items:z.array(workerPost).max(40).optional(),reason:workerFailureReason.optional()});
export type LiveReply=z.infer<typeof liveReply>;

export const searchTimeoutMs=35_000;
export class TwscrapeWorker {
  private probe?:{expires:number;result:Promise<z.infer<typeof statusReply>>};
  private networkActive=false;

  private pool:WorkerPool;
  constructor(private readonly python:string,private readonly directory:string){this.pool=new WorkerPool(python,directory);}
  close(slot?:string){this.pool.close(slot);}

  status(){
    if(!this.probe||Date.now()>=this.probe.expires){
      const result=this.run({action:'status'},AbortSignal.timeout(4000)).then(reply=>statusReply.parse(reply))
        .catch(()=>({status:'Unavailable' as const}));
      const probe={expires:Date.now()+30_000,result};
      this.probe=probe;
      void result.then(status=>{if(status.status==='Ready')probe.expires=Date.now()+15*60_000;});
    }
    return this.probe.result;
  }

  async normalize(text:string,now:number,signal:AbortSignal){
    return postBatch.parse(await this.run({action:'normalize',text,now},signal));
  }

  async live(operation:string,db:string,credentials:{handle:string;authToken:string;csrfToken:string},options:object,signal:AbortSignal,slot?:string):Promise<LiveReply>{
    signal.throwIfAborted();
    if(this.networkActive)return {status:503,reason:'worker-busy'};
    this.networkActive=true;
    const released=()=>{this.networkActive=false;};
    const request={...options,action:'live',operation,db,credentials};
    const reply=liveReply.safeParse(slot?await this.pool.send(slot,request,signal,operation==='search'?searchTimeoutMs:18000).finally(released)
      :await this.run(request,signal,released));
    if(!reply.success&&slot)this.close(slot);
    return reply.success?reply.data:{status:503,reason:'worker-response-invalid'};
  }

  private run(request:object,signal:AbortSignal,release?:()=>void):Promise<unknown>{
    return new Promise((resolve,reject)=>{
      if(signal.aborted){release?.();reject(signal.reason);return;}
      const child=execFile(this.python,['-I','-B','-X','utf8',join(this.directory,'twscrape_worker.py')],{
        signal,timeout:release&&"operation" in request&&request.operation==="search"?searchTimeoutMs:release?18_000:5000,windowsHide:true,maxBuffer:512*1024,
      },(error,stdout)=>{
        // execFile can report an abort before the process closes its pipes.
        void closed.then(()=>{
          if(signal.aborted){reject(signal.reason);return;}
          if(error){
            if(release&&error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'){
              resolve({status:503,reason:'worker-output-limit'});
              return;
            }
            if(release&&error.killed){
              resolve({status:503,reason:'worker-timeout'});
              return;
            }
            reject(new Error('Worker unavailable'));
            return;
          }
          try{
            const reply=envelope.parse(JSON.parse(stdout));
            if('error' in reply)throw new Error(reply.error);
            resolve(reply.result);
          }catch(error){reject(error);}
        });
      });
      const closed=new Promise<void>(done=>child.once('close',()=>{release?.();done();}));
      child.stdin?.on('error',()=>{});
      child.stdin?.end(JSON.stringify(request));
    });
  }
}
