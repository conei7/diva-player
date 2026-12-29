import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Artist, Song } from '../types/vocadb';
import { ApiQuotaError } from '../utils/requestScheduler';

const api = vi.hoisted(() => ({
  findArtistByName: vi.fn<(query: string) => Promise<Artist | null>>(),
  findBetterKnownNamesake: vi.fn<(query: string, found: { id: number }) => Promise<Artist | null>>(),
  resolveProducerByName: vi.fn<(query: string) => Promise<Artist | null>>(),
  searchVocalistsByName: vi.fn<(query: string, maxResults?: number) => Promise<Artist[]>>(),
  searchSongs: vi.fn(),
}));

const backend = vi.hoisted(() => ({
  searchSongsBackend: vi.fn<(params: Record<string, unknown>) => Promise<{ items: Song[]; totalCount: number }>>(),
  findCloseSpelling: vi.fn<(text: string) => Promise<string[]>>(),
}));

vi.mock('../api/vocadb', async importOriginal => ({
  ...(await importOriginal<typeof import('../api/vocadb')>()),
  findArtistByName: api.findArtistByName,
  findBetterKnownNamesake: api.findBetterKnownNamesake,
  resolveProducerByName: api.resolveProducerByName,
  searchVocalistsByName: api.searchVocalistsByName,
  searchSongs: api.searchSongs,
}));

vi.mock('../search/searchBackendClient', async importOriginal => ({
  ...(await importOriginal<typeof import('../search/searchBackendClient')>()),
  searchSongsBackend: backend.searchSongsBackend,
  findCloseSpelling: backend.findCloseSpelling,
}));

const { textSearchKey, artistSearchKey, useSearchStore } = await import('./searchStore');
const {
  ADVANCED_SEARCH_UNAVAILABLE_ERROR,
  DEFAULT_ADVANCED_FILTERS,
  SEARCH_FAILED_ERROR,
  getAdvancedRangeErrors,
  getSearchErrorMessage,
} = await import('../search/searchModel');

const song = (id: number, name: string) => ({ id, name, defaultName: name } as Song);
const artist = (id: number, name: string, artistType: Artist['artistType'] = 'Producer'): Artist => ({ id, name, artistType });

