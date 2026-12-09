import { describe, expect, it } from 'vitest';
import type { Song } from '../types/vocadb';
import { rerankRecommendationCandidates, rerankRecommendationCandidatesDetailed } from './recommendationReranking';

function song(id: number, producerId?: number): Song {
  return {
    id, name: `song-${id}`, defaultName: `song-${id}`, defaultNameLanguage: 'Japanese', artistString: '',
    createDate: '2026-01-01', favoritedTimes: 0, lengthSeconds: 180, pvServices: 'Youtube', ratingScore: 0,
    songType: 'Original', status: 'Finished', version: 1,
    artists: [
      {
        artist: { id: 999, name: 'vocaloid', additionalNames: '', artistType: 'Vocaloid', deleted: false, status: 'Finished', version: 1 },
        categories: 'Vocalist', effectiveRoles: 'Vocalist', id: 999, isCustomName: false, isSupport: false, name: 'vocaloid', roles: 'Vocalist',
      },
      ...(producerId ? [{
        artist: { id: producerId, name: `p-${producerId}`, additionalNames: '', artistType: 'Producer' as const, deleted: false, status: 'Finished', version: 1 },
        categories: 'Producer' as const, effectiveRoles: 'Producer', id: producerId, isCustomName: false, isSupport: false, name: `p-${producerId}`, roles: 'Producer',
      }] : []),
    ],
  };
}

const baseOptions = {
  historyEntries: [], playlists: [], ratings: {}, implicitFeedback: {}, total: 3,
};

