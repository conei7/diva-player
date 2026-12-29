import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Artist, Song } from '../types/vocadb';
import { attachExternalViews, buildDigRecommendationRequest, clearDiscoveryEligibilityCache, filterDiscoveryEligibleSongs, findBetterKnownNamesake, getDiscoveryEligibleSongIds, getExternalViews, getSearchSuggestions, getSongById, getSongsByIds, getTrendingSongs, rankArtistsByName, resolveProducerByName, searchProducersByName, searchVocalistsByName, selectVocalistVariants } from './vocadb';

describe('VocaDB entry spelling', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('normalizes stale backend cards and full details to GEDO', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [{ id: 943372, name: 'ゲドウ', defaultName: 'GEDO' }] }),
    }));
    expect((await getSongsByIds([943372]))[0].name).toBe('GEDO');
    expect((await getSongById(943372)).name).toBe('GEDO');
  });

  it('uses the entry default name even when view counts need no refresh', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const songs = await attachExternalViews([{ id: 943373, name: 'ゲドウ', defaultName: 'GEDO', youtubeViews: 0, nicoViews: 0 } as Song]);
    expect(songs[0].name).toBe('GEDO');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requests producer default spellings independently of the Japanese UI', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [{ id: 45, name: 'DECO*27', artistType: 'Producer' }] }) });
    vi.stubGlobal('fetch', fetchMock);
    expect((await searchProducersByName('DECO*27'))[0].name).toBe('DECO*27');
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('lang')).toBe('Default');
  });
});
import { DEFAULT_GLOBAL_FILTER_SETTINGS } from '../stores/globalFilterStore';
import { VOCALIST_SEARCH_ARTIST_TYPES } from '../config/voiceSynthTypes';

function artist(id: number, name: string): Artist {
  return { id, name, artistType: 'Producer' };
}

describe('Dig global filters', () => {
  it('sends the same view, song type, and vocalist constraints to the backend', () => {
    expect(buildDigRecommendationRequest(
      [{ songId: 1, weight: 0.8 }],
      50,
      [2],
      0,
      123,
      {
        ...DEFAULT_GLOBAL_FILTER_SETTINGS,
        enabled: true,
        minYoutubeViews: 10_000,
        excludedSongTypes: ['Cover'],
        vocalistFilters: [{ id: 39, name: '初音ミク', variantGroup: '初音ミク' }],
        vocalistMatchMode: 'Exact',
      },
    )).toMatchObject({
      minYoutubeViews: 10_000,
      excludedSongTypes: ['Cover'],
      vocalistFilters: [{ id: 39, variantGroup: '初音ミク' }],
      vocalistMatchMode: 'Exact',
    });
  });
});

describe('rankArtistsByName', () => {
  it('prefers an exact artist name over API song-count ordering', () => {
    const ranked = rankArtistsByName([
      artist(1, '耳ロボP'),
      artist(2, 'MIMI'),
      artist(3, 'MIMI Official'),
    ], 'MIMI');
    expect(ranked.map(item => item.name)).toEqual(['MIMI', 'MIMI Official', '耳ロボP']);
  });

  it('normalizes case, spacing, punctuation, and full-width characters', () => {
    const ranked = rankArtistsByName([
      artist(1, 'Other Artist'),
      artist(2, 'ＭＩＭＩ'),
    ], ' mimi ');
    expect(ranked[0]?.id).toBe(2);
  });
});

