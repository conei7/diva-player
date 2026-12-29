import { describe, expect, it } from 'vitest';
import type { Song } from '../types/vocadb';
import { sortPlaylistEntries, type PlaylistEntry } from './playlistSorting';

function song(id: number, name: string, artistString: string, publishDate: string): Song {
  return {
    id, name, artistString, publishDate,
    defaultName: name,
    defaultNameLanguage: 'Japanese',
    createDate: '2026-01-01',
    favoritedTimes: 0,
    lengthSeconds: 120,
    pvServices: 'Youtube',
    ratingScore: 0,
    songType: 'Original',
    status: 'Finished',
    version: 1,
  };
}

describe('playlist display sorting', () => {
  const addedOrder = [
    song(1, 'C', 'P3', '2024-01-01'),
    song(2, 'A', 'P1', '2026-01-01'),
    song(3, 'B', 'P2', '2025-01-01'),
  ].map((item, index) => ({ song: item, index }));
  const ids = (entries: PlaylistEntry[]) => entries.map(entry => entry.song.id);

  it('can return to the stored addition order after another display sort', () => {
    expect(ids(sortPlaylistEntries(addedOrder, 'name'))).toEqual([2, 3, 1]);
    expect(ids(sortPlaylistEntries(addedOrder, 'addedOrder'))).toEqual([1, 2, 3]);
    expect(ids(addedOrder)).toEqual([1, 2, 3]);
  });

  it('sorts publish dates newest first', () => {
    expect(ids(sortPlaylistEntries(addedOrder, 'publishDate'))).toEqual([2, 3, 1]);
  });

  it('keeps the saved position of each row, including both copies of a duplicate', () => {
    const entries = [...addedOrder, { ...addedOrder[1], index: 3 }];
    expect(sortPlaylistEntries(entries, 'name').map(entry => entry.index)).toEqual([1, 3, 2, 0]);
    expect(sortPlaylistEntries(entries, 'addedOrder').map(entry => entry.index)).toEqual([0, 1, 2, 3]);
  });
});
