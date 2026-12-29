// The E2E tests start Chrome with offlineBrowserArgs(). This checks that such
// a Chrome still reaches the local server and the answers a test gives, and
// that a request nobody answers fails instead of reaching the internet.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import puppeteer from 'puppeteer';
import { offlineBrowserArgs, offlineHostResolverRules } from './e2e-offline-browser.mjs';

const localRules = 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]';
assert.equal(offlineHostResolverRules('http://127.0.0.1:4173/diva-player/'), localRules);
assert.equal(offlineHostResolverRules(new URL('http://[::1]:4173/')), localRules);
assert.equal(offlineHostResolverRules(), localRules);
assert.equal(
  offlineHostResolverRules('https://diva-player.pages.dev/'),
  `${localRules}, EXCLUDE diva-player.pages.dev`,
);

const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(request.url === '/ping' ? 'pong' : '<!doctype html><title>offline</title>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/`;

const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', ...offlineBrowserArgs(baseUrl)] });
try {
  const page = await browser.newPage();
  const failures = [];
  page.on('requestfailed', request => failures.push([new URL(request.url()).hostname, request.failure()?.errorText]));
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (request.url().startsWith('https://vocadb.net/api/answered')) {
      void request.respond({
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ answered: true }),
      });
    } else void request.continue();
  });
  await page.goto(baseUrl, { waitUntil: 'load' });

  const results = await page.evaluate(async () => {
    const attempt = async url => {
      try {
        const response = await fetch(url);
        return { ok: response.ok, body: await response.text() };
      } catch (error) {
        return { error: String(error) };
      }
    };
    return {
      local: await attempt('/ping'),
      answered: await attempt('https://vocadb.net/api/answered'),
      unanswered: await attempt('https://example.com/'),
      font: await attempt('https://fonts.googleapis.com/css2?family=Inter'),
    };
  });

  assert.deepEqual(results.local, { ok: true, body: 'pong' }, 'the local server must stay reachable');
  assert.deepEqual(results.answered, { ok: true, body: '{"answered":true}' }, 'answers a test gives must still arrive');
  assert.match(results.unanswered.error ?? '', /Failed to fetch/u, 'an unanswered request must not reach the internet');
  assert.match(results.font.error ?? '', /Failed to fetch/u, 'web fonts must not be fetched');
  for (const host of ['example.com', 'fonts.googleapis.com']) {
    assert.ok(
      failures.some(([failedHost, reason]) => failedHost === host && reason === 'net::ERR_NAME_NOT_RESOLVED'),
      `${host} must fail to resolve: ${JSON.stringify(failures)}`,
    );
  }
  console.log('PASS e2e browsers cannot reach outside hosts');
} finally {
  await browser.close();
  server.close();
}
