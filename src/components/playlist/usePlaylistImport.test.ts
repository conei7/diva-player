import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadYouTubePlaylist, playlistImportFailure } from './usePlaylistImport';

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

function answer(handler: (url: string) => unknown) {
  const fetchMock = vi.fn(async (url: string) => handler(url));
  vi.stubGlobal('fetch', fetchMock);
  return () => fetchMock.mock.calls.map(([url]) => url);
}

describe('loading a YouTube playlist to import', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes the SBC copy for a one-time import, without forcing a refresh', async () => {
    const requested = answer(() => json(sbcResponse));

    const result = await loadYouTubePlaylist('PLdivatest01', false, new AbortController().signal);

    expect(requested()).toEqual([expect.stringMatching(/\/api\/youtube\/playlists\/PLdivatest01\/songs$/)]);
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

  it('refreshes a synced import through the SBC', async () => {
    const requested = answer(() => json(sbcResponse));

    const result = await loadYouTubePlaylist('PLdivatest01', true, new AbortController().signal);

    expect(requested()).toEqual([expect.stringMatching(/\/songs\?refresh=true$/)]);
    expect(result.loadedForSync).toBe(true);
  });

  it.each([[404, 'not-found'], [503, 'failed']] as const)('fails at once after one request (%i)', async (status, reason) => {
    const requested = answer(() => json('failed', status));

    const error = await loadYouTubePlaylist('PLdivatest01', false, new AbortController().signal).catch(failure => failure);

    expect(playlistImportFailure(error)).toBe(reason);
    expect(requested()).toHaveLength(1);
  });
});
