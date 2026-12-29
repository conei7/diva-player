import { afterEach, describe, expect, it, vi } from 'vitest';
import startup from '../../public/startup.js?raw';
import { getAudioSimilarSongs, getRecommendedSongs, getSongById } from '../api/vocadb';
import { DEFAULT_GLOBAL_FILTER_SETTINGS, useGlobalFilterStore } from '../stores/globalFilterStore';
import { useSearchStore } from '../stores/searchStore';
import { RECOMMENDATION_WINDOW } from '../utils/recommendationWindow';
import { buildSearchQuery, findCloseSpelling, searchSongsBackend } from './searchBackendClient';

const baseParams = {
  sort: 'FavoritedTimes' as const,
  sortOrder: 'desc' as const,
  start: 12,
  maxResults: 28,
};

describe('backend search card responses', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('displays the default title in results from older backend data', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [{ id: 443372, name: 'ゲドウ', defaultName: 'GEDO' }],
        totalCount: 1,
      }),
    }));

    const result = await searchSongsBackend({ ...baseParams, query: 'canonical-title' });

    expect(result.items[0].name).toBe('GEDO');
    expect(result.totalCount).toBe(1);
  });

  it('reads the closest spelling and treats a server without it as none', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ words: ['ローリンガール'] }) })
      .mockResolvedValueOnce({ ok: false, status: 404 });
    vi.stubGlobal('fetch', fetchMock);

    expect(await findCloseSpelling('ローリンガル')).toEqual(['ローリンガール']);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `/backend-api/api/songs/search/close-spelling?query=${encodeURIComponent('ローリンガル')}`,
    );
    expect(await findCloseSpelling('ローリンガル')).toEqual([]);
    expect(await findCloseSpelling('あ'.repeat(61))).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('opts into compact cards without changing default search requests', () => {
    const regular = buildSearchQuery(baseParams);
    const compact = buildSearchQuery({ ...baseParams, compactCards: true });

    expect(regular.has('compact')).toBe(false);
    expect(compact.get('compact')).toBe('true');
    expect(compact.get('start')).toBe('12');
    expect(compact.get('maxResults')).toBe('28');
  });

  it('asks for items only when the caller does not read the total', async () => {
    expect(buildSearchQuery(baseParams).has('includeTotal')).toBe(false);
    expect(buildSearchQuery({ ...baseParams, includeTotal: true }).has('includeTotal')).toBe(false);
    expect(buildSearchQuery({ ...baseParams, includeTotal: false }).get('includeTotal')).toBe('false');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], totalCount: null }),
    }));
    const result = await searchSongsBackend({ ...baseParams, query: 'items-only', includeTotal: false });
    expect(result.items).toHaveLength(2);
    expect(result.totalCount).toBe(14);
  });
});

