import puppeteer from 'puppeteer';
import { pinAppLanguage } from './pin-app-language.mjs';
import { readFile, stat } from 'node:fs/promises';
import { offlineBrowserArgs } from './e2e-offline-browser.mjs';

const PAGE_TIMEOUT_MS = Number(process.env.PERF_BUDGET_TIMEOUT_MS ?? 45_000);
const HISTORY_METADATA_DELAY_MS = 5_000;
const BUDGETS_MS = {
  'home.revisit-fresh-feed': 2_000,
  'home.first-card': 1_500,
  'home.first-content': 1_500,
  'home.load': 6_000,
  'home.paint': 1_500,
  'home.prefetched-category': 500,
  'search.paint': 3_000,
  'watch.first-card': 2_500,
  'watch.related-first-card': 2_500,
};
const INITIAL_MAIN_JS_BUDGET_BYTES = 400 * 1024;
// Raised from 430 KiB for the request caches and the startup feed request that replace ~30 API round trips.
const INITIAL_JS_BUDGET_BYTES = 436 * 1024;

async function assertInitialBundleBudget() {
  const indexPath = new URL('../dist/index.html', import.meta.url);
  const html = await readFile(indexPath, 'utf8');
  const initialJs = [...html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="([^"]+\.js)"[^>]*>/g)]
    .map(match => match[1]);
  assert(initialJs.length > 0, 'Production index did not reference an initial JavaScript graph.');
  const sizes = await Promise.all(initialJs.map(async asset => ({
    asset,
    size: (await stat(new URL(
      `../dist/${new URL(asset, 'http://localhost').pathname.replace(/^\/(?:diva-player\/)?/, '')}`,
      import.meta.url,
    ))).size,
  })));
  const main = sizes.find(item => /\/index-[^/]+\.js$/.test(item.asset));
  const total = sizes.reduce((sum, item) => sum + item.size, 0);
  assert(main && main.size <= INITIAL_MAIN_JS_BUDGET_BYTES,
    `Initial main bundle exceeded ${INITIAL_MAIN_JS_BUDGET_BYTES} bytes: ${JSON.stringify(main)}`);
  assert(total <= INITIAL_JS_BUDGET_BYTES,
    `Initial JavaScript graph exceeded ${INITIAL_JS_BUDGET_BYTES} bytes: ${JSON.stringify(sizes)}`);
  console.log(`PASS bundle.initial-js: ${total} bytes / ${INITIAL_JS_BUDGET_BYTES} bytes`);
}