describe('names people search for', () => {
  const named = (id: number, name: string, additionalNames = '') => ({ ...artist(id, name), additionalNames });
  const respond = (artists: ReturnType<typeof named>[], songs: Partial<Song>[] = []) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const items = url.includes('/songs?') ? songs : url.includes('Producer') ? artists : [];
      return { ok: true, json: async () => ({ items }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('ranks an exact other name above a longer name', () => {
    const ranked = rankArtistsByName([named(829, 'Kikuo Sound Works'), named(470, 'きくお', 'Kikuo, Asian melancholic')], 'kikuo');
    expect(ranked.map(item => item.id)).toEqual([470, 829]);
  });

  it('suggests the producer whose name was typed before songs that only contain it', async () => {
    const fetchMock = respond([named(1, 'てすとP'), named(2, 'てすとPはな')], [{ id: 10, name: 'てすとP Live', defaultName: 'てすとP Live' }]);
    const suggestions = await getSearchSuggestions('てすとP');
    expect(suggestions.map(item => `${item.kind}:${item.id}`)).toEqual(['producer:1', 'song:10', 'producer:2']);
    // View counts are not shown in the list, so nothing asks our backend for them.
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('https://vocadb.net/'))).toBe(true);
  });

  it('keeps a song with exactly the typed title first', async () => {
    respond([named(3, 'てすとメルト')], [{ id: 11, name: 'てすとメルト', defaultName: 'てすとメルト' }]);
    expect((await getSearchSuggestions('てすとメルト')).map(item => item.kind)).toEqual(['song', 'producer']);
  });

  it('finds the producer with more songs whose name starts with the query', async () => {
    respond([named(26956, 'shizy', 'Decotest., Syekun'), named(45, 'DECOTEST*27'), named(7, 'DeCOtest')]);
    expect((await findBetterKnownNamesake('decotest', { id: 7 }))?.id).toBe(45);
    expect(await findBetterKnownNamesake('decotest', { id: 45 })).toBeNull();
  });
});

describe('resolveProducerByName', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches enough prefix candidates and selects the exact producer name', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        items: [
          artist(677, '耳ロボP'),
          artist(49431, 'MIMI'),
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveProducerByName('MIMI');

    expect(resolved?.id).toBe(49431);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('maxResults=20');
  });
});

describe('searchVocalistsByName', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requests every configured voice-synth type including the new VocaDB types', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await searchVocalistsByName('voice-synth-contract');

    const requestUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(requestUrl.searchParams.get('artistTypes')?.split(',')).toEqual(VOCALIST_SEARCH_ARTIST_TYPES);
    expect(requestUrl.searchParams.get('artistTypes')).toContain('ACEVirtualSinger');
    expect(requestUrl.searchParams.get('artistTypes')).toContain('VOICEVOX');
    expect(requestUrl.searchParams.get('artistTypes')).toContain('AIVOICE');
  });
});

describe('selectVocalistVariants', () => {
  it('groups exact singer names and parenthesized or spaced voicebank variants', () => {
    const candidates: Artist[] = [
      { id: 1, name: 'ずんだもん', artistType: 'UTAU' },
      { id: 2, name: 'ずんだもん (VOICEPEAK)', artistType: 'OtherVoiceSynthesizer' },
      { id: 3, name: 'ずんだもん (CeVIO AI)', artistType: 'CeVIO' },
      { id: 4, name: 'ずんだもん VoiSona', artistType: 'VoiSona' },
      { id: 5, name: 'ずんだもんち', artistType: 'OtherVocalist' },
    ];

    expect(selectVocalistVariants(candidates, 'ずんだもん').map(item => item.id)).toEqual([1, 2, 3, 4]);
  });
});

describe('attachExternalViews', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not request view counts that are already present', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const songs = [
      { id: 1, youtubeViews: 10, nicoViews: 20 },
      { id: 2, youtubeViews: 30, nicoViews: 40 },
    ] as Song[];

    expect(await attachExternalViews(songs)).toBe(songs);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requests only songs with missing external counts', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ 2: { youtubeViews: 50, nicoViews: 60 } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const songs = [
      { id: 1, youtubeViews: 10, nicoViews: 20 },
      { id: 2 },
    ] as Song[];

    const enriched = await attachExternalViews(songs);

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('ids=2');
    expect(enriched[0]).toBe(songs[0]);
    expect(enriched[1]).toMatchObject({ id: 2, youtubeViews: 50, nicoViews: 60 });
  });

  it('coalesces concurrent view-count requests into one batch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        91001: { youtubeViews: 100, nicoViews: 200 },
        91002: { youtubeViews: 300, nicoViews: 400 },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const [first, second, overlap] = await Promise.all([
      attachExternalViews([{ id: 91001 }] as Song[]),
      attachExternalViews([{ id: 91002 }] as Song[]),
      attachExternalViews([{ id: 91001 }, { id: 91002 }] as Song[]),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('ids=91001,91002');
    expect(first[0]).toMatchObject({ youtubeViews: 100, nicoViews: 200 });
    expect(second[0]).toMatchObject({ youtubeViews: 300, nicoViews: 400 });
    expect(overlap).toMatchObject([
      { youtubeViews: 100, nicoViews: 200 },
      { youtubeViews: 300, nicoViews: 400 },
    ]);
  });
});