describe('URL-driven search modes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSearchStore.getState().reset();
    api.findArtistByName.mockResolvedValue(null);
    api.findBetterKnownNamesake.mockResolvedValue(null);
    api.resolveProducerByName.mockResolvedValue(null);
    api.searchVocalistsByName.mockResolvedValue([]);
    api.searchSongs.mockRejectedValue(new Error('VocaDB is down'));
    backend.findCloseSpelling.mockResolvedValue([]);
    backend.searchSongsBackend.mockImplementation(async params => (
      Array.isArray(params.artistIds)
        ? { items: [song(200, 'Producer song')], totalCount: 61 }
        : { items: [song(100, 'Title song')], totalCount: 201 }
    ));
  });

  it.each(['all', 'song'] as const)('finds a title and a name typed together (%s)', async type => {
    const melt = { ...song(1, 'メルト'), artistString: 'ryo feat. 初音ミク' } as Song;
    backend.searchSongsBackend.mockImplementation(async params => (
      params.query === 'メルト' ? { items: [melt], totalCount: 1 } : { items: [], totalCount: 0 }
    ));
    await useSearchStore.getState().searchWithMode('メルト ryo', type);
    expect(useSearchStore.getState()).toMatchObject({
      query: 'メルト ryo', results: [melt], totalCount: 1, searchedAs: ['メルト', 'ryo'], isLoading: false, error: null,
    });

    // The next search starts without the note.
    await useSearchStore.getState().searchWithMode('メルト', type);
    expect(useSearchStore.getState()).toMatchObject({ results: [melt], searchedAs: null });
  });

  it('shows the closest title for a misspelled one, and asks only when nothing was found', async () => {
    const rolling = song(3, 'ローリンガール');
    backend.searchSongsBackend.mockImplementation(async params => (
      params.query === 'ローリンガール' ? { items: [rolling], totalCount: 1 } : { items: [], totalCount: 0 }
    ));
    backend.findCloseSpelling.mockResolvedValue(['ローリンガール']);
    await useSearchStore.getState().searchWithMode('ローリンガル', 'all');
    expect(useSearchStore.getState()).toMatchObject({
      query: 'ローリンガル', results: [rolling], totalCount: 1, searchedAs: ['ローリンガール'], isLoading: false, error: null,
    });

    backend.findCloseSpelling.mockClear();
    await useSearchStore.getState().searchWithMode('ローリンガール', 'all');
    expect(useSearchStore.getState()).toMatchObject({ results: [rolling], searchedAs: null });
    expect(backend.findCloseSpelling).not.toHaveBeenCalled();
  });

  it('stays at no songs when the second look fails or finds nothing', async () => {
    backend.searchSongsBackend.mockResolvedValueOnce({ items: [], totalCount: 0 }).mockRejectedValue(new Error('down'));
    await useSearchStore.getState().searchWithMode('ない曲 だれか', 'all');
    expect(useSearchStore.getState()).toMatchObject({ results: [], totalCount: 0, searchedAs: null, isLoading: false, error: null });
  });

  it('searches titles only for 曲名 and keeps doing so after the sort changes', async () => {
    await useSearchStore.getState().searchWithMode(' シャルル ', 'song', 'key-1');

    let state = useSearchStore.getState();
    expect(state.searchType).toBe('song');
    expect(state.searchOrigin).toBe('url');
    expect(state.urlSearchKey).toBe(textSearchKey('シャルル', 'song'));
    expect(state.urlSearchLocationKey).toBe('key-1');
    expect(state.results.map(item => item.id)).toEqual([100]);
    expect(backend.searchSongsBackend).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'シャルル' }));

    useSearchStore.getState().setSort('PublishDate');
    await useSearchStore.getState().search();

    state = useSearchStore.getState();
    expect(api.findArtistByName).not.toHaveBeenCalled();
    expect(state.searchType).toBe('song');
    expect(state.urlSearchKey).toBe(textSearchKey('シャルル', 'song'));
  });

  it('resolves the producer for ボカロP and remembers it for the producer header', async () => {
    api.resolveProducerByName.mockResolvedValue(artist(5, 'wowaka'));

    await useSearchStore.getState().searchWithMode('wowaka', 'producer');

    const state = useSearchStore.getState();
    expect(state.resolvedArtistId).toBe(5);
    expect(state.resolvedArtist).toEqual({ id: 5, name: 'wowaka', artistType: 'Producer' });
    expect(state.totalCount).toBe(61);
    expect(state.searchOrigin).toBe('url');
    expect(state.urlSearchKey).toBe(textSearchKey('wowaka', 'producer'));
  });

  it('falls back to a title search when no producer matches the name', async () => {
    await useSearchStore.getState().searchWithMode('存在しないP', 'producer');

    const state = useSearchStore.getState();
    expect(state.resolvedArtistId).toBeNull();
    expect(state.resolvedArtist).toBeNull();
    expect(state.results.map(item => item.id)).toEqual([100]);
    expect(backend.searchSongsBackend).toHaveBeenLastCalledWith(expect.objectContaining({ query: '存在しないP' }));
  });

  it('combines every voicebank of a vocalist with Any and drops them when the mode changes', async () => {
    api.searchVocalistsByName.mockResolvedValue([
      artist(1, '初音ミク', 'Vocaloid'),
      artist(2, '初音ミク V3 (Solid)', 'Vocaloid'),
      artist(3, '初音ミクオリジナル', 'Vocaloid'),
    ]);

    await useSearchStore.getState().searchWithMode('初音ミク', 'vocalist');

    let state = useSearchStore.getState();
    expect(state.query).toBe('');
    expect(state.vocalistFilters.map(filter => filter.id)).toEqual([1, 2]);
    expect(state.vocalistFilters.every(filter => filter.variantGroup === '初音ミク')).toBe(true);
    expect(state.vocalistMatchMode).toBe('Any');
    expect(state.modeVocalistIds).toEqual([1, 2]);

    // The mode's own vocalists are the query: clearing the conditions keeps them.
    useSearchStore.getState().setVocalistFilters([...state.vocalistFilters, { id: 9, name: '重音テト' }]);
    useSearchStore.getState().clearSearchConditions();
    expect(useSearchStore.getState().vocalistFilters.map(filter => filter.id)).toEqual([1, 2]);

    await useSearchStore.getState().searchWithMode('初音ミク', 'all');
    state = useSearchStore.getState();
    expect(state.query).toBe('初音ミク');
    expect(state.vocalistFilters).toEqual([]);
    expect(state.modeVocalistIds).toEqual([]);
  });

  it('shows the producer for すべて when the words name a producer and no title matches exactly', async () => {
    api.findArtistByName.mockResolvedValue(artist(9, 'ハチ'));

    await useSearchStore.getState().searchWithMode('ハチ');

    const state = useSearchStore.getState();
    expect(state.resolvedArtist).toEqual({ id: 9, name: 'ハチ', artistType: 'Producer' });
    expect(state.results.map(item => item.id)).toEqual([200]);
  });

  it('shows an exact title without waiting for the artist lookup, which other titles still need', async () => {
    let answer: (found: Artist | null) => void = () => {};
    api.findArtistByName.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    backend.searchSongsBackend.mockImplementation(async params => (
      Array.isArray(params.artistIds)
        ? { items: [song(200, 'Producer song')], totalCount: 61 }
        : { items: [song(100, 'シャルル')], totalCount: 201 }
    ));

    await useSearchStore.getState().searchWithMode('シャルル');
    expect(useSearchStore.getState()).toMatchObject({
      results: [{ id: 100 }], totalCount: 201, resolvedArtistId: null, resolvedArtist: null, isLoading: false,
    });

    const other = useSearchStore.getState().searchWithMode('シャル');
    await new Promise(resolve => setTimeout(resolve));
    expect(useSearchStore.getState()).toMatchObject({ results: [], isLoading: true });
    answer(artist(9, 'シャル'));
    await other;
    expect(useSearchStore.getState()).toMatchObject({ results: [{ id: 200 }], resolvedArtistId: 9, isLoading: false });
  });

  it('keeps the newer search when an older exact title answers late', async () => {
    let answerOld: (page: { items: Song[]; totalCount: number }) => void = () => {};
    backend.searchSongsBackend.mockImplementation(async params => (params.query === '古い曲'
      ? new Promise(resolve => { answerOld = resolve; })
      : { items: [song(2, '新しい曲')], totalCount: 1 }));
    const old = useSearchStore.getState().searchWithMode('古い曲');
    await useSearchStore.getState().searchWithMode('新しい曲');
    answerOld({ items: [song(1, '古い曲')], totalCount: 1 });
    await old;
    expect(useSearchStore.getState()).toMatchObject({ query: '新しい曲', results: [{ id: 2 }], isLoading: false });
  });

  it('shows the well-known producer when the exact match has next to no songs', async () => {
    api.findArtistByName.mockResolvedValue(artist(7, 'DeCO'));
    api.findBetterKnownNamesake.mockResolvedValue(artist(45, 'DECO*27'));
    backend.searchSongsBackend.mockImplementation(async params => {
      if (!Array.isArray(params.artistIds)) return { items: [song(100, 'Title song')], totalCount: 201 };
      return params.artistIds[0] === 45
        ? { items: [song(300, 'Known song')], totalCount: 300 }
        : { items: [song(301, 'Rare song')], totalCount: 2 };
    });

    await useSearchStore.getState().searchWithMode('deco');

    const state = useSearchStore.getState();
    expect(state.resolvedArtistId).toBe(45);
    expect(state.resolvedArtist).toEqual({ id: 45, name: 'DECO*27', artistType: 'Producer' });
    expect(state.results.map(item => item.id)).toEqual([300]);
    expect(state.totalCount).toBe(300);
  });

  it('keeps an exact producer with enough songs without another lookup', async () => {
    api.findArtistByName.mockResolvedValue(artist(9, 'ハチ'));
    await useSearchStore.getState().searchWithMode('ハチ');
    expect(api.findBetterKnownNamesake).not.toHaveBeenCalled();
    expect(useSearchStore.getState().resolvedArtistId).toBe(9);
  });

  it('keys artist pages by id and role', async () => {
    await useSearchStore.getState().searchArtistFromUrl(42, 'Illustrator name', 'Illustrator', 'key-2');

    const state = useSearchStore.getState();
    expect(state.urlSearchKey).toBe(artistSearchKey(42, 'Illustrator'));
    expect(state.artistRole).toBe('Illustrator');
    expect(state.resolvedArtist).toEqual({ id: 42, name: 'Illustrator name' });
    expect(backend.searchSongsBackend).toHaveBeenLastCalledWith(expect.objectContaining({ artistIds: [42], artistRole: 'Illustrator' }));
  });

  it('keeps a URL search URL-driven when the dialog applies, and marks query-less searches as advanced', async () => {
    await useSearchStore.getState().searchWithMode('シャルル');
    await useSearchStore.getState().applyAdvancedSearch();
    expect(useSearchStore.getState().searchOrigin).toBe('url');

    useSearchStore.getState().reset();
    useSearchStore.getState().setAdvancedFilters({ lyricsQuery: '夜' });
    await useSearchStore.getState().applyAdvancedSearch();
    expect(useSearchStore.getState().searchOrigin).toBe('advanced');
    expect(useSearchStore.getState().urlSearchKey).toBeNull();
  });

  it('says 検索できませんでした for a failed keyword search, although its default sort goes through the backend', async () => {
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 503'));

    await useSearchStore.getState().searchWithMode('ハチ');

    expect(useSearchStore.getState().sort).toBe('TotalViews');
    expect(useSearchStore.getState().error).toBe(SEARCH_FAILED_ERROR);
  });

  it('does not ask VocaDB instead when our API only refuses too many requests', async () => {
    api.searchSongs.mockResolvedValue({ items: [song(7, 'VocaDB song')], totalCount: 1 });
    backend.searchSongsBackend.mockRejectedValue(new ApiQuotaError());

    await useSearchStore.getState().searchWithMode('ハチ');

    expect(api.searchSongs).not.toHaveBeenCalled();
    expect(useSearchStore.getState()).toMatchObject({ results: [], error: SEARCH_FAILED_ERROR });

    // Any other failure still falls back to VocaDB.
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 503'));
    await useSearchStore.getState().searchWithMode('ハチ');
    expect(useSearchStore.getState()).toMatchObject({ results: [song(7, 'VocaDB song')], error: null });
  });

  it('says いまは詳細検索を使えません only when advanced-search conditions were used', async () => {
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 503'));

    useSearchStore.getState().setAdvancedFilters({ lyricsQuery: '夜' });
    await useSearchStore.getState().applyAdvancedSearch();
    expect(useSearchStore.getState().error).toBe(ADVANCED_SEARCH_UNAVAILABLE_ERROR);

    useSearchStore.getState().reset();
    await useSearchStore.getState().searchArtistFromUrl(42, 'Illustrator name', 'Illustrator', 'key-3');
    expect(useSearchStore.getState().error).toBe(ADVANCED_SEARCH_UNAVAILABLE_ERROR);

    useSearchStore.getState().reset();
    await useSearchStore.getState().searchArtistFromUrl(42, 'Producer name', undefined, 'key-4');
    expect(useSearchStore.getState().error).toBe(SEARCH_FAILED_ERROR);
  });

  it('treats store calls from outside the URL flow as direct searches', () => {
    useSearchStore.getState().setQuery('old flow');
    expect(useSearchStore.getState().searchOrigin).toBe('direct');
    expect(useSearchStore.getState().urlSearchKey).toBeNull();

    useSearchStore.getState().reset();
    expect(useSearchStore.getState().searchOrigin).toBeNull();
    expect(useSearchStore.getState().searchType).toBe('all');
  });
});

