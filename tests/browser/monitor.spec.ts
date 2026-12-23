import {test,expect} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve,join} from 'node:path';
import {Monitor} from '../../apps/service/monitor';
import {Store} from '../../apps/service/storage';
import {defaultJobs,defaults,unknownMetrics,watchlist} from '../../packages/contracts/index';

const root=resolve('.local');
let profile:string;
function cli(...args:string[]) {
  return execFileSync(process.execPath,[resolve('dist/monitor.mjs'),...args],{env:{...process.env,MONITOR_PROFILE:profile},encoding:'utf8',timeout:15_000}).trim();
}
test.beforeEach(async({context})=>{
  mkdirSync(root,{recursive:true});
  profile=mkdtempSync(join(root,'browser-profile-'));
  await context.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
});
test.afterEach(async()=>{
  try {
    cli('stop');
    await new Promise(resolve=>setTimeout(resolve,500));
  } finally {rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
});

test('production launcher, watchlist preview, closed-tab polling, feedback and durable restart',async({page,context},testInfo)=>{
  test.setTimeout(75_000);
  cli('start');
  const runtime=JSON.parse(readFileSync(join(profile,'runtime.json'),'utf8'));
  const launch=await fetch(runtime.origin+'/api/control/bootstrap',{method:'POST',headers:{'x-monitor-control':runtime.token,
    'Content-Type':'application/json'},body:JSON.stringify({external:true})});
  const {url}=await launch.json();
  expect(fileURLToPath(url)).toMatch(/launcher-[\w-]{43}\.html$/);
  expect(new URL(url).hash).toBe('');
  await page.route(url,route=>route.continue());
  await page.goto(url);
  await expect(page.getByRole('heading',{name:'Dashboard'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Start monitoring'})).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button',{name:'Start monitoring'})).toBeVisible();
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await page.getByRole('checkbox',{name:'Desktop notifications',exact:true}).uncheck();
  await expect(page.getByRole('checkbox',{name:'Allow desktop notifications for simulated posts'})).not.toBeChecked();
  await page.getByRole('checkbox',{name:'Reduce motion'}).check();
  await page.getByRole('button',{name:'Save settings'}).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await page.getByRole('link',{name:'Watchlists',exact:true}).click();
  await page.getByRole('button',{name:'Use SQLite example'}).click();
  await page.getByRole('button',{name:'Test watchlist'}).click();
  await expect(page.getByText('SQLite (original), release candidate (original)',{exact:true})).toBeVisible();
  await expect(page.getByText('Final ranking',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Save watchlist'}).click();
  await expect(page.getByRole('heading',{name:'SQLite releases'})).toBeVisible();
  await page.close();
  cli('resume');
  let active=await context.newPage();
  await active.goto(cli('open','--print'));
  await expect(active.getByText(/SQLite release candidate is ready/)).toBeVisible();
  await active.screenshot({path:testInfo.outputPath('dashboard-desktop.png')});
  await active.getByRole('button',{name:/SQLite release candidate is ready/}).click();
  await expect(active.getByRole('dialog',{name:'Post details'})).toBeVisible();
  await expect(active.getByText('100 · Immediate · SQLite releases')).toBeVisible();
  await active.getByRole('button',{name:'Useful',exact:true}).click();
  await expect(active.getByRole('button',{name:'Useful',exact:true})).toHaveAttribute('aria-pressed','true');
  await active.keyboard.press('Escape');
  await expect(active.getByRole('dialog')).toHaveCount(0);
  await expect(active.getByRole('button',{name:/SQLite release candidate is ready/})).toBeFocused();
  await active.getByRole('link',{name:/^Notifications/}).click();
  await expect(active.getByText(/Matched SQLite releases/)).toBeVisible();
  await active.getByRole('button',{name:'Mark read',exact:true}).click();
  await expect(active.getByRole('button',{name:'Mark unread',exact:true})).toBeVisible();
  await active.close();
  cli('stop');
  await new Promise(resolve=>setTimeout(resolve,600));
  active=await context.newPage();
  await active.goto(cli('open','--print'));
  await expect(active.getByText(/SQLite release candidate is ready/)).toBeVisible();
  await active.getByRole('link',{name:'Settings',exact:true}).click();
  await active.getByRole('button',{name:'Pause monitoring'}).click();
  await expect(active.getByText('Monitoring paused.')).toBeVisible();
  await active.getByRole('link',{name:'Watchlists',exact:true}).click();
  await expect(active.getByRole('button',{name:'Start monitoring'})).toHaveCount(1);
  await active.getByRole('link',{name:'Overview',exact:true}).click();
  await active.setViewportSize({width:320,height:720});
  await expect(active.getByRole('button',{name:'Menu'})).toBeVisible();
  expect(await active.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await active.screenshot({path:testInfo.outputPath('dashboard-320.png')});
});

test('watchlist preview shows a related keyword separately from hiring intent and alert eligibility',async({page})=>{
  cli('start');
  await page.goto(cli('open','--print'));
  await page.getByRole('link',{name:'Watchlists',exact:true}).click();
  await page.getByRole('button',{name:'New watchlist'}).click();
  await page.getByLabel('Name',{exact:true}).fill('Internships');
  await page.getByRole('combobox',{name:'Type',exact:true}).selectOption('related');
  await page.getByLabel('Term',{exact:true}).fill('Internship');
  await page.getByText('Freshness, quality, and alert limits',{exact:true}).click();
  await page.getByLabel('Override global quality settings',{exact:true}).check();
  await page.getByRole('combobox',{name:'Topic profile',exact:true}).selectOption('Jobs and internships');
  await page.getByRole('combobox',{name:'Quality filter',exact:true}).selectOption('Strict');
  const sample=page.getByRole('textbox',{name:'Sample text',exact:true});
  await sample.fill('Wayfair is hiring a Machine Learning Intern in Bangalore. Apply through our official careers page.');
  await page.getByText('Sample age, language, and engagement',{exact:true}).click();
  for(const label of ['Likes','Replies','Reposts'])await page.getByRole('spinbutton',{name:label,exact:true}).fill('0');
  await page.getByRole('button',{name:'Test watchlist'}).click();
  await expect(page.getByText('intern (related to Internship)',{exact:true})).toBeVisible();
  await expect(page.getByText('Likes 0 · Views Unknown · Replies 0 · Reposts 0',{exact:true})).toBeVisible();
  await expect(page.getByText(/Eligible for (immediate|standard) alert/)).toBeVisible();
  await page.getByRole('spinbutton',{name:'Likes',exact:true}).fill('9000');
  await page.getByRole('spinbutton',{name:'Views',exact:true}).fill('10000');
  await page.getByRole('button',{name:'Test watchlist'}).click();
  await expect(page.getByText(/90% of reported views/)).toBeVisible();
  await sample.fill('My friend went for an internship and had a terrible experience.');
  await expect(page.getByText(/90% of reported views/)).toHaveCount(0);
  await page.getByRole('button',{name:'Test watchlist'}).click();
  await expect(page.getByText('Internship (original)',{exact:true})).toBeVisible();
  await expect(page.getByText(/No match · Personal experience/)).toBeVisible();
  await expect(page.getByText('Ineligible',{exact:true})).toBeVisible();
  await sample.fill('Guaranteed internship requiring a ₹999 registration fee.');
  await page.getByRole('button',{name:'Test watchlist'}).click();
  await expect(page.getByText(/applicant fee or deposit, guaranteed employment or selection/)).toBeVisible();
});

test('local collection cards show available preview fields and an independent Open on X link',async({page})=>{
  const store=new Store(join(profile,'monitor.sqlite'));
  const now=Date.now(),id='1951234567890123456';
  try{
    const list=store.saveList(watchlist.parse({name:'SQLite',terms:[{direction:'include',kind:'word',text:'SQLite'}]}),now);
    new Monitor(store,()=>now).ingest({namespace:'x',id,canonicalId:id,collector:'session',text:'SQLite release candidate from a local fixture',
      authorId:'42',displayName:'SQLite News',handle:'sqlite_news',createdAt:now-60_000,observedAt:now,observation:'website:twscrape:fixture',
      kind:'original',language:'en',metrics:{...unknownMetrics,likes:12,replies:0},
      media:[{kind:'photo',url:'https://pbs.twimg.com/media/fixture.png',width:640,height:480,alt:'Release image',durationMs:null}]},[list],now,false,true);
    const closed='1951234567890123457';
    new Monitor(store,()=>now).ingest({namespace:'x',id:closed,canonicalId:closed,collector:'session',
      text:'SQLite engineering internship at Acme. Apply by 2000-01-01 via our careers page.',
      authorId:'43',displayName:'Expired opening',handle:'acme',createdAt:now-60_000,observedAt:now,
      observation:'website:twscrape:closed-fixture',kind:'original',language:'en',metrics:unknownMetrics},[list],now,false,true);
  }finally{store.close();}
  await page.goto(cli('open','--print'));
  await page.getByRole('link',{name:'Post feed',exact:true}).click();
  await page.getByRole('combobox',{name:'Source',exact:true}).selectOption('session');
  const card=page.locator('.post-row').filter({hasText:'SQLite News'});
  await expect(card.getByText('@sqlite_news')).toBeVisible();
  await expect(card.getByText('12 likes')).toBeVisible();
  await expect(card.getByText('0 replies')).toBeVisible();
  await expect(card.getByText('views')).toHaveCount(0);
  await expect(card.getByText('1 photo')).toBeVisible();
  await expect(card.getByRole('link',{name:'Open on X'})).toHaveAttribute('href',`https://x.com/i/web/status/${id}`);
  await card.getByRole('button',{name:/SQLite release candidate from a local fixture/}).click();
  const detail=page.getByRole('dialog',{name:'Post details'});
  await expect(detail.getByRole('link',{name:'Open on X'})).toBeVisible();
  await detail.getByText('Media (1)').click();
  await expect(detail.getByText(/640 × 480 · Release image/)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await expect(page.getByLabel('Post age')).toHaveValue('86400');
  await expect(page.getByLabel('Quality filter')).toHaveValue('Balanced');
  await page.getByLabel('Post age').selectOption('3600');
  await page.getByLabel('Quality filter').selectOption('Custom');
  await page.getByLabel('Topic profile').selectOption('Jobs and internships');
  await page.getByText('Advanced quality controls',{exact:true}).click();
  await page.getByLabel('Minimum quality score').fill('100');
  await page.getByRole('button',{name:'Save settings',exact:true}).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await page.getByRole('link',{name:'Post feed',exact:true}).click();
  await page.getByRole('combobox',{name:'Source',exact:true}).selectOption('session');
  await page.getByRole('combobox',{name:'Show',exact:true}).selectOption('filtered');
  await expect(card.getByText('Insufficient opportunity details')).toBeVisible();
  const closed=page.locator('.post-row').filter({hasText:'Expired opening'});
  await expect(closed.getByText('Closed applications')).toBeVisible();
  await expect(closed.getByRole('button',{name:'Restore to feed'})).toHaveCount(0);
  await card.getByRole('button',{name:'Restore to feed'}).click();
  await expect(page.getByText('Post restored to the feed.')).toBeVisible();
  await page.getByRole('combobox',{name:'Show',exact:true}).selectOption('visible');
  await expect(card).toBeVisible();
});

const softwareWebGL=test.extend({launchOptions:[{
  args:['--no-proxy-server','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader'],
},{scope:'worker'}]});

softwareWebGL('dashboard renders the WebGL mascot at a supported fur density',async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(cli('open','--print'));
  const mascot=page.locator('.robot-stage');
  await mascot.scrollIntoViewIfNeeded();
  await expect(mascot.locator('canvas')).toHaveAttribute('data-fur-strands',/^(1800|5000)$/,{timeout:15_000});
});

test('small layout shows static mascot when WebGL is unavailable',async({page})=>{
  await page.addInitScript(()=>{
    const get=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(this:HTMLCanvasElement,type:string,...args:unknown[]) {
      if(type.startsWith('webgl')) return null;
      return Reflect.apply(get,this,[type,...args]);
    } as typeof get;
  });
  await page.setViewportSize({width:320,height:720});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(cli('open','--print'));
  await expect(page.locator('.avatar-body')).toBeVisible();
  await expect(page.locator('.robot-stage')).toHaveAttribute('data-reduced','true');
  await expect(page.getByRole('link',{name:'Create watchlist'})).toBeVisible();
});

test('confirmed erasure removes the app recovery copy and revokes the browser session',async({page})=>{
  const recovery=join(profile,'monitor.sqlite.migration-12345678-1234-4123-8123-123456789012');
  const independent=join(profile,'user-backup.sqlite');
  writeFileSync(recovery,'disposable recovery fixture');
  writeFileSync(independent,'independent fixture');
  await page.goto(cli('open','--print'));
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await page.getByRole('button',{name:'Review erasure'}).click();
  await page.getByLabel('Type ERASE to confirm').fill('ERASE');
  await page.getByRole('button',{name:'Erase profile',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Local profile erased'})).toBeVisible();
  expect(existsSync(recovery)).toBe(false);
  expect(existsSync(independent)).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading',{name:'Open your workspace'})).toBeVisible();
});

test('watchlist editing, form validation, keyboard focus and feed loading recover locally',async({page})=>{
  await page.goto(cli('open','--print'));
  await page.getByRole('link',{name:'Watchlists',exact:true}).click();
  const newList=page.getByRole('button',{name:'New watchlist'});
  await newList.click();
  const editor=page.getByRole('dialog',{name:'New watchlist'});
  await editor.getByRole('button',{name:'Save watchlist'}).click();
  await expect(editor.locator('input:invalid').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(newList).toBeFocused();
  await page.getByRole('button',{name:'Use SQLite example'}).click();
  await page.getByRole('button',{name:'Save watchlist'}).click();
  const original=page.locator('.watch-card').filter({has:page.getByRole('heading',{name:'SQLite releases',exact:true})});
  await original.getByRole('button',{name:'Duplicate'}).click();
  await page.getByRole('button',{name:'Save watchlist'}).click();
  const copy=page.locator('.watch-card').filter({has:page.getByRole('heading',{name:'SQLite releases copy',exact:true})});
  await copy.getByRole('button',{name:'Edit'}).click();
  await page.getByRole('textbox',{name:'Name',exact:true}).fill('SQLite maintenance');
  await page.getByRole('button',{name:'Save watchlist'}).click();
  const saved=page.locator('.watch-card').filter({has:page.getByRole('heading',{name:'SQLite maintenance',exact:true})});
  await saved.getByRole('button',{name:'Pause',exact:true}).click();
  await expect(saved.getByRole('button',{name:'Resume',exact:true})).toBeVisible();
  await saved.getByRole('button',{name:'Resume',exact:true}).click();
  await expect(saved.getByRole('button',{name:'Pause',exact:true})).toBeVisible();
  await saved.getByRole('button',{name:'Delete SQLite maintenance'}).click();
  await page.getByRole('dialog',{name:'Delete watchlist'}).getByRole('button',{name:'Delete watchlist'}).click();
  await expect(saved).toHaveCount(0);
  let release!:()=>void;
  const hold=new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/api/v1/posts?collector=*',async route=>{
    await hold;
    return route.fulfill({status:503,json:{error:{message:'Fixture feed unavailable'}}});
  });
  try{
    await page.getByRole('link',{name:'Post feed',exact:true}).click();
    await expect(page.getByText('Loading posts…',{exact:true})).toBeVisible();
  }finally{release();}
  await expect(page.getByText('Fixture feed unavailable')).toBeVisible();
  await page.unroute('**/api/v1/posts?collector=*');
  await page.getByRole('combobox',{name:'Show',exact:true}).selectOption('filtered');
  await expect(page.getByRole('heading',{name:'No filtered posts'})).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});

test('Employer boards can be selected independently while paused and links to the collected listings',async({page})=>{
  await page.goto(cli('open','--print'));
  await expect(page.getByRole('button',{name:'Start monitoring'})).toBeVisible();
  await page.getByRole('link',{name:'Data sources',exact:true}).click();
  const card=page.locator('section').filter({has:page.getByRole('heading',{name:'Employer boards'})}).last();
  await card.getByText(/Manage employer boards/).click();
  await card.getByLabel('Provider').selectOption('Lever');
  await card.getByLabel('Board name').fill('fixture-company');
  await card.getByRole('button',{name:'Add board'}).click();
  const row=card.locator('.preference-row').filter({hasText:'fixture-company'});
  await expect(row.getByRole('checkbox')).toBeChecked();
  await row.getByRole('checkbox').click();
  await expect(row.getByRole('checkbox')).not.toBeChecked();
  await page.reload();
  await card.getByText(/Manage employer boards/).click();
  await expect(row.getByRole('checkbox')).not.toBeChecked();
  await row.getByRole('button',{name:'Remove'}).click();
  await expect(row).toHaveCount(0);
  await card.getByRole('button',{name:'Use employer boards'}).click();
  await expect(card.getByRole('button',{name:'Selected',exact:true})).toBeDisabled();
  await page.reload();
  await expect(card.getByRole('button',{name:'Selected',exact:true})).toBeDisabled();
  await card.getByRole('link',{name:'View listings'}).click();
  await expect(page).toHaveURL(/collector=ashby&view=collected/);
  await expect(page.locator('select').filter({has:page.locator('option[value="ashby"]')}).first()).toHaveValue('ashby');
});

test('local source controls validate sharing and import posts from a JSON file',async({page})=>{
  await page.goto(cli('open','--print'));
  await page.getByRole('link',{name:'Watchlists',exact:true}).click();
  await page.getByRole('button',{name:'Use SQLite example'}).click();
  await page.getByRole('button',{name:'Save watchlist'}).click();
  await expect(page.getByRole('heading',{name:'SQLite releases'})).toBeVisible();
  await page.getByRole('link',{name:'Data sources',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Local X Account',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Hosted Monitoring',exact:true})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Official X API',exact:true})).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Simulated',exact:true})).toBeVisible();
  await expect(page.getByText('Automatic X collection requires X authorization.',{exact:false})).toBeVisible();
  await page.getByText('Advanced · request usage and collection').click();
  await expect(page.getByText('Collection engine',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Allow automatic collection'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Enable collection'})).toHaveCount(0);
  await expect(page.getByText('Available in the desktop app')).toBeVisible();
  await page.getByRole('button',{name:'Share selected X post'}).click();
  const sharing=page.getByRole('dialog',{name:'Share a selected X post'});
  await sharing.getByLabel('X post permalink').fill('https://example.invalid/m/status/42');
  await sharing.getByLabel('Selected excerpt').fill('A user-selected example about SQLite');
  await expect(sharing.getByRole('button',{name:'Save selected post'})).toBeDisabled();
  await sharing.getByRole('checkbox',{name:'I choose to store this excerpt locally.'}).check();
  await sharing.getByRole('button',{name:'Save selected post'}).click();
  await expect(page.getByText('Paste an HTTPS link to the selected X post.')).toBeVisible();
  await sharing.getByLabel('X post permalink').fill('https://x.com/example/status/42');
  await sharing.getByRole('button',{name:'Save selected post'}).click();
  await sharing.getByRole('link',{name:'View saved post'}).click();
  const post=page.getByRole('dialog',{name:'Post details'});
  await expect(post.getByText('A user-selected example about SQLite')).toBeVisible();
  await expect(post.getByText('User-shared excerpt')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('link',{name:'Data sources',exact:true}).click();
  await page.getByRole('button',{name:'Import posts',exact:true}).click();
  const imports=page.getByRole('dialog',{name:'Import X posts'});
  const download=page.waitForEvent('download');
  await imports.getByRole('link',{name:'Download JSON example'}).click();
  expect((await download).suggestedFilename()).toBe('smart-monitor-posts.example.json');
  await imports.getByLabel('Post file').setInputFiles({
    name:'posts.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify([
      {url:'https://x.com/example/status/43',text:'SQLite release candidate from a JSON file',language:'en',metrics:{likes:200}},
    ])),
  });
  await expect(imports.getByRole('button',{name:'Import selected file'})).toBeDisabled();
  await imports.getByRole('checkbox',{name:/I choose to store these posts/}).check();
  await imports.getByRole('button',{name:'Import selected file'}).click();
  await expect(imports.getByRole('status')).toHaveText('1 saved');
  await imports.getByRole('link',{name:'View manual posts'}).click();
  await expect(page.getByRole('combobox',{name:'Source',exact:true})).toHaveValue('manual');
  const imported=page.getByRole('button',{name:/SQLite release candidate from a JSON file/});
  await expect(imported).toContainText('Manual import');
  await expect(imported).toContainText('SQLite releases');
  let widgetRequests=0;
  await page.route('https://platform.twitter.com/widgets.js',route=>{
    widgetRequests++;
    return route.fulfill({contentType:'text/javascript',body:"document.body.insertAdjacentHTML('beforeend','<p>Fixture widget loaded</p>');"});
  });
  await page.getByRole('link',{name:'Settings',exact:true}).click();
  await page.getByRole('checkbox',{name:/Offer official X embeds/}).check();
  await page.getByRole('button',{name:'Save settings'}).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await page.goto(new URL('/feed/?post=42&source=x',page.url()).toString());
  await page.getByText('Official X embed',{exact:true}).click();
  expect(widgetRequests).toBe(0);
  await page.getByRole('button',{name:'Agree and load X embed'}).click();
  await expect(page.frameLocator('iframe[title="Official X post"]').getByText('Fixture widget loaded')).toBeVisible();
  expect(widgetRequests).toBe(1);
});