function getBaseUrl() {
  const provided = process.argv[2] ?? process.env.PERF_BUDGET_BASE_URL ?? 'http://127.0.0.1:4173/diva-player/';
  const url = new URL(provided);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.toString();
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const fixtureProducer = {
  id: 424242,
  artistType: 'Producer',
  name: 'DIVA Performance Producer',
  additionalNames: '',
  deleted: false,
  releaseDate: '2020-01-01T00:00:00Z',
  status: 'Finished',
  version: 1,
};
const fixtureVocalist = {
  id: 424243,
  artistType: 'Vocaloid',
  name: 'DIVA Performance Vocalist',
  additionalNames: '',
  deleted: false,
  releaseDate: '2020-01-01T00:00:00Z',
  status: 'Finished',
  version: 1,
};
const fixtureSong = {
  artists: [
    {
      artist: fixtureProducer,
      categories: 'Producer',
      effectiveRoles: 'Producer',
      id: fixtureProducer.id,
      isCustomName: false,
      isSupport: false,
      name: fixtureProducer.name,
      roles: 'Producer',
    },
    {
      artist: fixtureVocalist,
      categories: 'Vocalist',
      effectiveRoles: 'Vocalist',
      id: fixtureVocalist.id,
      isCustomName: false,
      isSupport: false,
      name: fixtureVocalist.name,
      roles: 'Vocalist',
    },
  ],
  artistString: fixtureProducer.name,
  createDate: '2020-01-01T00:00:00Z',
  defaultName: 'DIVA Performance Song',
  defaultNameLanguage: 'Japanese',
  favoritedTimes: 42,
  id: 2501,
  lengthSeconds: 180,
  name: 'DIVA Performance Song',
  publishDate: '2020-01-01T00:00:00Z',
  pvs: [],
  pvServices: '',
  ratingScore: 5,
  songType: 'Original',
  status: 'Finished',
  tags: [],
  thumbUrl: '',
  version: 1,
  youtubeViews: 1234,
  nicoViews: 567,
};

function fixtureSongForId(id) {
  return {
    ...fixtureSong,
    id,
    name: `DIVA Performance Song ${id}`,
    defaultName: `DIVA Performance Song ${id}`,
  };
}

function parseIds(url) {
  return (url.searchParams.get('ids') ?? '')
    .split(',')
    .map(Number)
    .filter(Number.isInteger);
}

async function seedLargeHistory(page) {
  // A returning listener must still get an immediate personalized frame even
  // when the last successful refresh is old or the network is unavailable.
  const seededAt = Date.now() - 48 * 60 * 60 * 1000;
  const cachedSongs = Array.from({ length: 48 }, (_, index) => fixtureSongForId(300_001 + index));
  await page.evaluate(async ({ seededAt: cacheSavedAt, cachedSongs: personalizedSongs }) => {
    localStorage.setItem('diva-history-log-migrated-v1', '1');
    const startupSnapshot = { version: 2, savedAt: cacheSavedAt, songs: personalizedSongs };
    localStorage.setItem('diva-startup-recommendations', JSON.stringify(startupSnapshot));
    localStorage.removeItem('diva-startup-recommendations-backup');
    localStorage.setItem('diva-hidden-songs', JSON.stringify({
      state: {
        hiddenSongs: {
          '2501': { song: { id: 2501, name: 'Hidden startup song' }, hiddenAt: Date.now() },
        },
      },
      version: 0,
    }));
    localStorage.setItem('diva-global-filters', JSON.stringify({
      state: {
        enabled: false,
        minYoutubeViews: 0,
        minNicoViews: 0,
        excludedSongTypes: [],
        vocalistFilters: [],
        vocalistMatchMode: 'Any',
        cooldownHours: 24,
        excludeRatedFromDiscovery: false,
      },
      version: 2,
    }));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('diva-listening-history', 3);
      request.onupgradeneeded = () => {
        const database = request.result;
        const plays = database.objectStoreNames.contains('plays')
          ? request.transaction.objectStore('plays')
          : database.createObjectStore('plays', { keyPath: 'id', autoIncrement: true });
        if (!plays.indexNames.contains('songId')) plays.createIndex('songId', 's', { unique: false });
        if (!plays.indexNames.contains('playedAt')) plays.createIndex('playedAt', 't', { unique: false });
        const keyedStores = [
          ['stats_pending', 'eventId'],
          ['stats_applied', 'eventId'],
          ['song_stats', 'songId'],
          ['year_stats', 'key'],
          ['month_stats', 'key'],
          ['stats_meta', 'key'],
        ];
        for (const [storeName, keyPath] of keyedStores) {
          if (!database.objectStoreNames.contains(storeName)) database.createObjectStore(storeName, { keyPath });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const transaction = db.transaction('plays', 'readwrite');
      const store = transaction.objectStore('plays');
      store.clear();
      const now = Date.now();
      for (let index = 0; index < 300; index += 1) {
        store.add({ s: 300_001 + index, t: now - 48 * 60 * 60 * 1000 - index * 60_000, f: 1 });
      }
      store.add({ s: 2502, t: now - 60_000, f: 1 });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    db.close();

    const startupDb = await new Promise((resolve, reject) => {
      const request = indexedDB.open('diva-startup-cache', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('recommendations')) {
          request.result.createObjectStore('recommendations', { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const transaction = startupDb.transaction('recommendations', 'readwrite');
      transaction.objectStore('recommendations').put({ key: 'home', snapshot: startupSnapshot });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    startupDb.close();
  }, { seededAt, cachedSongs });
  return seededAt;
}

async function installApiFixtures(page, counters) {
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const url = new URL(request.url());
    if (request.isNavigationRequest() && url.searchParams.get('__performance_seed') === '1') {
      void request.respond({ contentType: 'text/html', body: '<!doctype html><title>Performance fixture setup</title>' });
      return;
    }
    const path = url.pathname;
    if (url.hostname === 'fonts.googleapis.com' && counters.onFontRequest) {
      counters.onFontRequest(request);
      return;
    }
    const isBackend = path.startsWith('/backend-api/');
    const isVocaDb = url.hostname === 'vocadb.net';
    if (!isBackend && !isVocaDb) {
      void request.continue();
      return;
    }
    if (isBackend && counters.backendRequests) {
      counters.backendRequests.push(path.replace(/^\/backend-api\/api\//, ''));
      if (JSON.stringify(request.initiator() ?? {}).includes('/startup.js')) {
        counters.startupScriptRequests?.push(path.replace(/^\/backend-api\/api\//, ''));
      }
    }
    // The production path (Pages → tunnel → SBC) costs a few hundred ms per request even on a
    // server-side cache hit; the revisit budget below measures the feed under that latency.
    if (isBackend && counters.backendLatencyMs > 0) {
      await new Promise(resolve => setTimeout(resolve, counters.backendLatencyMs));
    }
    if (isBackend && counters.recommendDelayMs > 0 && /\/api\/recommend(\/audio)?$/.test(path)) {
      await new Promise(resolve => setTimeout(resolve, counters.recommendDelayMs));
    }

    let body = null;
    if (path.endsWith('/api/health') || path.endsWith('/api/ready')) {
      body = { status: path.endsWith('/api/ready') ? 'ready' : 'ok', postgres: true, qdrant: true };
    } else if (path.includes('/api/songs/batch') || path.includes('/api/songs/details')) {
      counters.historyMetadataRequests += 1;
      await new Promise(resolve => setTimeout(resolve, counters.historyMetadataDelayMs));
      body = { items: parseIds(url).map(fixtureSongForId) };
    } else if (path.includes('/api/songs/discovery-eligibility')) {
      body = { items: parseIds(url).map(songId => ({ songId, discoveryEligible: true })) };
    } else if (path.includes('/api/songs/trending')) {
      counters.homeRankingRequests += 1;
      await new Promise(resolve => setTimeout(resolve, counters.homeRankingDelayMs));
      counters.homeRankingResponses += 1;
      const modeIds = { alltime: 2601, pace: 2602, surge: 2603, recent: 2604, deep: 2605, weekly: 2606 };
      const mode = url.searchParams.get('mode') ?? 'pace';
      if (mode === 'deep') counters.deepRankingSeeds.push(url.searchParams.get('seed'));
      body = {
        items: [{
          ...fixtureSongForId(modeIds[mode] ?? 2600),
          ...(mode === 'weekly' ? { viewGrowth: 8642, averageDailyGrowth: 1234.5, trendWindowDays: 7 } : {}),
          ...(mode === 'surge' ? { viewGrowth: 1234, growthRate: 0.5, surgeRate: 2, trendTier: 2, trendWindowDays: 7 } : {}),
        }],
        totalCount: 1,
      };
    } else if (path.includes('/api/songs/search')) {
      const isStartupPopular = url.searchParams.get('discoveryOnly') === 'true'
        && url.searchParams.get('sort') === 'FavoritedTimes'
        && url.searchParams.get('compact') === 'true'
        && !url.searchParams.has('artistIds')
        && !url.searchParams.has('anyArtistIds');
      if (isStartupPopular && url.searchParams.get('start') === '0') {
        if (counters.startupPopularDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, counters.startupPopularDelayMs));
        }
        counters.startupPopularRequests += 1;
        body = { items: Array.from({ length: 24 }, (_, index) => fixtureSongForId(2501 + index)), totalCount: 60 };
      } else if (isStartupPopular && url.searchParams.get('start') === '24'
        && url.searchParams.get('maxResults') === '36') {
        counters.startupPopularMoreRequests += 1;
        body = { items: Array.from({ length: 36 }, (_, index) => fixtureSongForId(2503 + index)), totalCount: 60 };
      } else {
        body = { items: [fixtureSong, fixtureSongForId(2502), fixtureSongForId(2503)], totalCount: 3 };
      }
    } else if (path.endsWith('/api/recommend/home-feed')) {
      counters.homeFeedRequests = (counters.homeFeedRequests ?? 0) + 1;
      const feedRequest = JSON.parse(request.postData() || '{}');
      const seeds = (feedRequest.seedCandidates ?? []).slice(0, 2);
      const window = Number(feedRequest.window ?? 96);
      const recommendations = seeds.map((seed, index) => ({
        seed,
        ids: Array.from({ length: window }, (_, offset) => 500_001 + index * 1000 + offset),
      }));
      const audioIds = seeds.length > 0 ? Array.from({ length: 24 }, (_, offset) => 730_001 + offset) : [];
      const ids = [...new Set([...recommendations.flatMap(item => item.ids), ...audioIds])];
      body = {
        seeds,
        ineligibleIds: [],
        recommendations,
        audio: { seed: seeds[0] ?? 0, ids: audioIds },
        cards: ids.map(fixtureSongForId),
      };
    } else if (path.includes('/api/recommend/metadata')) {
      counters.watchMetadataRequests += 1;
      const count = Number(url.searchParams.get('count') ?? 12);
      const ids = Array.from({ length: count }, (_, index) => 710_001 + index);
      body = {
        items: ids.map(songId => ({ songId, name: `Related ${songId}`, artist: fixtureProducer.name, score: 1 })),
        cards: ids.map(fixtureSongForId),
      };
    } else if (path.includes('/api/recommend/producer')) {
      counters.watchProducerRequests += 1;
      const count = Number(url.searchParams.get('count') ?? 12);
      const ids = Array.from({ length: count }, (_, index) => 720_001 + index);
      body = {
        items: ids.map(songId => ({ songId, name: `Producer ${songId}`, artistString: fixtureProducer.name })),
        cards: ids.map(fixtureSongForId),
      };
    } else if (path.includes('/api/recommend/audio')) {
      const count = Number(url.searchParams.get('count') ?? 12);
      const ids = Array.from({ length: count }, (_, index) => 730_001 + index);
      body = {
        items: ids.map(songId => ({ songId, name: `Audio ${songId}`, artist: fixtureProducer.name, score: 1 })),
        cards: ids.map(fixtureSongForId),
      };
    } else if (path.endsWith('/api/recommend')) {
      counters.watchRecommendedRequests += 1;
      const count = Number(url.searchParams.get('count') ?? 12);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const ids = Array.from({ length: count }, (_, index) => 300_001 + offset + index);
      body = {
        items: ids.map(songId => ({ songId, name: `Recommended ${songId}`, artist: fixtureProducer.name, score: 1, reason: 'fixture' })),
        cards: ids.map(fixtureSongForId),
        error: null,
      };
    } else if (path.includes('/api/recommend')) {
      body = { items: [] };
    } else if (path.match(/\/api\/songs\/\d+$/)) {
      body = fixtureSong;
    } else if (isVocaDb && path.match(/\/api\/songs$/)) {
      body = { items: [fixtureSong], term: url.searchParams.get('query') ?? '', totalCount: 1 };
    } else if (isVocaDb && path.startsWith('/api/songs/')) {
      body = [fixtureSong];
    } else if (isVocaDb && path.match(/\/api\/artists$/)) {
      body = { items: [{ id: fixtureProducer.id, name: fixtureProducer.name, artistType: fixtureProducer.artistType }], term: url.searchParams.get('query') ?? '', totalCount: 1 };
    }

    if (body) {
      void request.respond({
        status: 200,
        headers: {
          'access-control-allow-origin': '*',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } else {
      void request.respond({ status: 404, headers: { 'content-type': 'application/json' }, body: '{}' });
    }
  });
}

async function waitForMetric(page, name) {
  try {
    await page.waitForFunction(metricName =>
      window.__DIVA_PERFORMANCE__?.getMetrics().some(metric => metric.name === metricName), {}, name,
    );
  } catch (error) {
    const diagnostic = await page.evaluate(() => ({
      url: location.href,
      metrics: window.__DIVA_PERFORMANCE__?.getMetrics() ?? [],
      cards: document.querySelectorAll('a[href*="/watch?v="]').length,
    }));
    throw new Error(`${name} was not recorded: ${JSON.stringify(diagnostic)} (${error.message})`, { cause: error });
  }
  return page.evaluate(metricName => {
    const metrics = window.__DIVA_PERFORMANCE__?.getMetrics() ?? [];
    return metrics.filter(metric => metric.name === metricName).at(-1) ?? null;
  }, name);
}

async function waitForCards(page, label) {
  try {
    await page.waitForSelector('a[href*="/watch?v="]');
  } catch (error) {
    const diagnostic = await page.evaluate(() => ({
      url: location.href,
      text: document.body.innerText.slice(0, 300),
      metrics: window.__DIVA_PERFORMANCE__?.getMetrics() ?? [],
      cards: document.querySelectorAll('a[href*="/watch?v="]').length,
    }));
    throw new Error(`${label} cards did not render: ${JSON.stringify(diagnostic)} (${error.message})`, { cause: error });
  }
}

async function assertKnownPagination(browser, baseUrl, counters) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setViewport({ width: 390, height: 640 });
    await pinAppLanguage(page);
    const knownSongs = Array.from({ length: 80 }, (_, index) => fixtureSongForId(900_001 + index));
    await page.evaluateOnNewDocument(songs => {
      localStorage.setItem('diva_playlists', JSON.stringify([{
        id: 'known-pagination', name: 'Known pagination', songs, createdAt: 1, updatedAt: 1,
      }]));
      sessionStorage.setItem('diva-recommendation-debug-enabled', '1');
    }, knownSongs);
    await installApiFixtures(page, { ...counters, historyMetadataDelayMs: 0, startupPopularDelayMs: 0, homeRankingDelayMs: 0 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const waitForSnapshots = count => page.waitForFunction(minimum => [...document.querySelectorAll('button')]
      .some(button => Number(button.textContent?.match(/^推薦デバッグ \((\d+)\)/)?.[1]) >= minimum),
    { timeout: PAGE_TIMEOUT_MS }, count);
    const readKnownCandidates = async () => {
      await page.evaluate(() => [...document.querySelectorAll('button')]
        .find(button => button.textContent?.startsWith('推薦デバッグ (')).click());
      await page.waitForSelector('[role="dialog"][aria-label="推薦デバッグ"] table');
      const snapshots = await page.$$eval('[role="dialog"][aria-label="推薦デバッグ"] table', tables => tables.reverse().map(table =>
        [...table.querySelectorAll('tbody > tr')]
          .filter(row => row.cells[2]?.textContent.includes('known#'))
          .map(row => Number(row.cells[1].textContent.match(/#(\d+)/)[1]))));
      await page.evaluate(() => [...document.querySelectorAll('[role="dialog"][aria-label="推薦デバッグ"] button')]
        .find(button => button.textContent === '閉じる').click());
      return snapshots;
    };
    await waitForSnapshots(1);
    const initial = await readKnownCandidates();
    assert(initial[0].length === 12, `First Home page must allow half familiar candidates: ${JSON.stringify(initial)}`);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await waitForSnapshots(2);
    const appended = await readKnownCandidates();
    assert(appended[1].length === 18, `Home append must allow half familiar candidates: ${JSON.stringify(appended)}`);
    const ids = [...appended[0], ...appended[1]].sort((a, b) => a - b);
    assert(new Set(ids).size === 30 && ids.every(id => knownSongs.some(song => song.id === id)),
      `Known candidate pagination repeated or invented songs: ${JSON.stringify(ids)}`);
    console.log('PASS home.known-pagination: 12 + 18 distinct supporting known candidates');
  } finally {
    await context.close();
  }
}

/**
 * A returning listener with a 300-play history and a 2,000-song library, behind the
 * production per-request latency: the fresh personal mix must arrive within budget, and the
 * next pages must reuse the recommendation window instead of asking the recommender again.
 * A reload then restores the history from the device without the song-card requests.
 */
async function assertRevisitFeedLatency(browser, baseUrl) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await pinAppLanguage(page);
    const counters = {
      historyMetadataRequests: 0,
      startupPopularRequests: 0,
      startupPopularMoreRequests: 0,
      startupPopularDelayMs: 0,
      historyMetadataDelayMs: 0,
      homeRankingRequests: 0,
      homeRankingResponses: 0,
      homeRankingDelayMs: 0,
      deepRankingSeeds: [],
      watchRecommendedRequests: 0,
      watchMetadataRequests: 0,
      watchProducerRequests: 0,
      backendLatencyMs: 300,
      recommendDelayMs: 1_200,
      backendRequests: [],
    };
    await installApiFixtures(page, counters);
    const seedUrl = new URL(baseUrl);
    seedUrl.searchParams.set('__performance_seed', '1');
    await page.goto(seedUrl.href, { waitUntil: 'domcontentloaded' });
    await page.evaluate(async () => {
      const librarySongs = Array.from({ length: 2000 }, (_, index) => ({
        id: 800_001 + index,
        name: `Library ${index}`,
        defaultName: `Library ${index}`,
        artistString: 'DIVA Performance Producer',
        artists: [],
        pvs: [],
        tags: [],
        songType: 'Original',
      }));
      localStorage.clear();
      localStorage.setItem('diva-history-log-migrated-v1', '1');
      localStorage.setItem('diva_playlists', JSON.stringify([{
        id: 'revisit-library', name: 'Library', songs: librarySongs, createdAt: 1, updatedAt: 1,
      }]));
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('diva-listening-history', 3);
        request.onupgradeneeded = () => {
          const plays = request.result.createObjectStore('plays', { keyPath: 'id', autoIncrement: true });
          plays.createIndex('songId', 's', { unique: false });
          plays.createIndex('playedAt', 't', { unique: false });
          for (const [name, keyPath] of [['stats_pending', 'eventId'], ['stats_applied', 'eventId'], ['song_stats', 'songId'], ['year_stats', 'key'], ['month_stats', 'key'], ['stats_meta', 'key']]) {
            request.result.createObjectStore(name, { keyPath });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('plays', 'readwrite');
        const now = Date.now();
        for (let index = 0; index < 300; index += 1) {
          transaction.objectStore('plays').add({ s: 600_001 + (index % 150), t: now - 48 * 60 * 60 * 1000 - index * 60_000, f: 1, o: 0 });
        }
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
      db.close();
    });

    const waitForFreshFirstPage = async () => {
      const startedAt = Date.now();
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => (window.__DIVA_PERFORMANCE__?.getMetrics() ?? [])
        .some(metric => metric.name === 'home.load' && metric.detail?.page === 0 && !metric.detail?.stale),
      { timeout: PAGE_TIMEOUT_MS });
      return Date.now() - startedAt;
    };

    const freshFeedMs = await waitForFreshFirstPage();
    // Let the automatic next pages and the idle chip prefetch finish.
    await new Promise(resolve => setTimeout(resolve, 6_000));
    const firstVisit = [...counters.backendRequests];
    const count = name => firstVisit.filter(path => path === name).length;
    assert(freshFeedMs <= BUDGETS_MS['home.revisit-fresh-feed'],
      `Fresh personal mix took ${freshFeedMs}ms (budget ${BUDGETS_MS['home.revisit-fresh-feed']}ms): ${JSON.stringify(firstVisit)}`);
    assert(count('recommend/home-feed') === 1 && count('recommend') === 0 && count('recommend/audio') === 0,
      `Home's first page must get its recommendations from one combined request: ${JSON.stringify(firstVisit)}`);
    assert(count('songs/discovery-eligibility') <= 3,
      `Known songs were checked again after the combined request: ${JSON.stringify(firstVisit)}`);
    console.log(`PASS home.revisit-fresh-feed: ${freshFeedMs}ms / ${BUDGETS_MS['home.revisit-fresh-feed']}ms, ${firstVisit.length} API requests`);

    counters.backendRequests.length = 0;
    await waitForFreshFirstPage();
    const secondVisit = [...counters.backendRequests];
    assert(secondVisit.filter(path => path === 'recommend/home-feed').length === 1,
      `The reload must reuse startup.js's combined request: ${JSON.stringify(secondVisit)}`);
    assert(!secondVisit.includes('songs/batch'),
      `A reload fetched the history song cards again instead of using the device copy: ${JSON.stringify(secondVisit)}`);
    console.log('PASS home.revisit-device-history: no song-card requests on reload');
  } finally {
    await context.close();
  }
}

/** Direct links use the requests startup.js sent before React: each one goes out once. */
async function assertDirectLinkRequests(browser, baseUrl) {
  const pages = [
    ['watch?v=2502', ['songs/details', 'recommend', 'recommend/audio'], '(?:300|730)\\d{3}'],
    [`?q=${encodeURIComponent(fixtureSong.name)}`, ['songs/search'], '2503'],
    [`?artistId=${fixtureProducer.id}`, ['songs/search'], '2503'],
  ];
  for (const [address, expected, card] of pages) {
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      await pinAppLanguage(page);
      const counters = {
        historyMetadataRequests: 0, historyMetadataDelayMs: 0, watchRecommendedRequests: 0,
        backendLatencyMs: 300, backendRequests: [], startupScriptRequests: [],
      };
      await installApiFixtures(page, counters);
      await page.goto(new URL(address, baseUrl).href, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(ids => [...document.querySelectorAll('main a[href*="/watch?v="]')]
        .some(link => new RegExp(`[?&]v=(${ids})(&|$)`).test(link.getAttribute('href') ?? '')),
      { timeout: PAGE_TIMEOUT_MS }, card);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      const sent = counters.backendRequests.filter(path => expected.includes(path)).sort();
      assert(JSON.stringify(sent) === JSON.stringify([...expected].sort()),
        `Opening ${address} must send each first request once: ${JSON.stringify(counters.backendRequests)}`);
      assert(JSON.stringify([...counters.startupScriptRequests].sort()) === JSON.stringify([...expected].sort()),
        `startup.js must send the first requests of ${address}: ${JSON.stringify(counters.startupScriptRequests)}`);
      console.log(`PASS direct-link ${address}: ${sent.join(', ')} once each`);
    } finally {
      await context.close();
    }
  }
}

async function main() {
  await assertInitialBundleBudget();
  const baseUrl = getBaseUrl();
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--lang=ja-JP', ...offlineBrowserArgs(baseUrl)] });
  const page = await browser.newPage();
  await pinAppLanguage(page);
  page.setDefaultTimeout(PAGE_TIMEOUT_MS);
  const counters = {
    historyMetadataRequests: 0,
    startupPopularRequests: 0,
    startupPopularMoreRequests: 0,
    startupPopularDelayMs: 0,
    historyMetadataDelayMs: HISTORY_METADATA_DELAY_MS,
    homeRankingRequests: 0,
    homeRankingResponses: 0,
    homeRankingDelayMs: 800,
    deepRankingSeeds: [],
    watchRecommendedRequests: 0,
    watchMetadataRequests: 0,
    watchProducerRequests: 0,
  };
  await installApiFixtures(page, counters);

  try {
    await assertFontIndependentStartup(browser, baseUrl, counters);
    // Seed on a same-origin inert document. A running setup Home can start its
    // delayed auto-fill after counters reset and contaminate the measured startup.
    const seedUrl = new URL(baseUrl);
    seedUrl.searchParams.set('__performance_seed', '1');
    await page.goto(seedUrl.href, { waitUntil: 'domcontentloaded' });
    const seededCacheAt = await seedLargeHistory(page);

    counters.historyMetadataRequests = 0;
    counters.startupPopularRequests = 0;
    counters.startupPopularMoreRequests = 0;
    const homeStartedAt = Date.now();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForCards(page, 'home with 300 history entries');
    const firstCardMs = Date.now() - homeStartedAt;
    const firstFrame = await page.evaluate(() => ({
      hasLegacyStartupPage: document.querySelector('#startup-home') !== null
        || document.documentElement.classList.contains('diva-startup-home'),
      hasNormalHeader: document.querySelector('header') !== null,
      hasNormalNavigation: document.querySelector('aside nav') !== null,
      songIds: Array.from(new Set(Array.from(document.querySelectorAll('main a[href*="/watch?v="]'))
        .map(link => new URL(link.href).searchParams.get('v')))).slice(0, 12),
      skeletons: document.querySelectorAll('main .skeleton').length,
    }));
    const firstContent = await waitForMetric(page, 'home.first-content');
    const homeLoad = await waitForMetric(page, 'home.load');
    const homePaint = await waitForMetric(page, 'home.paint');
    const settledFrame = await page.evaluate(() => ({
      songIds: Array.from(new Set(Array.from(document.querySelectorAll('main a[href*="/watch?v="]'))
        .map(link => new URL(link.href).searchParams.get('v')))).slice(0, 12),
      skeletons: document.querySelectorAll('main .skeleton').length,
    }));
    assert(
      !firstFrame.hasLegacyStartupPage && firstFrame.hasNormalHeader && firstFrame.hasNormalNavigation,
      `Startup rendered a second layout before the application: ${JSON.stringify(firstFrame)}`,
    );
    assert(
      firstFrame.songIds.length > 0 && firstFrame.songIds.every(songId => /^300\d{3}$/.test(String(songId))),
      `A default popular list flashed before the personalized cache: ${JSON.stringify(firstFrame)}`,
    );
    assert(
      firstFrame.skeletons === 0,
      `Loading-more skeletons were appended below an already visible grid: ${JSON.stringify(firstFrame)}`,
    );
    assert(
      JSON.stringify(settledFrame.songIds) === JSON.stringify(firstFrame.songIds) && settledFrame.skeletons === 0,
      `Visible startup recommendations must stay in place while new candidates append: ${JSON.stringify({ firstFrame, settledFrame })}`,
    );
    assert(
      firstContent?.detail?.source === 'personalized-cache',
      `First content did not use the personalized startup cache: ${JSON.stringify(firstContent)}`,
    );
    assert(
      counters.startupPopularRequests === 1,
      `Startup popular first page was requested ${counters.startupPopularRequests} times (expected one shared request).`,
    );
    assert(
      counters.startupPopularMoreRequests === 1,
      `Startup popular fill page was requested ${counters.startupPopularMoreRequests} times (expected one shared request).`,
    );
    assert(
      counters.historyMetadataRequests <= 3,
      `History hydration used ${counters.historyMetadataRequests} sequential metadata requests (expected at most 3 parallel chunks).`,
    );
    await page.waitForFunction(() => Array.from(document.querySelectorAll('a[href*="/watch?v="]'))
      .some(link => /[?&]v=300\d{3}/.test(link.getAttribute('href') ?? '')));
    try {
      await page.waitForFunction(previousSavedAt => {
        const cached = JSON.parse(localStorage.getItem('diva-startup-recommendations') || 'null');
        return cached?.savedAt > previousSavedAt
          && cached?.version === 3
          && Array.isArray(cached?.songs)
          && cached.songs.some(song => /^300\d{3}$/.test(String(song.id)));
      }, {}, seededCacheAt);
    } catch (error) {
      const diagnostic = await page.evaluate(() => ({
        cache: JSON.parse(localStorage.getItem('diva-startup-recommendations') || 'null'),
        links: Array.from(document.querySelectorAll('a[href*="/watch?v="]')).slice(0, 30)
          .map(link => link.getAttribute('href')),
      }));
      throw new Error(`Personalized startup cache was not persisted: ${JSON.stringify(diagnostic)} (${error.message})`, { cause: error });
    }
    try {
      await page.waitForFunction(async previousSavedAt => new Promise(resolve => {
        const request = indexedDB.open('diva-startup-cache', 1);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction('recommendations', 'readonly');
          const getRequest = transaction.objectStore('recommendations').get('home');
          getRequest.onsuccess = () => {
            const snapshot = getRequest.result?.snapshot;
            const songs = snapshot?.songs;
            database.close();
            resolve(snapshot?.savedAt > previousSavedAt
              && Array.isArray(songs)
              && songs.some(song => /^300\d{3}$/.test(String(song.id))));
          };
          getRequest.onerror = () => { database.close(); resolve(false); };
        };
        request.onerror = () => resolve(false);
      }), {}, seededCacheAt);
    } catch (error) {
      const diagnostic = await page.evaluate(async () => {
        const databases = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
        const record = await new Promise(resolve => {
          const request = indexedDB.open('diva-startup-cache', 1);
          request.onsuccess = () => {
            const database = request.result;
            const transaction = database.transaction('recommendations', 'readonly');
            const getRequest = transaction.objectStore('recommendations').get('home');
            getRequest.onsuccess = () => { database.close(); resolve(getRequest.result ?? null); };
            getRequest.onerror = () => { database.close(); resolve({ error: String(getRequest.error) }); };
          };
          request.onerror = () => resolve({ error: String(request.error) });
        });
        return { databases, record, local: JSON.parse(localStorage.getItem('diva-startup-recommendations') || 'null') };
      });
      throw new Error(`IndexedDB startup cache was not persisted: ${JSON.stringify(diagnostic)} (${error.message})`, { cause: error });
    }

    counters.historyMetadataDelayMs = 0;
    counters.homeRankingRequests = 0;
    counters.homeRankingResponses = 0;
    // Give the IndexedDB-only recovery path time to win over a fresh personalized
    // calculation; otherwise the outcome depends on runner-specific IDB/network scheduling.
    counters.startupPopularDelayMs = 900;
    await page.evaluate(async () => {
      localStorage.removeItem('diva-startup-recommendations');
      localStorage.removeItem('diva-startup-recommendations-backup');
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open('diva-startup-cache', 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = database.transaction('recommendations', 'readwrite');
        transaction.objectStore('recommendations').put({
          key: 'home',
          snapshot: { version: 999, savedAt: Date.now(), songs: [] },
        });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });
      database.close();
    });
    const indexedDbReloadStartedAt = Date.now();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForCards(page, 'IndexedDB personalized cache');
    const indexedDbFirstCardMs = Date.now() - indexedDbReloadStartedAt;
    const cachedFirstContent = await waitForMetric(page, 'home.first-content');
    counters.startupPopularDelayMs = 0;
    const cachedFrame = await page.evaluate(() => ({
      hasLegacyStartupPage: document.querySelector('#startup-home') !== null,
      songIds: Array.from(new Set(Array.from(document.querySelectorAll('main a[href*="/watch?v="]'))
        .map(link => new URL(link.href).searchParams.get('v')))).slice(0, 12),
      skeletons: document.querySelectorAll('main .skeleton').length,
    }));
    assert(
      cachedFirstContent?.detail?.source === 'personalized-cache'
        && cachedFirstContent.durationMs <= BUDGETS_MS['home.first-card']
        && indexedDbFirstCardMs <= BUDGETS_MS['home.first-card']
        && cachedFrame.songIds.some(songId => /^300\d{3}$/.test(String(songId)))
        && JSON.stringify(cachedFrame.songIds) !== JSON.stringify(firstFrame.songIds)
        && !cachedFrame.hasLegacyStartupPage
        && cachedFrame.skeletons === 0,
      `IndexedDB backup did not render a rotated personalized frame: ${JSON.stringify({ cachedFirstContent, indexedDbFirstCardMs, firstFrame, cachedFrame })}`,
    );
    console.log(`PASS home.personalized-cache: ${Math.round(cachedFirstContent.durationMs)}ms / ${BUDGETS_MS['home.first-card']}ms`);

    const rankingPrefetchDeadline = Date.now() + PAGE_TIMEOUT_MS;
    while (counters.homeRankingResponses < 2 && Date.now() < rankingPrefetchDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert(counters.homeRankingResponses === 2,
      `Home idle prefetch did not stay on weekly and popular feeds: ${counters.homeRankingResponses}`);
    const categoryStartedAt = Date.now();
    await page.evaluate(() => {
      const chip = Array.from(document.querySelectorAll('button')).find(button => button.textContent?.trim() === 'ランキング');
      if (!(chip instanceof HTMLButtonElement)) throw new Error('Weekly ranking category chip was not found.');
      chip.click();
    });
    await page.waitForFunction(() => Array.from(document.querySelectorAll('a[href*="/watch?v="]'))
      .some(link => /[?&]v=2606(?:&|$)/.test(link.getAttribute('href') ?? '')));
    const prefetchedCategoryMs = Date.now() - categoryStartedAt;
    const rankingCopy = await page.evaluate(() => document.body.innerText);
    assert(
      prefetchedCategoryMs <= BUDGETS_MS['home.prefetched-category'],
      `Prefetched Home category exceeded ${BUDGETS_MS['home.prefetched-category']}ms (${prefetchedCategoryMs}ms).`,
    );
    assert(rankingCopy.includes('1日平均 +1,235回再生'), 'Weekly ranking did not show its average daily increase.');
    assert(!rankingCopy.includes('直近約7日間の再生増加が平常時より加速している曲'), 'The removed trending explanation is still visible.');
    console.log(`PASS home.prefetched-category: ${prefetchedCategoryMs}ms / ${BUDGETS_MS['home.prefetched-category']}ms`);

    // This producer name is present in the SBC/VocaDB fixture and keeps the
    // search paint budget independent of a single localized song title.
    const searchInput = 'form[role="search"] input[type="search"]';
    await page.waitForSelector(searchInput);
    await page.click(searchInput);
    await page.type(searchInput, 'wowaka');
    await page.keyboard.press('Enter');
    await waitForCards(page, 'search');
    try {
      await page.waitForSelector('main a[href*="/watch?v=2502"]', { timeout: 5_000 });
    } catch (error) {
      const searchState = await page.evaluate(() => ({
        url: location.href,
        links: Array.from(document.querySelectorAll('main a[href*="/watch?v="]'))
          .slice(0, 8).map(link => link.getAttribute('href')),
        text: document.querySelector('main')?.textContent?.slice(0, 500),
      }));
      throw new Error(`Search fixture did not render song 2502: ${JSON.stringify(searchState)} (${error.message})`, { cause: error });
    }
    const searchPaint = await waitForMetric(page, 'search.paint');

    counters.watchRecommendedRequests = 0;
    counters.watchMetadataRequests = 0;
    counters.watchProducerRequests = 0;
    const watchStartedAt = Date.now();
    await page.click('main a[href*="/watch?v=2502"]');
    await page.waitForFunction(() => location.search.includes('v=2502'));
    await page.waitForFunction(() => document.body.innerText.includes('DIVA Performance Song'));
    await page.waitForSelector('main a[href*="/watch?v="]');
    const watchFirstCardMs = Date.now() - watchStartedAt;
    // The Watch title/card can paint before its asynchronous recommender
    // availability check and first request complete. Keep measuring first
    // content above, but allow that foreground request to settle before
    // asserting the request count.
    const watchRecommendationDeadline = Date.now() + 5_000;
    while (counters.watchRecommendedRequests === 0 && Date.now() < watchRecommendationDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    // Zero when Home already fetched this seed's recommendation window (it is reused).
    assert(counters.watchRecommendedRequests <= 1,
      `Opening a song requested ${counters.watchRecommendedRequests} recommendation batches (expected the active source at most once).`);
    assert(counters.watchMetadataRequests === 0 && counters.watchProducerRequests === 0,
      `Inactive watch tabs loaded before selection: ${JSON.stringify({ metadata: counters.watchMetadataRequests, producer: counters.watchProducerRequests })}`);
    const relatedStartedAt = Date.now();
    const relatedRequest = page.waitForRequest(request => request.url().includes('/api/recommend/metadata'));
    await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll('button')).find(candidate => candidate.textContent?.includes('関連曲'));
      if (!(button instanceof HTMLButtonElement)) throw new Error('Related songs tab was not found.');
      button.click();
    });
    await relatedRequest;
    await page.waitForFunction(() => Array.from(document.querySelectorAll('main a[href*="/watch?v="]'))
      .some(link => /[?&]v=710001(?:&|$)/.test(link.getAttribute('href') ?? '')));
    const relatedFirstCardMs = Date.now() - relatedStartedAt;
    assert(counters.watchMetadataRequests === 1,
      `Selecting related songs issued ${counters.watchMetadataRequests} metadata requests (expected one first-page request).`);
    assert(relatedFirstCardMs <= BUDGETS_MS['watch.related-first-card'],
      `Related songs first card exceeded ${BUDGETS_MS['watch.related-first-card']}ms (${relatedFirstCardMs}ms).`);
    console.log(`PASS watch.related-first-card: ${relatedFirstCardMs}ms / ${BUDGETS_MS['watch.related-first-card']}ms`);
    console.log(`PASS watch.active-tab-first-page: ${watchFirstCardMs}ms / 2,500ms`);

    const metrics = {
      'home.first-card': { durationMs: firstCardMs },
      'home.first-content': firstContent,
      'home.load': homeLoad,
      'home.paint': homePaint,
      'home.prefetched-category': { durationMs: prefetchedCategoryMs },
      'search.paint': searchPaint,
      'watch.first-card': { durationMs: watchFirstCardMs },
      'watch.related-first-card': { durationMs: relatedFirstCardMs },
    };
    for (const [name, metric] of Object.entries(metrics)) {
      assert(metric && Number.isFinite(metric.durationMs), `${name} was not recorded.`);
      const budget = BUDGETS_MS[name];
      assert(metric.durationMs <= budget, `${name} exceeded ${budget}ms (${Math.round(metric.durationMs)}ms).`);
      console.log(`PASS ${name}: ${Math.round(metric.durationMs)}ms / ${budget}ms`);
    }
    await assertKnownPagination(browser, getBaseUrl(), counters);
    await assertRevisitFeedLatency(browser, getBaseUrl());
    await assertDirectLinkRequests(browser, getBaseUrl());
  } finally {
    await browser.close();
  }
}

async function assertFontIndependentStartup(browser, baseUrl, counters) {
  const context = await browser.createBrowserContext();
  const heldFonts = [];
  try {
    const page = await context.newPage();
    await pinAppLanguage(page);
    // The two stylesheets: Inter for everyone, Japanese for everything but phones.
    const isJapanese = request => request.url().includes('Noto+Sans+JP');
    const respondFont = request => request.respond({
      contentType: 'text/css', body: `:root { --diva-font-${isJapanese(request) ? 'ja' : 'latin'}-ready: 1; }`,
    });
    let japaneseRequests = 0;
    let mode = 'hold';
    await installApiFixtures(page, {
      ...counters, historyMetadataDelayMs: 0, homeRankingDelayMs: 0,
      onFontRequest(request) {
        if (isJapanese(request)) japaneseRequests += 1;
        if (mode === 'hold') heldFonts.push(request);
        else if (mode === 'fail') void request.abort();
        else void respondFont(request);
      },
    });
    // No timeout race: the font response stays withheld until cards are visible.
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForCards(page, 'Home while external font CSS is still pending');
    assert(heldFonts.length === 2, `Expected two delayed font requests, got ${heldFonts.length}.`);
    assert(await page.$$eval('#diva-fonts, #diva-fonts-ja', links =>
      links.length === 2 && links.every(link => link.media === 'print')),
    'Pending external fonts became render blocking.');
    for (const request of heldFonts.splice(0)) await respondFont(request);
    const waitForFonts = (names = ['latin', 'ja']) => page.waitForFunction(names => names.every(name =>
      document.querySelector(name === 'ja' ? '#diva-fonts-ja' : '#diva-fonts')?.media === 'all'
      && getComputedStyle(document.documentElement).getPropertyValue(`--diva-font-${name}-ready`).trim() === '1'), {}, names);
    await waitForFonts();
    mode = 'ready';
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForFonts();
    // Fonts also activate on direct links, before startup.js's Home-only return.
    await page.goto(new URL('history', baseUrl).href, { waitUntil: 'domcontentloaded' });
    await waitForFonts();
    // Phones keep their own Japanese font in either orientation, on Home and on direct links.
    for (const [width, height, path] of [[390, 844, ''], [844, 390, 'history']]) {
      await page.setViewport({ width, height, isMobile: true, hasTouch: true });
      japaneseRequests = 0;
      await page.goto(new URL(path, baseUrl).href, { waitUntil: 'domcontentloaded' });
      await waitForFonts(['latin']);
      assert(japaneseRequests === 0 && !await page.$('#diva-fonts-ja'),
        `A ${width}x${height} phone asked for the Japanese web font.`);
    }
    // A tablet still gets it.
    await page.setViewport({ width: 820, height: 1180, isMobile: true, hasTouch: true });
    await page.goto(new URL('history', baseUrl).href, { waitUntil: 'domcontentloaded' });
    await waitForFonts();
    mode = 'fail';
    await page.setCacheEnabled(false);
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForCards(page, 'Home after external font CSS fails');
    console.log('PASS home.font-independent: pending/failed fonts allow cards; ready/revisited/direct-link fonts apply; phones skip the Japanese font');
  } finally {
    for (const request of heldFonts) await request.abort().catch(() => {});
    await context.close();
  }
}

main().catch(error => {
  console.error(`Performance budget test failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
