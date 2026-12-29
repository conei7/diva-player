import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertRecommendationReport,
  buildSeedEndpointDiagnostics,
  calculateModeOverlapDiagnostics,
  persistAndAssertRecommendationReport,
  validateRecommendationHealth,
  getJson,
  selectRepresentativeSeeds,
  summarizeAudioFeatures,
} from './test-recommendation-regression.mjs';

const endpoints = ['/api/recommend', '/api/recommend/metadata', '/api/recommend/audio'];

function passingReport() {
  return {
    generatedAt: '2026-08-11T00:00:00.000Z',
    seedProducerShare: 0.1,
    seedResults: [{
      id: 1501,
      group: 'popular',
      audioComputed: true,
      counts: Object.fromEntries(endpoints.map(endpoint => [endpoint, 20])),
      endpointDiagnostics: {
        '/api/recommend': {
          resultSongIds: [11, 12],
          maxArtistShare: 0.5,
          dominantArtistIds: ['name:gumi', 'name:hatsune miku'],
          maxProducerShare: 0.5,
          dominantProducerIds: [7, 8],
          maxVocalistShare: 0.5,
          dominantVocalistIds: [39, 40],
          elapsedMs: 321,
        },
      },
    }],
    health: { requestElapsedMs: 456 },
    latency: {
      p95Ms: 500,
      maximumMs: 15_000,
      endpoints: Object.fromEntries(endpoints.map(endpoint => [endpoint, { p50Ms: 100, p95Ms: 500 }])),
    },
    dig: {
      count: 20,
      latencyMs: 200,
      alternateLatencyMs: 180,
      generationOverlap: 0.2,
      maxProducerShare: 0.2,
    },
    quality: {
      maxModeOverlap: 0.2,
      thresholds: {
        maxArtistShare: 0.75,
        maxProducerShare: 0.70,
        maxVocalistShare: 0.85,
        maxSeedOverlap: 0.85,
        maxModeOverlap: 0.95,
        minUniqueRatio: 0.35,
        minHybridMinorShare: 0.20,
        maxHybridMinorShare: 0.80,
        maxSeedProducerShare: 0.40,
      },
      endpoints: endpoints.map(endpoint => ({
        endpoint,
        maxArtistShare: 0.2,
        maxProducerShare: 0.2,
        maxVocalistShare: endpoint === '/api/recommend' ? 0.85 : 0.2,
        maxSeedOverlap: 0.2,
        uniqueRatio: 0.8,
        minorShare: 0.4,
        groupMetadataCoverage: 1,
      })),
    },
  };
}

const diagnostics = buildSeedEndpointDiagnostics([
  { songId: 11, artist: ' Hatsune Miku ', producerIds: [7, 8, 7], vocalistIds: [39, 40] },
  { songId: 12, artist: 'HATSUNE MIKU', producerIds: [7], vocalistIds: [39] },
  { songId: 13, artist: 'GUMI', producerIds: [8], vocalistIds: [40] },
  { songId: 14, artist: 'gumi', producerIds: [], vocalistIds: [] },
]);
assert.deepEqual(diagnostics.resultSongIds, [11, 12, 13, 14]);
assert.equal(diagnostics.maxArtistShare, 0.5);
assert.deepEqual(
  new Set(diagnostics.dominantArtistIds),
  new Set(['name:hatsune miku', 'name:gumi']),
);
assert.equal(diagnostics.maxProducerShare, 0.5);
assert.deepEqual(diagnostics.dominantProducerIds, [7, 8]);
assert.equal(diagnostics.maxVocalistShare, 0.5);
assert.deepEqual(diagnostics.dominantVocalistIds, [39, 40]);
assert.equal(buildSeedEndpointDiagnostics([
  { songId: 1, relatedEvidence: ['tag'] },
]).relatedEvidenceCoverage, 1);
assert.deepEqual(buildSeedEndpointDiagnostics([]), {
  resultSongIds: [],
  maxArtistShare: 0,
  dominantArtistIds: [],
  maxProducerShare: 0,
  dominantProducerIds: [],
  maxVocalistShare: 0,
  dominantVocalistIds: [],
  relatedEvidenceCoverage: null,
});

