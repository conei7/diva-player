import { installSavedLibraryReader } from './saved-library-fixture.mjs';
import puppeteer from 'puppeteer';
import { pinAppLanguage } from './pin-app-language.mjs';
import { offlineBrowserArgs } from './e2e-offline-browser.mjs';

const base = new URL(process.argv.slice(2).find(value => /^https?:/.test(value)) || 'http://127.0.0.1:4173/diva-player/');
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const pageErrors = [];
const songs = [1, 2].map(number => ({
  id: 990100 + number, name: `Journey song ${number}`, defaultName: `Journey song ${number}`,
  defaultNameLanguage: 'English', artistString: 'Journey producer', createDate: '2026-01-01T00:00:00Z',
  publishDate: '2025-01-01T00:00:00Z', favoritedTimes: 100, lengthSeconds: 180,
  pvServices: 'Youtube', songType: 'Original', status: 'Finished', version: 1,
  youtubeViews: 100000, nicoViews: 50000,
  pvs: [{ id: number, pvId: `journey-${number}`, service: 'Youtube', pvType: 'Original', disabled: false }],
}));

async function fixtures(page) {
  page.on('pageerror', error => pageErrors.push(error.message));
  const remote = {
    blockImages: false, songs: [songs[0]], fail: false, failSaveChunk: false, saveChunkFailures: 0,
    // Code chunks a tab older than the deploy can no longer download (404, as after a deploy).
    failChunks: null, chunkFailures: 0,
  };
  await pinAppLanguage(page);
  await installSavedLibraryReader(page);
  if (process.argv.some(value => value.startsWith('--soak='))) {
    await page.evaluateOnNewDocument(() => {
      const active = new Set();
      const start = window.setInterval;
      const stop = window.clearInterval;
      window.__soakIntervals = active;
      window.setInterval = (...args) => { const id = start(...args); active.add(id); return id; };
      window.clearInterval = id => { active.delete(id); stop(id); };
    });
  }
  await page.evaluateOnNewDocument(() => {
    localStorage.setItem('diva-global-filters', JSON.stringify({ version: 2, state: { enabled: false } }));
  });
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    if (remote.blockImages && request.resourceType() === 'image' && url.origin !== base.origin) {
      void request.abort(); return;
    }
    if (remote.failSaveChunk && /\/SaveToPlaylistModal-[\w-]+\.js$/.test(url.pathname)) {
      remote.saveChunkFailures++;
      void request.respond({ status: 404, contentType: 'text/html', body: 'Not found' });
      return;
    }
    if (remote.failChunks?.test(url.pathname)) {
      remote.chunkFailures++;
      void request.respond({ status: 404, contentType: 'text/html', body: 'Not found' });
      return;
    }
    if (url.href === 'https://www.youtube.com/iframe_api') {
      void request.respond({ contentType: 'application/javascript', body: `
        window.YT = { PlayerState: { UNSTARTED:-1, ENDED:0, PLAYING:1, PAUSED:2, CUED:5 },
          Player: function (_, options) {
            const player = this; let state=-1, id='', position=0;
            window.__journeyPlayer=player;
            player.getVideoData=()=>({video_id:id}); player.getPlayerState=()=>state;
            player.getCurrentTime=()=>position; player.getDuration=()=>180;
            player.getVolume=()=>50; player.setVolume=player.mute=player.unMute=()=>{};
            window.__journeyDestroys=window.__journeyDestroys||0; player.destroy=()=>{window.__journeyDestroys++;};
            player.seekTo=value=>{position=value;};
            player.loadVideoById=player.cueVideoById=value=>{id=value;position=0;state=5;};
            player.playVideo=()=>{if(state===1)return;state=1;options.events.onStateChange({data:state,target:player});};
            player.pauseVideo=()=>{state=2;options.events.onStateChange({data:state,target:player});};
            player.stopVideo=()=>{state=0;};
            setTimeout(()=>options.events.onReady({target:player}),0);
          }
        }; window.onYouTubeIframeAPIReady();` });
      return;
    }
    if (!url.pathname.startsWith('/backend-api/') && url.hostname !== 'vocadb.net') {
      void request.continue(); return;
    }
    let body = { items: [], totalCount: 0 };
    if (url.pathname.includes('/api/nico/playlists/')) {
      if (remote.fail) { void request.respond({ status: 503, body: 'fixture temporary failure' }); return; }
      body = { sourceKind: 'mylist', sourceId: '12345', title: 'Journey external',
        songs: remote.songs, videoCount: remote.songs.length, matchedCount: remote.songs.length,
        unmatchedVideoIds: [], sourceFetchedAt: new Date().toISOString(), stale: false, truncated: false };
    } else if (/\/api\/(health|ready)$/.test(url.pathname)) body = { status: 'ok', postgres: true, qdrant: true };
    else if (/\/api\/songs\/\d+$/.test(url.pathname)) body = songs.find(song => url.pathname.endsWith(`/${song.id}`)) ?? songs[0];
    else if (url.pathname.endsWith('/api/songs/views')) body = Object.fromEntries(songs.map(song => [song.id, { youtubeViews: song.youtubeViews, nicoViews: song.nicoViews }]));
    else if (url.pathname.includes('/api/songs/search') || url.pathname.endsWith('/api/songs')) body = { items: songs, totalCount: songs.length };
    else if (url.pathname.includes('/api/recommend')) body = { items: songs.map(song => ({ songId: song.id, score: 1 })), cards: songs };
    void request.respond({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  });
  return remote;
}