describe('getExternalViews', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks for up to 200 songs per request, once, and leaves out songs without an answer', async () => {
    const ids = Array.from({ length: 201 }, (_, index) => 93001 + index);
    const fetchMock = vi.fn(async () => Response.json({ 93001: { youtubeViews: 5, nicoViews: 6 } }));
    vi.stubGlobal('fetch', fetchMock);

    const expected = new Map([[93001, { youtubeViews: 5, nicoViews: 6 }]]);
    expect(await getExternalViews([...ids, 93001])).toEqual(expected);
    expect(await getExternalViews(ids)).toEqual(expected);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('recommendation song detail batching', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('coalesces concurrent recommendation details into one ordered SBC request', async () => {
    const songs = [
      { id: 92001, name: 'one', youtubeViews: 1, nicoViews: 2 },
      { id: 92002, name: 'two', youtubeViews: 3, nicoViews: 4 },
      { id: 92003, name: 'three', youtubeViews: 5, nicoViews: 6 },
    ] as Song[];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: songs }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const [first, second] = await Promise.all([
      getSongsByIds([92002, 92001]),
      getSongsByIds([92003, 92002]),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/songs/batch?ids=92001,92002,92003');
    expect(first.map(song => song.id)).toEqual([92002, 92001]);
    expect(second.map(song => song.id)).toEqual([92003, 92002]);
  });

  it('falls back to VocaDB song details when the SBC batch route is unavailable', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        headers: new Headers(),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        headers: new Headers(),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 92004,
          name: 'fallback',
          youtubeViews: 7,
          nicoViews: 8,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const songs = await getSongsByIds([92004]);

    expect(songs.map(song => song.id)).toEqual([92004]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/songs/batch?ids=92004');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/api/songs/details?ids=92004');
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain('/api/songs/92004?');
  });

  it('keeps compact cards separate from full watch-page details', async () => {
    const compact = { id: 92005, name: 'compact', pvs: [{ id: 1, pvId: 'x', service: 'Youtube' }] } as Song;
    const full = { id: 92005, name: 'full', pvs: [{ id: 1, pvId: 'x', service: 'Youtube', description: 'full description' }] } as Song;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [compact] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [full] }) });
    vi.stubGlobal('fetch', fetchMock);

    const cards = await getSongsByIds([92005]);
    const details = await getSongById(92005);

    expect(cards[0]?.pvs?.[0]?.description).toBeUndefined();
    expect(details.pvs?.[0]?.description).toBe('full description');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/api/songs/details?ids=92005');
  });

  it('coalesces concurrent full song details into one SBC request', async () => {
    const songs = [
      { id: 92006, name: 'full-one' },
      { id: 92007, name: 'full-two' },
    ] as Song[];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: songs }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const details = await Promise.all([getSongById(92007), getSongById(92006)]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/songs/details?ids=92006,92007');
    expect(details.map(song => song.id)).toEqual([92007, 92006]);
  });

  it('takes the opened song from startup.js and does not hold it for the rest of the batch', async () => {
    let answerRest: (response: Response) => void = () => {};
    const fetchMock = vi.fn(() => new Promise<Response>(resolve => { answerRest = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      __DIVA_STARTUP_RESPONSES__: {
        '/backend-api/api/songs/details?ids=92011': {
          response: Promise.resolve(Response.json({ items: [{ id: 92011, name: 'opened' }] })),
          startedAt: Date.now(),
        },
      },
    });

    const rest = Promise.all([getSongById(92010), getSongById(92012)]);
    const [opened, again] = await Promise.all([getSongById(92011), getSongById(92011)]);
    expect([opened.name, again.name]).toEqual(['opened', 'opened']);
    expect(fetchMock.mock.calls).toEqual([['/backend-api/api/songs/details?ids=92010,92012', undefined]]);

    answerRest(Response.json({ items: [{ id: 92010, name: 'a' }, { id: 92012, name: 'b' }] }));
    expect((await rest).map(song => song.name)).toEqual(['a', 'b']);
  });

  it('does not wait for pending VocaDB requests', async () => {
    let answerVocadb: (response: Response) => void = () => {};
    const vocadb = new Promise<Response>(resolve => { answerVocadb = resolve; });
    vi.stubGlobal('fetch', vi.fn((input: string) => (input.startsWith('https://vocadb.net/')
      ? vocadb.then(response => response.clone())
      : Promise.resolve(Response.json({ items: [{ id: 92013, name: 'home server' }] })))));

    const lookups = Promise.all(['a', 'b', 'c', 'd'].map(name => searchProducersByName(`pending-${name}`)));
    expect((await getSongById(92013)).name).toBe('home server');
    answerVocadb(Response.json({ items: [] }));
    await lookups;
  });
});

