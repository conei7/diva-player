import puppeteer from 'puppeteer';
import { pinAppLanguage } from './pin-app-language.mjs';
import { offlineBrowserArgs } from './e2e-offline-browser.mjs';

const baseUrl = process.argv[2] || 'http://127.0.0.1:4173/diva-player/';
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--lang=ja-JP', ...offlineBrowserArgs(baseUrl)] });
const songs = Array.from({ length: 55 }, (_, index) => ({
  id: 902000 + index,
  name: `Queue window fixture ${index}`,
  artistString: 'Queue fixture producer',
  createDate: '2026-01-01T00:00:00Z',
  defaultName: `Queue window fixture ${index}`,
  defaultNameLanguage: 'English',
  favoritedTimes: 0,
  lengthSeconds: 30,
  pvServices: 'Youtube',
  ratingScore: 0,
  songType: 'Original',
  status: 'Finished',
  version: 1,
  pvs: [{
    author: '', disabled: false, id: 9020001 + index, length: 30,
    name: 'queue-window-fixture', pvId: `queue-window-${index}`,
    service: 'Youtube', pvType: 'Original', url: `https://youtu.be/queue-window-${index}`,
  }],
}));
const recommendedSongs = Array.from({ length: 60 }, (_, index) => ({
  ...songs[0],
  id: 903000 + index,
  name: `Auto queue fixture ${index}`,
  defaultName: `Auto queue fixture ${index}`,
  artists: [{
    artist: { id: 904000 + index, artistType: 'Vocaloid', name: `Fixture Vocalist ${index}` },
    categories: 'Vocalist', effectiveRoles: 'Vocalist', id: 904000 + index,
    isCustomName: false, isSupport: false, name: `Fixture Vocalist ${index}`, roles: 'Vocalist',
  }],
  youtubeViews: 100,
  nicoViews: 20,
  pvs: [{
    ...songs[0].pvs[0],
    id: 9030001 + index,
    pvId: `auto-queue-${index}`,
    url: `https://youtu.be/auto-queue-${index}`,
  }],
}));

async function respondJson(request, body) {
  await request.respond({
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*' },
    body: JSON.stringify(body),
  });
}

