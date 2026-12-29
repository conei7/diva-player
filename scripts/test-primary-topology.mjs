import assert from 'node:assert/strict';

import { onRequest as proxyBackend } from '../functions/backend-api/[[path]].js';
import { onRequest as updateTunnel } from '../functions/tunnel-admin/update.js';
import {
  evaluatePublicPrimaryHealth,
  runPublicPrimaryHealth,
} from './check-public-dr-health.mjs';

const healthyProbes = [1, 2].flatMap(round => [
  { round, path: '/', ok: true, originRole: null, standbyState: null },
  {
    round,
    path: '/backend-api/api/ready',
    ok: true,
    originRole: 'primary',
    standbyState: 'missing',
  },
  {
    round,
    path: '/backend-api/api/health',
    ok: true,
    originRole: 'primary',
    standbyState: 'missing',
  },
]);
assert.deepEqual(evaluatePublicPrimaryHealth(healthyProbes), { ok: true, issues: [] });

for (const invalid of [
  { originRole: 'standby', standbyState: 'fresh' },
  { originRole: 'primary', standbyState: 'fresh' },
  { originRole: 'named', standbyState: 'unknown' },
]) {
  const probes = healthyProbes.map(probe => (
    probe.path === '/'
      ? probe
      : { ...probe, ...invalid }
  ));
  assert.equal(evaluatePublicPrimaryHealth(probes).ok, false);
}

const standbyRegistration = await updateTunnel({
  request: new Request('https://diva-player.pages.dev/tunnel-admin/update', {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ originRole: 'standby' }),
  }),
  env: {
    DIVA_API_ORIGIN_MODE: 'quick',
    TUNNEL_SYNC_TOKEN: 'test-token',
    TUNNEL_ORIGIN_PROOF_KEY: 'test-proof-key',
    PAGES_PROXY_KEY: 'test-pages-key',
  },
});
assert.equal(standbyRegistration.status, 410);

const originalFetch = globalThis.fetch;
try {
  const proxyCalls = [];
  globalThis.fetch = async (target, init) => {
    proxyCalls.push({ target: String(target), init });
    return Response.json({ error: 'primary unavailable' }, {
      status: 503,
      headers: {
        'x-diva-origin-role': 'standby',
        'x-diva-standby-state': 'fresh',
      },
    });
  };
  const requestedKeys = [];
  const proxyResponse = await proxyBackend({
    request: new Request(
      'https://diva-player.pages.dev/backend-api/api/health?full=1',
    ),
    env: {
      PAGES_PROXY_KEY: 'test-pages-key',
      TUNNEL_CONFIG: {
        getWithMetadata: async key => {
          requestedKeys.push(key);
          return key === 'quick_tunnel_primary_url'
            ? { value: 'https://primary-origin.trycloudflare.com', metadata: null }
            : { value: null, metadata: null };
        },
      },
    },
  });
  assert.deepEqual(requestedKeys, ['quick_tunnel_primary_url'], 'The legacy key is only read when the primary key is missing.');
  assert.equal(proxyCalls.length, 1);
  assert.equal(
    proxyCalls[0].target,
    'https://primary-origin.trycloudflare.com/backend-api/api/health?full=1',
  );
  assert.equal(proxyResponse.status, 503);
  assert.equal(proxyResponse.headers.get('x-diva-origin-role'), 'primary');
  assert.equal(proxyResponse.headers.get('x-diva-standby-state'), 'missing');

  globalThis.fetch = async target => {
    const path = new URL(target).pathname;
    if (path.endsWith('/api/ready')) {
      return Response.json({ status: 'ready' }, {
        status: 200,
        headers: {
          'x-diva-origin-role': 'primary',
          'x-diva-standby-state': 'missing',
        },
      });
    }
    if (path.endsWith('/api/health')) {
      return Response.json({ status: 'ok' }, {
        status: 200,
        headers: {
          'x-diva-origin-role': 'primary',
          'x-diva-standby-state': 'missing',
        },
      });
    }
    return new Response('<!doctype html>', { status: 200 });
  };
  const report = await runPublicPrimaryHealth({
    baseUrl: 'https://diva-player.pages.dev',
    timeoutMs: 1000,
    intervalMs: 1,
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.routingContract, {
    mode: 'primary-only',
    originRole: 'primary',
    standbyState: 'missing',
  });
  const healthyFetch = globalThis.fetch;
  const stale = {
    status: 'degraded',
    dependencies: { postgres: { ok: true }, qdrant: { ok: true } },
    discoveryQuality: { ok: false, error: 'stale' },
    audioFeatures: { ok: false, error: 'stale' },
  };
  const options = { baseUrl: 'https://diva-player.pages.dev', timeoutMs: 1000, intervalMs: 1 };
  let payload = stale;
  let role = 'primary';
  globalThis.fetch = async target => new URL(target).pathname.endsWith('/health')
    ? Response.json(payload, { status: 503, headers: {
      'x-diva-origin-role': role, 'x-diva-standby-state': 'missing',
    } }) : healthyFetch(target);
  assert.equal((await runPublicPrimaryHealth(options)).ok, false);
  const warningReport = await runPublicPrimaryHealth({ ...options, allowDegradedData: true });
  assert.equal(warningReport.ok, true);
  assert.equal(warningReport.warnings.length, 1);
  payload = {
    ...stale,
    discoveryQuality: { ok: false, error: 'Stale' },
    audioFeatures: { ok: false, error: 'Stale' },
  };
  const apiCasingWarningReport = await runPublicPrimaryHealth({ ...options, allowDegradedData: true });
  assert.equal(apiCasingWarningReport.ok, true);
  assert.equal(apiCasingWarningReport.warnings.length, 1);
  role = 'standby';
  assert.equal((await runPublicPrimaryHealth({ ...options, allowDegradedData: true })).ok, false);
  role = 'primary';
  for (const invalid of [
    { ...stale, dependencies: { postgres: { ok: false }, qdrant: { ok: true } } },
    { ...stale, dependencies: { postgres: { ok: true }, qdrant: { ok: false } } },
    { ...stale, discoveryQuality: { ok: false, error: 'query_failed' } },
    { ...stale, audioFeatures: undefined },
  ]) {
    payload = invalid;
    assert.equal((await runPublicPrimaryHealth({ ...options, allowDegradedData: true })).ok, false);
  }
  payload = {
    ...stale,
    discoveryQuality: { ok: false, error: 'NpgsqlException' },
    audioFeatures: { ok: true, error: null },
  };
  const rejectedDegradedReport = await runPublicPrimaryHealth({
    ...options,
    allowDegradedData: true,
  });
  assert.equal(rejectedDegradedReport.ok, false);
  assert.equal(
    rejectedDegradedReport.probes.find(probe => (
      probe.round === 2 && probe.path.endsWith('/api/health')
    )).error,
    'degraded-health-not-accepted',
  );
} finally {
  globalThis.fetch = originalFetch;
}

console.log('PASS primary-only public topology contract');
