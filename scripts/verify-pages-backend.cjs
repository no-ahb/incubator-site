// A Pages Git build can start before the main-branch staff API has deployed.
const {execFileSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');

async function verify() {
  if (process.env.CF_PAGES !== '1' || process.env.CF_PAGES_BRANCH !== 'main') return;
  const release = execFileSync('git', ['rev-parse', 'HEAD:worker'], {encoding:'utf8'}).trim();
  const endpoint = 'https://incubator-report-issue.noahberrie7.workers.dev/version';
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(endpoint, {
        headers: {Origin:'https://www.incubatorart.com'},
        signal: AbortSignal.timeout(5000),
        cache: 'no-store'
      });
      if (response.ok) {
        const version = await response.json();
        if (version.contract === 2 && version.revision === release) {
          console.log('Verified staff backend ' + release);
          return;
        }
      }
    } catch (error) {
      console.warn('Backend verification will retry.', error.message);
    }
    await delay(10000);
  }
  throw new Error('The production staff backend has not reached ' + release);
}

verify().catch(error => {console.error(error.message); process.exitCode = 1;});
