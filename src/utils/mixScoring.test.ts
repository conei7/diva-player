import { describe, expect, it } from 'vitest';
import type { Song } from '../types/vocadb';
import { getAutoQueueFamiliarityBias, getAutoQueueMixProgress } from './autoQueuePolicy';
import { rerankRecommendationCandidatesDetailed } from './recommendationReranking';
import { rankKnownSongs, type ImplicitSongFeedbackLike } from './recommendationScoring';
import {
  buildListeningFatiguePenalties,
  MIX_FATIGUE_MAX,
  rerankMixCandidates,
  selectKnownSongsNearRoot,
} from './mixScoring';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 9);

function song(id: number, producerId: number, favoritedTimes = 300): Song {
  return {
    id, name: `song-${id}`, defaultName: `song-${id}`, defaultNameLanguage: 'Japanese', artistString: '',
    createDate: '2026-01-01', favoritedTimes, lengthSeconds: 180, pvServices: 'Youtube', ratingScore: 0,
    songType: 'Original', status: 'Finished', version: 1,
    artists: [
      {
        artist: { id: 9000 + (id % 6), name: 'vocaloid', additionalNames: '', artistType: 'Vocaloid', deleted: false, status: 'Finished', version: 1 },
        categories: 'Vocalist', effectiveRoles: 'Vocalist', id: 9000 + (id % 6), isCustomName: false, isSupport: false, name: 'vocaloid', roles: 'Vocalist',
      },
      {
        artist: { id: producerId, name: `p-${producerId}`, additionalNames: '', artistType: 'Producer', deleted: false, status: 'Finished', version: 1 },
        categories: 'Producer', effectiveRoles: 'Producer', id: producerId, isCustomName: false, isSupport: false, name: `p-${producerId}`, roles: 'Producer',
      },
    ],
  };
}

/**
 * A listener with 15 five-star and 15 four-star songs across 20 producers starts a mix from a
 * song by producer 500. Six familiar songs are among the root's vector neighbours and two more
 * are by producer 500; the other familiar songs have nothing to do with the root.
 */
function listener() {
  const root = song(5000, 500);
  const known: Song[] = [];
  const ratings: Record<string, number> = {};
  const implicitFeedback: Record<string, ImplicitSongFeedbackLike> = {};
  for (let i = 0; i < 40; i++) {
    const item = song(1000 + i, i < 2 ? 500 : 100 + (i % 20));
    known.push(item);
    if (i < 15) ratings[String(item.id)] = 5;
    else if (i < 30) ratings[String(item.id)] = 4;
    implicitFeedback[String(item.id)] = i < 30
      ? { skipCount: 0, removeCount: 0, completeCount: 5, manualCompleteCount: 2, autoCompleteCount: 3 }
      : { skipCount: 0, removeCount: 0, completeCount: 1, manualCompleteCount: 0, autoCompleteCount: 1 };
  }
  const historyEntries = known.map((item, i) => ({ song: item, playedAt: NOW - (2 + (i % 9)) * DAY }));
  const playlists = [{ songs: known.slice(0, 8) }];

  // Familiar neighbours: three five-star, two four-star, one unrated.
  const nearKnownIds = [1003, 1010, 1014, 1016, 1025, 1033];
  const nearKnownAt = new Map([[4, 1003], [11, 1010], [19, 1014], [32, 1016], [49, 1025], [79, 1033]]);
  const unknownNeighbours = Array.from({ length: 94 }, (_, i) => song(6000 + i, 501 + (i % 40)));
  const rootVector: Song[] = [];
  for (let rank = 0, next = 0; rank < 100; rank++) {
    const knownId = nearKnownAt.get(rank);
    rootVector.push(knownId ? known.find(item => item.id === knownId)! : unknownNeighbours[next++]);
  }
  const hybrid = [...unknownNeighbours.slice(0, 30), ...Array.from({ length: 30 }, (_, i) => song(7000 + i, 600 + i))];
  const rootProducer = [known[0], known[1], ...Array.from({ length: 8 }, (_, i) => song(8000 + i, 500))];
  return { root, known, ratings, implicitFeedback, historyEntries, playlists, rootVector, hybrid, rootProducer, nearKnownIds };
}

