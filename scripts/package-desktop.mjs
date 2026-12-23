import {spawnSync} from 'node:child_process';
import {copyFileSync,cpSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {basename,dirname,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stageWindowsPython} from './windows-python.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const local=join(root,'.local');
// Some packaging tools expand braces in absolute ignore paths. Fail closed
// until their glob dependencies handle literal braces consistently.
const output=resolve(root,process.env.MONITOR_DESKTOP_RELEASE??'release');
if([root,output,process.cwd()].some(path=>/[{}]/.test(path)))
  throw new Error('Choose a build directory and output path without braces.');
const verifyOnly=process.argv.includes('--verify-stage');
mkdirSync(local,{recursive:true});
const stage=mkdtempSync(join(local,'desktop-build-'));
const metadata=JSON.parse(readFileSync(join(root,'apps','desktop','package.json'),'utf8'));
const lock=JSON.parse(readFileSync(join(root,'package-lock.json'),'utf8'));
const require=createRequire(import.meta.url);
delete metadata.scripts;
const electron=metadata.devDependencies.electron;
delete metadata.devDependencies;
for(const name of Object.keys(metadata.dependencies)){
  metadata.dependencies[name]=(lock.packages['apps/desktop/node_modules/'+name]??lock.packages['node_modules/'+name]).version;
}
metadata.name='smart-monitor';
metadata.build.electronVersion=electron;
metadata.build.npmRebuild=false;
if(process.argv.includes('--require-signing'))metadata.build.forceCodeSigning=true;
metadata.build.directories.output=output;
const desktopFiles=metadata.build.files.filter(file=>typeof file==='string');
metadata.build.files=[...desktopFiles,'!node_modules{,/**/*}'];
metadata.build.extraResources=[{from:'web',to:'web'},{from:'worker',to:'service'},{from:'node_modules',to:'service/node_modules'},{from:'runtime',to:'runtime'}];
if(process.platform==='win32')metadata.build.extraResources.push({from:'python-runtime',to:'python-runtime'});
metadata.build.win.icon='app.ico';
const rootManifest=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
if(metadata.version!==rootManifest.version)throw new Error('Desktop and application versions must agree.');
metadata.allowScripts=rootManifest.allowScripts;
metadata.overrides={'electron-updater':rootManifest.overrides['electron-updater'],'glob@14':rootManifest.overrides['glob@14']};
writeFileSync(join(stage,'package.json'),JSON.stringify(metadata,null,2));
for(const file of [...desktopFiles.filter(file=>file!=='package.json'),'installer.nsh'])
  copyFileSync(join(root,'apps','desktop',file),join(stage,file));
const icon=readFileSync(join(stage,'tray.png'));
const icoHeader=Buffer.alloc(22);
icoHeader.writeUInt16LE(1,2);
icoHeader.writeUInt16LE(1,4);
icoHeader.writeUInt16LE(1,10);
icoHeader.writeUInt16LE(32,12);
icoHeader.writeUInt32LE(icon.length,14);
icoHeader.writeUInt32LE(icoHeader.length,18);
writeFileSync(join(stage,'app.ico'),Buffer.concat([icoHeader,icon]));
mkdirSync(join(stage,'worker'));
copyFileSync(join(root,'dist','monitor.mjs'),join(stage,'worker','monitor.mjs'));
mkdirSync(join(stage,'worker','python'));
for(const file of ['twscrape_worker.py','requirements.txt'])
  copyFileSync(join(root,'apps','service','python',file),join(stage,'worker','python',file));
const web=join(root,'apps','web','out');
const manifest=JSON.parse(readFileSync(join(root,'apps','web','.next','prerender-manifest.json'),'utf8'));
const exportedPages=new Set(['','404',...Object.keys(manifest.routes).map(route=>route.slice(1))]);
cpSync(web,join(stage,'web'),{recursive:true,filter:file=>{
  const stat=lstatSync(file);
  if(stat.isDirectory())return true;
  const name=relative(web,file).split(sep).join('/');
  const asset=name.startsWith('_next/static/')&&/\.(?:js|css|woff2?)$/.test(name);
  const pageDir=name.slice(0,Math.max(0,name.lastIndexOf('/'))).replace(/(?:^|\/)__next\.[\w.-]+$/,'');
  const page=exportedPages.has(pageDir)&&/^(?:index\.(?:html|txt)|404\.html|__next\.[\w.-]+\.txt|__PAGE__\.txt)$/.test(basename(file));
  if(!stat.isFile()||!(asset||page))throw new Error('Unexpected file in the web export: '+name);
  return true;
}});

const env={
  ...process.env,
  npm_config_cache:process.env.npm_config_cache||join(local,'npm-cache'),
  ELECTRON_CACHE:process.env.ELECTRON_CACHE||join(local,'electron-cache'),
  ELECTRON_BUILDER_CACHE:process.env.ELECTRON_BUILDER_CACHE||join(local,'electron-builder-cache'),
};
const managedBuilderCache=join(local,'electron-builder-cache');
if(env.ELECTRON_BUILDER_CACHE===managedBuilderCache){
  mkdirSync(managedBuilderCache,{recursive:true});
  writeFileSync(join(managedBuilderCache,'package.json'),'{"type":"commonjs"}');
}
const run=(file,args)=>{
  const result=spawnSync(file,args,{cwd:stage,env,stdio:'inherit',windowsHide:true});
  if(result.error)throw result.error;
  if(result.status!==0)process.exit(result.status??1);
};
const npm=process.env.npm_execpath;
if(!npm)throw new Error('Run this script through npm run desktop:package.');
// Seed a standalone lock from the reviewed workspace, then prune away the other workspaces offline.
const packages={'':{name:metadata.name,version:metadata.version,dependencies:metadata.dependencies}};
for(const [path,entry] of Object.entries(lock.packages)){
  if(path.startsWith('node_modules/')&&!entry.link)packages[path]=entry;
}
for(const [path,entry] of Object.entries(lock.packages)){
  if(path.startsWith('apps/desktop/node_modules/'))packages[path.slice('apps/desktop/'.length)]=entry;
}
writeFileSync(join(stage,'package-lock.json'),JSON.stringify({...lock,name:metadata.name,packages}));
run(process.execPath,[npm,'install','--package-lock-only','--offline','--omit=dev','--ignore-scripts','--workspaces=false','--no-audit','--no-fund']);
const audited=new Set(Object.values(lock.packages).filter(entry=>entry.integrity)
  .map(entry=>JSON.stringify([entry.resolved,entry.version,entry.integrity])));
const stagedLock=JSON.parse(readFileSync(join(stage,'package-lock.json'),'utf8'));
for(const [path,entry] of Object.entries(stagedLock.packages)){
  if(path&&!audited.has(JSON.stringify([entry.resolved,entry.version,entry.integrity])))
    throw new Error('Unreviewed staged dependency: '+path+'. Update and audit the workspace lock before packaging.');
}
if(!verifyOnly){
  run(process.execPath,[npm,'ci','--omit=dev','--ignore-scripts','--workspaces=false','--no-audit','--no-fund']);
  run(process.execPath,[npm,'rebuild','better-sqlite3','--foreground-scripts','--workspaces=false']);
}
const platform={win32:'win',darwin:'darwin',linux:'linux'}[process.platform];
if(!platform||!['x64','arm64'].includes(process.arch))throw new Error('Build the bundle on its supported native OS and architecture.');
if(platform==='win'&&(process.arch!=='x64'||process.argv.some(arg=>/^--(?:arm64|ia32|universal)(?:=|$)/.test(arg))))
  throw new Error('The Windows runtime lock is for x64 only.');
// Ship the reviewed security baseline regardless of which Node executable launched npm.
const baseline=/^\^(24\.\d+\.\d+)$/.exec(rootManifest.engines.node)?.[1];
if(!baseline)throw new Error('Expected an exact Node 24 baseline in engines.node.');
const version='v'+baseline;
const archiveName=`node-${version}-${platform}-${process.arch}`;
const extension=platform==='win'?'.zip':'.tar.gz';
const download=async file=>{
  const result=await fetch(`https://nodejs.org/dist/${version}/${file}`,{signal:AbortSignal.timeout(120_000),redirect:'error'});
  if(!result.ok)throw new Error('Unable to download the official Node.js runtime.');
  return Buffer.from(await result.arrayBuffer());
};
const filename=archiveName+extension;
const cache=join(local,'node-runtime');
mkdirSync(cache,{recursive:true});
const sums=(await download('SHASUMS256.txt')).toString();
let archive;
try{archive=readFileSync(join(cache,filename));}catch{archive=await download(filename);}
const expected=sums.split(/\r?\n/).find(line=>line.trim().endsWith(' '+filename))?.split(/\s+/)[0];
if(!expected||createHash('sha256').update(archive).digest('hex')!==expected)throw new Error('Node.js runtime checksum verification failed.');
writeFileSync(join(cache,filename),archive);
run('tar',['-xf',join(cache,filename),archiveName+(platform==='win'?'/node.exe':'/bin/node'),archiveName+'/LICENSE']);
mkdirSync(join(stage,'runtime'));
copyFileSync(join(stage,archiveName,platform==='win'?'node.exe':'bin/node'),join(stage,'runtime',platform==='win'?'node.exe':'node'));
copyFileSync(join(stage,archiveName,'LICENSE'),join(stage,'runtime','LICENSE'));
const stagedNode=join(stage,'runtime',platform==='win'?'node.exe':'node');
const probe=spawnSync(stagedNode,['--version'],{encoding:'utf8',windowsHide:true});
if(probe.status!==0||probe.stdout.trim()!==version)throw new Error('Bundled Node.js failed its version check.');
if(platform==='win')
  await stageWindowsPython(join(stage,'python-runtime'),join(local,'python-downloads'),join(stage,'worker','python','twscrape_worker.py'));
if(verifyOnly){
  console.log('Verified desktop files, static web assets, Node '+version+' and '+(Object.keys(stagedLock.packages).length-1)+' locked dependency entries.');
  if(dirname(stage)!==resolve(local))throw new Error('Unexpected staging directory.');
  rmSync(stage,{recursive:true,force:true});
}else{
  run(stagedNode,['-e','const db = new (require("better-sqlite3"))(":memory:"); db.close();']);
  run(process.execPath,[resolve(require.resolve('electron-builder/package.json'),'..','cli.js'),'--projectDir',stage,
    ...process.argv.slice(2).filter(arg=>arg!=='--require-signing')]);
}
