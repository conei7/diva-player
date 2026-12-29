import puppeteer from 'puppeteer';
import ts from 'typescript';
import { readFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pinAppLanguage } from './pin-app-language.mjs';
import { offlineBrowserArgs } from './e2e-offline-browser.mjs';

const baseUrl = new URL(process.argv[2] || 'http://127.0.0.1:4173/diva-player/');
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--lang=ja-JP', ...offlineBrowserArgs(baseUrl)] });
let submittedKnownSongIds = null;
let atlasEnabled = false;
let atlasFails = false;
let atlasRequests = [];
const atlasPairs = Array.from({ length: 5000 }, (_, index) => [index < 2 ? 1501 + index : 200000 + index, 5000 - index]).flat();
const screenshotDirectory = process.env.DIVA_KNOWLEDGE_MAP_SCREENSHOTS;
if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true });

const fixture = {
  generatedAt: '2026-08-05T00:00:00Z',
  historySongCount: 2,
  matchedHistorySongCount: 2,
  eligibleSongCount: 1_000,
  youtube: {
    platform: 'youtube',
    totalViews: 1_000,
    knownViews: 550,
    coverageRatio: 0.55,
    totalSongCount: 900,
    knownSongCount: 2,
    knownRemainderViews: 0,
    unknownRemainderViews: 450,
    tiles: [
      { songId: 1501, name: 'Known YouTube Song', artistString: 'DIVA P', views: 250, known: true },
      { songId: 1502, name: 'Rated YouTube Song', artistString: 'DIVA Q', views: 300, known: true },
    ],
  },
  nico: {
    platform: 'nico',
    totalViews: 200,
    knownViews: 100,
    coverageRatio: 0.5,
    totalSongCount: 700,
    knownSongCount: 1,
    knownRemainderViews: 0,
    unknownRemainderViews: 40,
    tiles: [
      { songId: 1501, name: 'Known Nico Song', artistString: 'DIVA P', views: 100, known: true },
      { songId: 1503, name: 'Unknown Nico Song', artistString: 'DIVA R', views: 60, known: false },
    ],
  },
};

function jsonResponse(body) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
    body: JSON.stringify(body),
  };
}