describe('paging, order and fallback', () => {
  const ids = () => useSearchStore.getState().results.map(item => item.id);
  const range = (from: number, count: number) => Array.from({ length: count }, (_, index) => song(from + index, `曲${from + index}`));
  /** A server that already sorts its songs and pages them by offset. */
  const pages = (songs: Song[]) => async (params: Record<string, unknown>) => ({
    items: songs.slice(Number(params.start), Number(params.start) + Number(params.maxResults)),
    totalCount: songs.length,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useSearchStore.getState().reset();
    useSearchStore.getState().setVocalistMatchMode('All');
    api.findArtistByName.mockResolvedValue(null);
    api.searchSongs.mockRejectedValue(new Error('VocaDB is down'));
  });

  it.each([
    ['several voicebanks', 'Any', [{ id: 1, name: '初音ミク' }, { id: 2, name: '初音ミク V3' }]],
    ['one voicebank', 'All', [{ id: 1, name: '初音ミク' }]],
  ] as const)('keeps the server order of an ascending singer search (%s)', async (_, mode, vocalists) => {
    backend.searchSongsBackend.mockImplementation(pages(range(1, 30)));
    // VocaDB has no direction: it answers newest first.
    api.searchSongs.mockImplementation(pages(range(1, 30).reverse()));
    const store = useSearchStore.getState();
    store.setSort('PublishDate');
    store.setSortOrder('asc');
    store.setVocalistFilters([...vocalists]);
    store.setVocalistMatchMode(mode);

    await store.search();
    expect(ids()).toEqual(range(1, 24).map(item => item.id));
    await store.loadMore();
    expect(ids()).toEqual(range(1, 30).map(item => item.id));
  });

  it('loads every このボーカルだけ match and stops at the end', async () => {
    const singer = (id: number) => ({ id, categories: 'Vocalist', artist: { id, name: `歌手${id}` } });
    // Every second song has a third singer; 60 of the 120 match.
    const songs = range(1, 120).map((item, index) => ({
      ...item, artists: [singer(14), singer(15), ...(index % 2 ? [singer(16)] : [])],
    }) as unknown as Song);
    backend.searchSongsBackend.mockImplementation(pages(songs));
    const store = useSearchStore.getState();
    store.setVocalistFilters([{ id: 14, name: '歌手14' }, { id: 15, name: '歌手15' }]);
    store.setVocalistMatchMode('Exact');

    await store.search();
    const counts = [];
    for (let page = 0; page < 4; page++) {
      counts.push([ids().length, useSearchStore.getState().totalCount]);
      await store.loadMore();
    }
    expect(counts).toEqual([[24, 25], [48, 49], [60, 60], [60, 60]]);
  });

  it('drops songs already listed, keeps the page offsets and ends at the listed songs', async () => {
    // Songs 23 and 24 come again at the start of the second page.
    const songs = [...range(1, 24), ...range(23, 24), ...range(47, 6)];
    backend.searchSongsBackend.mockImplementation(pages(songs));
    const store = useSearchStore.getState();
    await store.searchWithMode('桜', 'song');
    await store.loadMore();
    expect(ids()).toHaveLength(46);
    expect(useSearchStore.getState().totalCount).toBe(54);
    await store.loadMore();

    expect(backend.searchSongsBackend.mock.calls.map(([params]) => params.start)).toEqual([0, 24, 48]);
    expect(ids()).toEqual(range(1, 52).map(item => item.id));
    // Nothing is left to load, so the count follows and the page stops asking.
    expect(useSearchStore.getState().totalCount).toBe(52);
  });

  it.each(['all', 'song', 'artist'] as const)('lists the songs of VocaDB when the home server is down (%s)', async type => {
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 502'));
    api.searchSongs.mockImplementation(pages(range(1, 30)));
    const store = useSearchStore.getState();
    await (type === 'artist' ? store.searchArtistFromUrl(5, 'wowaka') : store.searchWithMode('桜', type));

    expect(useSearchStore.getState()).toMatchObject({ sort: 'TotalViews', totalCount: 30, error: null });
    expect(api.searchSongs).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'FavoritedTimes' }));

    // The server is back, but its order differs: the rest still comes from VocaDB.
    backend.searchSongsBackend.mockImplementation(pages(range(500, 30)));
    await store.loadMore();
    expect(ids()).toEqual(range(1, 30).map(item => item.id));
  });

  it('does not continue a 再生数順 list with the VocaDB order, nor replace a search VocaDB cannot do', async () => {
    backend.searchSongsBackend.mockImplementation(pages(range(1, 30)));
    api.searchSongs.mockImplementation(pages(range(500, 30)));
    const store = useSearchStore.getState();
    await store.searchWithMode('桜', 'song');
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 502'));
    await store.loadMore();
    expect(ids()).toHaveLength(24);
    expect(useSearchStore.getState().error).toBe(SEARCH_FAILED_ERROR);

    store.setSortOrder('asc');
    await store.search();
    expect(useSearchStore.getState()).toMatchObject({ results: [], error: SEARCH_FAILED_ERROR });
    expect(api.searchSongs).not.toHaveBeenCalled();
  });

  it('asks for song cards only, for every page of the results', async () => {
    backend.searchSongsBackend.mockImplementation(pages(range(1, 60)));
    const store = useSearchStore.getState();
    await store.searchWithMode('桜');
    await store.loadMore();
    await store.searchArtistFromUrl(5, 'wowaka');
    store.setVocalistFilters([{ id: 1, name: '初音ミク' }]);
    store.setVocalistMatchMode('Exact');
    await store.search();
    expect(backend.searchSongsBackend.mock.calls.length).toBeGreaterThanOrEqual(4);
    for (const [params] of backend.searchSongsBackend.mock.calls) expect(params).toMatchObject({ compactCards: true });
  });

  it('shows the songs of the home server when VocaDB is down', async () => {
    api.findArtistByName.mockRejectedValue(new Error('API Error 503'));
    backend.searchSongsBackend.mockImplementation(pages(range(1, 3)));
    const store = useSearchStore.getState();
    await store.searchWithMode('桜');
    expect(ids()).toEqual([1, 2, 3]);
    expect(useSearchStore.getState().error).toBeNull();

    // With a vocalist filter the songs would no longer have anything to do with the words.
    store.setVocalistFilters([{ id: 1, name: '初音ミク' }]);
    await store.search();
    expect(useSearchStore.getState()).toMatchObject({ results: [], error: ADVANCED_SEARCH_UNAVAILABLE_ERROR });

    // An artist that is already chosen needs no lookup.
    await store.searchArtistFromUrl(5, 'wowaka');
    store.setVocalistFilters([{ id: 1, name: '初音ミク' }]);
    await store.search();
    expect(backend.searchSongsBackend).toHaveBeenLastCalledWith(expect.objectContaining({ artistIds: [5, 1] }));
    expect(ids()).toEqual([1, 2, 3]);
    expect(useSearchStore.getState().error).toBeNull();
  });

  it('keeps loading the newer search from VocaDB when an older one answers late', async () => {
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 502'));
    let answerOld: (page: { items: Song[]; totalCount: number }) => void = () => {};
    api.searchSongs.mockImplementation(async params => (params.query === '古い'
      ? new Promise(resolve => { answerOld = resolve; })
      : pages(range(1, 60))(params)));
    const store = useSearchStore.getState();
    const old = store.searchWithMode('古い', 'song');
    await vi.waitFor(() => expect(api.searchSongs).toHaveBeenCalled());
    await store.searchWithMode('新しい', 'song');
    answerOld({ items: range(500, 24), totalCount: 60 });
    await old;

    await store.loadMore();
    expect(ids()).toEqual(range(1, 48).map(item => item.id));
    expect(useSearchStore.getState().error).toBeNull();
  });

  it.each(['producer', 'namesake'] as const)('asks for no songs of an older search once a newer one began (%s)', async step => {
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 502'));
    api.searchSongs.mockImplementation(async params => pages(range(1, params.artistIds ? 3 : 60))(params));
    let answer: (found: Artist | null) => void = () => {};
    const waiting = () => new Promise<Artist | null>(resolve => { answer = resolve; });
    if (step === 'producer') api.findArtistByName.mockImplementationOnce(waiting);
    else {
      api.findArtistByName.mockResolvedValueOnce(artist(5, '古いP'));
      api.findBetterKnownNamesake.mockImplementationOnce(waiting);
    }
    const store = useSearchStore.getState();
    const old = store.searchWithMode('古い');
    await vi.waitFor(() => expect(step === 'producer' ? api.findArtistByName : api.findBetterKnownNamesake).toHaveBeenCalled());
    await store.searchWithMode('新しい', 'song');
    api.searchSongs.mockClear();
    answer(artist(6, '古いP'));
    await old;
    expect(api.searchSongs).not.toHaveBeenCalled();

    await store.loadMore();
    expect(ids()).toEqual(range(1, 48).map(item => item.id));
  });

  it.each([['PublishDate', 'asc'], ['Name', 'asc'], ['Name', 'desc']] as const)('does not replace the %s %s order with the one of VocaDB', async (sort, order) => {
    backend.searchSongsBackend.mockRejectedValue(new Error('HTTP 502'));
    api.searchSongs.mockImplementation(pages(range(1, 60)));
    const store = useSearchStore.getState();
    store.setSort(sort);
    store.setSortOrder(order);
    for (const search of [
      () => store.searchWithMode('桜', 'song'),
      () => store.searchWithMode('桜'),
      () => store.searchArtistFromUrl(5, 'wowaka'),
    ]) {
      await search();
      expect(useSearchStore.getState()).toMatchObject({ results: [], error: SEARCH_FAILED_ERROR });
    }
    expect(api.searchSongs).not.toHaveBeenCalled();
  });
});

describe('search model messages and ranges', () => {
  it('never shows internal causes', () => {
    expect(getSearchErrorMessage(new Error('HTTP 503 from SBC'), true)).toBe(ADVANCED_SEARCH_UNAVAILABLE_ERROR);
    expect(getSearchErrorMessage(new Error('HTTP 500'), false)).toBe(SEARCH_FAILED_ERROR);
  });

  it('reports range errors per field', () => {
    expect(getAdvancedRangeErrors({ ...DEFAULT_ADVANCED_FILTERS, bpmFrom: '180', bpmTo: '90' })).toEqual({ bpm: 'order' });
    expect(getAdvancedRangeErrors({ ...DEFAULT_ADVANCED_FILTERS, bpmFrom: '10' })).toEqual({ bpm: 'bounds' });
    expect(getAdvancedRangeErrors({ ...DEFAULT_ADVANCED_FILTERS, publishYearFrom: '2007', publishYearTo: '2012' })).toEqual({});
  });
});
