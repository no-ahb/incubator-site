const assert = require('node:assert/strict');
const {setTimeout: pause} = require('node:timers/promises');
const production = 'https://www.incubatorart.com';

async function verify(origin) {
  const get = async path => {
    const response = await fetch(origin + path, {signal:AbortSignal.timeout(20000)});
    assert.equal(response.status, 200, origin + path + ' response');
    return response;
  };
  const info = await (await get('/build-info.json')).json();
  assert.equal(info.commit, process.env.EXPECTED_COMMIT);
  const xml = await (await get('/sitemap.xml')).text();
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
  console.log(JSON.stringify({origin,commit:info.commit,host:info.host,sitemapRoutes:paths.length,admin:200}));
}
(async()=>{
  await verify(production);
  await verify('https://incubator-site.pages.dev');
})().catch(error=>{console.error(error);process.exitCode=1;});
