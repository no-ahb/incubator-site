const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { read, workerHarness } = require('./helpers.cjs');

async function waitFor(find, description) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = find();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Timed out waiting for ' + description);
}

test('staff can create a show and reopen it while Pages still serves the previous programme', async t => {
  const worker = workerHarness();
  let failRead = false;
  function openEditor() {
    const dom = new JSDOM(read('_site/admin/index.html'), { url: 'https://www.incubatorart.com/admin/', runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const { document } = window;
    window.sessionStorage.setItem('inc_admin_pw', worker.env.ADMIN_PASSWORD);
    window.fetch = async (url, options) => {
      const target = new URL(url, window.location.href);
      if (target.origin === 'https://api.github.com') {
        assert.equal(target.pathname, '/repos/no-ahb/incubator-site/contents/data/shows.json');
        assert.equal(target.searchParams.get('ref'), 'main');
        assert.equal(options.credentials, 'omit');
        assert.equal(new Headers(options.headers).has('X-Admin-Password'), false);
        return failRead ? new Response(null, { status: 503 }) : Response.json(worker.data);
      }
      assert.equal(target.origin, 'https://incubator-report-issue.noahberrie7.workers.dev');
      return worker.fetch(new Request(target, {
        ...options, headers: { ...options.headers, Origin: worker.env.ALLOWED_ORIGINS },
      }));
    };
    for (const script of document.querySelectorAll('script[src]')) {
      window.eval(read('_site' + new URL(script.src).pathname));
    }
    return {
      document, window,
      button: label => [...document.querySelectorAll('button')].find(b => b.textContent === label),
      row: title => [...document.querySelectorAll('.inc-admin__row')].find(r => r.textContent.includes(title)),
    };
  }

  const first = openEditor();
  (await waitFor(() => first.button('+ Add show'), 'the saved programme')).click();
  const form = await waitFor(() => first.document.querySelector('.inc-admin__form'), 'the new show form');
  const artist = [...form.querySelectorAll('input')].find(input => input.required);
  const setValue = Object.getOwnPropertyDescriptor(first.window.HTMLInputElement.prototype, 'value').set;
  setValue.call(artist, 'Winter Test Artist');
  artist.dispatchEvent(new first.window.Event('input', { bubbles: true }));
  form.dispatchEvent(new first.window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => first.row('Winter Test Artist'), 'the committed show');
  assert.equal(worker.writes, 1);

  failRead = true;
  const reopened = openEditor();
  const retry = await waitFor(() => reopened.button('Retry loading'), 'a recoverable read failure');
  assert.equal(reopened.button('Add show').disabled, true);
  failRead = false;
  retry.click();
  const saved = await waitFor(() => reopened.row('Winter Test Artist'), 'the show after reloading');
  saved.querySelector('button').click();
  (await waitFor(() => reopened.button('Edit show'), 'the edit tab')).click();
  await waitFor(() => [...reopened.document.querySelectorAll('input')].some(i => i.value === 'Winter Test Artist'), 'the existing show in Edit');
  assert.equal(worker.writes, 1);
});
