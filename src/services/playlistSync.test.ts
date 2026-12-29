import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchYouTubePlaylistSongs } from '../api/youtubePlaylist';
import { fetchNicoPlaylistSongs } from '../api/nicoPlaylist';
import { usePlaylistStore } from '../stores/playlistStore';
import { syncYouTubePlaylist } from './youtubePlaylistSync';
import { syncNicoPlaylist } from './nicoPlaylistSync';

vi.mock('../api/youtubePlaylist', () => ({ fetchYouTubePlaylistSongs: vi.fn() }));
vi.mock('../api/nicoPlaylist', () => ({ fetchNicoPlaylistSongs: vi.fn() }));

function createLocalStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
}

const song = { id: 2, name: '同期後の曲' } as never;
const oldSong = { id: 1, name: '同期前の曲' } as never;
const youtubeResponse = {
  playlistId: 'PL1234567890', title: 'YouTube', videoCount: 1, matchedCount: 1,
  unmatchedVideoIds: [], songs: [song], sourceFetchedAt: new Date().toISOString(), stale: false, truncated: false,
};
const nicoResponse = {
  sourceKind: 'mylist' as const, sourceId: '12345678', title: 'Nico', videoCount: 1, matchedCount: 1,
  unmatchedVideoIds: [], songs: [song], sourceFetchedAt: new Date().toISOString(), stale: false, truncated: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve: (value: T) => resolve(value) };
}

describe('external playlist sync race handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', createLocalStorage());
    usePlaylistStore.setState({ playlists: [], folders: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    usePlaylistStore.setState({ playlists: [], folders: [] });
  });

  it('skips a YouTube response after the link is removed', async () => {
    const pending = deferred<typeof youtubeResponse>();
    vi.mocked(fetchYouTubePlaylistSongs).mockReturnValue(pending.promise);
    const sync = {
      playlistId: 'PL1234567890', sourceUrl: 'https://www.youtube.com/playlist?list=PL1234567890',
      enabled: true, intervalHours: 24,
    } as const;
    const playlist = (await usePlaylistStore.getState().createYouTubeLinkedPlaylist('YT', [], sync));
    const result = syncYouTubePlaylist(playlist, { refresh: true });
    await vi.waitFor(() => expect(fetchYouTubePlaylistSongs).toHaveBeenCalledOnce());

    expect((await usePlaylistStore.getState().unlinkYouTubeSync(playlist.id))).toBe(true);
    pending.resolve(youtubeResponse);

    await expect(result).resolves.toBe('skipped');
    expect(usePlaylistStore.getState().playlists.find(item => item.id === playlist.id)?.songs).toEqual([]);
    expect(usePlaylistStore.getState().playlists.find(item => item.id === playlist.id)?.youtubeSync).toBeUndefined();
  });

  it('skips an old YouTube response after the same source is linked again', async () => {
    const pending = deferred<typeof youtubeResponse>();
    vi.mocked(fetchYouTubePlaylistSongs).mockReturnValue(pending.promise);
    const sync = {
      playlistId: 'PL1234567890', sourceUrl: 'https://www.youtube.com/playlist?list=PL1234567890',
      enabled: true, intervalHours: 24,
    } as const;
    const playlist = (await usePlaylistStore.getState().createYouTubeLinkedPlaylist('YT', [], sync));
    const result = syncYouTubePlaylist(playlist, { refresh: true });
    await vi.waitFor(() => expect(fetchYouTubePlaylistSongs).toHaveBeenCalledOnce());

    expect((await usePlaylistStore.getState().unlinkYouTubeSync(playlist.id))).toBe(true);
    usePlaylistStore.setState({ playlists: usePlaylistStore.getState().playlists.map(item => item.id === playlist.id
      ? { ...item, youtubeSync: { ...sync } }
      : item) });
    pending.resolve(youtubeResponse);

    await expect(result).resolves.toBe('skipped');
    expect(usePlaylistStore.getState().playlists.find(item => item.id === playlist.id)?.songs).toEqual([]);
  });

  it('skips a Nico response after the playlist is deleted', async () => {
    const pending = deferred<typeof nicoResponse>();
    vi.mocked(fetchNicoPlaylistSongs).mockReturnValue(pending.promise);
    const sync = {
      sourceKind: 'mylist', sourceId: '12345678', sourceUrl: 'https://www.nicovideo.jp/mylist/12345678',
      enabled: true, intervalHours: 24,
    } as const;
    const playlist = (await usePlaylistStore.getState().createNicoLinkedPlaylist('Nico', [], sync));
    const result = syncNicoPlaylist(playlist, { refresh: true });
    await vi.waitFor(() => expect(fetchNicoPlaylistSongs).toHaveBeenCalledOnce());

    expect((await usePlaylistStore.getState().deletePlaylist(playlist.id))).not.toBeNull();
    pending.resolve(nicoResponse);

    await expect(result).resolves.toBe('skipped');
    expect(usePlaylistStore.getState().playlists.some(item => item.id === playlist.id)).toBe(false);
  });

  it('discards an old Nico response after its source settings change', async () => {
    const pending = deferred<typeof nicoResponse>();
    vi.mocked(fetchNicoPlaylistSongs).mockReturnValue(pending.promise);
    const sync = {
      sourceKind: 'mylist', sourceId: '12345678', sourceUrl: 'https://www.nicovideo.jp/mylist/12345678',
      enabled: true, intervalHours: 24,
    } as const;
    const playlist = (await usePlaylistStore.getState().createNicoLinkedPlaylist('Nico', [], sync));
    const result = syncNicoPlaylist(playlist, { refresh: true });
    await vi.waitFor(() => expect(fetchNicoPlaylistSongs).toHaveBeenCalledOnce());

    const current = usePlaylistStore.getState().playlists.find(item => item.id === playlist.id)!;
    usePlaylistStore.setState({ playlists: usePlaylistStore.getState().playlists.map(item => item.id === playlist.id
      ? { ...item, nicoSync: { ...item.nicoSync!, sourceId: '87654321' } }
      : item) });
    pending.resolve(nicoResponse);

    await expect(result).resolves.toBe('skipped');
    expect(usePlaylistStore.getState().playlists.find(item => item.id === current.id)?.songs).toEqual([]);
  });

  it('returns an error when fetched YouTube songs cannot be persisted', async () => {
    vi.mocked(fetchYouTubePlaylistSongs).mockResolvedValue(youtubeResponse);
    const sync = {
      playlistId: 'PL1234567890', sourceUrl: 'https://www.youtube.com/playlist?list=PL1234567890',
      enabled: true, intervalHours: 24,
    } as const;
    const playlist = (await usePlaylistStore.getState().createYouTubeLinkedPlaylist('YT', [], sync));
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => { throw new DOMException('storage full', 'QuotaExceededError'); },
      removeItem: () => undefined,
      key: () => null,
      length: 0,
    });

    await expect(syncYouTubePlaylist(playlist, { refresh: true })).resolves.toBe('error');
    expect(usePlaylistStore.getState().playlists.find(item => item.id === playlist.id)?.songs).toEqual([]);
  });
});

