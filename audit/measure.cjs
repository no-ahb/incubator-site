const { chromium } = require('playwright-core');
const fs = require('node:fs');
const { publicRoutes, pagePath } = require('../js/site-utils.js');
const data = require('../data/shows.json');
const origin = 'https://www.incubatorart.com';
const record = (type, values) => console.log('AUDIT ' + JSON.stringify({type,...values}));
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));

async function crawl() {
  const issues = [];
  const routes = publicRoutes(data);
  for (const route of routes) {
    const path = pagePath(route);
    try {
      const res = await fetch(origin + path,{signal:AbortSignal.timeout(12000)});
      const html = await res.text();
      if (res.status !== 200 || !html.includes('href="' + origin + path + '"') || !/<h1[\s>]/.test(html)) issues.push([path,res.status]);
    } catch (e) { issues.push([path,e.message]); }
    await pause(200);
  }
  record('routes',{count:routes.length,issues});
}
async function measure(browser,slug,mobile,trial,saveData=false) {
  const c = await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:900},deviceScaleFactor:mobile?2:1,isMobile:mobile,hasTouch:mobile});
  try {
    const p = await c.newPage(), session = await c.newCDPSession(p);
    if(mobile) {
      await session.send('Network.enable');
      await session.send('Network.emulateNetworkConditions',{offline:false,latency:150,downloadThroughput:200000,uploadThroughput:93750});
      await session.send('Emulation.setCPUThrottlingRate',{rate:4});
    }
    if (saveData) await p.addInitScript(()=>Object.defineProperty(navigator.connection,'saveData',{get:()=>true}));
    await p.addInitScript(()=>{
      window.lab={lcp:0,cls:0};
      new PerformanceObserver(l=>{for(const e of l.getEntries()){window.lab.lcp=Math.round(e.startTime);window.lab.hero=e.element?.tagName}}).observe({type:'largest-contentful-paint',buffered:true});
      new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput)window.lab.cls+=e.value}).observe({type:'layout-shift',buffered:true});
    });
    await p.goto(origin+slug,{waitUntil:'load',timeout:90000});
    await p.waitForTimeout(1800);
    const values=await p.evaluate(()=>{
      const nav=performance.getEntriesByType('navigation')[0];
      const resources=performance.getEntriesByType('resource');
      const local=resources.filter(x=>new URL(x.name).origin===location.origin);
      return {...window.lab,cls:Number(window.lab.cls.toFixed(3)),ttfb:Math.round(nav.responseStart),load:Math.round(nav.loadEventEnd),bytes:local.reduce((n,x)=>n+x.transferSize,nav.transferSize),requests:local.length+1,overflow:document.documentElement.scrollWidth>innerWidth,top:local.sort((a,b)=>b.transferSize-a.transferSize).slice(0,4).map(x=>[new URL(x.name).pathname,x.transferSize])};
    });
    record('perf',{slug,mobile,trial,saveData,...values});
  }finally{await c.close();}
}
async function run(){
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    for (const host of [origin,'https://incubator-site.pages.dev']) {
      const c=await browser.newContext(), page=await c.newPage(), trackers=new Set(), external=new Set();
      page.on('request', req => {
        const url=new URL(req.url());
        if (url.protocol !== 'https:') return;
        if (url.hostname !== new URL(host).hostname) external.add(url.hostname);
        if (/(^|\.)(google-analytics\.com|googletagmanager\.com|analytics\.google\.com|cloudflareinsights\.com|plausible\.io|clarity\.ms|connect\.facebook\.net)$/.test(url.hostname) || /\/(g\/collect|gtag\/js|gtm\.js)(\?|$)/.test(url.pathname)) trackers.add(url.hostname);
      });
      await page.goto(host + '/', {waitUntil:'load'});
      for (const path of ['/exhibitions/','/contact/']) {
        await page.goto(host + path,{waitUntil:'load'});
        await page.waitForTimeout(1000);
      }
      record('integrations',{host,externalHosts:[...external].sort(),analyticsHosts:[...trackers].sort()});
      await c.close();
    }
    for(let trial=1;trial<=3;trial++) {
      for(const route of ['/','/exhibitions/','/exhibitions/angels-exist/']) await measure(browser,route,true,trial);
    }
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1});