describe('song details while our API is down', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const paths = (fetchMock: { mock: { calls: unknown[][] } }) => fetchMock.mock.calls.map(([url]) => String(url).split('?')[0]);

  it('shows the VocaDB song after two short tries, without view counts', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: string) => (input.startsWith('https://vocadb.net/')
      ? Response.json({ id: 92020, name: 'from VocaDB' })
      : new Response('', { status: 503 })));
    vi.stubGlobal('fetch', fetchMock);

    const song = getSongById(92020);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await song).toMatchObject({ id: 92020, name: 'from VocaDB' });
    expect((await song).youtubeViews).toBeUndefined();
    expect(paths(fetchMock)).toEqual([
      '/backend-api/api/songs/details', '/backend-api/api/songs/details',
      'https://vocadb.net/api/songs/92020',
      '/backend-api/api/songs/views', '/backend-api/api/songs/views',
    ]);
  });

  it('still uses our API after one failed try', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ items: [{ id: 92021, name: 'home server' }] }));
    vi.stubGlobal('fetch', fetchMock);

    const song = getSongById(92021);
    await vi.runAllTimersAsync();
    expect((await song).name).toBe('home server');
    expect(paths(fetchMock)).toEqual(['/backend-api/api/songs/details', '/backend-api/api/songs/details']);
  });
});