try {
  const page = await browser.newPage();
  const apiRequests = [];
  const pageErrors = [];
  let refusedRefills = 2;
  let coldSongs = null;
  let coldBatches = 0;
  let releaseColdPage;
  const coldPage = new Promise(resolve => { releaseColdPage = resolve; });
  await pinAppLanguage(page);
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/backend-api/api/')) apiRequests.push(`${request.method()} ${url.pathname}`);
  });
  await page.evaluateOnNewDocument(() => {
    // Autoplay's pause after a refused refill (QUOTA_RETRY_MS), shortened.
    const { setTimeout } = window;
    window.setTimeout = (run, delay, ...rest) => setTimeout.call(window, run, delay === 30_000 ? 300 : delay, ...rest);
  });
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const url = new URL(request.url());
    if (request.url() === 'https://www.youtube.com/iframe_api') {
      await request.respond({
        contentType: 'application/javascript',
        body: `
          window.YT = {
            PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
            Player: function (_id, options) {
              const player = this;
              let state = 5;
              player.getCurrentTime = () => 0;
              player.getDuration = () => 30;
              player.getPlayerState = () => state;
              player.getVolume = () => 50;
              player.setVolume = () => {};
              player.mute = () => {};
              player.unMute = () => {};
              player.seekTo = () => {};
              player.loadVideoById = player.cueVideoById = () => { state = 5; };
              player.playVideo = () => { state = 1; options.events.onStateChange({ data: state, target: player }); };
              player.pauseVideo = () => { state = 2; };
              player.stopVideo = () => { state = 0; };
              player.destroy = () => {};
              setTimeout(() => options.events.onReady({ target: player }), 0);
            },
          };
          window.onYouTubeIframeAPIReady();
        `,
      });
    } else if (url.pathname === '/backend-api/api/ready') {
      await respondJson(request, { status: 'ready' });
    } else if (url.pathname === '/backend-api/api/recommend/multi' && refusedRefills < 2) {
      // Too many requests, also when the page asks again: autoplay has to come back to it itself.
      refusedRefills += 1;
      await request.respond({ status: 429, headers: { 'retry-after': '0' }, body: '' });
    } else if (url.pathname === '/backend-api/api/recommend/multi') {
      await respondJson(request, {
        error: null,
        items: recommendedSongs.map(song => ({
          songId: song.id, name: song.name, artist: song.artistString, score: 1, reason: 'fixture',
        })),
      });
    } else if (url.pathname === '/backend-api/api/recommend/similar') {
      await respondJson(request, { items: [], cards: recommendedSongs });
    } else if (url.pathname === '/backend-api/api/recommend/producer') {
      await respondJson(request, { items: [], cards: [] });
    } else if (url.pathname === '/backend-api/api/songs/batch') {
      const ids = new Set((url.searchParams.get('ids') ?? '').split(',').map(Number));
      if (coldSongs && ids.size > 10 && ++coldBatches === 2) await coldPage;
      await respondJson(request, { items: (coldSongs ?? recommendedSongs).filter(song => ids.has(song.id)) });
    } else if (url.pathname === '/backend-api/api/songs/discovery-eligibility') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').map(Number).filter(Number.isInteger);
      await respondJson(request, { items: ids.map(songId => ({ songId, discoveryEligible: true })) });
    } else if (url.pathname === '/backend-api/api/songs/views') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      await respondJson(request, Object.fromEntries(ids.map(id => [id, { youtubeViews: 100, nicoViews: 20 }])));
    } else if (url.pathname.startsWith('/backend-api/api/')) {
      await respondJson(request, { items: [] });
    } else {
      await request.continue();
    }
  });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

  // Songs queued while nothing played: no player shows, so a button opens the queue, also after a reload.
  await page.evaluate(ids => localStorage.setItem('diva_playerQueue', JSON.stringify({
    songIds: ids, queueIndex: -1, currentSongId: null, currentSong: null,
    queueSources: ids.map(() => 'manual'), currentPlaybackSource: 'manual', queueTitle: 'ミックスリスト',
  })), recommendedSongs.slice(0, 3).map(song => song.id));
  const waitingButton = '[data-testid="queued-songs-button"]';
  for (const viewport of [{ width: 1280, height: 900 }, { width: 360, height: 640 }]) {
    await page.setViewport(viewport);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector(waitingButton, { visible: true, timeout: 30_000 });
    const placement = await page.evaluate(selector => {
      const button = document.querySelector(selector);
      const rect = button.getBoundingClientRect();
      const nav = document.querySelector('.app-bottom-nav')?.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { text: button.textContent, inside: rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= (nav?.top ?? innerHeight),
        reachable: button.contains(hit) };
    }, waitingButton);
    if (!placement.text.includes('3曲') || !placement.inside || !placement.reachable) {
      throw new Error(`The queued songs button is out of reach at ${viewport.width}px: ${JSON.stringify(placement)}`);
    }
    await page.click(waitingButton);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="queue-drawer"]:not([inert]) li').length === 3);
    await page.keyboard.press('Escape');
    await page.waitForFunction(selector => document.querySelector('[data-testid="queue-drawer"]').inert
      && document.activeElement === document.querySelector(selector), {}, waitingButton);
  }
  await page.setViewport({ width: 1280, height: 900 });
  await page.click(waitingButton);
  await page.waitForSelector('[data-testid="queue-drawer"]:not([inert]) [data-testid="queue-play-toggle"]', { visible: true });
  await page.$eval('[data-testid="queue-play-toggle"]', button => button.click());
  await page.waitForFunction(selector => !document.querySelector(selector)
    && JSON.parse(localStorage.getItem('diva_playerQueue')).queueIndex === 0, {}, waitingButton);
  await page.waitForFunction(() => document.querySelector('.global-mini-player [data-testid="mini-player-queue"]')?.getClientRects().length > 0);
  await page.keyboard.press('Escape');
  // The button that opened the queue is gone: the focus moves to the player's own.
  await page.waitForFunction(() => document.activeElement?.matches('[data-testid="mini-player-queue"]'));
  console.log('PASS songs queued while nothing played can be reopened, also after a reload, and started');
  // This tab gives up the playback it just started, so the fixture below can hand it to its own tab ID.
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });

  refusedRefills = 0;
  await page.evaluate(queue => {
    const tabId = 'queue-window-fixture-tab';
    sessionStorage.setItem('diva-playback-tab-v1', tabId);
    localStorage.setItem('diva-playback-owner-v1', JSON.stringify({
      type: 'claim', tabId, songId: queue[30].id, claimedAt: Date.now(),
    }));
    localStorage.setItem('diva_playerQueue', JSON.stringify({
      queue,
      queueIndex: 30,
      currentSong: queue[30],
      currentSongId: queue[30].id,
      queueSources: queue.map(() => 'manual'),
      currentPlaybackSource: 'manual',
      queueTitle: 'ミックスリスト',
    }));
  }, songs);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForSelector('[data-testid="mini-player-queue"]', { visible: true, timeout: 60_000 });
  await page.click('[data-testid="mini-player-queue"]');
  await page.waitForSelector('[data-testid="queue-drawer"]', { visible: true, timeout: 15_000 });
  try {
    await page.waitForFunction(() => {
      const drawer = document.querySelector('[data-testid="queue-drawer"]');
      const rows = drawer?.querySelectorAll('li');
      return !!rows && rows.length === 40;
    }, { timeout: 30_000 });
  } catch (error) {
    const diagnostic = await page.evaluate(() => ({
      queueLength: JSON.parse(localStorage.getItem('diva_playerQueue') || 'null')?.songIds?.length
        ?? JSON.parse(localStorage.getItem('diva_playerQueue') || 'null')?.queue?.length,
      queueIndex: JSON.parse(localStorage.getItem('diva_playerQueue') || 'null')?.queueIndex,
      rowCount: document.querySelectorAll('[data-testid="queue-drawer"] li').length,
      drawerText: document.querySelector('[data-testid="queue-drawer"]')?.textContent?.slice(0, 300),
    }));
    throw new Error(`Background prefill did not reach forty rows: ${JSON.stringify({ diagnostic, apiRequests, pageErrors })} (${error.message})`, { cause: error });
  }

  const visibleNames = await page.$$eval('[data-testid="queue-drawer"] li', rows => rows.map(row => row.textContent ?? ''));
  if (visibleNames.length !== 40) throw new Error(`Background prefill did not reach forty visible songs: ${visibleNames.length}`);
  if (!visibleNames[0].includes('Queue window fixture 20')) {
    throw new Error(`Expected the oldest visible song to be 20: ${visibleNames[0]}`);
  }
  if (visibleNames.some(name => name.includes('Queue window fixture 19'))) {
    throw new Error('A song older than the ten-song playback history remained visible.');
  }
  if (!visibleNames.some(name => name.includes('Queue window fixture 30'))) {
    throw new Error('The current song was missing from the queue display.');
  }
  if (refusedRefills !== 2) throw new Error(`Autoplay was not refused before it filled the queue: ${refusedRefills}`);
  console.log('PASS delayed prefill expands the initial queue window to forty songs, also after a used-up request quota');
  console.log('PASS queue drawer keeps only ten previous songs while retaining the current song');

  await page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-testid="queue-drawer"] li')]
      .find(item => item.textContent?.includes('Queue window fixture 25'));
    const button = row?.querySelector('[role="button"]');
    if (!(button instanceof HTMLElement)) throw new Error('The fixture song row is not actionable.');
    button.click();
  });
  await page.waitForFunction(() => {
    const stored = JSON.parse(localStorage.getItem('diva_playerQueue') || 'null');
    return stored?.queueIndex === 25;
  }, { timeout: 10_000 });
  console.log('PASS selecting a visible historical row uses its original queue index');
  await page.setViewport({ width: 320, height: 360 });
  const drawerLayout = await page.$eval('[data-testid="queue-drawer"]', drawer => {
    const list = drawer.querySelector('.overflow-y-auto');
    list.scrollTop = list.scrollHeight;
    const rect = drawer.getBoundingClientRect();
    // Autoplay songs follow a 「自動再生」 divider in their own list, so take the last row overall.
    const last = [...list.querySelectorAll('li')].at(-1).getBoundingClientRect();
    const bottom = list.getBoundingClientRect().bottom;
    return { left: rect.left, right: rect.right, bottom: rect.bottom, lastBottom: last.bottom,
      listBottom: bottom, locked: document.body.style.overflow === 'hidden' };
  });
  if (drawerLayout.left < -1 || drawerLayout.right > 321 || drawerLayout.bottom > 361
    || drawerLayout.lastBottom > drawerLayout.listBottom + 1 || !drawerLayout.locked) {
    throw new Error(`Mobile queue cannot reach its last row: ${JSON.stringify(drawerLayout)}`);
  }
  await page.evaluate(() => {
    const drawer = document.querySelector('[data-testid="queue-drawer"]');
    const targets = [...drawer.querySelectorAll('button:not(:disabled), [tabindex="0"]')];
    targets.at(-1).focus();
  });
  await page.keyboard.press('Tab');
  if (!await page.$eval('[data-testid="queue-drawer"]', drawer => drawer.contains(document.activeElement))) {
    throw new Error('Tab escaped the queue drawer.');
  }
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('[data-testid="queue-drawer"]').inert
    && document.body.style.overflow !== 'hidden');
  console.log('PASS mobile queue last row, scroll lock, focus containment and Escape');

  coldSongs = Array.from({ length: 990 }, (_, index) => ({ ...songs[0], id: 910000 + index,
    name: `Cold queue ${index}`, defaultName: `Cold queue ${index}` }));
  await page.evaluateOnNewDocument(queue => {
    if (window !== window.top) return;
    localStorage.setItem('diva-playback-owner-v1', JSON.stringify({ type: 'claim',
      tabId: sessionStorage.getItem('diva-playback-tab-v1'), songId: queue[500].id, claimedAt: Date.now() }));
    localStorage.setItem('diva_playerQueue', JSON.stringify({ songIds: queue.map(song => song.id),
      queueIndex: 500, currentSongId: queue[500].id, currentSong: queue[500],
      queueSources: queue.map(() => 'manual'), queueTitle: 'Cold queue' }));
  }, coldSongs);
  await page.setViewport({ width: 1280, height: 900 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="mini-player-queue"]', { visible: true }).catch(async error => {
    throw new Error(`${error.message}: ${JSON.stringify(await page.evaluate(() => ({
      owner: localStorage.getItem('diva-playback-owner-v1'), tab: sessionStorage.getItem('diva-playback-tab-v1'),
      mini: document.querySelector('.mini-player-controls')?.outerHTML.slice(0, 200),
      text: document.body.innerText.slice(-600),
    })))} batches=${coldBatches}; errors=${pageErrors}`);
  });
  await page.click('[data-testid="mini-player-queue"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="queue-drawer"]')?.textContent?.includes('Cold queue 501'));
  if (coldBatches !== 2) throw new Error(`Expected one loaded and one held page, got ${coldBatches}`);
  await page.click('[data-testid="queue-drawer"] button[aria-label="次の曲"]');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('diva_playerQueue')).queueIndex === 501);
  const partial = await page.evaluate(() => ({ stored: JSON.parse(localStorage.getItem('diva_playerQueue')),
    text: document.querySelector('[data-testid="queue-drawer"]').textContent }));
  if (partial.stored.songIds.length !== 990 || !partial.text.includes('502 / 990')) {
    throw new Error(`Cold navigation lost the full queue or position: ${partial.stored.songIds.length}`);
  }
  // A complete-queue action must not export only the cards loaded so far.
  await page.click('[data-testid="queue-drawer"] button[aria-label="キューのその他の操作"]');
  await page.waitForFunction(() => [...document.querySelectorAll('[role="menuitem"]')]
    .some(item => item.textContent?.includes('キューをプレイリストに保存')
      && (item.getAttribute('aria-disabled') === 'true' || item.disabled)));
  await page.keyboard.press('Escape');
  releaseColdPage();
  await page.waitForFunction(() => document.querySelector('[data-testid="queue-drawer"]')?.textContent?.includes('Cold queue 989'));
  const complete = await page.evaluate(() => JSON.parse(localStorage.getItem('diva_playerQueue')));
  if (complete.songIds.length !== 990 || complete.queueIndex !== 501 || coldBatches !== 10) {
    throw new Error(`Cold queue completion changed navigation: ${JSON.stringify({ index: complete.queueIndex, coldBatches })}`);
  }
  if (pageErrors.length) throw new Error(`Browser errors: ${pageErrors.join('; ')}`);
  console.log('PASS cold 990-song navigation before remaining pages, full position and ID preservation');
} finally {
  await browser.close();
}
