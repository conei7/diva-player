// Every copy of the browser security headers matches
// scripts/browser-security-headers.json, and the sync script rewrites each
// copy (TECH_DEBT 3-2).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { differingTargets, readHeaders, TARGETS } from './sync-browser-security-headers.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const headers = readHeaders();

assert.deepEqual(Object.keys(headers), [
  'Content-Security-Policy',
  'X-Frame-Options',
  'X-Content-Type-Options',
  'Referrer-Policy',
  'Permissions-Policy',
]);
assert.match(headers['Content-Security-Policy'], /^default-src 'self';/u);
assert.match(headers['Content-Security-Policy'], /frame-ancestors 'none'/u);
assert.equal(headers['X-Frame-Options'], 'DENY');
assert.match(headers['Permissions-Policy'], /(?:^|, )camera=\(\)(?:,|$)/u);
assert.deepEqual(differingTargets(headers), [], 'run node scripts/sync-browser-security-headers.mjs');

// A changed policy reaches every copy, and writing it again changes nothing.
const changed = {
  ...headers,
  'Content-Security-Policy': `${headers['Content-Security-Policy']}; upgrade-insecure-requests`,
  'Permissions-Policy': `${headers['Permissions-Policy']}, midi=()`,
};
for (const target of TARGETS) {
  const original = read(target.path);
  const rendered = target.render(original, changed);
  assert.notEqual(rendered, original, `${target.path} did not change`);
  assert.equal(target.render(rendered, changed), rendered, `${target.path} is not stable`);
  assert.equal(target.render(rendered, headers), original, `${target.path} does not round-trip`);
  assert.ok(rendered.includes('upgrade-insecure-requests'), `${target.path} lost the new CSP`);
  assert.ok(rendered.includes('midi=()'), `${target.path} lost the new Permissions-Policy`);
}
assert.deepEqual(
  differingTargets(changed, read).sort(),
  TARGETS.map(target => target.path).sort(),
);

// A copy that lost a header fails instead of passing quietly.
const headersFile = read('public/_headers');
const withoutReferrerPolicy = headersFile.replace(/^ {2}Referrer-Policy: [^\r\n]*\r?\n/mu, '');
assert.notEqual(withoutReferrerPolicy, headersFile);
assert.throws(
  () => TARGETS.find(target => target.path === 'public/_headers').render(withoutReferrerPolicy, headers),
  /public\/_headers Referrer-Policy: expected 1, found 0/u,
);

console.log(`Browser security headers: ${TARGETS.length} files match and the sync rewrites each.`);
