import type { Song } from '../types/vocadb';
import type { RequestPriority } from '../utils/requestScheduler';
import { searchSongsBackend } from '../search/searchBackendClient';

export interface FavoriteProducerSongsOptions {
  start?: number;
  count?: number;
  excludeSongId?: number;
  priority?: RequestPriority;
}

/**
 * A followed producer's most favorited songs, read from the SBC the way Home's
 * フォロー中 reads them. /api/recommend/producer ranks the seed song's own
 * producers and ignores any other producer, and VocaDB's public API takes
 * seconds per producer while it holds one of the API request slots.
 */
export async function getFavoriteProducerSongs(
  producerId: number,
  { start = 0, count = 20, excludeSongId, priority = 'normal' }: FavoriteProducerSongsOptions = {},
): Promise<Song[]> {
  try {
    const { items } = await searchSongsBackend({
      artistIds: [producerId],
      sort: 'FavoritedTimes',
      sortOrder: 'desc',
      start,
      maxResults: count,
      discoveryOnly: true,
      compactCards: true,
      includeTotal: false,
      priority,
    });
    return excludeSongId === undefined ? items : items.filter(song => song.id !== excludeSongId);
  } catch {
    return [];
  }
}
