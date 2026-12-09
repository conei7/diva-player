import type { Song } from '../types/vocadb';
import {
  rerankRecommendationCandidatesDetailed,
  type DetailedRerankResult,
  type RecommendationRerankOptions,
} from './recommendationReranking';
import { getProducerIds, type HistoryLikeEntry, type QueueScoringOptions } from './recommendationScoring';

/** Liking a song adds at most this much, below one rank step of closeness to the root. */
export const MIX_PREFERENCE_CAP = 0.3;

/**
 * A familiar neighbour already earns closeness from the root's vector or producer list. The
 * familiar list only adds a little on top, instead of counting the same song a second time.
 */
export const MIX_SOURCE_WEIGHTS = { known: 0.3 } as const;

/** No bonus for a day's absence and none for finishing a song the mix itself chose. */
export const MIX_SCORING: QueueScoringOptions = {
  staleRecencyMultiplier: 1,
  countAutoCompletions: false,
};

const DAY_MS = 24 * 60 * 60 * 1000;
export const MIX_FATIGUE_HALF_LIFE_DAYS = 7;
export const MIX_FATIGUE_PER_PLAY = 0.15;
export const MIX_FATIGUE_MAX = 0.6;

/**
 * Each play in the history adds a penalty that fades over about a week, so songs heard often
 * lately rest for a while. Every play counts, whether chosen by hand or by a mix.
 */
export function buildListeningFatiguePenalties(
  historyEntries: HistoryLikeEntry[],
  now = Date.now(),
): Map<number, number> {
  const decay = Math.LN2 / MIX_FATIGUE_HALF_LIFE_DAYS;
  const weights = new Map<number, number>();
  for (const entry of historyEntries) {
    const ageDays = Math.max(0, (now - entry.playedAt) / DAY_MS);
    weights.set(entry.song.id, (weights.get(entry.song.id) ?? 0) + Math.exp(-decay * ageDays));
  }
  return new Map([...weights].map(([songId, weight]) => [
    songId,
    Math.min(MIX_FATIGUE_MAX, weight * MIX_FATIGUE_PER_PLAY),
  ]));
}

/**
 * Familiar songs join a mix only when they are close to the song it started from: among the
 * root's vector neighbours, or by the same producer. Neighbours come first in vector order;
 * same-producer songs outside the neighbour list follow in their original order.
 */
export function selectKnownSongsNearRoot(known: Song[], rootSeed: Song, rootNeighbours: Song[]): Song[] {
  const neighbourRank = new Map(rootNeighbours.map((song, index) => [song.id, index]));
  const rootProducerIds = new Set(getProducerIds(rootSeed));
  const neighbours: Song[] = [];
  const sameProducer: Song[] = [];
  for (const song of known) {
    if (song.id === rootSeed.id) continue;
    if (neighbourRank.has(song.id)) neighbours.push(song);
    else if (getProducerIds(song).some(id => rootProducerIds.has(id))) sameProducer.push(song);
  }
  neighbours.sort((a, b) => neighbourRank.get(a.id)! - neighbourRank.get(b.id)!);
  return [...neighbours, ...sameProducer];
}

export interface MixCandidatePools {
  /** Every familiar song, best liked first. Only those close to the root are used. */
  known: Song[];
  /** An optional rated song from long ago; it bypasses the closeness rule on purpose. */
  rediscovery?: Song | null;
  hybrid: Song[];
  rootVector: Song[];
  rootProducer: Song[];
}

/** The continuous mix's ranking: closeness to the root first, liking second, recent plays rest. */
export function rerankMixCandidates(
  pools: MixCandidatePools,
  options: RecommendationRerankOptions & { rootSeed: Song },
  now = Date.now(),
): DetailedRerankResult {
  const nearKnown = selectKnownSongsNearRoot(pools.known, options.rootSeed, [
    ...pools.rootVector,
    ...pools.rootProducer,
  ]);
  return rerankRecommendationCandidatesDetailed({
    known: [...nearKnown, ...(pools.rediscovery ? [pools.rediscovery] : [])],
    hybrid: pools.hybrid,
    rootVector: pools.rootVector,
    rootProducer: pools.rootProducer,
  }, {
    ...options,
    preferenceCap: MIX_PREFERENCE_CAP,
    scoring: MIX_SCORING,
    sourceWeights: MIX_SOURCE_WEIGHTS,
    fatiguePenalties: buildListeningFatiguePenalties(options.historyEntries, now),
  });
}
