import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const lockPath=new URL('../apps/service/python/windows-x64.lock.json',import.meta.url);
const lock=JSON.parse(readFileSync(lockPath,'utf8'));

export async function stageWindowsPython(destination,cache,worker){
  if(process.platform!=='win32'||process.arch!=='x64')throw new Error('The first Windows package targets x64.');
  mkdirSync(cache,{recursive:true});
  mkdirSync(destination,{recursive:true});
  async function verifiedFile(entry,host){
    const url=new URL(entry.url);
    const name=url.pathname.split('/').at(-1);
    if(url.origin!==`https://${host}`||!/^[-\w.]+$/.test(name)||!/^[a-f0-9]{64}$/.test(entry.sha256))
      throw new Error('Invalid Python runtime lock entry.');
    const file=join(cache,name);
    if(!existsSync(file)){
      const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(90_000)});
      if(!response.ok)throw new Error(`Unable to download ${name}.`);
      const data=Buffer.from(await response.arrayBuffer());
      if(createHash('sha256').update(data).digest('hex')!==entry.sha256)throw new Error(`Checksum mismatch for ${name}.`);
      writeFileSync(file,data);
    }
    if(createHash('sha256').update(readFileSync(file)).digest('hex')!==entry.sha256)throw new Error(`Checksum mismatch for ${name}.`);
    return file;
  }
  function run(executable,args,input){
    const result=spawnSync(executable,args,{cwd:destination,encoding:'utf8',windowsHide:true,input,timeout:30_000});
    if(result.error)throw result.error;
    if(result.status!==0)throw new Error(result.stderr.trim()||`Runtime verification failed for ${executable}.`);
    return result.stdout.trim();
  }
  const [pythonArchive,...wheels]=await Promise.all([
    verifiedFile(lock.python,'www.python.org'),
    ...lock.wheels.map(wheel=>verifiedFile(wheel,'files.pythonhosted.org')),
  ]);
  run('tar.exe',['-xf',pythonArchive]);
  const python=join(destination,'python.exe');
  // Keep the embedded interpreter isolated. Add only the application-owned wheel directory.
  mkdirSync(join(destination,'packages'));
  writeFileSync(join(destination,'python314._pth'),'python314.zip\n.\npackages\n');
  run(python,['-I','-B',fileURLToPath(new URL('./install-python-wheels.py',import.meta.url)),
    destination,...wheels],JSON.stringify(lock));
  const probe=JSON.parse(run(python,['-I','-B','-X','utf8',worker],JSON.stringify({action:'status'})));
  if(probe.result?.status!=='Ready'||probe.result.version!==lock.wheels.find(wheel=>wheel.name==='twscrape').version)
    throw new Error('The staged collection worker did not pass its offline readiness probe.');
  console.log(`Verified embedded Python ${lock.python.version} and ${lock.wheels.length} pinned wheels with licenses.`);
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const root=fileURLToPath(new URL('..',import.meta.url));
  const local=join(root,'.local');
  mkdirSync(local,{recursive:true});
  if(realpathSync(local)!==resolve(local))throw new Error('The runtime cache must be inside the checkout.');
  const temporary=mkdtempSync(join(local,'windows-python-'));
  const runtime=join(local,'python-runtime-win-x64');
  try{
    await stageWindowsPython(temporary,join(local,'python-downloads'),
      join(root,'apps','service','python','twscrape_worker.py'));
    if(existsSync(runtime)){
      if(!lstatSync(runtime).isDirectory()||dirname(realpathSync(runtime))!==realpathSync(local))
        throw new Error('Unexpected development runtime directory.');
      rmSync(runtime,{recursive:true});
    }
    renameSync(temporary,runtime);
  }finally{
    if(existsSync(temporary)&&dirname(realpathSync(temporary))===realpathSync(local))rmSync(temporary,{recursive:true});
  }
}