describe.each([
  {
    source: 'YouTube',
    field: 'youtubeSync' as const,
    link: { playlistId: 'PL1234567890', sourceUrl: 'https://www.youtube.com/playlist?list=PL1234567890' },
    fetchSongs: vi.mocked(fetchYouTubePlaylistSongs) as unknown as ReturnType<typeof vi.fn>,
    fetchedWith: 'PL1234567890' as unknown,
    response: youtubeResponse as object,
    create: (sync: object) => usePlaylistStore.getState().createYouTubeLinkedPlaylist('YT', [oldSong], sync as never),
    run: syncYouTubePlaylist,
  },
  {
    source: 'Nico',
    field: 'nicoSync' as const,
    link: { sourceKind: 'mylist', sourceId: '12345678', sourceUrl: 'https://www.nicovideo.jp/mylist/12345678' },
    fetchSongs: vi.mocked(fetchNicoPlaylistSongs) as unknown as ReturnType<typeof vi.fn>,
    fetchedWith: { kind: 'mylist', id: '12345678' } as unknown,
    response: nicoResponse as object,
    create: (sync: object) => usePlaylistStore.getState().createNicoLinkedPlaylist('Nico', [oldSong], sync as never),
    run: syncNicoPlaylist,
  },
])('$source playlist sync result', ({ field, link, fetchSongs, fetchedWith, response, create, run }) => {
  const now = Date.UTC(2026, 11, 30);
  const linked = { ...link, enabled: true, intervalHours: 24 };
  const saved = (id: string) => usePlaylistStore.getState().playlists.find(item => item.id === id)!;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', createLocalStorage());
    vi.spyOn(Date, 'now').mockReturnValue(now);
    usePlaylistStore.setState({ playlists: [], folders: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    usePlaylistStore.setState({ playlists: [], folders: [] });
  });

  it('saves the fetched songs and plans the next sync', async () => {
    fetchSongs.mockResolvedValue(response);
    const playlist = await create({ ...linked, lastStatus: 'error', lastError: '前回の失敗' });

    await expect(run(playlist, { refresh: true })).resolves.toBe('success');
    expect(fetchSongs).toHaveBeenCalledWith(fetchedWith, { refresh: true });
    expect(saved(playlist.id).songs).toEqual([song]);
    expect(saved(playlist.id)[field]).toEqual({
      ...linked,
      lastAttemptAt: now,
      lastSuccessfulAt: now,
      nextSyncAt: now + 24 * 60 * 60 * 1000,
      lastStatus: 'success',
      lastVideoCount: 1,
      lastMatchedCount: 1,
      lastUnmatchedCount: 0,
    });
  });

  it.each([
    { reason: 'videos without a song', change: { unmatchedVideoIds: ['x', 'y'] }, unmatched: 2 },
    { reason: 'a cut-off list', change: { truncated: true }, unmatched: 0 },
  ])('calls a sync with $reason partial', async ({ change, unmatched }) => {
    fetchSongs.mockResolvedValue({ ...response, ...change });
    const playlist = await create(linked);

    await expect(run(playlist)).resolves.toBe('partial');
    expect(saved(playlist.id).songs).toEqual([song]);
    expect(saved(playlist.id)[field]).toMatchObject({ lastStatus: 'partial', lastUnmatchedCount: unmatched });
  });

  it('keeps the songs and the last success when the fetch fails', async () => {
    fetchSongs.mockRejectedValue(new Error('取得できません'));
    const before = { ...linked, lastSuccessfulAt: 1, nextSyncAt: 2, lastStatus: 'success' };
    const playlist = await create(before);

    await expect(run(playlist)).resolves.toBe('error');
    expect(saved(playlist.id).songs).toEqual([oldSong]);
    expect(saved(playlist.id)[field]).toEqual({
      ...before, lastAttemptAt: now, lastStatus: 'error', lastError: '取得できません',
    });
  });

  it('fetches nothing before the next sync is due or when the link is off', async () => {
    const early = await create({ ...linked, nextSyncAt: now + 1 });
    await expect(run(early)).resolves.toBe('skipped');
    const off = await create({ ...linked, enabled: false });
    await expect(run(off, { refresh: true })).resolves.toBe('skipped');
    expect(fetchSongs).not.toHaveBeenCalled();
  });
});
