import { _electron as electron, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import Database from 'better-sqlite3';

const local=resolve('.local');
mkdirSync(local,{recursive:true});
const profile=mkdtempSync(join(local,'desktop-smoke-'));
const development=process.argv.includes('--dev');
const accountOnly=process.argv.includes('--account-only');
const windows=process.platform==='win32';
const mac=process.platform==='darwin';
const macFolder=process.arch==='arm64'?'mac-arm64':'mac';
const packaged=resolve(process.env.MONITOR_DESKTOP_RELEASE??'release',windows?'win-unpacked':mac?join(macFolder,'Smart Monitor.app','Contents'):'linux-unpacked');
const resource=join(packaged,mac?'Resources':'resources');
// The dashboard opens after the application's 20-second worker readiness window.
const firstWindowTimeout=30_000;
const env:Record<string,string>={...Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[1]!==undefined)),
  MONITOR_PROFILE:profile,MONITOR_DESKTOP_SMOKE:'1',npm_node_execpath:process.execPath};
if(windows&&!development){
  const pathKey=Object.keys(env).find(key=>key.toLowerCase()==='path')??'Path';
  env[pathKey]=join(env.SystemRoot??'C:\\Windows','System32');
  delete env.npm_node_execpath;
  for(const key of ['VIRTUAL_ENV','PYTHONHOME','PYTHONPATH','MONITOR_PYTHON','MONITOR_TWSCRAPE_LIVE'])delete env[key];
}
const runtime=development?process.execPath:join(resource,'runtime',windows?'node.exe':'node');
const worker=development?resolve('dist/monitor.mjs'):join(resource,'service','monitor.mjs');
const cli=(...args:string[])=>execFileSync(runtime,[worker,...args],{env,encoding:'utf8',timeout:10_000});
let instance:Awaited<ReturnType<typeof electron.launch>>|undefined;
const pid=()=>JSON.parse(readFileSync(join(profile,'runtime.json'),'utf8')).pid as number;
const running=(processId:number)=>{try{process.kill(processId,0);return true;}catch{return false;}};
const protectNetwork=(app:NonNullable<typeof instance>)=>app.context().route('**/*',
  route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
async function measureDesktop(label:string){
  if(windows){
    await delay(2500);
    const electronIds=await instance!.evaluate(({app})=>app.getAppMetrics().map(p=>p.pid));
    const desktopRoot=instance!.process().pid!;
    const service=pid();
    const ids=[...electronIds,service];
    const measured=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`
      $idsToSample=@(${ids.join(',')})
      $descendants=@(${desktopRoot})
      $relations=Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId -ErrorAction Stop
      do {
        $children=@($relations | Where-Object {$_.ParentProcessId -in $descendants -and $_.ProcessId -notin $descendants} | ForEach-Object {[int]$_.ProcessId})
        $descendants+=$children
      } while($children.Count)
      $idsToSample=@($idsToSample+$descendants | Sort-Object -Unique)
      $first=@{}
      foreach ($p in Get-Process -Id $idsToSample -ErrorAction SilentlyContinue){$first[$p.Id]=$p.TotalProcessorTime.TotalSeconds}
      $timer=[Diagnostics.Stopwatch]::StartNew()
      Start-Sleep -Seconds 3
      @(foreach ($p in Get-Process -Id $idsToSample -ErrorAction SilentlyContinue){
        if($first.ContainsKey($p.Id)){[pscustomobject]@{pid=$p.Id;ws=$p.WorkingSet64;privateCommit=$p.PrivateMemorySize64;cpu=100*($p.TotalProcessorTime.TotalSeconds-$first[$p.Id])/$timer.Elapsed.TotalSeconds}}
      }) | ConvertTo-Json -Compress
    `],{encoding:'utf8',windowsHide:true});
    const rows=JSON.parse(measured) as {pid:number;ws:number;privateCommit:number;cpu:number}[];
    const totals=(rowsToSum:typeof rows)=>({
      wsMiB:Math.round(rowsToSum.reduce((sum,row)=>sum+row.ws,0)/1048576),
      privateCommitMiB:Math.round(rowsToSum.reduce((sum,row)=>sum+row.privateCommit,0)/1048576),
      cpuCorePercent:Number(rowsToSum.reduce((sum,row)=>sum+row.cpu,0).toFixed(1)),
    });
    console.log(JSON.stringify({label,electron:totals(rows.filter(row=>electronIds.includes(row.pid))),
      electronAndService:totals(rows.filter(row=>ids.includes(row.pid))),appTree:totals(rows),processes:rows.length}));
    return;
  }
  const sample=()=>instance!.evaluate(({app})=>app.getAppMetrics().map(process=>({
    type:process.type,workingSetKiB:process.memory.workingSetSize,cpu:process.cpu.percentCPUUsage,
  })));
  await sample();
  await delay(750);
  const processes=await sample();
  console.log(JSON.stringify({label,windowMs:750,processes:processes.length,
    electronWorkingSetMiB:Math.round(processes.reduce((sum,process)=>sum+process.workingSetKiB,0)/1024),
    electronCpuPercent:Number(processes.reduce((sum,process)=>sum+process.cpu,0).toFixed(3))}));
}
try {
  const executablePath=development?createRequire(resolve('apps/desktop/package.json'))('electron') as string:
    windows?join(packaged,'Smart Monitor.exe'):mac?join(packaged,'MacOS','Smart Monitor'):join(packaged,'smart-monitor');
  if(!existsSync(executablePath))throw new Error('Build the native desktop package before running its smoke test.');
  instance=await electron.launch({executablePath,args:development?[resolve('apps/desktop')]:[],env,timeout:60_000});
  await protectNetwork(instance);
  const original=await instance.firstWindow({timeout:firstWindowTimeout});
  await expect(original.getByRole('heading',{name:'Dashboard'})).toBeVisible();
  await expect(original.getByRole('button',{name:'Start monitoring'})).toBeVisible({timeout:15_000});
  let reopened=original;
  if(!accountOnly){
    await measureDesktop('desktop-idle-dashboard');
    await original.getByRole('link',{name:'Settings',exact:true}).click();
    await original.getByRole('checkbox',{name:'Desktop notifications',exact:true}).uncheck();
    await original.getByRole('button',{name:'Save settings'}).click();
    await expect(original.getByText('Settings saved.')).toBeVisible();
    await original.getByRole('link',{name:'Watchlists',exact:true}).click();
    await original.getByRole('button',{name:'Use SQLite example'}).click();
    await original.getByRole('button',{name:'Save watchlist'}).click();
    await expect(original.getByRole('heading',{name:'SQLite releases'})).toBeVisible();
    await original.close();
    cli('resume');
    await expect.poll(()=>JSON.parse(cli('status')).lastSuccess).not.toBeNull();
    await measureDesktop('tray-collecting');
    const shown=instance.waitForEvent('window',{timeout:12_000});
    await instance.evaluate(({app})=>app.emit('activate'));
    reopened=await shown;
    await expect(reopened.getByText(/SQLite release candidate is ready/)).toBeVisible();
    await reopened.getByRole('link',{name:/^Notifications/}).click();
    await expect(reopened.getByText('Matched SQLite releases')).toBeVisible();
    await reopened.getByRole('link',{name:'Settings',exact:true}).click();
    const attempt=reopened.waitForResponse(response=>response.url().endsWith('/api/v1/notifications/test'),{timeout:12_000});
    await reopened.getByRole('button',{name:'Send test notification'}).click();
    const native=await (await attempt).json() as {result:string};
    expect(['submitted','unavailable']).toContain(native.result);
    console.log('Native test result: '+native.result);
  }
  const routeAccount=(app:NonNullable<typeof instance>)=>app.context().route('https://x.com/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(/^\/fixture_slot_[2-5]$/.test(path))return route.fulfill({
      contentType:'text/html',headers:{'Set-Cookie':`auth_token=desktop-offline-${path.at(-1)}; Path=/; Secure; HttpOnly; Max-Age=3600`},
      body:'<h1>Fixture slot profile</h1><button>Edit profile</button>',
    });
    if(path==='/home')return route.fulfill({
      contentType:'text/html',headers:{'Set-Cookie':'auth_token=desktop-fixture-only; Path=/; Secure; HttpOnly; Max-Age=3600'},
      body:'<h1>Fixture account</h1><a href="/fixture_user">Profile</a><a href="/other_user">Switch account</a>',
    });
    if(path==='/fixture_user')return route.fulfill({contentType:'text/html',body:'<h1>Fixture profile</h1><button>Edit profile</button><a href="/account/access">Challenge</a>'});
    if(path==='/account/access')return route.fulfill({contentType:'text/html',body:'<h1>Verify account</h1><a href="/limited">Rate limit</a>'});
    if(path==='/limited')return route.fulfill({status:429,contentType:'text/html',body:'<h1>Try later</h1>'});
    if(path==='/other_user')return route.fulfill({
      contentType:'text/html',headers:{'Set-Cookie':'auth_token=desktop-fixture-other; Path=/; Secure; HttpOnly; Max-Age=3600'},
      body:'<h1>Other fixture profile</h1><button>Edit profile</button><a href="/expired">Expire session</a>',
    });
    if(path==='/expired')return route.fulfill({status:401,contentType:'text/html',body:'<h1>Session rejected</h1>'});
    return route.fulfill({contentType:'text/html',body:'<a href="/home">Complete fixture sign-in</a>'});
  });
  await routeAccount(instance);
  await reopened.getByRole('link',{name:'Data sources',exact:true}).click();
  await expect(reopened.getByText('Automatic X collection requires X authorization.',{exact:false})).toBeVisible();
  if(windows)await reopened.getByRole('checkbox',{name:/Remember my sign-in/}).check();
  const accountOpened=instance.waitForEvent('window',{timeout:12_000});
  await reopened.getByRole('button',{name:'Open X sign-in'}).click();
  const accountWindow=await accountOpened;
  await accountWindow.getByRole('link',{name:'Complete fixture sign-in'}).click();
  await expect(accountWindow.getByRole('heading',{name:'Fixture account'})).toBeVisible();
  const browserAction=async(button:string,page=reopened)=>{
    const attempt=page.waitForResponse(response=>response.url().endsWith('/api/v1/sources/session/browser'));
    await page.getByRole('button',{name:button,exact:true}).click();
    return (await attempt).json();
  };
  expect(await browserAction('Check browser session')).toEqual({status:'Profile confirmation required',persistent:windows});
  expect(await browserAction('Confirm my X profile')).toEqual({status:'Profile confirmation required',persistent:windows});
  await accountWindow.getByRole('link',{name:'Profile',exact:true}).click();
  await expect(accountWindow.getByRole('button',{name:'Edit profile'})).toBeVisible();
  expect(await browserAction('Confirm my X profile')).toEqual({status:'Connected',persistent:windows,handle:'fixture_user'});
  await expect(reopened.getByText('@fixture_user',{exact:true})).toBeVisible();
  const identityPath=join(profile,'desktop','x-account-identity');
  if(windows){
    const sealed=readFileSync(identityPath);
    expect(sealed.includes('fixture_user')).toBe(false);
    expect(sealed.includes('desktop-fixture-only')).toBe(false);
  }
  await expect(reopened.getByText('Live collection unavailable',{exact:true})).toBeVisible();
  const allow=reopened.getByRole('button',{name:'Allow automatic collection',exact:true});
  if(windows&&!development)await expect(allow).toBeVisible();
  if(await allow.count()){
    await expect(allow).toBeDisabled();
    await reopened.getByRole('checkbox',{name:/I have permission from X/}).check();
    await allow.click();
    await expect(reopened.getByText('Permission saved.',{exact:false})).toBeVisible();
    await expect(reopened.getByRole('button',{name:'Enable collection',exact:true})).toBeEnabled();
    await reopened.getByRole('button',{name:'Turn off automatic collection',exact:true}).click();
    await expect(allow).toBeDisabled();
    await expect(reopened.getByRole('button',{name:'Enable collection',exact:true})).toHaveCount(0);
  }
  await expect(reopened.getByText('desktop-fixture-only')).toHaveCount(0);
  await accountWindow.getByRole('link',{name:'Challenge'}).click();
  await expect(accountWindow.getByRole('heading',{name:'Verify account'})).toBeVisible();
  expect(await browserAction('Check browser session')).toEqual({status:'Verification required',persistent:windows});
  await expect(reopened.getByText('@fixture_user',{exact:true})).toHaveCount(0);
  await accountWindow.getByRole('link',{name:'Rate limit'}).click();
  await expect(accountWindow.getByRole('heading',{name:'Try later'})).toBeVisible();
  expect(await browserAction('Check browser session')).toEqual({status:'Rate limited',persistent:windows});
  let active=accountWindow;
  if(windows){
    await instance.close();
    instance=await electron.launch({executablePath,args:development?[resolve('apps/desktop')]:[],env,timeout:60_000});
    await protectNetwork(instance);
    await routeAccount(instance);
    reopened=await instance.firstWindow({timeout:firstWindowTimeout});
    await reopened.getByRole('link',{name:'Data sources',exact:true}).click();
    await expect(reopened.getByText('@fixture_user',{exact:true})).toBeVisible();
    await expect(reopened.getByRole('button',{name:'Confirm my X profile'})).toHaveCount(0);
    const opened=instance.waitForEvent('window',{timeout:12_000});
    await browserAction('Open X account window');
    active=await opened;
  }else{
    await active.goto('https://x.com/home');
  }
  await active.getByRole('link',{name:'Switch account'}).click();
  await expect(reopened.getByText('Profile confirmation required',{exact:true})).toBeVisible();
  await expect(reopened.getByText('@fixture_user',{exact:true})).toHaveCount(0);
  await expect(active.getByRole('button',{name:'Edit profile'})).toBeVisible();
  expect(await browserAction('Confirm my X profile')).toEqual({status:'Connected',persistent:windows,handle:'other_user'});
  await active.getByRole('link',{name:'Expire session'}).click();
  await expect(reopened.getByText('Session expired',{exact:true})).toBeVisible();
  await expect(reopened.getByText('@other_user',{exact:true})).toHaveCount(0);
  expect(existsSync(identityPath)).toBe(false);
  expect(await browserAction('Disconnect browser')).toEqual({status:'Disconnected',persistent:false});
  const reopenedAccount=instance.waitForEvent('window',{timeout:12_000});
  await browserAction('Open X sign-in');
  active=await reopenedAccount;
  await active.getByRole('link',{name:'Complete fixture sign-in'}).click();
  await active.getByRole('link',{name:'Profile',exact:true}).click();
  await expect(active.getByRole('button',{name:'Edit profile'})).toBeVisible();
  expect(await browserAction('Confirm my X profile')).toMatchObject({status:'Connected',handle:'fixture_user'});
  await expect(reopened.getByText('Local X browser session cleared.')).toHaveCount(0);
  await reopened.getByRole('button',{name:'Add account'}).click();
  const second=reopened.getByRole('region',{name:'X account 2',exact:true});
  const secondOpened=instance.waitForEvent('window',{timeout:12_000});
  await second.getByRole('button',{name:'Open X sign-in'}).click();
  const secondWindow=await secondOpened;
  await secondWindow.getByRole('link',{name:'Complete fixture sign-in'}).click();
  await secondWindow.getByRole('link',{name:'Switch account'}).click();
  await expect(secondWindow.getByRole('button',{name:'Edit profile'})).toBeVisible();
  await second.getByRole('button',{name:'Confirm my X profile'}).click();
  await expect(reopened.getByText('@other_user',{exact:true})).toBeVisible();
  await expect(reopened.getByText('@fixture_user',{exact:true})).toBeVisible();
  await reopened.getByRole('region',{name:'@other_user',exact:true}).getByRole('button',{name:'Remove account'}).click();
  await reopened.getByRole('dialog',{name:'Remove X account'}).getByRole('button',{name:'Remove account'}).click();
  await expect(reopened.getByText('@other_user',{exact:true})).toHaveCount(0);
  await expect(reopened.getByText('@fixture_user',{exact:true})).toBeVisible();
  console.log('Isolated X-window fixture passed confirmation, challenge, rate limit, switching, expiry and reconnect.'+(windows?' Windows identity restore passed.':''));
  if(!accountOnly){
    await measureDesktop('desktop-one-saved-slot');
    for(let number=2;number<=5;number++){
      await reopened.getByRole('button',{name:'Add account'}).click();
      const slot=reopened.getByRole('region',{name:'X account '+number,exact:true});
      await expect(slot).toBeVisible();
      if(windows)await slot.getByRole('checkbox',{name:/Remember my sign-in/}).check();
      const created=instance.waitForEvent('window',{timeout:12_000});
      await slot.getByRole('button',{name:'Open X sign-in'}).click();
      const account=await created;
      await expect(account.getByRole('link',{name:'Complete fixture sign-in'})).toBeVisible();
      await account.goto('https://x.com/fixture_slot_'+number);
      await expect(account.getByRole('button',{name:'Edit profile'})).toBeVisible();
      await slot.getByRole('button',{name:'Confirm my X profile'}).click();
      await expect(reopened.getByRole('region',{name:'@fixture_slot_'+number,exact:true})).toBeVisible();
      await account.close();
    }
    await expect(reopened.getByRole('button',{name:'Add account'})).toBeDisabled();
    await measureDesktop('desktop-five-offline-confirmed-slots');
    await active.close();
    const idleWindows=async()=>{
      await delay(500);
      return instance!.evaluate(({app,BrowserWindow})=>({windows:BrowserWindow.getAllWindows().length,
        renderers:app.getAppMetrics().filter(p=>p.type==='Tab').length,
        electronPrivateMiB:Math.round(app.getAppMetrics().reduce((sum,p)=>sum+(p.memory.privateBytes??0),0)/1024)}));
    };
    const beforeReopen=await idleWindows();
    const first=reopened.getByRole('region',{name:'@fixture_user',exact:true});
    for(let cycle=0;cycle<6;cycle++){
      const shown=instance.waitForEvent('window',{timeout:12_000});
      await first.getByRole('button',{name:'Open X account window'}).click();
      const view=await shown;
      await expect(view.getByRole('heading',{name:'Fixture account'})).toBeVisible();
      await view.close();
    }
    await expect.poll(()=>instance!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length)).toBe(1);
    const afterReopen=await idleWindows();
    expect(afterReopen.renderers).toBe(beforeReopen.renderers);
    console.log(JSON.stringify({label:'six-account-window-reopens',beforeReopen,afterReopen}));
    if(windows){
      await reopened.getByRole('link',{name:'Overview',exact:true}).click();
      await expect(reopened.getByRole('heading',{name:'Monitoring',exact:true})).toBeVisible();
      await reopened.locator('.collector .robot-stage').scrollIntoViewIfNeeded();
      await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].minimize());
      await expect.poll(()=>reopened.evaluate(()=>document.documentElement.hasAttribute('data-monitor-hidden')&&!document.querySelector('.robot-stage canvas'))).toBe(true);
      await instance.evaluate(({BrowserWindow})=>{const win=BrowserWindow.getAllWindows()[0];win.restore();win.focus();});
      await expect.poll(()=>reopened.evaluate(()=>!document.hidden&&!document.documentElement.hasAttribute('data-monitor-hidden'))).toBe(true);
    }
    if(windows&&development){
      const previous=pid();
      process.kill(previous,'SIGKILL');
      await expect.poll(()=>{try{return pid();}catch{return previous;}},{timeout:15_000}).not.toBe(previous);
      await expect.poll(()=>{try{return JSON.parse(cli('status')).lastSuccess!==null;}catch{return false;}}).toBe(true);
      await expect.poll(()=>running(previous)).toBe(false);
      console.log('Unexpected worker termination recovered from its fixture SQLite WAL.');
    }
  }
  const workerPid=pid();
  const desktopPids=await instance.evaluate(({app})=>app.getAppMetrics().map(p=>p.pid));
  await instance.close();
  instance=undefined;
  await expect.poll(()=>{
    try{cli('status');return true;}catch{return false;}
  }).toBe(false);
  await expect.poll(()=>running(workerPid)).toBe(false);
  await expect.poll(()=>desktopPids.filter(running)).toEqual([]);
  if(windows&&!development){
    instance=await electron.launch({executablePath,args:['--background'],env,timeout:60_000});
    await protectNetwork(instance);
    await expect.poll(()=>{try{return JSON.parse(cli('status')).source;}catch{return null;}},{timeout:15_000}).toBe('mock');
    expect(await instance.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().length)).toBe(0);
    const backgroundWorker=pid();
    execFileSync(executablePath,['--installer-quit'],{env,timeout:20_000,windowsHide:true});
    await expect.poll(()=>running(backgroundWorker),{timeout:15_000}).toBe(false);
    await instance.close().catch(()=>{});
    instance=undefined;
    const fixture=new Database(join(profile,'monitor.sqlite'));
    try{
      fixture.prepare("INSERT INTO settings(key,value_json) VALUES ('release:fixture','true')").run();
    }finally{fixture.close();}
    const independent=join(profile,'personal-backup.txt');
    writeFileSync(independent,'disposable independent backup');
    execFileSync(executablePath,['--erase-for-uninstall'],{env,timeout:90_000,windowsHide:true});
    const erased=new Database(join(profile,'monitor.sqlite'),{readonly:true});
    try{
      expect(erased.prepare("SELECT key FROM settings WHERE key='release:fixture'").get()).toBeUndefined();
      expect(erased.prepare('SELECT count(*) AS count FROM watchlists').get()).toEqual({count:0});
    }finally{erased.close();}
    expect(existsSync(identityPath)).toBe(false);
    expect(existsSync(join(profile,'runtime.json'))).toBe(false);
    expect(readFileSync(independent,'utf8')).toBe('disposable independent backup');
    console.log('Bundled Windows app passed background launch, installer shutdown and opt-in profile erasure with a system-only PATH.');
  }
  const database=new Database(join(profile,'monitor.sqlite'),{readonly:true});
  try{expect(database.pragma('integrity_check',{simple:true})).toBe('ok');}finally{database.close();}
  console.log(accountOnly?'Local X Account desktop fixture passed.':
    `${development?'Development':'Packaged'} desktop (${process.platform}/${process.arch}): worker, dashboard, background polling, notification history, activation and quit passed.`);
} catch(error) {
  try{console.error(readFileSync(join(profile,'desktop','desktop.log'),'utf8'));}catch{ /* startup may fail before logging */ }
  throw error;
} finally {
  if(instance)await instance.close().catch(()=>{});
  rmSync(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