describe('authoritative discovery eligibility', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearDiscoveryEligibilityCache();
  });

  it('keeps an eligible synth cover and excludes a manually rejected stale playlist song', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            { songId: 566566, discoveryEligible: true },
            { songId: 933455, discoveryEligible: false },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            { songId: 566566, discoveryEligible: false },
            { songId: 933455, discoveryEligible: false },
          ],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);
    const staleLocalSongs = [
      { id: 566566, name: 'eligible synth cover' },
      { id: 933455, name: 'manually excluded' },
    ] as Song[];

    const first = await filterDiscoveryEligibleSongs(staleLocalSongs);
    // The next Home page reuses the answer instead of asking again.
    const samePageLoad = await filterDiscoveryEligibleSongs(staleLocalSongs);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 59 * 60 * 1000);
    await filterDiscoveryEligibleSongs(staleLocalSongs);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // A later exclusion reaches the same tab after an hour.
    clock.mockReturnValue(now + 60 * 60 * 1000 + 1);
    const second = await filterDiscoveryEligibleSongs(staleLocalSongs);

    expect(first.map(song => song.id)).toEqual([566566]);
    expect(samePageLoad.map(song => song.id)).toEqual([566566]);
    expect(second).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      '/api/songs/discovery-eligibility?ids=566566,933455',
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ cache: 'no-store' });
  });

  it('removes a manual exclusion returned by the public VocaDB recommendation fallback', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) {
        return { ok: true, status: 200 };
      }
      if (url.includes('/api/recommend?')) {
        return { ok: false, status: 503 };
      }
      if (url.includes('/songs/42/related?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            likeMatches: [
              { id: 933455, name: 'excluded fallback', youtubeViews: 1, nicoViews: 1 },
              { id: 566566, name: 'eligible synth cover', youtubeViews: 1, nicoViews: 1 },
            ],
            artistMatches: [],
            tagMatches: [],
          }),
        };
      }
      if (url.includes('/api/songs/discovery-eligibility?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              { songId: 933455, discoveryEligible: false },
              { songId: 566566, discoveryEligible: true },
            ],
          }),
        };
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const fallbackApi = await import('./vocadb');

    const fallbackSongs = await fallbackApi.getRecommendedSongs(42, 10);
    const filtered = await fallbackApi.filterDiscoveryEligibleSongs(fallbackSongs);

    expect(fallbackSongs.map(song => song.id)).toEqual([933455, 566566]);
    expect(filtered.map(song => song.id)).toEqual([566566]);
    expect(fetchMock.mock.calls.some(call =>
      String(call[0]).includes('/api/songs/discovery-eligibility?ids=933455,566566'))).toBe(true);
  });

  it('chunks more than 500 IDs and fails closed for an unavailable chunk', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: Array.from({ length: 500 }, (_, index) => ({
            songId: index + 1,
            discoveryEligible: true,
          })),
        }),
      })
      .mockResolvedValueOnce({ ok: false, status: 503 });
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const eligible = await getDiscoveryEligibleSongIds(
      Array.from({ length: 501 }, (_, index) => index + 1),
      controller.signal,
    );

    expect(eligible.size).toBe(500);
    expect(eligible.has(500)).toBe(true);
    expect(eligible.has(501)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The failed chunk is asked again; the answered one is remembered.
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ items: [{ songId: 501, discoveryEligible: true }] }) });
    const retried = await getDiscoveryEligibleSongIds(Array.from({ length: 501 }, (_, index) => index + 1));
    expect(retried.size).toBe(501);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain('ids=501');
    const firstIds = new URL(String(fetchMock.mock.calls[0]?.[0]), 'http://localhost')
      .searchParams.get('ids')?.split(',');
    const secondIds = new URL(String(fetchMock.mock.calls[1]?.[0]), 'http://localhost')
      .searchParams.get('ids')?.split(',');
    expect(firstIds).toHaveLength(500);
    expect(secondIds).toEqual(['501']);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ signal: controller.signal });
  });
});

describe('rankings of our API', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const unavailable = () => new Response('', { status: 503 });

  it('asks once more after a short interruption', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(Response.json({ items: [{ id: 8, name: '急上昇の曲' }] }));
    vi.stubGlobal('fetch', fetchMock);

    const songs = getTrendingSongs(7, 24, 0, 'surge', 1);
    await vi.runAllTimersAsync();
    expect((await songs).map(song => song.id)).toEqual([8]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails soon without asking VocaDB, and asks our API again on the next call', async () => {
    vi.useFakeTimers();
    let up = false;
    const fetchMock = vi.fn(async (input: string) => {
      expect(input).toContain('/api/songs/trending');
      if (!up) throw new TypeError('Failed to fetch');
      return Response.json({ items: [{ id: 9, name: '新着の曲' }] });
    });
    vi.stubGlobal('fetch', fetchMock);

    const failed = expect(getTrendingSongs(30, 24, 0, 'recent', 2)).rejects.toThrow('Failed to fetch');
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(fetchMock).toHaveBeenCalledTimes(2);

    up = true;
    expect((await getTrendingSongs(30, 24, 0, 'recent', 2)).map(song => song.id)).toEqual([9]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('uses the zero seed for ranking requests without exploration', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await getTrendingSongs(30, 24, 0, 'alltime', 0);

    const trendingCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/api/songs/trending'));
    const requestUrl = new URL(String(trendingCall?.[0]), 'https://example.test');
    expect(requestUrl.searchParams.get('seed')).toBe('0');
  });

  it('shares one trending request between callers asking for the same page at once', async () => {
    vi.resetModules();
    const { getTrendingSongs: getTrendingSongsFresh } = await import('./vocadb');
    let resolveTrending: (value: unknown) => void = () => undefined;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!String(input).includes('/api/songs/trending')) return Promise.resolve({ ok: true });
      return new Promise(resolve => { resolveTrending = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = getTrendingSongsFresh(30, 24, 0, 'recent', 0);
    const second = getTrendingSongsFresh(30, 24, 0, 'recent', 0);
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/songs/trending'))).toHaveLength(1);
    });
    resolveTrending({ ok: true, json: async () => ({ items: [{ id: 7, name: '新しい曲' }] }) });

    const [firstSongs, secondSongs] = await Promise.all([first, second]);
    expect(firstSongs.map(song => song.id)).toEqual([7]);
    expect(secondSongs.map(song => song.id)).toEqual([7]);
    expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/songs/trending'))).toHaveLength(1);
  });
});

