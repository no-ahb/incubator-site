const assert = require('node:assert/strict');
const {setTimeout: pause} = require('node:timers/promises');
const production = 'https://www.incubatorart.com';

async function verify(origin) {
  const get = async path => {
    const response = await fetch(origin + path, {signal:AbortSignal.timeout(20000),headers:{'User-Agent':'IncubatorGalleryRelease/1.0'}});
    assert.equal(response.status, 200, origin + path + ' response');
    return response;
  };
  let info;
  for (let attempt = 0; attempt < 30; attempt++) {
    info = await (await get('/build-info.json')).json();
    if (info.commit === process.env.EXPECTED_COMMIT) break;
    if (attempt === 0) console.log('Waiting for the release at ' + origin);
    await pause(30000);
  }
  assert.equal(info.commit, process.env.EXPECTED_COMMIT);
  const xml = await (await get('/sitemap.xml')).text();
  const robots = await (await get('/robots.txt')).text();
  assert.ok(robots.includes('Sitemap: ' + production + '/sitemap.xml'));
  const homeResponse = await get('/');
  assert.ok(!/noindex/i.test(homeResponse.headers.get('x-robots-tag') || ''));
  const home = await homeResponse.text();
  const tags = [...home.matchAll(/<meta name="(google-site-verification|msvalidate\.01)" content="([^"]+)"/gi)]
    .map(match => match[1] + '=' + match[2]).sort();
  assert.equal(tags.length,2);
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => {
    const url = new URL(match[1]);
    assert.equal(url.origin, production);
    return url.pathname;
  });
  assert.ok(paths.length >= 100);
  for (const path of paths) {
    const response = await get(path);
    const html = await response.text();
    assert.match(html, /<h1[\s>]/, path + ' missing heading');
    assert.ok(html.includes('href="' + production + path + '"'), path + ' public URL');
    if (info.host === 'cloudflare') {
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    }
    await pause(150);
  }
  const admin = await (await get('/admin/')).text();
  assert.match(admin, /<script[^>]+src=/);
  console.log(JSON.stringify({origin,commit:info.commit,host:info.host,sitemapRoutes:paths.length,admin:200,searchVerification:tags.map(t=>t.split('=')[0])}));
  return {tags,xml,robots};
}
(async()=>{
  const live = await verify(production);
  assert.deepEqual(await verify('https://incubator-site.pages.dev'),live);
})().catch(error=>{console.error(error);process.exitCode=1;});
