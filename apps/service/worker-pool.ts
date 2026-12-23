import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createHash} from 'node:crypto';
import {join} from 'node:path';

type Lane={binding:string;child:ChildProcessWithoutNullStreams;born:number;idle?:NodeJS.Timeout};

// Twscrape caches initialization in-process. Keep at most one process per
// account binding, never send credentials via arguments or environment.
export class WorkerPool {
  private lanes=new Map<string,Lane>();
  constructor(private python:string,private directory:string){}
  close(slot?:string){
    for(const [id,lane] of this.lanes)if(!slot||slot===id){
      this.lanes.delete(id);
      clearTimeout(lane.idle);
      lane.child.kill();
    }
  }
  private acquire(slot:string,binding:string){
    const existing=this.lanes.get(slot);
    if(existing?.binding===binding&&Date.now()-existing.born<4*3600000&&existing.child.exitCode===null){
      clearTimeout(existing.idle);
      return existing;
    }
    this.close(slot);
    const child=spawn(this.python,['-I','-B','-X','utf8',join(this.directory,'twscrape_worker.py'),'--serve'],{windowsHide:true});
    const lane:Lane={child,binding,born:Date.now()};
    this.lanes.set(slot,lane);
    child.stderr.resume();
    child.stdin.on('error',()=>child.kill());
    child.on('error',()=>child.kill());
    child.once('close',()=>{
      clearTimeout(lane.idle);
      if(this.lanes.get(slot)===lane)this.lanes.delete(slot);
    });
    return lane;
  }
  send(slot:string,request:{credentials:object;db:string;operation:string},signal:AbortSignal,timeout:number){
    signal.throwIfAborted();
    const binding=createHash('sha256').update(JSON.stringify([request.db,request.credentials])).digest('hex');
    const lane=this.acquire(slot,binding),{child}=lane;
    return new Promise<unknown>((resolve,reject)=>{
      let buffer='',failure='worker-unavailable';
      const timer=setTimeout(()=>kill('worker-timeout'),timeout);
      const kill=(reason:string)=>{failure=reason;child.kill();};
      const abort=()=>kill('worker-unavailable');
      const cleanup=()=>{
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        child.stdout.off('data',read);
        child.off('close',failed);
      };
      const failed=()=>{
        cleanup();
        if(signal.aborted)reject(signal.reason);
        else resolve({status:503,reason:failure});
      };
      const read=(chunk:Buffer)=>{
        if(child.killed||signal.aborted)return;
        buffer+=chunk.toString('ascii');
        if(buffer.length>512*1024)return kill('worker-output-limit');
        if(!buffer.includes('\n'))return;
        try{
          const {result}=JSON.parse(buffer);
          if(result?.status!==200){
            child.once('close',()=>{cleanup();resolve(result);});
            child.off('close',failed);
            child.kill();
            return;
          }
          cleanup();
          lane.idle=setTimeout(()=>this.close(slot),110*60000).unref();
          resolve(result);
        }catch{kill('worker-response-invalid');}
      };
      signal.addEventListener('abort',abort,{once:true});
      child.once('close',failed);
      child.stdout.on('data',read);
      child.stdin.write(JSON.stringify(request)+'\n');
    });
  }
}