function refill(autoPlayedCount: number) {
  const data = listener();
  const knownPool = rankKnownSongs(data.historyEntries, data.playlists[0].songs, data.ratings, new Set(), data.implicitFeedback)
    .map(item => item.song);
  const options = {
    total: 12,
    historyEntries: data.historyEntries,
    playlists: data.playlists,
    ratings: data.ratings,
    implicitFeedback: data.implicitFeedback,
    recentSongs: [data.root],
    familiarityBias: getAutoQueueFamiliarityBias(autoPlayedCount),
    rankingSeed: 0,
    rootSeed: data.root,
    mixProgress: getAutoQueueMixProgress(autoPlayedCount),
  };
  const pools = { hybrid: data.hybrid, rootVector: data.rootVector, rootProducer: data.rootProducer };
  const knownIds = new Set(data.known.map(item => item.id));
  const nearIds = new Set([...data.nearKnownIds, 1000, 1001]);
  const summarize = (songs: Song[]) => ({
    known: songs.filter(item => knownIds.has(item.id)).length,
    unrelatedKnown: songs.filter(item => knownIds.has(item.id) && !nearIds.has(item.id)).length,
  });
  const legacy = rerankRecommendationCandidatesDetailed({ known: knownPool, ...pools }, options);
  const mix = rerankMixCandidates({ known: knownPool, ...pools }, options, NOW);
  return {
    data,
    legacy: summarize(legacy.ranked.map(item => item.song)),
    mix: summarize(mix.ranked.map(item => item.song)),
    mixTrace: mix.trace,
  };
}

describe('continuous mix ranking', () => {
  it('fills a refill with songs close to the root instead of unrelated favourites', () => {
    for (const played of [0, 10, 30]) {
      const { legacy, mix } = refill(played);
      // The old ranking: 11 of 12 were familiar, half of them unrelated to the root.
      expect(legacy.known).toBeGreaterThanOrEqual(10);
      expect(legacy.unrelatedKnown).toBeGreaterThanOrEqual(5);
      expect(mix.unrelatedKnown).toBe(0);
      expect(mix.known).toBeGreaterThanOrEqual(2);
      expect(mix.known).toBeLessThanOrEqual(4);
    }
  });

  it('lets liking order equally close songs without outranking a clearly closer one', () => {
    const { mixTrace } = refill(0);
    const trace = (id: number) => mixTrace.find(item => item.songId === id)!;
    expect(trace(1003).preferenceAdjustment).toBeGreaterThan(0.2);
    expect(trace(1003).preferenceAdjustment).toBeLessThanOrEqual(0.3);
    expect(Math.abs(trace(6000).preferenceAdjustment ?? 0)).toBeLessThan(0.05);
    // The unheard nearest neighbour comes before the five-star song at neighbour rank 5.
    expect(trace(6000).selectedRank).toBe(1);
    expect(trace(1003).selectedRank).toBeGreaterThan(1);
  });

  it('rests a familiar neighbour that was played often this week', () => {
    const data = listener();
    const often = data.known.find(item => item.id === 1003)!;
    const plays = [0.5, 1, 2, 3].map(days => ({ song: often, playedAt: NOW - days * DAY }));
    const penalties = buildListeningFatiguePenalties([...plays, ...data.historyEntries], NOW);
    expect(penalties.get(1003)).toBeGreaterThan(0.5);
    expect(penalties.get(1003)).toBeLessThanOrEqual(MIX_FATIGUE_MAX);
    // One play eight days ago barely counts.
    expect(penalties.get(1033)).toBeLessThan(0.1);
  });

  it('keeps familiar songs only when they neighbour the root or share its producer', () => {
    const root = song(1, 500);
    const neighbour = song(2, 700);
    const sameProducer = song(3, 500);
    const unrelated = song(4, 800);
    const closer = song(5, 701);
    expect(selectKnownSongsNearRoot([unrelated, sameProducer, neighbour, closer, root], root, [closer, song(9, 702), neighbour])
      .map(item => item.id)).toEqual([5, 2, 3]);
  });
});

