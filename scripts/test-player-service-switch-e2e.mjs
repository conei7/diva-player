import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';
import { pinAppLanguage } from './pin-app-language.mjs';
import { offlineBrowserArgs } from './e2e-offline-browser.mjs';

// The fake Nico embed page below defines these on its window; the frame
// callbacks read them there.
/* global playing:writable, volume:writable, muted, commands, emit */

const baseUrl = process.argv[2] || 'http://127.0.0.1:5173/diva-player/';
const songs = ['Youtube', 'NicoNicoDouga', 'Youtube', 'NicoNicoDouga'].map((service, index) => ({
  id: 990100 + index, name: `Service switch ${index}`, artistString: 'Fixture',
  createDate: '2026-01-01T00:00:00Z', defaultName: `Service switch ${index}`,
  defaultNameLanguage: 'English', favoritedTimes: 0, lengthSeconds: index === 1 ? 85 : 300,
  pvServices: service, ratingScore: 0, songType: 'Original', status: 'Finished', version: 1,
  pvs: [{ author: '', disabled: false, id: 9901000 + index, length: index === 1 ? 85 : 300,
    name: 'fixture', pvId: `fixture-${index}`, service, pvType: 'Original',
    url: service === 'Youtube' ? `https://youtu.be/fixture-${index}` : `https://www.nicovideo.jp/watch/fixture-${index}` }],
}));
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--lang=ja-JP', ...offlineBrowserArgs(baseUrl)] });
try {
  const page = await browser.newPage();
  await pinAppLanguage(page);
  await page.setViewport({ width: 1440, height: 1000 });
  // Mini player controls are found by their aria-label (the same text as their tooltip).
  const clickControl = async label => {
    const selector = `[data-testid="global-player"] button[aria-label="${label}"]`;
    // The controls are a separate chunk that loads once a song is set (performance budget).
    await page.waitForSelector(selector);
    for (const button of await page.$$(selector)) {
      const box = await button.boundingBox();
      if (box && box.width > 0 && box.height > 0) {
        await page.$eval(selector, target => target.click());
        return;
      }
    }
    await page.click('body');
    await page.$eval(selector, button => button.click());
  };
  page.on('pageerror', error => { throw error; });
  await page.evaluateOnNewDocument(queue => {
    if (window !== window.top) return;
    const tabId = 'service-switch-fixture';
    sessionStorage.setItem('diva-playback-tab-v1', tabId);
    localStorage.setItem('diva-playback-owner-v1', JSON.stringify({
      type: 'claim', tabId, songId: queue[0].id, claimedAt: Date.now(),
    }));
    localStorage.setItem('diva_volume', '37');
    localStorage.setItem('diva_playerQueue', JSON.stringify({
      queue, queueIndex: 0, currentSong: queue[0], currentSongId: queue[0].id,
      queueSources: ['manual', 'manual', 'manual'], currentPlaybackSource: 'manual',
    }));
  }, songs);
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const url = request.url();
    if (url === 'https://www.youtube.com/iframe_api') {
      await request.respond({ contentType: 'application/javascript', body: `
        window.YT = {
          PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, CUED: 5 },
          Player: function (_, options) {
            const p = this;
            let state = -1, videoId = '', volume = 37, before = 37, volumeSetAt = 0;
            window.__yt = p; window.__ytPlays = 0;
            const emit = () => options.events.onStateChange({ data: state, target: p });
            p.getVideoData = () => ({ video_id: videoId });
            p.getPlayerState = () => state;
            p.getCurrentTime = () => 7;
            p.getDuration = () => 300;
            // Like the real player, it still answers the old volume for a moment after a change.
            p.getVolume = () => (Date.now() - volumeSetAt < 400 ? before : volume);
            p.setVolume = v => { before = volume; volume = v; volumeSetAt = Date.now(); };
            p.mute = p.unMute = p.destroy = () => {};
            p.cueVideoById = p.loadVideoById = id => { videoId = id; state = 5; };
            p.playVideo = () => { state = 1; window.__ytPlays++; emit(); };
            p.pauseVideo = () => { state = 2; emit(); };
            // A stopped iframe can report CUED and receive delayed native events.
            p.stopVideo = () => { state = 5; };
            p.latePlaying = () => { state = 1; emit(); };
            p.lateEnded = () => { state = 0; emit(); };
            setTimeout(() => options.events.onReady({ target: p }), 0);
          }
        }; window.onYouTubeIframeAPIReady();
      ` });
    } else if (url.startsWith('https://embed.nicovideo.jp/')) {
      await request.respond({ contentType: 'text/html', body: `<!doctype html>
        <button id="pause">Pause</button><button id="play">Play</button>
        <script>
          window.commands = []; window.playing = false; window.muted = false; window.volume = 0;
          window.emit = (eventName, data = {}) => parent.postMessage({ eventName, data }, '*');
          window.addEventListener('message', e => {
            if (e.source !== parent || e.data?.sourceConnectorType !== 1) return;
            commands.push(e.data);
            if (e.data.eventName === 'mute') muted = e.data.data.mute;
            if (e.data.eventName === 'volumeChange') volume = e.data.data.volume;
            if (e.data.eventName === 'play' && !playing) {
              playing = true; emit('player:play'); emit('player:currentTime', { currentTime: 0.5 });
            }
            if (e.data.eventName === 'pause' && playing) {
              playing = false; if (!window.omitPaused) emit('player:pause');
            }
          });
          document.querySelector('#pause').onclick = () => { playing = false; emit('player:pause'); };
          document.querySelector('#play').onclick = () => { playing = true; emit('player:play'); };
          setTimeout(() => emit('loadComplete', { videoInfo: { lengthInSeconds: 85 } }), 20);
        </script>` });
    } else if (url.includes('vocadb.net/api/') || url.includes('/backend-api/')) {
      const song = songs.find(item => url.includes(`/songs/${item.id}`));
      await request.respond({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify(song ?? { items: [], totalCount: 0 }) });
    } else await request.continue();
  });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__yt?.getVideoData().video_id === 'fixture-0');
  await clickControl('再生');
  await page.waitForFunction(() => window.__yt.getPlayerState() === 1);
  await clickControl('次の曲');
  await page.waitForSelector('iframe[src*="embed.nicovideo.jp"]', { timeout: 10_000 }).catch(async error => {
    const state = await page.evaluate(() => ({
      title: document.title,
      iframes: [...document.querySelectorAll('iframe')].map(iframe => iframe.src),
      controls: [...document.querySelectorAll('[data-testid="global-player"] button[aria-label]')].map(button => button.getAttribute('aria-label')),
      queue: JSON.parse(localStorage.getItem('diva_playerQueue') || 'null'),
      body: document.body.innerText.slice(0, 1200),
    }));
    throw new Error(`Nico iframe did not mount after service switch: ${JSON.stringify(state)}`, { cause: error });
  });
  const frame = await (await page.$('iframe[src*="embed.nicovideo.jp"]')).contentFrame();
  const nicoUrl = new URL(await page.$eval('iframe[src*="embed.nicovideo.jp"]', iframe => iframe.src));
  assert.equal(nicoUrl.searchParams.get('autoplay'), '0', 'Nico must not start from native iframe autoplay');
  await frame.waitForFunction(() => playing && volume === 0.37).catch(async error => {
    const state = await frame.evaluate(() => ({ playing, volume, muted, commands }));
    throw new Error(`Nico playback did not start at the requested volume: ${JSON.stringify(state)}`, { cause: error });
  });
  assert.equal(await frame.evaluate(() => muted), false, 'User-initiated Nico playback must be audible');
  assert.notEqual(await page.evaluate(() => window.__yt.getPlayerState()), 1, 'Previous YouTube PV must stop before Nico playback');
  // The player re-sends play 750 ms after starting and then every second until
  // the embed confirms playback. Take the baseline once the count has not moved
  // for longer than that, so a start-up retry is not counted as a tab change.
  const countNicoPlays = () => frame.evaluate(() => commands.filter(c => c.eventName === 'play').length);
  let nicoPlayCountBeforeHidden = await countNicoPlays();
  for (let stableSince = Date.now(), deadline = Date.now() + 15_000; Date.now() - stableSince < 1_500;) {
    if (Date.now() > deadline) throw new Error('Nico play commands did not settle after playback started');
    await new Promise(resolve => setTimeout(resolve, 250));
    const count = await countNicoPlays();
    if (count !== nicoPlayCountBeforeHidden) {
      nicoPlayCountBeforeHidden = count;
      stableSince = Date.now();
    }
  }
  // The player reads visibilityState as well as hidden, so set both.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(await frame.evaluate(() => commands.filter(c => c.eventName === 'play').length), nicoPlayCountBeforeHidden, 'Leaving the tab must not send a Nico play command');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
    delete document.visibilityState;
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(await frame.evaluate(() => commands.filter(c => c.eventName === 'play').length), nicoPlayCountBeforeHidden, 'Returning to the tab without a user action must not send a Nico play command');
  const ytPlays = await page.evaluate(() => window.__ytPlays);
  await page.evaluate(() => { window.__yt.setVolume(0); window.__yt.latePlaying(); });
  await page.waitForFunction(() => window.__yt.getPlayerState() !== 1);
  await page.evaluate(() => window.__yt.lateEnded());
  await new Promise(resolve => setTimeout(resolve, 31_000));
  assert.equal(await page.evaluate(() => window.__ytPlays), ytPlays, 'Old recovery must not restart YouTube while Nico plays');
  assert.equal(await frame.evaluate(() => volume), 0.37, 'Inactive YouTube must not overwrite volume');
  console.log('PASS service switch rejects late YouTube play/end and preserves Nico audio');

  await frame.click('#pause');
  await page.waitForSelector('[data-testid="global-mini-player-toggle"][aria-label="再生"]');
  // Focus stays in the native iframe after pausing. Once transient activation
  // expires, a delayed PLAYING must not be mistaken for a fresh native click.
  await frame.evaluate(() => {
    setTimeout(() => { playing = true; emit('player:play'); }, 6_000);
  });
  await new Promise(resolve => setTimeout(resolve, 7_000));
  assert.equal(await frame.evaluate(() => playing), false, 'Native pause must not be retried');
  await frame.click('#play');
  await page.waitForSelector('[data-testid="global-mini-player-toggle"][aria-label="一時停止"]');
  await frame.evaluate(() => { window.omitPaused = true; });
  await clickControl('一時停止');
  await frame.waitForFunction(() => !playing);
  const nicoPlayCount = await frame.evaluate(() => commands.filter(c => c.eventName === 'play').length);
  // Even when PAUSED is lost, the app's pause must stop its estimated progress.
  await frame.evaluate(() => {
    setTimeout(() => {
      playing = true;
      emit('player:play');
      emit('player:currentTime', { currentTime: 85 });
      emit('player:ended');
      emit('loadComplete', { videoInfo: { lengthInSeconds: 85 } });
    }, 85_000);
  });
  // A page behind another tab draws no frames, so a wait there must poll on a timer.
  const BEHIND = { polling: 100 };
  const other = await browser.newPage();
  await other.goto('about:blank');
  await other.bringToFront();
  await page.waitForFunction(() => document.hidden, BEHIND);
  await page.evaluate(() => document.dispatchEvent(new Event('resume')));
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 30_000));
    console.log(`Observing paused background Nico: ${(i + 1) * 30}s`);
  }
  assert.equal(await page.evaluate(() => window.__ytPlays), ytPlays, 'Retired YouTube recovery must not run');
  assert.equal(await frame.evaluate(() => playing), false, 'Delayed Nico PLAYING must be paused');
  assert.equal(await frame.evaluate(() => commands.filter(c => c.eventName === 'play').length), nicoPlayCount);
  assert.ok(await page.$('[data-testid="global-mini-player-toggle"][aria-label="再生"]'), 'UI must remain paused');
  assert.ok(await page.$('iframe[src*="fixture-1"]'), 'Paused duration/ENDED must not advance queue');
  assert.equal(await frame.evaluate(() => volume), 0.37, 'Inactive YouTube must not overwrite volume');
  await page.bringToFront();
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(await frame.evaluate(() => playing), false, 'Focus recovery must respect pause');
  await clickControl('再生');
  await frame.waitForFunction(() => playing && !muted);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.ok(await page.$('iframe[src*="fixture-1"]'), 'Late paused progress must not corrupt resume position');
  console.log('PASS native/app Nico pause, hidden/resume/focus, 85s late events, 90s idle and explicit resume');

  // A volume changed inside the Niconico player stays when a YouTube song follows.
  await frame.evaluate(() => { volume = 0.2; emit('playerMetadataChange', { volume: 0.2 }); });
  await page.waitForFunction(() => localStorage.getItem('diva_volume') === '20');
  await clickControl('次の曲');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('diva_playerQueue') || 'null')?.queueIndex === 2, { timeout: 5_000 });
  await page.waitForFunction(() => window.__yt.getVideoData().video_id === 'fixture-2' && window.__yt.getPlayerState() === 1);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(await page.evaluate(() => localStorage.getItem('diva_volume')), '20', 'The volume from the Niconico song must stay on the next YouTube song');
  assert.equal(await page.evaluate(() => window.__yt.getVolume()), 20);
  console.log('PASS a volume changed during a Niconico song stays on the next YouTube song');
  await other.bringToFront();
  await page.waitForFunction(() => document.hidden, BEHIND);
  await page.evaluate(() => window.__yt.lateEnded());
  await page.waitForSelector('iframe[src*="fixture-3"]');
  const backgroundNicoElement = await page.$('iframe[src*="fixture-3"]');
  const backgroundNicoFrame = await backgroundNicoElement.contentFrame();
  await backgroundNicoFrame.waitForFunction(() => commands.some(command => command.eventName === 'pause'), BEHIND);
  const backgroundNicoUrl = new URL(await backgroundNicoElement.evaluate(iframe => iframe.src));
  assert.equal(backgroundNicoUrl.searchParams.get('autoplay'), '0');
  assert.equal(await backgroundNicoFrame.evaluate(() => playing), false, 'A hidden queue transition must not start Nico playback');
  assert.equal(await backgroundNicoFrame.evaluate(() => commands.filter(command => command.eventName === 'play').length), 0);
  assert.ok(await page.$('[data-testid="global-mini-player-toggle"][aria-label="再生"]'), 'A hidden transition to Nico must leave the app paused');
  assert.notEqual(await page.evaluate(() => window.__yt.getPlayerState()), 1, 'Previous YouTube PV must stop at the hidden service boundary');
  await page.bringToFront();
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(await backgroundNicoFrame.evaluate(() => playing), false, 'Returning to the tab must not start the deferred Nico PV');
  console.log('PASS hidden YouTube-to-Nico queue transition stays paused without overlap');
} finally {
  await browser.close();
}
