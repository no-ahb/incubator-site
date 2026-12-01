// Compare production with the candidate on the same hosted Chromium runner.
const {chromium}=require('playwright-core');
const sharp=require('sharp');
const fs=require('node:fs/promises');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const routes=['/','/exhibitions/','/exhibitions/angels-exist/','/artists/amelia-cross/','/press/','/about/','/contact/'];
const live='https://www.incubatorart.com', candidate='http://127.0.0.1:8003';

async function view(browser,origin,route,width) {
  const context=await browser.newContext({viewport:{width,height:900},deviceScaleFactor:1,reducedMotion:'reduce',isMobile:width<600,hasTouch:width<600});
  try {
    const page=await context.newPage();
    // The map is third-party and varies by viewer. Compare the surrounding layout.
    await page.route('https://maps.google.com/**',r=>r.fulfill({contentType:'text/html',body:''}));
    await page.goto(origin+route,{waitUntil:'load'});
    await page.evaluate(async()=>{
      await document.fonts.ready;
      await Promise.all([...document.images].filter(i=>i.getBoundingClientRect().top<innerHeight).map(i=>i.decode().catch(()=>{})));
    });
    const body=await page.locator('main').innerText();
    const rects=await page.locator('header,main h1,main h2,main img,footer').evaluateAll(nodes=>nodes.filter(n=>n.getBoundingClientRect().top<innerHeight).map(n=>{
      const r=n.getBoundingClientRect();return [n.tagName,Math.round(r.x),Math.round(r.y),Math.round(r.width),Math.round(r.height)];
    }));
    const screenshot=await page.screenshot({animations:'disabled',timeout:15000});
    return {body,rects,screenshot};
  } finally {await context.close();}
}

async function measure(browser,origin,route) {
  const c=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true});
  try {
    const p=await c.newPage(), session=await c.newCDPSession(p);
    await session.send('Network.enable');await session.send('Network.emulateNetworkConditions',{offline:false,latency:150,downloadThroughput:200000,uploadThroughput:93750});
    await session.send('Emulation.setCPUThrottlingRate',{rate:4});
    await p.addInitScript(()=>{window.largest=0;new PerformanceObserver(l=>{for(const e of l.getEntries())window.largest=e.startTime}).observe({type:'largest-contentful-paint',buffered:true});});
    await p.goto(origin+route,{waitUntil:'load'});await p.waitForTimeout(1800);
    return await p.evaluate(()=>{
      const resources=performance.getEntriesByType('resource').filter(e=>new URL(e.name).origin===location.origin);
      return {lcp:Math.round(window.largest),bytes:resources.reduce((n,e)=>n+e.transferSize,performance.getEntriesByType('navigation')[0].transferSize),requests:resources.length+1};
    });
  } finally{await c.close();}
}
async function compare(browser) {
  const folder=process.env.RUNNER_TEMP+'/gallery-visuals';await fs.mkdir(folder,{recursive:true});
  for(const route of routes) for(const width of [390,1440]){
    const baseline=await view(browser,live,route,width), changed=await view(browser,candidate,route,width);
    assert.equal(changed.body,baseline.body,route+' visible text');
    const orig=await sharp(baseline.screenshot).removeAlpha().raw().toBuffer(), next=await sharp(changed.screenshot).removeAlpha().raw().toBuffer();
    let pixels=0,totalDifference=0;
    for(let i=0;i<orig.length;i+=3){
      const delta=[0,1,2].map(c=>Math.abs(orig[i+c]-next[i+c]));totalDifference+=delta[0]+delta[1]+delta[2];if(Math.max(...delta)>24)pixels++;
    }
    const result={route,width,identicalGeometry:JSON.stringify(baseline.rects)===JSON.stringify(changed.rects),changedPixelPercent:+(pixels*300/orig.length).toFixed(2),meanChannelDifference:+(totalDifference/orig.length).toFixed(2)};
    const name=route.replaceAll('/','_')+width;
    await fs.writeFile(folder+'/'+name+'-before.png',baseline.screenshot);await fs.writeFile(folder+'/'+name+'-after.png',changed.screenshot);
    console.log('PUBLIC VISUAL',JSON.stringify(result));
    assert.equal(result.identicalGeometry,true,route + " public layout at " + width);
    assert.ok(result.meanChannelDifference <= 4 && result.changedPixelPercent <= 6,route + " screenshot changed beyond artwork sampling tolerance");
    if (!result.identicalGeometry) console.log('PUBLIC GEOMETRY',JSON.stringify({route,width,before:baseline.rects,after:changed.rects}));
  }
}
async function main(){
 const server=spawn(process.execPath,['scripts/preview.cjs'],{stdio:'ignore'});
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
 try {
   await compare(browser);
   for(const route of routes.slice(0,3)) for(let trial=1;trial<=3;trial++) {
      console.log('PUBLIC PERFORMANCE',JSON.stringify({route,trial,...await measure(browser,candidate,route)}));
   }
 } finally {await browser.close();server.kill();}
}
main().catch(err=>{console.error(err);process.exitCode=1;});