test('guided discovery, local verification, saved and dismissed views',async({page})=>{
  test.setTimeout(80000);
  const store=new Store(join(profile,'monitor.sqlite')),now=Date.now();
  try{
    store.set('preferences',{...defaults,reduceMotion:true});
    store.run("UPDATE data_sources SET active=0");
    store.run("UPDATE data_sources SET active=1 WHERE id='session'");
    const list=store.saveList(watchlist.parse({name:'Software internships',terms:[{direction:'include',kind:'related',text:'intern'}],
      jobs:{...defaultJobs,mode:'Remote',roles:['Software','Backend'],skills:['React','TypeScript','SQL'],employment:'Internship',beginner:true,minimum:800,currency:'EUR'},
      quality:{...defaults.quality,profile:'Jobs and internships'}}),now);
    const monitor=new Monitor(store,()=>now);
    for(const [i,text] of [
      'Pine Studio is hiring a Backend Intern. Remote worldwide. EUR 1300/month. No experience required. Skills: TypeScript, SQL. Apply now.',
      'Blue Finch is hiring a Frontend Intern. Fully remote. React and TypeScript. Apply via careers. Applications close 2031-02-15.',
      'Harbor is hiring a Software Intern. Mandatory office attendance. Apply now.'
    ].entries()){
      const id=String(181000+i);
      monitor.ingest({namespace:'x',id,canonicalId:id,collector:'session',text,authorId:id,displayName:null,handle:null,
        createdAt:now-(2+i)*3600000,observedAt:now,observation:'website:twscrape:'+id,kind:'original',language:'en',metrics:unknownMetrics},[list],now,false,true);
    }
  }finally{store.close();}
  const shot=async(name:string)=>{
    if(!process.env.MONITOR_SCREENSHOTS)return;
    await page.screenshot({path:join(root,'v2-shots',name+'.png'),animations:'disabled',fullPage:true});
  };
  const navigate=async(name:string)=>page.getByRole('link',{name,exact:true}).first().click();
  await page.setViewportSize({width:1280,height:850});
  await page.goto(cli('open','--print'));
  await navigate('Post feed');
  await page.getByRole('combobox',{name:'Source',exact:true}).selectOption('session');
  const cards=page.locator('.opportunity');
  await expect(cards).toHaveCount(2);
  await cards.first().getByRole('button',{name:'Save',exact:true}).click();
  await expect(cards.first().getByRole('button',{name:'Saved'})).toBeVisible();
  await page.getByRole('button',{name:'Saved',exact:true}).first().click();
  await expect(cards).toHaveCount(1);
  await cards.first().getByText('View & verify').click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Official listing URL').fill('https://careers.example/jobs/22?utm_source=sample');
  await dialog.getByText('Extract from pasted listing').click();
  await dialog.getByLabel('Public listing text only',{exact:false}).fill('Pine Studio is hiring a Backend Intern. Remote worldwide. EUR 1300/month.');
  await dialog.getByText('Extract details').click();
  await expect(dialog.getByLabel('Fixed pay in EUR per month',{exact:false})).toHaveValue('1300');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button',{name:'Save review'}).click();
  await expect(dialog.getByRole('heading',{name:/Verified by you/})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'Verified',exact:true}).click();
  await expect(cards).toHaveCount(1);
  await page.getByRole('button',{name:'All results'}).click();
  await expect(cards).toHaveCount(2);
  await shot('feed');
  await page.setViewportSize({width:360,height:760});
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  await shot('mobile');
  await page.setViewportSize({width:1280,height:850});
  await cards.last().getByText('Dismiss').click();
  await expect(cards).toHaveCount(1);
  await page.getByRole('combobox',{name:'Show',exact:true}).selectOption('filtered');
  await cards.getByText('Undo dismissal').click();
  await expect(cards).toHaveCount(1);
  await navigate('Watchlists');
  await page.getByText('Browse templates').click();
  await dialog.getByLabel('Backend',{exact:true}).check();
  await dialog.getByText('Customize template').click();
  await expect(dialog.getByLabel('Roles for ranking')).toHaveValue('Backend');
  await expect(dialog.getByLabel('Watchlist enabled')).not.toBeChecked();
  await dialog.getByLabel('Work mode').selectOption('Hybrid');
  await dialog.getByLabel('Pay period').selectOption('hour');
  await dialog.getByLabel('Minimum fixed pay').fill('25');
  await dialog.getByLabel('Sample text').fill('Hiring software intern. USD 20/hour. Apply now.');
  await dialog.getByText('Test watchlist').click();
  await expect(dialog.getByText(/REJECTED ·/)).toBeVisible();
  page.once('dialog',box=>box.accept());
  await dialog.getByRole('button',{name:'Cancel'}).click();
  await page.getByText('Guided setup').click();
  await dialog.getByRole('combobox',{name:'Topic',exact:true}).selectOption('Jobs and internships');
  await dialog.getByLabel('Desired roles').fill('Frontend, mobile');
  await dialog.getByText('Review watchlist').click();
  await expect(dialog.getByText('Vacancy requirements',{exact:true})).toBeVisible();
  await shot('guided');
  await dialog.getByRole('combobox',{name:'Employment',exact:true}).selectOption('Internship');
  await dialog.getByText('Save watchlist').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Frontend · mobile'})).toBeVisible();
  await shot('watchlists');
  for(const [link,file] of [['Overview','home'],['Notifications','alerts'],['Data sources','sources'],['Settings','settings']]){
    await navigate(link);
    await expect(page.getByRole('heading',{level:1,name:link==='Overview'?'Dashboard':link,exact:true})).toBeVisible();
    await expect(page.locator('.content .panel').first()).toBeVisible();
    await expect(page.getByText(/Loading (top matches|notifications)/)).toHaveCount(0);
    await shot(file);
  }
  const download=page.waitForEvent('download');
  await page.getByRole('button',{name:/Export settings/}).click();
  const savedFile=await download;
  const data=JSON.parse(readFileSync((await savedFile.path())!,'utf8'));
  expect(data.saved).toHaveLength(1);
  expect(data.watchlists).toHaveLength(2);
  expect(data.watchlists[0]).not.toHaveProperty('accountSlot');
  await page.getByText('Advanced · ranking and optional requests').click();
  await page.getByLabel('Following sync').selectOption('false');
  await page.getByLabel('Alert delivery').selectOption('important');
  await page.getByText('Save settings').click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await navigate('Overview');
  await navigate('Settings');
  await expect(page.getByLabel('Following sync')).toHaveValue('false');
  await expect(page.getByLabel('Alert delivery')).toHaveValue('important');
  await page.getByText('Clear unsaved history').click();
  await expect(dialog.getByText('Delete unsaved posts')).toBeDisabled();
  await dialog.getByLabel('Type CLEAR').fill('CLEAR');
  await dialog.getByText('Delete unsaved posts').click();
  await expect(page.getByText('Unsaved history cleared.')).toBeVisible();
  await navigate('Post feed');
  await page.getByRole('button',{name:'Saved',exact:true}).first().click();
  await expect(cards).toHaveCount(1);
});

test('all six release pages fit a narrow screen and the mobile menu exposes its state',async({page})=>{
  await page.setViewportSize({width:320,height:680});
  await page.goto(cli('open','--print'));
  const pages=[
    ['Overview','Dashboard'],['Watchlists','Watchlists'],['Post feed','Post feed'],
    ['Notifications','Notifications'],['Data sources','Data sources'],['Settings','Settings'],
  ];
  for(const [link,title] of pages){
    const menu=page.getByRole('button',{name:'Menu',exact:true});
    await expect(menu).toHaveAttribute('aria-expanded','false');
    await menu.click();
    await expect(menu).toHaveAttribute('aria-expanded','true');
    await page.getByRole('link',{name:link,exact:true}).first().click();
    await expect(page.getByRole('heading',{level:1,name:title})).toBeVisible();
    await expect(menu).toHaveAttribute('aria-expanded','false');
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBe(320);
  }
  await expect(page.getByText('The local history database is not encrypted at rest.',{exact:false})).toBeVisible();
});
