import {performance} from 'node:perf_hooks';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {cpus,platform,arch,release,totalmem} from 'node:os';
import {Store} from '../apps/service/storage';
import {Monitor} from '../apps/service/monitor';
import {createApi} from '../apps/service/api';
import {defaults,unknownMetrics,watchlist,type Candidate} from '../packages/contracts/index';
import {simulatedPage} from '../fixtures/simulated';
import {scorePost} from '../apps/service/rank';

const store = new Store(':memory:');
const now=Date.now();
const monitor=new Monitor(store,()=>now,async()=> 'submitted');
const started=performance.now(),cpu=process.cpuUsage();
const origin='http://127.0.0.1:44000';
const host='127.0.0.1:44000';
const service=createApi(monitor,{profile:'benchmark',controlToken:'benchmark-test',stop:()=>{},erase:async()=>{}});
service.setOrigin(origin);
try {
  for(let i=0;i<20;i++) store.saveList(watchlist.parse({name:'Topic '+i,terms:[{direction:'include',kind:'word',text:'SQLite'}]}),now);
  const lists=store.lists, example=simulatedPage(0,now).posts[0];
  const rankStarted=performance.now();
  for(let i=0;i<20_000;i++)scorePost(example,lists[i%lists.length],defaults);
  const rankMs=performance.now()-rankStarted;
  const ingestStarted=performance.now();
  store.db.transaction(()=>{
    for(let i=0;i<10000;i++){
      const id='perf-'+i;
      monitor.ingest({...example,id,canonicalId:id,observation:id,text:`SQLite performance record ${i}`},lists,now,false,true);
    }
  })();
  const ingestMs=performance.now()-ingestStarted;
  const query=store.db.prepare('SELECT post_id,score FROM scores WHERE list_id=? ORDER BY score DESC LIMIT 30');
  const queryStarted=performance.now();
  for(let i=0;i<1000;i++)query.all(lists[i%lists.length].id);
  const sqliteMeanMs=(performance.now()-queryStarted)/1000;
  const bootstrap=await service.api.inject({method:'POST',url:'/api/control/bootstrap',headers:{host,'x-monitor-control':'benchmark-test'},payload:{}});
  const nonce=new URL(bootstrap.json().url).hash.slice(6);
  const session=await service.api.inject({method:'POST',url:'/api/v1/session',headers:{host,origin},payload:{nonce}});
  const cookie=String(session.headers['set-cookie']).split(';')[0];
  const values=[];
  for(let i=0;i<30;i++){
    const t=performance.now();
    const response=await service.api.inject({url:'/api/v1/posts?sort=recent&limit=30',headers:{host,cookie,'x-monitor-csrf':session.json().csrf}});
    if(response.statusCode!==200||response.json().items.length!==30)throw new Error('The feed benchmark did not return a full page.');
    values.push(performance.now()-t);
  }
  values.sort((a,b)=>a-b);
  const notificationList=store.saveList(watchlist.parse({name:'Benchmark alert',standard:40,immediate:50,cooldownSeconds:0,
    terms:[{direction:'include',kind:'word',text:'benchmarkalert'}]}),now);
  store.set('preferences',{...defaults,dailyCap:100,nativeNotifications:false});
  monitor.pause(false);
  store.set('next:mock',now+60_000);
  for(let i=0;i<25;i++){
    const id='notification-bench-'+i;
    monitor.ingest({...example,id,canonicalId:id,observation:id,text:'benchmarkalert '+i},[notificationList],now,false,false);
  }
  const notificationStarted=performance.now();
  await monitor.tick();
  const notificationMs=performance.now()-notificationStarted;
  const delivered=store.count('SELECT count(*) n FROM notifications');
  if(delivered!==25)throw new Error('Notification evaluation benchmark did not process all 25 jobs.');
  const elapsed=performance.now()-started,work=process.cpuUsage(cpu);
  console.log(JSON.stringify({
    environment:{node:process.version,os:platform(),release:release(),arch:arch(),cpu:cpus()[0]?.model,logicalCpus:cpus().length,ramMiB:Math.round(totalmem()/1048576),database:'in-memory SQLite'},
    posts:10000,watchlists:20,feedQueries:30,feedP95Ms:Math.round(values[Math.ceil(values.length*.95)-1]),
    rankingsPerSecond:Math.round(20_000_000/rankMs),ingestedPostsPerSecond:Math.round(10_000_000/ingestMs),sqliteQueryMeanMs:Number(sqliteMeanMs.toFixed(3)),
    notificationBatchMs:Number(notificationMs.toFixed(2)),notificationJobs:delivered,peakRssMiB:Math.round(process.resourceUsage().maxRSS/1024),
    cpuPercentOfOneCore:Math.round((work.user+work.system)/(elapsed*10)),
  }));
} finally {await service.api.close();store.close();}

