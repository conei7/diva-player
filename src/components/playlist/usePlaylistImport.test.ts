import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadYouTubePlaylist } from './usePlaylistImport';

const sbcResponse = {
  playlistId: 'PLdivatest01',
  title: ' Cached list ',
  videoCount: 3,
  matchedCount: 1,
  unmatchedVideoIds: ['vid-b', 'vid-c'],
  songs: [{ id: 101, name: 'from the SBC' }],
  sourceFetchedAt: '2026-12-12T00:00:00Z',
  stale: false,
  truncated: false,
};

function json(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

function routes(handlers: { sbc?: (url: string) => unknown; invidious?: (url: string) => unknown; vocadb?: (url: string) => unknown }) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes('/api/youtube/playlists/')) return handlers.sbc ? handlers.sbc(url) : json('', 500);
    if (url.includes('/invidious-api/')) return handlers.invidious ? handlers.invidious(url) : json('', 403);
    if (url.includes('vocadb.net/api/songs/byPv')) return handlers.vocadb ? handlers.vocadb(url) : json(null);
    throw new Error(`unexpected request ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const requested = (fetchMock: ReturnType<typeof routes>, part: string) =>
  fetchMock.mock.calls.map(([url]) => url).filter(url => url.includes(part));

describe('loading a YouTube playlist to import', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes the SBC copy for a one-time import, without forcing a refresh or asking Invidious', async () => {
    const fetchMock = routes({ sbc: () => json(sbcResponse) });

    const result = await loadYouTubePlaylist('PLdivatest01', false, new AbortController().signal);

    expect(requested(fetchMock, '/api/youtube/playlists/')).toEqual([
      expect.stringMatching(/\/api\/youtube\/playlists\/PLdivatest01\/songs$/),
    ]);
    expect(requested(fetchMock, '/invidious-api/')).toEqual([]);
    expect(result).toMatchObject({
      service: 'youtube',
      loadedForSync: false,
      title: 'Cached list',
      videoCount: 3,
      songs: [{ id: 101 }],
      unmatchedVideoIds: ['vid-b', 'vid-c'],
      youtube: sbcResponse,
    });
  });

  it('falls back to Invidious and VocaDB when the SBC cannot answer', async () => {
    const fetchMock = routes({
      sbc: () => json('YouTube playlist daily allowance is exhausted', 503),
      invidious: url => (url.endsWith('page=1')
        ? json({ title: 'Invidious list', videos: [{ videoId: 'vid-a' }, { videoId: 'vid-b' }, { videoId: 'vid-a' }, { videoId: 'vid-c' }] })
        : json({ videos: [] })),
      vocadb: url => {
        if (url.includes('pvId=vid-a')) return json({ id: 201, songType: 'Original' });
        if (url.includes('pvId=vid-b')) return json({ id: 202, songType: 'MusicPV' });
        return json(null);
      },
    });
    const progress: { done: number; total: number }[] = [];

    const result = await loadYouTubePlaylist('PLdivatest01', false, new AbortController().signal, step => progress.push(step));

    expect(requested(fetchMock, '/invidious-api/')).toHaveLength(2);
    expect(result).toMatchObject({
      loadedForSync: false,
      title: 'Invidious list',
      videoCount: 3,
      songs: [{ id: 201 }],
      unmatchedVideoIds: ['vid-b', 'vid-c'],
      stale: false,
    });
    expect(result.youtube).toBeUndefined();
    expect(progress).toEqual([{ done: 0, total: 3 }, { done: 3, total: 3 }]);
  });

  it('refreshes a synced import through the SBC and does not fall back', async () => {
    const fetchMock = routes({ sbc: () => json('upstream failed', 502) });

    await expect(loadYouTubePlaylist('PLdivatest01', true, new AbortController().signal)).rejects.toThrow();

    expect(requested(fetchMock, '/api/youtube/playlists/')).toEqual([
      expect.stringMatching(/\/songs\?refresh=true$/),
    ]);
    expect(requested(fetchMock, '/invidious-api/')).toEqual([]);
  });

  it('stops without falling back when the import is canceled during the SBC request', async () => {
    const controller = new AbortController();
    const fetchMock = routes({
      sbc: () => {
        controller.abort();
        throw new DOMException('aborted', 'AbortError');
      },
    });

    await expect(loadYouTubePlaylist('PLdivatest01', false, controller.signal)).rejects.toThrow();

    expect(requested(fetchMock, '/invidious-api/')).toEqual([]);
  });
});
