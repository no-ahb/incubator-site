const { chromium } = require('playwright-core');
const axe = require('axe-core');
const vm = require('node:vm');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const base = 'http://127.0.0.1:8003';
const fixture = {exhibitions:[], artists:[], archive:[], press:[], about:{paragraphs:['Welcome'],team:[]},contact:{}};
let site = structuredClone(fixture);
let loseSaveReceipt = false;
const issues=[],files=new Map(),results=[];
const record=(type,data)=>console.log('AUDIT '+JSON.stringify({type,...data}));
const env={ADMIN_PASSWORD:'fixture-password',GITHUB_TOKEN:'fixture-token',REPO:'test/site',ALLOWED_ORIGINS:base,ISSUE_LABEL:'test'};
const crypto = require('node:crypto');
const blobs=new Map(),trees=new Map(),commits=new Map();
const sha = value => crypto.createHash('sha1').update(value).digest('hex');
let head=sha('baseline');
const worker=vm.createContext({Request,Response,Headers,URL,TextEncoder,TextDecoder,atob,btoa,crypto:crypto.webcrypto,console,fetch:async(url,init={})=>{
  const u=new URL(url);
  assert.equal(u.hostname,'api.github.com'); assert.ok(u.pathname.startsWith('/repos/test/site'));
  const path=decodeURIComponent(u.pathname);
  const body=init.body ? JSON.parse(init.body) : {};
  if(path.endsWith('/contents/data/shows.json')){
    if(init.method==='PUT'){site=JSON.parse(Buffer.from(body.content,'base64').toString());head=sha(JSON.stringify(site));return Response.json({commit:{sha:head}});}
    return Response.json({sha:sha(JSON.stringify(site)),content:Buffer.from(JSON.stringify(site)).toString('base64')});
  }
  if(path.endsWith('/git/blobs')){const bytes=Buffer.from(body.content,'base64');const id=sha(bytes);blobs.set(id,bytes);return Response.json({sha:id});}
  if(path.endsWith('/git/ref/heads/main'))return Response.json({object:{sha:head}});
  if(path.includes('/git/commits/'))return Response.json({tree:{sha:head}});
  if(path.endsWith('/git/trees')){const id=sha(JSON.stringify(body));trees.set(id,body.tree);return Response.json({sha:id});}
  if(path.endsWith('/git/commits')){const id=sha(JSON.stringify(body));commits.set(id,body);return Response.json({sha:id});}
  if(path.endsWith('/git/refs/heads/main')){
    const commit=commits.get(body.sha);
    if(commit.parents[0]!==head)return new Response(null,{status:422});
    for(const entry of trees.get(commit.tree)){if(entry.path==='data/shows.json')site=JSON.parse(entry.content);else {assert.ok(blobs.has(entry.sha));files.set(entry.path,blobs.get(entry.sha));}}
    head=body.sha;return Response.json({});
  }
  if(path.endsWith('/commits'))return Response.json([{sha:head}]);
  if(path.includes('/compare/'))return Response.json({status:'behind'});
  if(path.includes('/actions/workflows/'))return Response.json({workflow_runs:[]});
  if(path.endsWith('/issues')){if(init.method==='POST'){issues.unshift({...JSON.parse(init.body),number:1,html_url:base,created_at:new Date().toISOString(),comments:0});return Response.json(issues[0]);}return Response.json(issues);}
  return Response.json({});
}});
vm.runInContext(fs.readFileSync('worker/worker.js','utf8').replace('import { EmailMessage } from "cloudflare:email";','').replace('export default {','this.worker = {'),worker);
async function check(name,fn){try{await fn();results.push([name,'pass']);}catch(e){results.push([name,'failure',e.message.slice(0,360)]);}record('flow',{result:results.at(-1)});}
async function accessibility(p,name){
  await p.evaluate(axe.source);
  const violations=await p.evaluate(async()=> (await axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa']}})).violations.map(v=>({id:v.id,impact:v.impact,count:v.nodes.length,examples:v.nodes.slice(0,2).map(n=>({target:n.target,summary:n.failureSummary?.slice(0,200)}))})));
  record('accessibility',{name,violations});
}
async function run(){
  const server=spawn(process.execPath,['scripts/preview.cjs'],{stdio:'ignore'});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try{
    const c=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const p=await c.newPage();p.setDefaultTimeout(4000);
    const runtimeErrors=[];p.on('pageerror',e=>runtimeErrors.push(e.message));
    await c.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin===base&&req.method()==='GET'){
        const file=files.get(u.pathname.slice(1));if(u.pathname==='/build-info.json')return route.fulfill({json:{commit:head}});return file?route.fulfill({body:file,contentType:'image/jpeg'}):route.continue();
      }
      if(u.origin==='https://api.github.com') throw new Error('The staff browser must use the authenticated Worker');
      if(u.origin==='https://incubator-report-issue.noahberrie7.workers.dev'){
        const res=await worker.worker.fetch(new Request(req.url(),{method:req.method(),headers:{...req.headers(),origin:base},body:req.postData()||undefined}),env);
        if (loseSaveReceipt && u.pathname === '/admin/save-show' && req.method() === 'POST' && res.ok) {
          loseSaveReceipt = false;
          return route.abort('failed');
        }
        return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()});
      }
      return route.abort();
    });
    const button=(name,root=p)=>root.getByRole('button',{name,exact:true});
    const tab=async name=>{await button(name,p.locator('.inc-admin__tabs')).click();};
    const ready=()=>button('+ Add show').waitFor();
    const finish=async()=>{await p.locator('.inc-admin__flash[role=status]').waitFor();await p.locator('.inc-admin__tabs button:disabled').first().waitFor({state:'hidden'});};
    const pic = (name, source = 1) => ({
      name,
      mimeType: 'image/jpeg',
      buffer: fs.readFileSync('assets/shows/lines-in-the-sand/' + source + '.jpg')
    });
    await p.goto(base+'/admin/');
    await check('Staff sign-in',async()=>{await p.getByPlaceholder('Admin password').fill(env.ADMIN_PASSWORD);await button('Sign in').click();await ready();});
    await check('Solo show, biography, press release, article and three photos',async()=>{
      await button('+ Add show').click();await p.getByLabel('Artist *',{exact:true}).fill('Audit Artist');
      await p.getByLabel('Exhibition title',{exact:true}).fill('Autumn');await p.getByLabel('Start date').fill('2027-09-01');await p.getByLabel('End date').fill('2027-09-30');
      await p.locator('[contenteditable]').first().fill('Release copy');await p.locator('[contenteditable]').last().fill('Artist biography');
      await p.locator('input[type=file]').nth(0).setInputFiles(pic('hero.jpg'));await p.locator('input[type=file]').nth(1).setInputFiles([pic('one.jpg',2),pic('two.jpg',3)]);
      await button('+ Add press article').click();await p.getByLabel('Publication',{exact:true}).fill('Journal');await p.getByLabel('Article title').fill('Interview');await p.getByLabel('Article link').fill('https://example.org/interview');
      await button('Add show',p.locator('form')).click();await ready();const s=site.exhibitions[0];assert.equal(s.installation.length,2);assert.ok(s.heroImage&&s.pressRelease.includes('Release')&&s.press.length===1&&site.artists[0].bio.includes('biography'));assert.equal(files.size,3);assert.equal(new Set([s.heroImage,...s.installation]).size,3);assert.equal(commits.size,1);
    });
    await check('Reload then edit, hide and unhide',async()=>{
      await p.reload();await ready();await button('Edit').first().click();await p.getByLabel('Exhibition title',{exact:true}).fill('Autumn revised');await button('Save changes').click();await ready();assert.equal(site.exhibitions[0].title,'Autumn revised');
      await button('Hide').first().click();await button('Unhide').first().waitFor();assert.equal(site.exhibitions[0].hidden,true);await button('Unhide').first().click();await button('Hide').first().waitFor();assert.ok(!site.exhibitions[0].hidden);
    });
    await check('Group show and participating artists',async()=>{
      await tab('Shows');await button('+ Add show').click();await p.getByLabel('Group show (multiple artists)').check();await p.getByLabel('Exhibition title *').fill('Winter Group');await p.getByPlaceholder('One name per line (or comma-separated).').fill('Audit Artist\nAnother Artist');await button('Add show',p.locator('form')).click();await ready();assert.equal(site.exhibitions.find(s=>s.isGroup).groupArtists.length,2);
    });
    await check('About copy, team member and gallery image',async()=>{
      await tab('About');await p.locator('form textarea').fill('Gallery paragraph');await p.locator('input[type=file]').setInputFiles(pic('about.jpg'));await button('+ Add person').click();await p.getByLabel('Name',{exact:true}).last().fill('Gallery Staff');await p.getByLabel('Role',{exact:true}).last().fill('Registrar');await Promise.all([p.waitForResponse(r=>r.url().endsWith('/admin/save-content')&&r.request().method()==='POST'),button('Save About page').click()]);await finish();assert.equal(site.about.team[0].name,'Gallery Staff');assert.ok(site.about.image);
    });
    await check('Contact details, hours and mailing list',async()=>{
      await tab('Contact');await p.locator('form textarea').nth(0).fill('Gallery street');await p.locator('form textarea').nth(1).fill('Saturday 11–6');await p.getByLabel('General enquiries email').fill('info@example.org');await p.getByPlaceholder('https://…').last().fill('https://example.org/subscribe');await button('Save Contact page').click();await finish();assert.equal(site.contact.enquiriesEmail,'info@example.org');assert.equal(site.contact.mailingListUrl,'https://example.org/subscribe');
    });
    await check('Press year, article and removal',async()=>{
      await tab('Press');await button('+ Add year').click();await p.getByLabel('Year',{exact:true}).fill('2027');await p.getByLabel('Title',{exact:true}).fill('News');await p.getByLabel('Publication',{exact:true}).fill('Journal');await p.getByLabel('Link',{exact:true}).fill('https://example.org/news');await button('Save Press page').click();await finish();assert.equal(site.press[0].items[0].title,'News');await button('Remove',p.locator('form')).last().click();await button('Save Press page').click();await finish();assert.equal(site.press.length,0);
    });
    await check('Issue creation and listing',async()=>{
      await tab('Issues');await button('+ New issue').click();await p.getByLabel('Title',{exact:true}).fill('Fixture issue');await p.getByLabel('Description').fill('Sample gallery request');await button('Create issue').click();await p.getByText('#1 — Fixture issue').waitFor();assert.equal(issues.length,1);
    });
    await check('Editor at mobile width',async()=>{await tab('Shows');await button('+ Add show').click();await accessibility(p,'New show');record('layout',{screen:'new-show',viewport:390,width:await p.evaluate(()=>document.documentElement.scrollWidth)});});
    await check('Keep draft on tab change',async()=>{await p.getByLabel('Artist *',{exact:true}).fill('Unfinished artist');await tab('About');await tab('Add show');assert.equal(await p.getByLabel('Artist *',{exact:true}).inputValue(),'Unfinished artist');});
    await check('Dates, upload retry and loss of a save confirmation',async()=>{
      await tab('Shows');await button('+ Add show').click();await p.getByLabel('Artist *',{exact:true}).fill('Retry Example');
      await p.getByLabel('Start date').fill('2027-09-20');await p.getByLabel('End date').fill('2027-09-01');await button('Add show',p.locator('form')).click();await p.getByText('The end date is before the start date.').waitFor();
      await p.getByLabel('End date').fill('2027-09-30');await p.locator('input[type=file]').first().setInputFiles(pic('retry.jpg'));
      const beforeFiles=files.size;loseSaveReceipt=true;await button('Add show',p.locator('form')).click();await p.locator('.inc-report__error').waitFor();
      await button('Add show',p.locator('form')).click();await ready();assert.equal(site.exhibitions.filter(s=>s.artist==='Retry Example').length,1);assert.equal(files.size,beforeFiles);
    });
    await check('Two editors updating different fields on one show',async()=>{
      const first=p,second=await c.newPage();await second.goto(base+'/admin/');await second.getByPlaceholder('Admin password').fill(env.ADMIN_PASSWORD);await button('Sign in',second).click();
      for (const page of [first,second]) await page.locator('.inc-admin__row').filter({hasText:'Autumn revised'}).getByText('Edit',{exact:true}).click();
      await first.getByLabel('Exhibition title',{exact:true}).fill('Updated by first editor');await button('Save changes',first).click();await ready();
      await second.getByLabel('Opening note (optional)').fill('New opening time');await button('Save changes',second).click();await button('+ Add show',second).waitFor();
      const saved=site.exhibitions.find(s=>s.artist==='Audit Artist');assert.equal(saved.title,'Updated by first editor');assert.equal(saved.openingNote,'New opening time');await second.close();
    });
    await check('Clear dates and inspect saved display text',async()=>{
      await p.reload();await ready();await p.locator('.inc-admin__row').filter({hasText:'Updated by first editor'}).getByText('Edit',{exact:true}).click();
      await p.getByLabel('Start date').fill('');await p.getByLabel('End date').fill('');await button('Save changes').click();await ready();
      const saved=site.exhibitions.find(s=>s.artist==='Audit Artist'); assert.equal(saved.startISO,'');assert.equal(saved.endISO,'');assert.equal(saved.dates,'');
    });
    await check('Keyboard formatting',async()=>{
      await tab('Add show');const copy=p.locator('[contenteditable]').first();await copy.fill('Gallery text');await copy.press('Control+a');const bold=p.getByTitle('Bold (⌘B)').first();await bold.focus();await bold.press('Enter');assert.match(await copy.innerHTML(),/<(b|strong)>Gallery text/);
    });
    await p.emulateMedia({reducedMotion:'reduce'});
    for (const name of ['Shows','Add show','About','Contact','Press','Issues']) {
      await tab(name);
      await accessibility(p,'staff '+name);
      for(const width of [320,390,768,1440]){
        await p.setViewportSize({width,height:844});
        const overflow=await p.evaluate(w=>({doc:document.documentElement.scrollWidth,edges:[...document.querySelectorAll('main *')].filter(el=>el.getBoundingClientRect().right>w+1).slice(-6).map(el=>el.tagName+'.'+el.className)}),width);
        record('widths',{name,width,...overflow});
      }
      await p.setViewportSize({width:390,height:844});
    }
    await check('Staff sign-out',async()=>{await button('Sign out').click();await button('Sign in').waitFor();});
    for(const slug of ['/','/exhibitions/','/exhibitions/angels-exist/','/artists/amelia-cross/','/about/','/contact/','/press/','/admin/']) {
      await p.goto(base+slug);await p.evaluate(()=>document.fonts.ready);await accessibility(p,slug);
      for (const width of [320,390,768,1440]){
        await p.setViewportSize({width,height:844});record('widths',{name:slug,width,...await p.evaluate(w=>({doc:document.documentElement.scrollWidth,edges:[...document.querySelectorAll('main *')].filter(el=>el.getBoundingClientRect().right>w+1).slice(-6).map(el=>el.tagName+'.'+el.className)}),width)});
      }
      await p.setViewportSize({width:390,height:844});record('layout',{screen:slug,viewport:390,width:await p.evaluate(()=>document.documentElement.scrollWidth)});
    }
    await check('Mobile menu navigation, archive search and exhibition detail',async()=>{
      await p.goto(base+'/');await button('Menu').click();await p.locator('.inc-overlay').getByRole('link',{name:'Exhibitions',exact:true}).click();await p.getByLabel('Search exhibitions').fill('Angels Exist');await p.getByRole('link',{name:/Angels Exist/}).first().click();await p.getByRole('heading',{name:'Angels Exist',exact:true}).waitFor();await p.goBack();await p.waitForFunction(()=>document.querySelector('[aria-label="Search exhibitions"]')?.value==='Angels Exist');
    });
    assert.deepEqual(runtimeErrors,[]);record('runtime',{errors:runtimeErrors});record('summary',{results});if(results.some(([,status])=>status==='failure'))process.exitCode=1;
  }finally{await browser.close();server.kill();}
}
run().catch(e=>{console.error(e);process.exitCode=1});