describe('rerankRecommendationCandidates', () => {
  it('uses a recent skip as a penalty instead of reserving a fixed source slot', () => {
    const result = rerankRecommendationCandidates({
      hybrid: [song(1), song(2)],
      audio: [song(3)],
    }, {
      ...baseOptions,
      implicitFeedback: { 1: { skipCount: 1, completeCount: 0, removeCount: 0, lastSkippedAt: Date.now() } },
    });

    expect(result[0].song.id).not.toBe(1);
  });

  it('keeps another producer near the top without excluding the same producer', () => {
    const result = rerankRecommendationCandidates({
      hybrid: [song(1, 10), song(2, 10), song(3, 20)],
    }, baseOptions);

    expect(result.map(item => item.song.id)).toEqual([1, 2, 3]);
  });

  it('explains a candidate supported by audio and hybrid signals', () => {
    const result = rerankRecommendationCandidates({
      hybrid: [song(1)],
      audio: [song(1)],
    }, { ...baseOptions, total: 1 });

    expect(result[0].reason).toContain('音響');
  });

  it('keeps the legacy ranking while exposing score contributions', () => {
    const pools = {
      hybrid: [song(1), song(2)],
      audio: [song(2), song(3)],
      popular: [song(3), song(1)],
    };
    const detailed = rerankRecommendationCandidatesDetailed(pools, { ...baseOptions, total: 3 });
    const legacy = rerankRecommendationCandidates(pools, { ...baseOptions, total: 3 });

    expect(detailed.ranked.map(item => item.song.id)).toEqual(legacy.map(item => item.song.id));
    expect(detailed.trace).toHaveLength(3);
    const dualSource = detailed.trace.find(item => item.songId === 2);
    expect(dualSource?.sources.map(source => source.source)).toEqual(['hybrid', 'audio']);
    expect(dualSource?.evidence).toBeCloseTo(
      dualSource?.sources.reduce((sum, source) => sum + source.evidenceContribution, 0) ?? 0,
    );
    expect(detailed.trace.filter(item => item.status === 'selected')).toHaveLength(3);
  });

  it('keeps a seeded ordering stable and exposes the exploration adjustment', () => {
    const pools = { hybrid: [song(1), song(2), song(3), song(4)] };
    const first = rerankRecommendationCandidatesDetailed(pools, {
      ...baseOptions, total: 4, rankingSeed: 1234,
    });
    const second = rerankRecommendationCandidatesDetailed(pools, {
      ...baseOptions, total: 4, rankingSeed: 1234,
    });
    const different = rerankRecommendationCandidatesDetailed(pools, {
      ...baseOptions, total: 4, rankingSeed: 5678,
    });

    expect(first.ranked.map(item => item.song.id)).toEqual(second.ranked.map(item => item.song.id));
    expect(first.ranked.map(item => item.song.id)).not.toEqual(different.ranked.map(item => item.song.id));
    expect(first.trace.some(item => item.explorationAdjustment !== 0)).toBe(true);
  });

  it('does not randomize when no seed is supplied', () => {
    const detailed = rerankRecommendationCandidatesDetailed(
      { hybrid: [song(1), song(2)] },
      { ...baseOptions, total: 2 },
    );
    expect(detailed.trace.every(item => item.explorationAdjustment === 0)).toBe(true);
  });

  it('boosts favorite producer songs while keeping a 30 percent cap when alternatives exist', () => {
    const result = rerankRecommendationCandidatesDetailed({
      hybrid: [song(1, 10), song(2, 10), song(3, 20), song(4, 30), song(5, 40)],
    }, {
      ...baseOptions,
      total: 3,
      favoriteProducerIds: new Set([10]),
    });

    expect(result.ranked[0].song.id).toBe(1);
    expect(result.ranked.filter(item => item.song.id === 1 || item.song.id === 2)).toHaveLength(1);
    expect(result.ranked.find(item => item.song.id === 1)?.reason).toContain('お気に入りP');
    expect(result.trace.find(item => item.songId === 1)?.favoriteProducerAdjustment).toBeGreaterThan(0);
  });

  it('allows favorite producer songs after the non-favorite fallback is exhausted', () => {
    const result = rerankRecommendationCandidates({
      hybrid: [song(1, 10), song(2, 10)],
    }, {
      ...baseOptions,
      total: 2,
      favoriteProducerIds: new Set([10]),
    });

    expect(result.map(item => item.song.id)).toEqual([1, 2]);
  });

  it('uses intentional producer affinity as a soft cross-song signal', () => {
    const likedSongs = [101, 102, 103, 104].map(id => song(id, 10));
    const neutral = song(1, 20);
    const matching = song(2, 10);
    const result = rerankRecommendationCandidatesDetailed({
      hybrid: [neutral],
      audio: [matching],
    }, {
      ...baseOptions,
      total: 2,
      historyEntries: likedSongs.map((item, index) => ({ song: item, playedAt: index + 1 })),
      ratings: Object.fromEntries(likedSongs.map(item => [String(item.id), 5])),
    });

    expect(result.ranked[0].song.id).toBe(2);
    expect(result.trace.find(item => item.songId === 2)?.tasteAffinityAdjustment).toBeGreaterThan(0);
    expect(result.ranked[0].reason).toContain('特徴');
  });

  it('changes the leading candidate when the user-selected root producer changes', () => {
    const producerTen = song(1, 10);
    const producerTwenty = song(2, 20);
    const rootTen = song(100, 10);
    const rootTwenty = song(200, 20);

    const fromTen = rerankRecommendationCandidatesDetailed({
      hybrid: [producerTen, producerTwenty],
      rootProducer: [producerTen],
    }, { ...baseOptions, total: 2, rootSeed: rootTen });
    const fromTwenty = rerankRecommendationCandidatesDetailed({
      hybrid: [producerTen, producerTwenty],
      rootProducer: [producerTwenty],
    }, { ...baseOptions, total: 2, rootSeed: rootTwenty });

    expect(fromTen.ranked[0].song.id).toBe(producerTen.id);
    expect(fromTwenty.ranked[0].song.id).toBe(producerTwenty.id);
    expect(fromTen.trace.find(item => item.songId === producerTen.id)?.rootAffinityAdjustment).toBeGreaterThan(0);
    expect(fromTen.ranked[0].reason).toContain('同じP');
  });

  it('raises discovery gently with progress while preserving a five-star familiar favorite', () => {
    const favorite = song(1, 10);
    const discovery = { ...song(2, 20), favoritedTimes: 500, youtubeViews: 500_000, nicoViews: 20_000 };
    const options = {
      ...baseOptions,
      total: 2,
      historyEntries: [{ song: favorite, playedAt: 1 }],
      ratings: { '1': 5 },
      familiarityBias: 0.3,
    };
    const early = rerankRecommendationCandidatesDetailed({
      known: [favorite],
      hybrid: [discovery],
      rootVector: [discovery],
    }, { ...options, mixProgress: 0 });
    const later = rerankRecommendationCandidatesDetailed({
      known: [favorite],
      hybrid: [discovery],
      rootVector: [discovery],
    }, { ...options, mixProgress: 1 });

    expect(early.ranked[0].song.id).toBe(favorite.id);
    expect(later.ranked[0].song.id).toBe(favorite.id);
    expect(later.trace.find(item => item.songId === discovery.id)?.discoveryAdjustment)
      .toBeGreaterThan(early.trace.find(item => item.songId === discovery.id)?.discoveryAdjustment ?? 0);
  });

  it('uses popularity as a bounded hint without overriding closer vector rank', () => {
    const closer = { ...song(1, 10), favoritedTimes: 0, youtubeViews: 0, nicoViews: 0 };
    const famous = { ...song(2, 20), favoritedTimes: 20_000, youtubeViews: 20_000_000, nicoViews: 2_000_000 };
    const result = rerankRecommendationCandidatesDetailed({
      rootVector: [closer, famous],
    }, { ...baseOptions, total: 2, mixProgress: 1 });

    expect(result.ranked[0].song.id).toBe(closer.id);
    expect(result.trace.find(item => item.songId === famous.id)?.popularityAdjustment)
      .toBeGreaterThan(result.trace.find(item => item.songId === closer.id)?.popularityAdjustment ?? 0);
  });

  it('keeps the zero score of a song played within the hour instead of treating it as unheard', () => {
    const justPlayed = song(1, 10);
    const unheard = song(2, 20);
    const result = rerankRecommendationCandidatesDetailed({
      hybrid: [justPlayed, unheard],
    }, {
      ...baseOptions,
      total: 2,
      historyEntries: [{ song: justPlayed, playedAt: Date.now() - 10 * 60 * 1000 }],
      ratings: { '1': 5 },
    });

    const trace = (id: number) => result.trace.find(item => item.songId === id)!;
    expect(trace(1).preference?.finalScore).toBe(0);
    expect(trace(1).preferenceAdjustment).toBe(0);
    expect(result.ranked[0].song.id).toBe(unheard.id);
  });
});