describe('Dig recommendation API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends only bounded temporary seeds and accepts full song payloads', async () => {
    vi.resetModules();
    const { getDigRecommendedSongs } = await import('./vocadb');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [{ id: 501, name: '未聴の曲', youtubeViews: 10, nicoViews: 20 }],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const songs = await getDigRecommendedSongs(
      Array.from({ length: 30 }, (_, index) => ({ songId: index + 1, weight: 1 })),
      100,
      Array.from({ length: 600 }, (_, index) => index + 1),
      0,
      42,
    );

    expect(songs.map(song => song.id)).toEqual([501]);
    const request = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(request.seeds).toHaveLength(24);
    expect(request.favoriteProducerIds).toBeUndefined();
    expect(request.excludeSongIds).toHaveLength(500);
    expect(request.generationSeed).toBe(42);
  });
});

describe('recommendations of one song', () => {
  afterEach(() => vi.unstubAllGlobals());

  const load = async (answers: Record<string, unknown>) => {
    const fetchMock = vi.fn(async (input: string) => {
      if (input.endsWith('/api/ready')) return Response.json({});
      const path = Object.keys(answers).find(key => input.includes(key));
      return path ? Response.json(answers[path]) : new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const api = await import('./vocadb');
    return { api, asked: (path: string) => fetchMock.mock.calls.filter(([url]) => url.includes(path)).length };
  };

  it('keeps an empty card list, and uses VocaDB when the answer has no songs at all', async () => {
    const related = { likeMatches: [{ id: 7, name: 'related', youtubeViews: 1, nicoViews: 1 }], artistMatches: [], tagMatches: [] };
    const { api } = await load({
      '/recommend/similar?': { items: [], cards: [] },
      '/recommend/metadata?': { items: [] },
      '/songs/1/related?': related,
    });

    expect(await api.getSimilarSongs(1)).toEqual([]);
    expect((await api.getMetadataSimilarSongs(1)).map(song => song.id)).toEqual([7]);
    expect(await api.getMetadataSimilarSongs(1, 20, 20)).toEqual([]);
  });

  it('still asks the recommender after the songs of an answer could not be loaded', async () => {
    const { api, asked } = await load({ '/recommend/similar?': { items: [{ songId: 5 }] } });

    expect(await api.getSimilarSongs(1)).toEqual([]);
    expect(await api.getSimilarSongs(1)).toEqual([]);
    expect(asked('/recommend/similar?')).toBe(2);
    expect(asked('/related?')).toBe(0);
  });
});

describe('a used-up request quota of our API', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('goes to the caller: VocaDB is not asked and the recommender stays in use', async () => {
    vi.useFakeTimers();
    const card = { id: 5, name: 'song', artistString: 'P', pvs: [] };
    let overQuota = true;
    const fetchMock = vi.fn(async (input: string) => {
      if (input.endsWith('/api/ready')) return Response.json({});
      return overQuota
        ? new Response('', { status: 429, headers: { 'Retry-After': '30' } })
        : Response.json({ items: [{ songId: 5 }], cards: [card] });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const api = await import('./vocadb');
    const requests = [
      () => api.getRecommendedSongs(1),
      () => api.getAudioSimilarSongs(1),
      () => api.getSimilarSongs(1),
      () => api.getMetadataSimilarSongs(1),
      () => api.getSongsByProducerFromBackend(1, [9]),
      () => api.getMultiRecommendedSongs([{ songId: 1, weight: 1 }]),
      () => api.getSongById(1),
      () => api.getSongsByIds([1, 2]),
    ];

    const outcomes = Promise.allSettled(requests.map(request => request()));
    await vi.runAllTimersAsync();
    expect((await outcomes).map(outcome => outcome.status === 'rejected' && outcome.reason.name))
      .toEqual(requests.map(() => 'ApiQuotaError'));
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('vocadb.net'))).toEqual([]);

    overQuota = false;
    const retried = api.getSimilarSongs(1);
    await vi.runAllTimersAsync();
    expect((await retried).map(song => song.id)).toEqual([5]);
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('vocadb.net'))).toEqual([]);
  });
});

