import assert from 'node:assert/strict';
import { apiUnreachable, checkPageFiles, presentApi } from './check-pages-release.mjs';

function report({ page = 200, ready = 200, readyOk = ready === 200 }) {
  return {
    probes: [1, 2].flatMap(round => [
      { round, path: '/', ok: page === 200, status: page },
      { round, path: '/backend-api/api/ready', ok: readyOk, status: ready },
    ]),
  };
}

for (const [state, unreachable] of [
  [{}, false],
  [{ ready: 530 }, true],
  [{ ready: 502 }, true],
  [{ ready: null }, true],
  // Broken by the page itself: the new page must do better.
  [{ ready: 404 }, false],
  [{ ready: 500 }, false],
  [{ ready: 200, readyOk: false }, false],
  // No answer at all says nothing about the home server.
  [{ page: null, ready: null }, false],
]) assert.equal(apiUnreachable(report(state)), unreachable, JSON.stringify(state));

async function present(...states) {
  const reports = states.map(report);
  const api = await presentApi('https://site.invalid', { probe: async () => reports.shift(), retryDelayMs: 0 });
  assert.equal(reports.length, 0);
  return api;
}
assert.equal(await present({}), 'up');
assert.equal(await present({ ready: 530 }, {}), 'up', 'a short outage must not lower the bar');
assert.equal(await present({ ready: 530 }, { ready: 530 }), 'down');

const page = '<link rel="preconnect" href="https://fonts.googleapis.com" /><script defer src="/startup.js"></script>'
  + '<script type="module" crossorigin src="/assets/index-1.js"></script><link rel="stylesheet" crossorigin href="/assets/index-1.css">';
const site = {
  '/': [200, 'text/html', page],
  '/startup.js': [200, 'application/javascript', ''],
  '/assets/index-1.js': [200, 'application/javascript', ''],
  '/assets/index-1.css': [200, 'text/css', ''],
};
const check = changes => checkPageFiles('https://site.invalid', async url => {
  const [status, type, body] = { ...site, ...changes }[new URL(url).pathname];
  return new Response(body, { status, headers: { 'content-type': type } });
});
assert.equal(await check({}), 3);
await assert.rejects(check({ '/': [500, 'text/html', page] }), /HTTP 500/);
await assert.rejects(check({ '/': [200, 'text/html', '<main></main>'] }), /names no script/);
await assert.rejects(check({ '/assets/index-1.js': [404, 'text/html', ''] }), /index-1\.js did not load/);
await assert.rejects(check({ '/assets/index-1.css': [200, 'text/html', page] }), /index-1\.css did not load/);

console.log('PASS website release checks');