async function clickText(page, scope, text) {
  const predicate = (selector, value, click) => {
    const button = [...document.querySelectorAll(`${selector} button`)].find(element => element.textContent.trim() === value || element.getAttribute('aria-label') === value);
    if (click) button?.click();
    return Boolean(button);
  };
  try {
    await page.waitForFunction(predicate, { timeout: 10000 }, scope, text, false);
  } catch {
    const buttons = await page.$$eval(`${scope} button`, elements => elements.map(button => ({ text: button.textContent.trim(), label: button.getAttribute('aria-label') })));
    throw new Error(`Missing journey action ${scope} / ${text}: ${JSON.stringify(buttons)}`);
  }
  await page.evaluate(predicate, scope, text, true);
}

async function saveNewPlaylist(page, name) {
  await page.click('[data-testid="watch-action-bar"] button[aria-label="プレイリストに保存"]');
  await clickText(page, '[data-testid="save-to-playlist-dialog"]', '新しいプレイリストを作成');
  await page.type('[data-testid="save-to-playlist-dialog"] input', name);
  await clickText(page, '[data-testid="save-to-playlist-dialog"]', '作成');
  await page.waitForFunction(() => !document.querySelector('[data-testid="save-to-playlist-dialog"]'));
}

// Opt-in repeated SPA journey: no reload between cycles and no actual user data.
// GC separates retained growth from temporary allocations; samples always end on the same page.
async function repeatedJourney(page, remote, cycles) {
  remote.blockImages = true;
  const client = await page.createCDPSession();
  await client.send('Performance.enable');
  const requests = [];
  const pending = new Set();
  const onRequest = request => {
    if (new URL(request.url()).pathname.startsWith('/backend-api/')) {
      requests.push(request.url()); pending.add(request);
    }
  };
  const onComplete = request => pending.delete(request);
  page.on('request', onRequest);
  page.on('requestfinished', onComplete);
  page.on('requestfailed', onComplete);
  await page.evaluate(() => {
    window.__soakLongTasks = { count: 0, total: 0, max: 0 };
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        const stats = window.__soakLongTasks;
        stats.count++; stats.total += entry.duration; stats.max = Math.max(stats.max, entry.duration);
      }
    }).observe({ type: 'longtask', buffered: false });
  });
  const navigateLibrary = async () => {
    await page.evaluate(path => {
      const link = [...document.querySelectorAll('a')].find(item => item.getAttribute('href') === path);
      if (!link) throw new Error('Missing library navigation');
      link.click();
    }, new URL('playlists', base).pathname);
    await (await page.waitForSelector('[data-testid="playlist-library"]', { visible: true })).dispose();
  };
  const clickVisible = async selector => {
    const buttons = await page.$$(selector);
    try {
      for (const button of buttons) {
        if (await button.isVisible()) { await button.click(); return; }
      }
      throw new Error(`Missing visible action: ${selector}`);
    } finally { await Promise.all(buttons.map(button => button.dispose())); }
  };
  const clickStable = async selector => {
    for (let attempt = 0; ; attempt++) {
      const element = await page.waitForSelector(selector, { visible: true });
      try { await element.click(); return; }
      catch (error) {
        if (attempt >= 2 || !/detached|not clickable/.test(String(error))) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      } finally { await element.dispose(); }
    }
  };
  await saveNewPlaylist(page, 'Journey soak');
  const samples = [];
  try {
    for (const width of [1440, 390]) {
      await page.setViewport({ width, height: 900 });
      const group = [];
      for (let cycle = 1; cycle <= cycles; cycle++) {
        const started = Date.now();
        const countBefore = requests.length;
        await clickStable('input[name="search_query"]');
        await page.keyboard.down('Control'); await page.keyboard.press('A'); await page.keyboard.up('Control');
        await page.type('input[name="search_query"]', `Journey ${width} ${cycle}`);
        await page.keyboard.press('Enter');
        await (await page.waitForSelector('main .song-card a[href*="watch?v=990102"]')).dispose();
        await clickStable('main .song-card a[href*="watch?v=990102"]');
        await (await page.waitForSelector('[data-testid="watch-action-bar"]')).dispose();
        await clickStable('[data-testid="watch-action-bar"] button[aria-label="プレイリストに保存"]');
        await (await page.waitForSelector('[data-testid="save-to-playlist-dialog"] [role="checkbox"]')).dispose();
        const toggle = async () => {
          await page.evaluate(() => {
            const row = [...document.querySelectorAll('[data-testid="save-to-playlist-dialog"] [role="checkbox"]')]
              .find(item => item.textContent.includes('Journey soak'));
            if (!row || row.getAttribute('aria-disabled') === 'true') throw new Error('Save row unavailable');
            row.click();
          });
        };
        const alreadySaved = await page.evaluate(() => [...document.querySelectorAll('[data-testid="save-to-playlist-dialog"] [role="checkbox"]')]
          .some(item => item.textContent.includes('Journey soak') && item.getAttribute('aria-checked') === 'true'));
        if (alreadySaved) {
          await toggle();
          await page.waitForFunction(async () => !(await window.__readSavedPlaylists()).find(item => item.name === 'Journey soak').songs.some(song => song.id === 990102));
        }
        await toggle();
        await page.waitForFunction(async () => (await window.__readSavedPlaylists()).find(item => item.name === 'Journey soak').songs.length === 2);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('[data-testid="save-to-playlist-dialog"]'));
        await navigateLibrary();
        await page.evaluate(() => {
          const card = [...document.querySelectorAll('[data-testid="playlist-card"]')].find(item => item.textContent.includes('Journey soak'));
          if (!card?.querySelector('a')) throw new Error('Saved library card missing');
          card.querySelector('a').click();
        });
        await page.waitForFunction(() => document.querySelector('main h1')?.textContent === 'Journey soak');
        await clickText(page, 'main', 'すべて再生');
        await page.waitForFunction(() => window.__journeyPlayer?.getVideoData().video_id === 'journey-1');
        await clickVisible('button[aria-label="次の曲"]');
        await page.waitForFunction(() => window.__journeyPlayer?.getVideoData().video_id === 'journey-2');
        await clickVisible('[data-testid="global-mini-player-toggle"]');
        await page.waitForFunction(() => window.__journeyPlayer?.getPlayerState() === 2);
        await clickVisible('[data-testid="global-mini-player-toggle"]');
        await page.waitForFunction(() => window.__journeyPlayer?.getPlayerState() === 1);
        // Open the playing song through the mini player, then use browser Back.
        await clickVisible('[data-testid="mini-player-swipe-origin"]');
        await (await page.waitForSelector('[data-testid="watch-action-bar"]')).dispose();
        await page.goBack({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelector('main h1')?.textContent === 'Journey soak');
        await new Promise(resolve => setTimeout(resolve, 350));
        // A periodic health request can start during the sample; await completion, not an arbitrary instant.
        for (let wait = 0; pending.size > 0 && wait < 40; wait++) await new Promise(resolve => setTimeout(resolve, 50));
        await client.send('HeapProfiler.collectGarbage');
        const metrics = Object.fromEntries((await client.send('Performance.getMetrics')).metrics.map(item => [item.name, item.value]));
        const sample = { width, cycle, ms: Date.now() - started, requests: requests.length - countBefore,
          pending: pending.size, heap: metrics.JSHeapUsedSize, nodes: metrics.Nodes,
          listeners: metrics.JSEventListeners, documents: metrics.Documents,
          intervals: await page.evaluate(() => window.__soakIntervals.size) };
        group.push(sample); samples.push(sample);
        assert(sample.requests <= 45, `Request storm: ${JSON.stringify(sample)}`);
        assert(sample.pending === 0, `API requests remained unfinished: ${JSON.stringify(sample)}`);
        if (cycle % 5 === 0 || cycle === cycles) console.log(`SOAK ${JSON.stringify(sample)}`);
      }
      const warm = group[Math.min(4, group.length - 1)];
      const final = group.at(-1);
      assert(final.heap - warm.heap < 12 * 1024 * 1024, `Retained heap grew over 12 MiB: ${JSON.stringify({ warm, final })}`);
      assert(final.intervals - warm.intervals <= 2, `Interval timers accumulated: ${JSON.stringify({ warm, final })}`);
      assert(final.listeners - warm.listeners < 40, `Event listeners accumulated: ${JSON.stringify({ warm, final })}`);
      assert(final.nodes - warm.nodes < 1000 && final.documents - warm.documents <= 2,
        `DOM/documents accumulated: ${JSON.stringify({ warm, final })}`);
      console.log(`PASS repeated journey ${width}px / ${cycles} cycles: ${JSON.stringify({ warm, final })}`);
    }
    const endpoints = {};
    for (const url of requests) {
      const path = new URL(url).pathname;
      endpoints[path] = (endpoints[path] ?? 0) + 1;
    }
    console.log(`SOAK_REPORT ${JSON.stringify({ samples, endpoints, longTasks: await page.evaluate(() => window.__soakLongTasks) })}`);
  } catch (error) {
    if (process.env.SOAK_HEAP_PATH) {
      let snapshot = '';
      client.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => { snapshot += chunk; });
      await client.send('HeapProfiler.takeHeapSnapshot');
      const { writeFile } = await import('node:fs/promises');
      await writeFile(process.env.SOAK_HEAP_PATH, snapshot);
    }
    throw error;
  } finally {
    page.off('request', onRequest); page.off('requestfinished', onComplete); page.off('requestfailed', onComplete);
    await client.detach();
    await page.setViewport({ width: 1440, height: 900 });
    remote.blockImages = false;
  }
}