const mib=(bytes:number)=>Number((bytes/1048576).toFixed(2));
const sample=(label:string,start:number,before:NodeJS.CpuUsage)=>{
  const elapsedMs=performance.now()-start;
  const work=process.cpuUsage(before);
  return {label,elapsedMs:Math.round(elapsedMs),cpuMs:Math.round((work.user+work.system)/1000),
    cpuPercentOfOneCore:Number(((work.user+work.system)/(elapsedMs*10)).toFixed(2)),rssMiB:mib(process.memoryUsage().rss)};
};
const local=resolve('.local');
mkdirSync(local,{recursive:true});
const folder=mkdtempSync(join(local,'acceptance-performance-'));
const history=new Store(join(folder,'monitor.sqlite'),now);
let clock=now;
const runner=new Monitor(history,()=>clock,async()=> 'unavailable');
try{
  history.set('preferences',{...defaults,retentionDays:1,nativeNotifications:false,quiet:{...defaults.quiet,enabled:false}});
  history.saveList(watchlist.parse({name:'Simulated acceptance',terms:[{kind:'word',direction:'include',text:'SQLite'}]}),clock);
  global.gc?.();
  let start=performance.now(),before=process.cpuUsage();
  await delay(1500);
  const idle=sample('idle Node process after benchmark, monitor paused',start,before);
  runner.pause(false);
  start=performance.now();before=process.cpuUsage();
  for(let i=0;i<40;i++){
    await runner.tick();
    clock+=300_000;
  }
  const simulation={...sample('40 simulated monitor cycles, accelerated clock',start,before),
    storedPosts:history.count("SELECT count(*) n FROM posts WHERE namespace='mock'")};
  runner.pause(true);
  const rule=history.saveList(watchlist.parse({name:'Kernel histories',terms:[{kind:'word',direction:'include',text:'kernel'}],
    quality:{...defaults.quality,profile:'Technology and software'}}),clock);
  const batches=[];
  let rankTotal=0;
  const post:Candidate={namespace:'x',id:'1',canonicalId:'1',createdAt:clock,observedAt:clock,observation:'fixture',
    text:'',authorId:'1',handle:'fixture',displayName:null,language:'en',kind:'original',metrics:unknownMetrics,collector:'session'};
  for(let cycle=0;cycle<3;cycle++){
    start=performance.now();before=process.cpuUsage();
    history.db.transaction(()=>{
      for(let i=0;i<750;i++){
        const id=String(1+cycle*750+i);
        runner.ingest({...post,id,canonicalId:id,observedAt:clock,createdAt:clock,observation:'acceptance:'+id,authorId:String(1+i%20),
          text:`Kernel benchmark tracks lock latency and I/O. Release notes for group ${i%25}. https://example.test/kernel/${i%25}`},[rule],clock,false,true);
      }
    })();
    rankTotal+=performance.now()-start;
    const measured=sample('750 X fixtures ranked and compared for duplicates',start,before);
    const cached=history.count('SELECT count(*) n FROM post_quality');
    const maxNeighbors=history.get<{n:number}>('SELECT max(json_array_length(neighbors)) n FROM post_quality')!.n;
    const maxAuthorHistory=history.get<{n:number}>("SELECT max(json_extract(stats,'$.posts')) n FROM author_quality")!.n;
    clock+=2*86_400_000;
    for(let i=0;i<5;i++){await runner.tick();clock+=60_000;}
    const after=history.count('SELECT count(*) n FROM post_quality');
    if(cached!==750||maxNeighbors>24||maxAuthorHistory>32||after!==0||history.count('SELECT count(*) n FROM author_quality')!==0)
      throw new Error('Measured quality history exceeded the retention or history bounds.');
    global.gc?.();
    const databaseMiB=mib(Number(history.db.pragma('page_count',{simple:true}))*Number(history.db.pragma('page_size',{simple:true})));
    batches.push({...measured,cached,maxNeighbors,maxAuthorHistory,retainedAfterCleanup:after,databaseMiB,heapAfterCleanupMiB:mib(process.memoryUsage().heapUsed)});
  }
  console.log(JSON.stringify({idle,simulation,quality:{posts:2250,postsPerSecond:Math.round(2_250_000/rankTotal),gcAvailable:!!global.gc,batches}}));
}finally{await runner.stop();history.close();rmSync(folder,{recursive:true,force:true});}
