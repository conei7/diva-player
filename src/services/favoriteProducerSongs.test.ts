import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '../types/vocadb';

const searchSongsBackend = vi.fn();
vi.mock('../search/searchBackendClient', () => ({ searchSongsBackend }));

const { getFavoriteProducerSongs } = await import('./favoriteProducerSongs');

function song(id: number): Song {
  return { id, name: `song ${id}` } as Song;
}

describe('getFavoriteProducerSongs', () => {
  afterEach(() => {
    searchSongsBackend.mockReset();
  });

  it('asks the SBC for the producer named, most favorited first, without the open song', async () => {
    searchSongsBackend.mockResolvedValue({ items: [song(1), song(2), song(3)], totalCount: 3 });

    const songs = await getFavoriteProducerSongs(42, { start: 12, count: 24, excludeSongId: 2, priority: 'foreground' });

    expect(songs.map(item => item.id)).toEqual([1, 3]);
    expect(searchSongsBackend).toHaveBeenCalledWith({
      artistIds: [42],
      sort: 'FavoritedTimes',
      sortOrder: 'desc',
      start: 12,
      maxResults: 24,
      discoveryOnly: true,
      compactCards: true,
      includeTotal: false,
      priority: 'foreground',
    });
  });

  it('gives an empty list when the SBC search fails', async () => {
    searchSongsBackend.mockRejectedValue(new Error('Search failed'));

    await expect(getFavoriteProducerSongs(42)).resolves.toEqual([]);
  });
});
