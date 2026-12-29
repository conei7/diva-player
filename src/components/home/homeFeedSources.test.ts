import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearDiscoveryEligibilityCache } from '../../api/vocadb';
import type { HistoryEntry } from '../../stores/historyStore';
import type { Song } from '../../types/vocadb';
import { fetchRecommendedHomePage } from './homeFeedSources';
import { newFeedVariation } from './homeFeedModel';

const song = (id: number) => ({
  id, name: `Song ${id}`, artistString: 'P', songType: 'Original', lengthSeconds: 180,
  artists: [
    { artist: { id: 10_000 + id, name: 'P', artistType: 'Producer' }, categories: 'Producer' },
    { artist: { id: 1, name: 'Miku', artistType: 'Vocaloid' }, categories: 'Vocalist' },
  ],
  pvs: [{ id, service: 'Youtube', pvId: `pv${id}`, pvType: 'Original', disabled: false }],
}) as unknown as Song;

describe('Home of a listener with a very large library', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearDiscoveryEligibilityCache();
  });

  it('sends the 5,000 most relevant songs in the one request and checks the rest separately', async () => {
    // 5,598 saved songs, the last one rated highest, and two played just now that are in no playlist.
    const saved = Array.from({ length: 5_598 }, (_, index) => song(index + 1));
    const played: HistoryEntry[] = [6_001, 6_002].map(id => ({ song: song(id), playedAt: Date.now() }));
    // One song of each group is excluded: 6001 in the one request, 5597 in the separate checks.
    const excluded = new Set([6_001, 5_597]);
    let homeFeed: { knownIds: number[] } | undefined;
    const checkedAlone: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://localhost');
      if (url.pathname.endsWith('/api/recommend/home-feed')) {
        homeFeed = JSON.parse(String(init?.body)) as { knownIds: number[] };
        return Response.json({
          seeds: [5_598],
          ineligibleIds: homeFeed.knownIds.filter(id => excluded.has(id)),
          recommendations: [{ seed: 5_598, ids: [9_001] }],
          audio: { seed: 5_598, ids: [] },
          cards: [song(9_001)],
        });
      }
      if (url.pathname.endsWith('/api/songs/discovery-eligibility')) {
        const ids = url.searchParams.get('ids')!.split(',').map(Number);
        checkedAlone.push(...ids);
        return Response.json({ items: ids.map(songId => ({ songId, discoveryEligible: !excluded.has(songId) })) });
      }
      return Response.json({ items: [], totalCount: 0 });
    }));

    const page = await fetchRecommendedHomePage({
      pageNum: 0,
      currentSong: null,
      entries: played,
      favoriteProducers: [],
      playlists: [{ id: 'saved', name: 'Saved', songs: saved, createdAt: 1, updatedAt: 1 }],
      ratings: { 5598: 5 },
      implicitFeedback: {},
      sourceSongIds: new Set(),
      variation: () => newFeedVariation('test'),
      recentSongs: [],
    });

    const together = homeFeed!.knownIds;
    expect(together).toHaveLength(5_000);
    expect(new Set(together.slice(0, 3))).toEqual(new Set([5_598, 6_001, 6_002]));
    expect(checkedAlone).toHaveLength(600);
    expect(new Set([...together, ...checkedAlone]).size).toBe(5_600);
    const shown = page.items.map(item => item.id);
    expect(shown).toContain(9_001);
    expect(shown.filter(id => excluded.has(id))).toEqual([]);
  });
});
