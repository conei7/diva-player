import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractNicoPlaylistSource, fetchNicoPlaylistSongs, normalizeNicoPlaylistUrl } from './nicoPlaylist';

describe('NicoNico playlist URL handling', () => {
  it('accepts public mylist and series URLs', () => {
    expect(extractNicoPlaylistSource('https://www.nicovideo.jp/mylist/26375614')).toEqual({ kind: 'mylist', id: '26375614' });
    expect(extractNicoPlaylistSource('https://sp.nicovideo.jp/series/359827?ref=x')).toEqual({ kind: 'series', id: '359827' });
    expect(extractNicoPlaylistSource('mylist:26375614')).toEqual({ kind: 'mylist', id: '26375614' });
  });

  it('rejects video URLs and lookalike hosts', () => {
    expect(extractNicoPlaylistSource('https://www.nicovideo.jp/watch/sm9')).toBeNull();
    expect(extractNicoPlaylistSource('https://nicovideo.jp.example.com/mylist/1')).toBeNull();
  });

  it('normalizes the public URL', () => {
    expect(normalizeNicoPlaylistUrl({ kind: 'series', id: '359827' })).toBe('https://www.nicovideo.jp/series/359827');
  });
});

describe('NicoNico playlist request failures', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([[403, 404], [404, 404], [502, undefined]])('marks a private or missing list, not an outage (%i)', async (status, cause) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('failed', { status })));

    const error = await fetchNicoPlaylistSongs({ kind: 'mylist', id: '1' }).catch(failure => failure);

    expect(error).toBeInstanceOf(Error);
    expect(error.cause).toBe(cause);
  });
});