describe('combined Home feed', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearDiscoveryEligibilityCache();
  });

  it('primes eligibility and recommendation windows so Home needs no further recommender requests', async () => {
    const card = (id: number) => ({ id, name: `Song ${id}`, artistString: 'P', pvs: [] });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/ready')) return { ok: true, status: 200 };
      if (url.endsWith('/api/recommend/home-feed')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            seeds: [11],
            ineligibleIds: [12],
            recommendations: [{ seed: 11, ids: [101, 102] }],
            audio: { seed: 11, ids: [201] },
            cards: [card(101), card(102), card(201)],
          }),
        };
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const api = await import('./vocadb');

    const feed = await api.getHomeFeed({ knownIds: [11, 12], seedCandidates: [12, 11], window: 96 });
    const recommended = await api.getRecommendedSongs(11, 96, 0.0, {}, 0);
    const audio = await api.getAudioSimilarSongs(11, 96, 0);
    const eligible = await api.getDiscoveryEligibleSongIds([11, 12, 101]);

    expect(feed?.seeds).toEqual([11]);
    expect(recommended.map(song => song.id)).toEqual([101, 102]);
    expect(audio.map(song => song.id)).toEqual([201]);
    expect([...eligible].sort()).toEqual([101, 11]);
    const asked = () => fetchMock.mock.calls.map(call => String(call[0])).filter(url => !url.endsWith('/api/ready'));
    expect(asked()).toHaveLength(1);

    // The server's saved lists may hold a song excluded meanwhile, so they are checked again soon.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 60 * 1000);
    expect([...await api.getDiscoveryEligibleSongIds([11, 12, 101])]).toEqual([11]);
    expect(asked().slice(1)).toEqual([expect.stringContaining('/discovery-eligibility?ids=101')]);
  });

  it('returns null for an API without the combined endpoint so Home asks the regular way', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => (
      String(input).endsWith('/api/ready') ? { ok: true, status: 200 } : { ok: false, status: 404 })));
    vi.resetModules();
    const api = await import('./vocadb');

    expect(await api.getHomeFeed({ knownIds: [1], seedCandidates: [1], window: 96 })).toBeNull();
  });
});

describe('combined Home feed on an older API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('remembers a missing endpoint for an hour instead of asking on every load', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => (
      String(input).endsWith('/api/ready') ? { ok: true, status: 200 } : { ok: false, status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const api = await import('./vocadb');

    expect(await api.getHomeFeed({ knownIds: [1], seedCandidates: [1], window: 96 })).toBeNull();
    expect(await api.getHomeFeed({ knownIds: [1], seedCandidates: [1], window: 96 })).toBeNull();

    expect(fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/home-feed'))).toHaveLength(1);
    expect(Number(store.get(api.HOME_FEED_UNSUPPORTED_UNTIL_KEY))).toBeGreaterThan(Date.now());
  });
});