async function seedHistory(page) {
  try {
    await page.evaluate(() => new Promise((resolve, reject) => {
      const timeoutMs = 15_000;
      let database = null;
      let transaction = null;
      let settled = false;

      const errorMessage = error => error instanceof Error
        ? error.message
        : String(error ?? 'unknown IndexedDB error');
      const finish = (error = null, abort = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (abort && transaction) {
          try {
            transaction.abort();
          } catch {
            // The transaction may already have aborted because of the write error.
          }
        }
        database?.close();
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => {
        finish(new Error(`Timed out after ${timeoutMs} ms while seeding diva-listening-history`), true);
      }, timeoutMs);

      let request;
      try {
        request = indexedDB.open('diva-listening-history', 3);
      } catch (error) {
        finish(new Error(`Could not open diva-listening-history: ${errorMessage(error)}`));
        return;
      }

      request.onblocked = () => {
        finish(new Error('Opening diva-listening-history was blocked by another connection'));
      };
      request.onerror = () => {
        finish(new Error(`Could not open diva-listening-history: ${errorMessage(request.error)}`));
      };
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          const plays = db.objectStoreNames.contains('plays')
            ? request.transaction.objectStore('plays')
            : db.createObjectStore('plays', { keyPath: 'id', autoIncrement: true });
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
            if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath });
          }
        } catch (error) {
          try {
            request.transaction?.abort();
          } catch {
            // Preserve the schema error below if the upgrade already aborted.
          }
          finish(new Error(`Could not create diva-listening-history v3 schema: ${errorMessage(error)}`));
        }
      };
      request.onsuccess = () => {
        database = request.result;
        try {
          transaction = database.transaction('plays', 'readwrite');
          transaction.oncomplete = () => finish();
          transaction.onerror = () => {
            finish(new Error(`Could not write knowledge-map history fixture: ${errorMessage(transaction.error)}`));
          };
          transaction.onabort = () => {
            finish(new Error(`Knowledge-map history fixture transaction aborted: ${errorMessage(transaction.error)}`));
          };
          const addRequest = transaction.objectStore('plays').add({ s: 1501, t: Date.now(), f: 1 });
          addRequest.onerror = () => {
            finish(new Error(`Could not add knowledge-map history fixture: ${errorMessage(addRequest.error)}`), true);
          };
        } catch (error) {
          finish(new Error(`Could not start knowledge-map history fixture transaction: ${errorMessage(error)}`), true);
        }
      };
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Knowledge-map IndexedDB seed failed: ${message}`, { cause: error });
  }
}

async function seedRatings(page) {
  await page.evaluate(() => {
    localStorage.setItem('diva-ratings', JSON.stringify({
      state: { ratings: { 1501: 5, 1502: 1, 1504: 0 } },
      version: 0,
    }));
  });
}

async function clickButtonByText(page, label) {
  // Only the page's own controls: the top bar may have buttons with the same words.
  const buttons = await page.$$('[data-testid="knowledge-map-page"] button');
  for (const button of buttons) {
    const text = await button.evaluate(element => element.textContent?.trim());
    if (text === label) {
      await button.click();
      return;
    }
  }
  throw new Error(`Button not found: ${label}`);
}

try {
  const page = await browser.newPage();
  await pinAppLanguage(page);
  page.setDefaultTimeout(60_000);
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    if (!url.pathname.includes('/backend-api/')) {
      void request.continue();
      return;
    }
    if (url.pathname.endsWith('/api/discovery/knowledge-map/atlas')) {
      atlasRequests.push(url.searchParams.get('platform'));
      if (atlasFails) { void request.respond({ status: 503, body: '{}' }); return; }
      void request.respond(atlasEnabled ? jsonResponse({ platform: url.searchParams.get('platform'), generatedAt: fixture.generatedAt, songs: atlasPairs }) : { status: 404, body: '{}' });
      return;
    }
    if (atlasEnabled && url.pathname.endsWith('/api/songs/batch')) {
      const ids = (url.searchParams.get('ids') ?? '').split(',').map(Number);
      void request.respond(jsonResponse({ items: ids.map(id => ({ id, name: `Atlas song ${id}`, artistString: 'Atlas producer',
        defaultName: `Atlas song ${id}`, defaultNameLanguage: 'English', createDate: '', favoritedTimes: 0, lengthSeconds: 180,
        pvServices: 'Youtube', songType: 'Original', status: 'Finished', version: 1 })) }));
      return;
    }
    if (url.pathname.endsWith('/api/discovery/knowledge-map')) {
      submittedKnownSongIds = JSON.parse(request.postData() || '{}').knownSongIds ?? null;
      void request.respond(jsonResponse(fixture));
      return;
    }
    if (url.pathname.endsWith('/api/ready') || url.pathname.endsWith('/api/health')) {
      void request.respond(jsonResponse({ status: 'ready', postgres: true, qdrant: true }));
      return;
    }
    void request.respond({ status: 404, headers: { 'content-type': 'application/json' }, body: '{}' });
  });

  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input[placeholder="ボカロP名や曲名で検索"]');
  await seedHistory(page);
  await seedRatings(page);
  await page.goto(new URL('knowledge-map', baseUrl), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="youtube-knowledge-treemap"]');
  if (!Array.isArray(submittedKnownSongIds)
    || !submittedKnownSongIds.includes(1501)
    || !submittedKnownSongIds.includes(1502)
    || submittedKnownSongIds.includes(1504)
    || submittedKnownSongIds.filter(id => id === 1501).length !== 1) {
    throw new Error(`Knowledge map did not submit the distinct local history/rating ids: ${JSON.stringify(submittedKnownSongIds)}`);
  }
  const youtubeText = await page.$eval('[data-testid="knowledge-map-page"]', element => element.textContent ?? '');
  if (!youtubeText.includes('55.0%') || !youtubeText.includes('Known YouTube Song') || !youtubeText.includes('Rated YouTube Song')) {
    throw new Error('YouTube knowledge map summary or tiles are missing.');
  }
  if (!youtubeText.includes('2 / 900曲')) {
    throw new Error(`Known / total song counts are missing from the summary: ${youtubeText}`);
  }
  // The songs fill the map; the rest is a band under it with its share of all views.
  const remainderLayout = await page.evaluate(() => {
    const treemap = document.querySelector('[data-testid="youtube-knowledge-treemap"]');
    const band = treemap?.querySelector('[data-testid="knowledge-map-remainder"]');
    return {
      bandText: band?.textContent ?? '',
      remainderTiles: treemap?.querySelectorAll('[data-tile-id="unknown-remainder"]').length ?? 0,
      remainderInBand: Boolean(band?.querySelector('[data-tile-id="unknown-remainder"]')),
      mapText: treemap?.textContent ?? '',
    };
  });
  if (!remainderLayout.bandText.includes('その他のまだ知らない曲')
    || !remainderLayout.bandText.includes('45.0%')
    || remainderLayout.remainderTiles !== 1
    || !remainderLayout.remainderInBand
    || !remainderLayout.mapText.includes('面積＝再生数（上位2曲）')) {
    throw new Error(`Knowledge map remainder band is wrong: ${JSON.stringify(remainderLayout)}`);
  }
  // Zoom expands one stable layout from the top-left; only the map scrolls.
  const readMap = () => page.evaluate(() => {
    const viewport = document.querySelector('[data-testid="knowledge-map-viewport"]');
    const surface = document.querySelector('[data-testid="knowledge-map-surface"]');
    const tiles = [...surface.querySelectorAll('a[data-tile-id]')].map(tile => ({
      id: tile.dataset.tileId, left: tile.style.left, top: tile.style.top,
      width: tile.style.width, height: tile.style.height,
    }));
    return { width: surface.offsetWidth, height: surface.offsetHeight,
      clientWidth: viewport.clientWidth, clientHeight: viewport.clientHeight,
      scrollWidth: viewport.scrollWidth, scrollHeight: viewport.scrollHeight,
      left: viewport.scrollLeft, top: viewport.scrollTop, tiles,
      pageWidth: document.documentElement.scrollWidth, windowWidth: innerWidth };
  });
  // At 100%, a wheel over the map must still scroll the page.
  const wheelPoint = await page.$eval('[data-testid="knowledge-map-viewport"]', element => {
    const bounds = element.getBoundingClientRect();
    return { x: bounds.left + 100, y: bounds.top + 100 };
  });
  await page.mouse.move(wheelPoint.x, wheelPoint.y);
  await page.mouse.wheel({ deltaY: 180 });
  await page.waitForFunction(() => scrollY > 0);
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForFunction(() => scrollY === 0);
  const initialMap = await readMap();
  await clickButtonByText(page, '＋');
  await clickButtonByText(page, '＋');
  await page.waitForFunction(() => document.querySelector('[data-testid="knowledge-map-page"] button[aria-label="リセット"]')?.textContent === '200%');
  const enlarged = await readMap();
  if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'desktop-200.png') });
  if (Math.abs(enlarged.width / initialMap.width - 2) > 0.01
    || Math.abs(enlarged.height / initialMap.height - 2) > 0.01
    || JSON.stringify(initialMap.tiles) !== JSON.stringify(enlarged.tiles)
    || enlarged.pageWidth > enlarged.windowWidth + 1) {
    throw new Error(`Zoom changed map layout or leaked overflow: ${JSON.stringify({ initialMap, enlarged })}`);
  }
  await page.mouse.move(wheelPoint.x, wheelPoint.y);
  await page.mouse.wheel({ deltaX: 160, deltaY: 100 });
  await page.waitForFunction(() => {
    const element = document.querySelector('[data-testid="knowledge-map-viewport"]');
    return element.scrollLeft === 160 && element.scrollTop === 100;
  });
  await clickButtonByText(page, '＋');
  const retained = await readMap();
  if (retained.left !== 200 || retained.top !== 125) throw new Error(`Zoom lost visible coordinates: ${JSON.stringify(retained)}`);
  await clickButtonByText(page, '250%');
  const reset = await readMap();
  if (reset.left !== 0 || reset.top !== 0 || reset.width !== initialMap.width
    || reset.height !== initialMap.height || reset.scrollWidth > reset.clientWidth + 1
    || reset.scrollHeight > reset.clientHeight + 1) throw new Error(`Reset failed: ${JSON.stringify(reset)}`);
  for (let step = 0; step < 14; step++) await clickButtonByText(page, '＋');
  if (!await page.$eval('button[aria-label="拡大"]', element => element.disabled)) throw new Error('Zoom limit must be 800%.');
  await clickButtonByText(page, '800%');

  // The explanation and the privacy notice live in the ⓘ popover.
  await page.click('[data-testid="knowledge-map-page"] button[aria-label="このマップについて"]');
  await page.waitForSelector('[role="dialog"][aria-label="このマップについて"]');
  const aboutText = await page.$eval('[role="dialog"][aria-label="このマップについて"]', element => element.textContent ?? '');
  if (!aboutText.includes('送信するのは曲IDだけで、保存されません。星の数は送りません') || !aboutText.includes('対象 1,000曲')) {
    throw new Error(`Knowledge map privacy notice or counts are missing: ${aboutText}`);
  }
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[role="dialog"][aria-label="このマップについて"]'));

  await clickButtonByText(page, '知っている曲');
  const knownMapText = await page.$eval('[data-testid="youtube-knowledge-treemap"]', element => element.textContent ?? '');
  if (!knownMapText.includes('Known YouTube Song') || !knownMapText.includes('Rated YouTube Song') || knownMapText.includes('その他のまだ知らない曲')) {
    throw new Error(`Known-song filter returned unexpected tiles: ${knownMapText}`);
  }
  const knownSongTile = await page.$('[data-testid="youtube-knowledge-treemap"] a[aria-label*="Known YouTube Song"]');
  if (!knownSongTile) throw new Error('Known-song filter did not render the expected linked song tile.');
  await knownSongTile.hover();
  await page.waitForSelector('[data-testid="knowledge-map-tooltip"]');
  const tooltipText = await page.$eval('[data-testid="knowledge-map-tooltip"]', element => element.textContent ?? '');
  if (!tooltipText.includes('Known YouTube Song') || !tooltipText.includes('知っている')) {
    throw new Error(`Knowledge map tooltip is missing song details: ${tooltipText}`);
  }

  await clickButtonByText(page, 'まだ知らない曲');
  const unknownMapText = await page.$eval('[data-testid="youtube-knowledge-treemap"]', element => element.textContent ?? '');
  if (!unknownMapText.includes('その他のまだ知らない曲') || unknownMapText.includes('Known YouTube Song')) {
    throw new Error(`Unknown-song filter returned unexpected tiles: ${unknownMapText}`);
  }
  // No song tile is left here, so the remainder fills the map instead of a band.
  if (await page.$('[data-testid="youtube-knowledge-treemap"] [data-testid="knowledge-map-remainder"]')) {
    throw new Error('A remainder-only map must not also draw the remainder band.');
  }
  await clickButtonByText(page, 'すべて');

  await clickButtonByText(page, 'ニコニコ');
  await page.waitForSelector('[data-testid="nico-knowledge-treemap"]');
  const nicoText = await page.$eval('[data-testid="knowledge-map-page"]', element => element.textContent ?? '');
  if (!nicoText.includes('50.0%') || !nicoText.includes('Known Nico Song')) {
    throw new Error('NicoNico knowledge map summary or tiles are missing.');
  }

  await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="youtube-knowledge-treemap"]');
  await clickButtonByText(page, '＋');
  await clickButtonByText(page, '＋');
  await page.$eval('[data-testid="knowledge-map-viewport"]', element => element.scrollTo(element.scrollWidth, element.scrollHeight));
  const mobileZoom = await readMap();
  if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'mobile-200.png') });
  if (mobileZoom.left <= 0 || mobileZoom.top <= 0 || mobileZoom.pageWidth > mobileZoom.windowWidth + 1) {
    throw new Error(`Mobile zoom must scroll inside map: ${JSON.stringify(mobileZoom)}`);
  }
  // Tap coordinates must include both scroll offsets after zoom.
  await page.$eval('[data-testid="knowledge-map-viewport"]', element => element.scrollIntoView({ block: 'center' }));
  const tapPoint = await page.$eval('[data-testid="knowledge-map-viewport"]', element => {
    const bounds = element.getBoundingClientRect();
    return { x: bounds.left + element.clientWidth / 2, y: bounds.top + element.clientHeight / 2 };
  });
  await page.touchscreen.tap(tapPoint.x, tapPoint.y);
  await page.waitForSelector('[data-testid="youtube-knowledge-treemap"] + div[aria-live="polite"]');
  await clickButtonByText(page, '200%');
  await clickButtonByText(page, 'まだ知らない曲');
  const width = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  if (width.document > width.viewport + 1 || width.body > width.viewport + 1) {
    throw new Error(`Knowledge map has horizontal overflow: ${JSON.stringify(width)}`);
  }
  const mobileLayout = await page.evaluate(() => {
    const viewport = innerWidth;
    const rankings = [...document.querySelectorAll('[data-testid="knowledge-map-ranking"]')].map(element => {
      const bounds = element.getBoundingClientRect();
      return {
        left: bounds.left,
        right: bounds.right,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
      };
    });
    const platformGroup = document.querySelector('[role="group"][aria-label="再生数のサービス"]')?.getBoundingClientRect();
    return {
      viewport,
      rankings,
      platformWidth: platformGroup?.width ?? 0,
    };
  });
  if (mobileLayout.rankings.length !== 2
    || mobileLayout.rankings.some(ranking => ranking.left < 0
      || ranking.right > mobileLayout.viewport + 1
      || ranking.scrollWidth > ranking.clientWidth + 1)) {
    throw new Error(`Knowledge map rankings are clipped on mobile: ${JSON.stringify(mobileLayout)}`);
  }
  if (mobileLayout.platformWidth < mobileLayout.viewport - 40) {
    throw new Error(`Knowledge map platform switch is too narrow on mobile: ${JSON.stringify(mobileLayout)}`);
  }
  console.log('PASS YouTube/NicoNico knowledge map, known/unknown filtering, tooltip, local history/rating join, zoom 100–800%, stable layout, two-axis scroll, reset, touch selection, and 390px layout');
  // The full atlas must reveal real low-view songs beyond the old 120-tile limit.
  atlasEnabled = true;
  await page.setViewport({ width: 1440, height: 900, hasTouch: false, isMobile: false });
  await page.goto(new URL('knowledge-map', baseUrl), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-atlas-song-count="5000"]');
  const atlasGeometry = await readMap();
  if (atlasGeometry.scrollWidth <= atlasGeometry.clientWidth || atlasGeometry.scrollHeight <= atlasGeometry.clientHeight) {
    throw new Error('The atlas must scroll in both directions before zooming');
  }
  if (await page.$('[data-testid="knowledge-map-remainder"]')) throw new Error('Full atlas still contains an other-songs bucket');
  const source = await readFile(new URL('../src/utils/knowledgeAtlas.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const { KnowledgeAtlasIndex } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
  const model = new KnowledgeAtlasIndex(atlasPairs, new Set([1501, 1502]));
  const last = model.locate(model.length - 1, atlasGeometry.width / atlasGeometry.height);
  for (let step = 0; step < 7; step++) await clickButtonByText(page, '＋');
  await page.waitForFunction(() => document.querySelector('button[aria-label="リセット"]')?.textContent === '12,800%');
  const expanded = await readMap();
  await page.$eval('[data-testid="knowledge-map-viewport"]', (element, point) => {
    element.scrollTo(point.x * element.scrollWidth - element.clientWidth / 2, point.y * element.scrollHeight - element.clientHeight / 2);
  }, { x: last.x + last.width / 2, y: last.y + last.height / 2 });
  const lastId = atlasPairs[atlasPairs.length - 2];
  await page.waitForSelector(`[data-tile-id="song-${lastId}"]`);
  await page.waitForFunction(id => document.querySelector(`[data-tile-id="song-${id}"]`)?.textContent.includes(`Atlas song ${id}`), {}, lastId);
  const low = await page.$(`[data-tile-id="song-${lastId}"]`);
  await low.hover();
  await page.waitForFunction(id => document.querySelector('[data-testid="knowledge-map-tooltip"]')?.textContent.includes(`Atlas song ${id}`), {}, lastId);
  const count = await page.$$eval('[data-testid="knowledge-map-surface"] [data-tile-id]', elements => elements.length);
  if (count >= 5000 || expanded.width !== atlasGeometry.width * 128) throw new Error(`Atlas geometry/rendering: ${count} mounted, width ${expanded.width}, expected ${atlasGeometry.width * 128}`);
  if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'atlas-low-views.png') });
  await low.click();
  await page.waitForFunction(id => new URLSearchParams(location.search).get('v') === String(id), {}, lastId);
  console.log('PASS full atlas: initial two-axis scroll, 5,000 individual songs, low-view last song at 128x, virtualized labels, tooltip and watch link');
  await page.goto(new URL('knowledge-map', baseUrl), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-atlas-song-count="5000"]');
  for (let step = 0; step < 12; step++) await clickButtonByText(page, '＋');
  await page.waitForFunction(() => document.querySelector('button[aria-label="リセット"]')?.textContent === '409,600%');
  const maximumAtlas = await readMap();
  if (maximumAtlas.width !== atlasGeometry.width * 4096
    || maximumAtlas.pageWidth > maximumAtlas.windowWidth + 1
    || !await page.$eval('button[aria-label="拡大"]', element => element.disabled)) throw new Error('Deep atlas zoom exceeded browser or page bounds');
  const boundedPaint = await page.$eval('[data-testid="knowledge-map-viewport"]', viewport => {
    const boxes = [...viewport.querySelector('[data-testid="knowledge-map-surface"]').children].map(element => element.getBoundingClientRect());
    return boxes.every(box => box.width <= viewport.clientWidth + 768 && box.height <= viewport.clientHeight + 768);
  });
  if (!boundedPaint) throw new Error('Deep zoom sent world-sized tile boxes to browser layout');
  await page.click('button[aria-label="リセット"]');
  const atlasReset = await readMap();
  if (atlasReset.left !== 0 || atlasReset.top !== 0 || atlasReset.width !== atlasGeometry.width) throw new Error('Full atlas reset did not return to its origin');
  await clickButtonByText(page, '知っている曲');
  await page.waitForSelector('[data-atlas-song-count="2"]');
  await clickButtonByText(page, 'まだ知らない曲');
  await page.waitForSelector('[data-atlas-song-count="4998"]');
  await clickButtonByText(page, 'ニコニコ');
  await page.waitForSelector('[data-testid="nico-knowledge-treemap"][data-atlas-song-count="4998"]');
  await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
  await page.goto(new URL('knowledge-map', baseUrl), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-atlas-song-count="5000"]');
  const mobileAtlas = await readMap();
  if (mobileAtlas.pageWidth > mobileAtlas.windowWidth + 1) throw new Error('Mobile atlas leaked page overflow');
  const mobileLast = model.locate(model.length - 1, mobileAtlas.width / mobileAtlas.height);
  for (let step = 0; step < 7; step++) await clickButtonByText(page, '＋');
  await page.$eval('[data-testid="knowledge-map-viewport"]', (element, point) => {
    element.scrollTo(point.x * element.scrollWidth - element.clientWidth / 2, point.y * element.scrollHeight - element.clientHeight / 2);
    element.scrollIntoView({ block: 'center' });
  }, { x: mobileLast.x + mobileLast.width / 2, y: mobileLast.y + mobileLast.height / 2 });
  await page.waitForSelector(`[data-tile-id="song-${lastId}"]`);
  const point = await page.$eval(`[data-tile-id="song-${lastId}"]`, element => {
    const rect = element.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.touchscreen.tap(point.x, point.y);
  await page.waitForFunction(id => document.querySelector('[data-testid="knowledge-atlas-touch-card"]')?.textContent.includes(`Atlas song ${id}`), {}, lastId);
  if (new URL(page.url()).pathname.endsWith('/watch')) throw new Error('A mobile map tap navigated before the open action');
  console.log('PASS full atlas known/unknown filters, Nico catalog switch, 390px layout and scrolled low-view touch selection');
  // Switching the service and coming back to the page reuse the lists loaded a moment ago.
  await page.setViewport({ width: 1440, height: 900, hasTouch: false, isMobile: false });
  await page.goto(new URL('knowledge-map', baseUrl), { waitUntil: 'domcontentloaded' });
  const atlasOf = platform => page.waitForSelector(`[data-testid="${platform}-knowledge-treemap"][data-atlas-song-count="5000"]`);
  await atlasOf('youtube');
  atlasRequests = [];
  await clickButtonByText(page, 'ニコニコ');
  await atlasOf('nico');
  await clickButtonByText(page, 'YouTube');
  await atlasOf('youtube');
  await page.click('nav a[href$="/history"]');
  await page.waitForFunction(() => !document.querySelector('[data-testid="knowledge-map-page"]'));
  await page.goBack();
  await atlasOf('youtube');
  if (atlasRequests.join() !== 'nico') throw new Error(`The full atlas was downloaded again: ${atlasRequests}`);
  console.log('PASS full atlas is downloaded once per service while switching and returning');
  atlasFails = true;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="knowledge-map-page"] [role="alert"]');
  if (await page.$('[data-testid="knowledge-map-remainder"]')) throw new Error('An atlas outage silently replaced individual songs with an other-songs bucket');
  atlasFails = false;
  await clickButtonByText(page, '再試行');
  await page.waitForSelector('[data-atlas-song-count="5000"]');
  console.log('PASS full atlas outage and retry preserve honest loading/error behavior');



} finally {
  await browser.close();
}