const overlappingLists = new Map([
  [1, new Map(endpoints.map(endpoint => [endpoint, Array.from({ length: 20 }, (_, index) => ({ songId: index + 1 }))]))],
  [2, new Map(endpoints.map(endpoint => [endpoint, Array.from({ length: 20 }, (_, index) => ({ songId: index + 1 }))]))],
]);
const overlapDiagnostics = calculateModeOverlapDiagnostics([
  { id: 1, audioComputed: false },
  { id: 2, audioComputed: true },
], overlappingLists, endpoints);
assert.equal(overlapDiagnostics.maxObservedOverlap, 1);
assert.equal(overlapDiagnostics.maxComparableOverlap, 1);
assert.equal(overlapDiagnostics.perSeed[1].overlap, 1);
const missingAudioOnly = calculateModeOverlapDiagnostics(
  [{ id: 1, audioComputed: false }],
  overlappingLists,
  endpoints,
);
assert.equal(missingAudioOnly.maxObservedOverlap, 1);
assert.equal(missingAudioOnly.maxComparableOverlap, 0);

assert.doesNotThrow(() => assertRecommendationReport(passingReport()));

const healthyDependencies = {
  status: 'ok',
  dependencies: { postgres: { ok: true }, qdrant: { ok: true } },
  discoveryQuality: { ok: true },
  audioFeatures: {
    ok: false,
    error: 'stale',
    targetCount: 100,
    actionableTargetCount: 99,
    actionablePendingCount: 1,
  },
};
assert.deepEqual(validateRecommendationHealth(healthyDependencies), {
  audioFeatures: healthyDependencies.audioFeatures,
  audioFeaturesStale: true,
  discoveryQualityStale: false,
});
assert.match(summarizeAudioFeatures(healthyDependencies.audioFeatures), /\/100 computed.*actionable 1\/99 pending/);
const publicHealth = {
  status: 'ok',
  dependencies: { postgres: { ok: true, error: null }, qdrant: { ok: true, error: null } },
  discoveryQuality: { ok: true, error: null },
  audioFeatures: { ok: true, error: null },
};
assert.deepEqual(validateRecommendationHealth(publicHealth), {
  audioFeatures: publicHealth.audioFeatures,
  audioFeaturesStale: false,
  discoveryQualityStale: false,
});
assert.equal(summarizeAudioFeatures(publicHealth.audioFeatures), 'ok');
assert.equal(summarizeAudioFeatures({ ok: false, error: 'stale' }), 'stale');
assert.throws(() => validateRecommendationHealth({ ...publicHealth, audioFeatures: undefined }), /Audio feature health is missing/);
const staleHealth = {
  ...healthyDependencies,
  status: 'degraded',
  discoveryQuality: { ok: false, error: 'stale' },
};
assert.equal(validateRecommendationHealth(staleHealth).discoveryQualityStale, true);
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async () => new Response(JSON.stringify(staleHealth), { status: 503 });
  assert.deepEqual((await getJson('https://fixture.invalid', '/api/health')).data, staleHealth);
  await assert.rejects(getJson('https://fixture.invalid', '/api/recommend'), /HTTP 503/);
  for (const bad of [
    { ...staleHealth, dependencies: { postgres: { ok: false }, qdrant: { ok: true } } },
    { ...staleHealth, dependencies: { postgres: { ok: true }, qdrant: { ok: false } } },
    { ...staleHealth, discoveryQuality: { ok: false, error: 'query_failed' } },
    { ...staleHealth, audioFeatures: { ...staleHealth.audioFeatures, error: 'query_failed' } },
    { ...staleHealth, audioFeatures: undefined },
    { status: 'degraded' },
  ]) {
    globalThis.fetch = async () => new Response(JSON.stringify(bad), { status: 503 });
    await assert.rejects(getJson('https://fixture.invalid', '/api/health'), /HTTP 503/);
    assert.throws(() => validateRecommendationHealth(bad));
  }
  globalThis.fetch = async () => new Response(JSON.stringify(staleHealth), { status: 500 });
  await assert.rejects(getJson('https://fixture.invalid', '/api/health'), /HTTP 500/);
} finally { globalThis.fetch = originalFetch; }
assert.throws(
  () => validateRecommendationHealth({
    ...healthyDependencies,
    audioFeatures: { ...healthyDependencies.audioFeatures, error: 'query_failed' },
  }),
  /Audio feature backlog is unhealthy: query_failed/,
);