const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', ...offlineBrowserArgs(base)] });
try {
  const first = await browser.newPage();
  await first.setViewport({ width: 1440, height: 900 });
  const remote = await fixtures(first);
  await first.goto(base.href, { waitUntil: 'domcontentloaded' });
  await first.waitForSelector('input[name="search_query"]');
  await first.type('input[name="search_query"]', 'Journey');
  await first.keyboard.press('Enter');
  await first.waitForSelector('main a[href*="watch?v=990101"]');
  await first.click('main a[href*="watch?v=990101"]');
  await first.waitForSelector('[data-testid="watch-action-bar"]');
  await first.waitForFunction(() => window.__journeyPlayer?.getPlayerState() === 1);
  console.log('PASS search result starts playback');
  const soakArg = process.argv.find(value => value.startsWith('--soak='));
  if (soakArg) {
    const cycles = Number(soakArg.split('=')[1]);
    assert(Number.isInteger(cycles) && cycles >= 10 && cycles <= 200, '--soak must be between 10 and 200 cycles per viewport');
    await repeatedJourney(first, remote, cycles);
    await first.goto(new URL('watch?v=990101&autoplay=0', base).href, { waitUntil: 'domcontentloaded' });
    await first.waitForSelector('[data-testid="watch-action-bar"]');
  }


  // Both tabs are open before either changes saved user data.
  const second = await browser.newPage();
  await second.setViewport({ width: 1440, height: 900 });
  await fixtures(second);
  await second.goto(new URL('watch?v=990102&autoplay=0', base).href, { waitUntil: 'domcontentloaded' });
  await second.waitForSelector('[data-testid="watch-action-bar"]');
  await first.bringToFront();
  await first.click('[data-testid="watch-action-bar"] button[aria-label="星4つ"]');
  await saveNewPlaylist(first, 'Journey saved A');
  await second.bringToFront();
  await second.click('[data-testid="watch-action-bar"] button[aria-label="星5つ"]');
  await saveNewPlaylist(second, 'Journey saved B');
  const saved = await second.evaluate(async () => ({
    ratings: JSON.parse(localStorage.getItem('diva-ratings')).state.ratings,
    playlists: (await window.__readSavedPlaylists()),
  }));
  assert(saved.ratings['990101'] === 4 && saved.ratings['990102'] === 5
    && ['Journey saved A', 'Journey saved B'].every(name => saved.playlists.some(item => item.name === name)),
  `Edits in an already-open tab lost earlier saved data: ${JSON.stringify(saved)}`);
  console.log('PASS independent saves in two open tabs retain both ratings and playlists');

  await first.bringToFront();
  await first.reload({ waitUntil: 'domcontentloaded' });
  await first.waitForSelector('[data-testid="watch-action-bar"] button[aria-label="星4つ"][aria-pressed="true"]');
  await first.goto(new URL('playlists', base).href, { waitUntil: 'domcontentloaded' });
  await first.waitForFunction(() => ['Journey saved A', 'Journey saved B'].every(name => document.querySelector('main')?.textContent.includes(name)));
  await first.goto(new URL('history', base).href, { waitUntil: 'domcontentloaded' });
  await first.waitForSelector('main a[href*="watch?v=990101"]');
  console.log('PASS reload and library/history navigation preserve saved data');

  await first.goto(new URL('playlists', base).href, { waitUntil: 'domcontentloaded' });
  await clickText(first, 'main', '新規作成');
  await clickText(first, 'body', 'URLからインポート');
  await first.type('#playlist-import-url', 'https://www.nicovideo.jp/mylist/12345');
  await clickText(first, '[role="dialog"]', '読み込む');
  await first.waitForSelector('[role="dialog"] input[role="switch"]');
  await first.click('[role="dialog"] input[role="switch"]');
  await first.waitForFunction(() => !document.querySelector('[data-testid="playlist-import-save"]')?.disabled);
  await first.click('[data-testid="playlist-import-save"]');
  await first.waitForSelector('main button[aria-label="今すぐ同期"]');
  remote.songs = [...songs];
  await first.click('main button[aria-label="今すぐ同期"]');
  await first.waitForFunction(async () => (await window.__readSavedPlaylists()).find(item => item.name === 'Journey external')?.songs.length === 2);
  remote.fail = true;
  await first.click('main button[aria-label="今すぐ同期"]');
  await first.waitForFunction(async () => (await window.__readSavedPlaylists()).find(item => item.name === 'Journey external')?.nicoSync.lastStatus === 'error');
  const retained = await first.evaluate(async () => (await window.__readSavedPlaylists()).find(item => item.name === 'Journey external').songs.map(song => song.id));
  assert(retained.join() === '990101,990102', 'A temporary sync failure erased the saved songs');
  console.log('PASS external playlist updates and a failed refresh preserve local saved songs');

  // Return through the SPA navigation before going offline; a document navigation
  // would itself require a network connection (the app is not an offline PWA).
  await first.evaluate(path => {
    const link = [...document.querySelectorAll('a')].find(item => item.getAttribute('href') === path);
    if (!link) throw new Error('Playlist navigation link missing');
    link.click();
  }, new URL('playlists', base).pathname);
  await first.waitForSelector('main [data-testid="playlist-library"]', { visible: true });
  await first.setOfflineMode(true);
  await clickText(first, 'main', '新規作成');
  await clickText(first, 'body', '新しいプレイリスト');
  await first.type('[role="dialog"] input[placeholder="タイトルを入力"]', 'Journey offline');
  await first.click('[role="dialog"] button[aria-label="プレイリストを作成"]');
  await first.waitForFunction(async () => (await window.__readSavedPlaylists()).some(item => item.name === 'Journey offline'));
  await first.setOfflineMode(false);
  await first.reload({ waitUntil: 'domcontentloaded' });
  await first.waitForSelector('button[aria-label="設定"]');
  await first.evaluate(() => {
    const original = URL.createObjectURL;
    URL.createObjectURL = blob => { window.__journeyBackup = blob; return original.call(URL, blob); };
  });
  await first.click('button[aria-label="設定"]');
  await first.waitForSelector('#settings-tab-data');
  await first.click('#settings-tab-data');
  await clickText(first, '[role="dialog"][aria-label="設定"]', 'バックアップを保存');
  await first.waitForFunction(() => window.__journeyBackup instanceof Blob);
  const backup = JSON.parse(await first.evaluate(() => window.__journeyBackup.text()));
  assert(backup.sections.ratings['990101'] === 4 && backup.sections.ratings['990102'] === 5
    && ['Journey saved A', 'Journey saved B', 'Journey external', 'Journey offline'].every(name => backup.sections.playlists.playlists.some(item => item.name === name))
    && backup.sections.history.events.some(event => event.s === 990101),
  `The exported backup did not contain all data retained by the complete journey: ${JSON.stringify({ ratings: backup.sections.ratings, playlists: backup.sections.playlists.playlists.map(item => item.name), history: backup.sections.history.events })}`);
  console.log('PASS offline save, reload and complete backup retain ratings, playlists, sync contents and listening history');
  assert(pageErrors.length === 0, `Uncaught errors during the user journey: ${pageErrors.join('; ')}`);
  // An already-open tab can request an old save-dialog chunk after a deployment.
  // A rejected React.lazy import stays rejected: opening the dialog again cannot fix it.
  const recovery = await browser.newPage();
  await recovery.setViewport({ width: 1440, height: 900 });
  await recovery.setCacheEnabled(false);
  const unavailable = await fixtures(recovery);
  unavailable.failSaveChunk = true;
  await recovery.goto(new URL('watch?v=990101&autoplay=0', base).href, { waitUntil: 'domcontentloaded' });
  await recovery.waitForSelector('[data-testid="watch-action-bar"]');
  const beforeFailure = await recovery.evaluate(async () => JSON.stringify(await window.__readSavedPlaylists()));
  await recovery.click('[data-testid="watch-action-bar"] button[aria-label="プレイリストに保存"]');
  await recovery.waitForFunction(() => document.querySelector('[data-testid="toast-host"]')?.textContent.includes('表示できませんでした'));
  assert(unavailable.saveChunkFailures > 0, 'The stale save-dialog chunk failure was not exercised');
  assert(!await recovery.$('[data-testid="save-to-playlist-dialog"]'), 'A failed save dialog remained visible');
  assert(await recovery.evaluate(async () => JSON.stringify(await window.__readSavedPlaylists())) === beforeFailure, 'Opening a failed save dialog changed saved playlists');
  unavailable.failSaveChunk = false;
  await Promise.all([
    recovery.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    clickText(recovery, '[data-testid="toast-host"]', '再読み込み'),
  ]);
  await recovery.waitForSelector('[data-testid="watch-action-bar"]');
  await saveNewPlaylist(recovery, 'Journey recovered save');
  const recovered = await recovery.evaluate(async () => (await window.__readSavedPlaylists()));
  assert(['Journey saved A', 'Journey saved B', 'Journey external', 'Journey offline', 'Journey recovered save']
    .every(name => recovered.some(item => item.name === name)), 'Recovering the save dialog lost existing playlists');
  console.log('PASS unavailable save-dialog code offers reload and saves successfully afterward without losing existing playlists');

  // The same tab older than the deploy, for the two lazy parts outside every page boundary: the
  // keyboard shortcut list ('?' or ⋮) and the video player itself. Each in its own context, so no
  // other tab owns the playback and the second one starts with no song.
  const overlayErrorCounter = page => {
    const counter = { count: 0 };
    page.on('console', message => { if (message.text().includes('DIVA Player overlay error')) counter.count++; });
    return counter;
  };
  const waitForOverlayErrors = async (counter, count, label) => {
    for (let wait = 0; counter.count < count && wait < 100; wait++) await new Promise(resolve => setTimeout(resolve, 50));
    assert(counter.count === count, `${label}: expected ${count} failed overlays, saw ${counter.count}`);
  };
  const reloadOffered = page => page.waitForFunction(() => {
    const host = document.querySelector('[data-testid="toast-host"]');
    return host?.textContent.includes('表示できませんでした') && host.textContent.includes('再読み込み');
  }, { timeout: 10000 });
  const openShortcutsFromMenu = async page => {
    await page.click('header button.topnav-action-btn[aria-label="その他の操作"]');
    await page.waitForFunction(() => [...document.querySelectorAll('[role="menuitem"]')].some(item => item.textContent.includes('キーボード ショートカット')));
    await page.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes('キーボード ショートカット')).click());
  };
  const playFromSearch = async (page, id) => {
    if (!await page.$('main a[href*="watch?v="]')) {
      await page.goto(base.href, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('input[name="search_query"]');
      await page.type('input[name="search_query"]', 'Journey');
      await page.keyboard.press('Enter');
    }
    await page.waitForSelector(`main a[href*="watch?v=${id}"]`);
    await page.click(`main a[href*="watch?v=${id}"]`);
    await page.waitForSelector('[data-testid="watch-action-bar"]');
  };
  const pressQuestionMark = async page => {
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press('?');
  };

  const shortcutsContext = await browser.createBrowserContext();
  try {
    const page = await shortcutsContext.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setCacheEnabled(false);
    const stale = await fixtures(page);
    const failures = overlayErrorCounter(page);
    stale.failChunks = /\/KeyboardShortcutsDialog-[\w-]+\.js$/;
    await playFromSearch(page, 990101);
    await page.waitForFunction(() => window.__journeyPlayer?.getPlayerState() === 1);
    const assertStillPlaying = async label => {
      const state = await page.evaluate(() => ({
        main: Boolean(document.getElementById('main-content')),
        player: Boolean(document.querySelector('[data-testid="global-player"]')),
        crashed: document.body.innerText.includes('問題が発生しました'),
        playerState: window.__journeyPlayer?.getPlayerState(),
        destroys: window.__journeyDestroys,
      }));
      assert(state.main && state.player && !state.crashed && state.playerState === 1 && state.destroys === 0,
        `${label}: the app or the playback went down ${JSON.stringify(state)}`);
    };
    await pressQuestionMark(page);
    await reloadOffered(page);
    await waitForOverlayErrors(failures, 1, 'First ? with stale shortcut code');
    assert(stale.chunkFailures > 0, 'The stale shortcut-list chunk failure was not exercised');
    assert(!await page.$('[role="dialog"]'), 'A failed shortcut list left a dialog behind');
    await assertStillPlaying('First ? with stale shortcut code');
    // React.lazy keeps the failure: every new try says so again instead of crashing.
    await pressQuestionMark(page);
    await waitForOverlayErrors(failures, 2, 'Second ? with stale shortcut code');
    await openShortcutsFromMenu(page);
    await waitForOverlayErrors(failures, 3, '⋮ キーボード ショートカット with stale shortcut code');
    await reloadOffered(page);
    await assertStillPlaying('Repeated tries with stale shortcut code');
    stale.failChunks = null;
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      clickText(page, '[data-testid="toast-host"]', '再読み込み'),
    ]);
    await page.waitForSelector('[data-testid="watch-action-bar"]');
    // The dialog listens for Escape from the moment it takes the focus, shortly after it is drawn.
    const shortcutDialog = () => page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"]')]
      .some(dialog => dialog.textContent.includes('キーボード ショートカット') && dialog.contains(document.activeElement)), { timeout: 10000 });
    await pressQuestionMark(page);
    await shortcutDialog();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
    await openShortcutsFromMenu(page);
    await shortcutDialog();
    console.log('PASS stale shortcut-list code offers reload from ? and ⋮ without stopping playback, and the list opens after reloading');
  } finally {
    await shortcutsContext.close();
  }

  const embedContext = await browser.createBrowserContext();
  try {
    const page = await embedContext.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setCacheEnabled(false);
    // This tab owns the playback (like the tab that played last), so the paused mini player stays on
    // screen with its 再生 button.
    await page.evaluateOnNewDocument(() => {
      if (window !== window.top || sessionStorage.getItem('journey-embed-owner')) return;
      sessionStorage.setItem('journey-embed-owner', '1');
      sessionStorage.setItem('diva-playback-tab-v1', 'journey-embed-tab');
      localStorage.setItem('diva-playback-owner-v1', JSON.stringify({ type: 'claim', tabId: 'journey-embed-tab', songId: null, claimedAt: Date.now() }));
    });
    const stale = await fixtures(page);
    const failures = overlayErrorCounter(page);
    stale.failChunks = /\/PlayerEmbed-[\w-]+\.js$/;
    await playFromSearch(page, 990101);
    await reloadOffered(page);
    await waitForOverlayErrors(failures, 1, 'First song with stale player code');
    assert(stale.chunkFailures > 0, 'The stale video-player chunk failure was not exercised');
    // Nothing can play: the player must not claim it does (its controls, kept off the song page, say 再生).
    const PAUSED_TOGGLE = '[data-testid="global-mini-player-toggle"][aria-label="再生"]';
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(PAUSED_TOGGLE, { visible: true, timeout: 10000 });
    assert(!await page.evaluate(() => document.body.innerText.includes('問題が発生しました')), 'A stale video player took the app down');
    // 再生 on the same song, or the song again from the list, is a new try too: it pauses again and says
    // so again (a new toast), once per try.
    const markToasts = () => page.evaluate(() => {
      for (const child of document.querySelector('[data-testid="toast-host"]').children) child.setAttribute('data-e2e-seen', '');
    });
    const newReloadOffer = () => page.waitForFunction(() => [...document.querySelector('[data-testid="toast-host"]').children]
      .some(child => !child.hasAttribute('data-e2e-seen') && child.textContent.includes('表示できませんでした') && child.textContent.includes('再読み込み')),
    { timeout: 10000 });
    const assertPausedOnce = async (count, label) => {
      // No retry loop: it stays paused, with that one more failure.
      await new Promise(resolve => setTimeout(resolve, 1000));
      const state = await page.evaluate(() => ({
        toggle: document.querySelector('[data-testid="global-mini-player-toggle"]')?.getAttribute('aria-label'),
        iframe: Boolean(document.querySelector('[data-testid="global-player"] iframe')),
      }));
      assert(failures.count === count && state.toggle === '再生' && !state.iframe,
        `${label}: not paused once ${JSON.stringify({ failures: failures.count, ...state })}`);
    };
    await markToasts();
    await page.click(PAUSED_TOGGLE);
    await waitForOverlayErrors(failures, 2, '再生 again with stale player code');
    await newReloadOffer();
    await assertPausedOnce(2, '再生 again with stale player code');
    await markToasts();
    await playFromSearch(page, 990101);
    await waitForOverlayErrors(failures, 3, 'The same song again with stale player code');
    await newReloadOffer();
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(PAUSED_TOGGLE, { visible: true, timeout: 10000 });
    await assertPausedOnce(3, 'The same song again with stale player code');
    // A new song is a new try (resetKey): it says so again.
    await playFromSearch(page, 990102);
    await waitForOverlayErrors(failures, 4, 'Second song with stale player code');
    await reloadOffered(page);
    stale.failChunks = null;
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      clickText(page, '[data-testid="toast-host"]', '再読み込み'),
    ]);
    await page.waitForSelector('[data-testid="watch-action-bar"]');
    await page.waitForFunction(() => window.__journeyPlayer?.getVideoData().video_id === 'journey-2', { timeout: 30000 });
    console.log('PASS stale video-player code pauses with a reload offer for every new try (再生, the same song, a new song), and plays after reloading');
  } finally {
    await embedContext.close();
  }

} finally { await browser.close(); }