describe('requests startup.js sends before React', () => {
  /** Runs public/startup.js for one address; `window` and `fetch` stay stubbed for the app's calls. */
  function openPage(address: string, saved: Record<string, string> = {}) {
    const requests: string[] = [];
    const url = new URL(address, 'https://diva.test');
    const window = { location: url, matchMedia: () => ({ matches: false }) } as unknown as Window;
    vi.stubGlobal('window', window);
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      requests.push(input);
      if (input.includes('/artists')) return Response.json({ items: [] });
      const id = Number(/details\?ids=(\d+)/.exec(input)?.[1] ?? 7);
      const items = [{ id, name: 'song', defaultName: 'song' }];
      return Response.json({ items, cards: items, totalCount: 1 });
    }));
    new Function('window', 'document', 'localStorage', startup)(
      window,
      { getElementById: () => null, documentElement: { dataset: {} } },
      { getItem: (key: string) => saved[key] ?? null },
    );
    return requests;
  }
  const backendRequests = (requests: string[]) => requests.filter(url => /\/api\/(songs|recommend)/.test(url));

  afterEach(() => {
    vi.unstubAllGlobals();
    useSearchStore.getState().reset();
    useGlobalFilterStore.setState(DEFAULT_GLOBAL_FILTER_SETTINGS);
  });

  it('asks for the same first popular page as Home', () => {
    const homePopular = buildSearchQuery({
      sort: 'FavoritedTimes',
      sortOrder: 'desc',
      start: 0,
      maxResults: 24,
      discoveryOnly: true,
      compactCards: true,
      includeTotal: false,
    });
    for (const address of ['/', '/diva-player/']) {
      expect(openPage(address)).toEqual([`/backend-api/api/songs/search?${homePopular}`]);
    }
  });

  it('asks for the popular page again when the first request never got an answer', async () => {
    const requests = openPage('/');
    const popular = window.__DIVA_STARTUP_POPULAR__!;
    popular.response = Promise.reject(new TypeError('Failed to fetch'));
    const result = await searchSongsBackend({
      sort: 'FavoritedTimes', sortOrder: 'desc', start: 0, maxResults: 24,
      discoveryOnly: true, compactCards: true, includeTotal: false,
    });
    expect(result.items).toHaveLength(1);
    expect(requests).toEqual([popular.url, popular.url]);
    expect(window.__DIVA_STARTUP_POPULAR__).toBeUndefined();
  });

  it.each([
    ['/watch?v=61001&autoplay=0', 61001],
    ['/diva-player/watch/?v=61002', 61002],
    ['/playing?v=61003', 61003],
  ])('answers the song page %s without asking again', async (address, id) => {
    const requests = openPage(address);
    expect(requests).toHaveLength(3);

    const [song, recommended, audio] = await Promise.all([
      getSongById(id),
      getRecommendedSongs(id, RECOMMENDATION_WINDOW),
      getAudioSimilarSongs(id, RECOMMENDATION_WINDOW),
    ]);

    expect([song.id, recommended.length, audio.length]).toEqual([id, 1, 1]);
    expect(backendRequests(requests)).toHaveLength(3);
    expect(window.__DIVA_STARTUP_RESPONSES__).toEqual({});
  });

  it.each([
    ['/?q=%20startup+曲%20%26%20歌!', () => useSearchStore.getState().searchWithMode(' startup 曲 & 歌! ', 'all')],
    ['/diva-player/?q=startup-song&type=song', () => useSearchStore.getState().searchWithMode('startup-song', 'song')],
    ['/?artistId=0061', () => useSearchStore.getState().searchArtistFromUrl(61, '')],
    ['/?q=+&artistId=62&artistRole=Illustrator', () => useSearchStore.getState().searchArtistFromUrl(62, '', 'Illustrator')],
  ])('answers the results page %s without asking again', async (address, search) => {
    const requests = openPage(address, { 'diva-global-filters': JSON.stringify({ state: { enabled: false }, version: 2 }) });
    expect(requests).toEqual([expect.stringContaining('&compact=true')]);

    // StrictMode runs the page's effect twice.
    await Promise.all([search(), search()]);

    expect(backendRequests(requests)).toHaveLength(1);
    expect(useSearchStore.getState().results.map(song => song.id)).toEqual([7]);
    expect(window.__DIVA_STARTUP_RESPONSES__).toEqual({});
  });

  it.each([
    '/watch', '/watch?v=abc', '/watch?v=0', '/history', '/history?q=x', '/?q=', '/?q=x&type=producer',
    '/?q=x&type=vocalist', '/?artistId=1e3', '/?artistId=0', '/?artistId=99999999999999999999',
  ])('sends nothing for %s', address => {
    expect(openPage(address)).toEqual([]);
  });

  it('leaves a search with saved filters to the app, which adds their conditions', async () => {
    const settings = { ...DEFAULT_GLOBAL_FILTER_SETTINGS, enabled: true, minYoutubeViews: 1000 };
    const requests = openPage('/?q=filtered-startup', { 'diva-global-filters': JSON.stringify({ state: settings, version: 2 }) });
    expect(requests).toEqual([]);

    useGlobalFilterStore.setState(settings);
    await useSearchStore.getState().searchWithMode('filtered-startup', 'song');
    expect(backendRequests(requests)).toEqual([expect.stringContaining('minYoutubeViews=1000')]);
  });
});