const failing = passingReport();
failing.quality.endpoints[0].maxVocalistShare = 0.95;
const directory = await mkdtemp(join(tmpdir(), 'diva-recommendation-report-'));
const reportFile = join(directory, 'report.json');
const historyFile = join(directory, 'history.jsonl');
try {
  await assert.rejects(
    persistAndAssertRecommendationReport(failing, { reportFile, historyFile }),
    /\/api\/recommend vocalist share 0\.950 exceeded 0\.85/,
  );
  const savedReport = JSON.parse(await readFile(reportFile, 'utf8'));
  assert.equal(savedReport.generatedAt, failing.generatedAt);
  assert.equal(savedReport.seedResults[0].counts['/api/recommend'], 20);
  assert.deepEqual(
    savedReport.seedResults[0].endpointDiagnostics['/api/recommend'].dominantVocalistIds,
    [39, 40],
  );
  assert.equal(
    savedReport.seedResults[0].endpointDiagnostics['/api/recommend'].elapsedMs,
    321,
  );
  assert.equal(savedReport.health.requestElapsedMs, 456);
  assert.equal(savedReport.dig.alternateLatencyMs, 180);
  const history = (await readFile(historyFile, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(history.length, 1);
  assert.equal(history[0].quality.endpoints[0].maxVocalistShare, 0.95);
} finally {
  await rm(directory, { recursive: true, force: true });
}

console.log('PASS recommendation regression per-seed diagnostics and pre-assert report persistence');

const missingAudioSeeds = selectRepresentativeSeeds([{ group: 'audio-missing', count: 2, items: [
  { id: 1055041, artistString: 'idiocracy' },
  { id: 1055044, artistString: '  ＩＤＩＯＣＲＡＣＹ  ' },
  { id: 1501, artistString: 'another producer' },
] }]);
assert.deepEqual(missingAudioSeeds.map(seed => seed.id), [1055041, 1501]);
const producer = id => [{ categories: 'Producer', artist: { id } }];
const fallbackSeeds = selectRepresentativeSeeds([
  { group: 'popular', count: 2, items: [
    { id: 1, artistString: 'a', artists: producer(10) },
    { id: 2, artistString: 'b', artists: producer(20) },
  ] },
  { group: 'recent', count: 2, items: [
    { id: 3, artistString: 'c', artists: producer(10) },
    { id: 4, artistString: 'd', artists: producer(20) },
  ] },
  { group: 'audio-missing', count: 2, items: [
    { id: 5, artistString: 'same', artists: producer(10) },
    { id: 6, artistString: 'same', artists: producer(20) },
    { id: 7, artistString: 'different', artists: producer(20) },
  ] },
]);
assert.deepEqual(fallbackSeeds.map(seed => seed.id), [1, 2, 3, 4, 5, 7]);
const sharedProducerSeeds = selectRepresentativeSeeds([{ group: 'recent', count: 2, items: [
  { id: 1, artistString: 'P feat A', artists: producer(10) },
  { id: 2, artistString: 'P feat B', artists: producer(10) },
  { id: 3, artistString: 'Q feat A', artists: producer(20) },
] }]);
assert.deepEqual(sharedProducerSeeds.map(seed => seed.id), [1, 3]);
assert.equal(selectRepresentativeSeeds([{ group: 'audio-missing', count: 2, items: [
  { id: 1, artistString: 'same' }, { id: 2, artistString: 'same' },
] }]).length, 1, 'Never fill a missing slot with an equivalent input just to pass the count gate');
console.log('PASS representative seeds remain independent within each group, including fallback');
