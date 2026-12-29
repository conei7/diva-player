import type { Song } from '../types/vocadb';
import {
  rerankRecommendationCandidatesDetailed,
  type DetailedRerankResult,
  type RecommendationRerankOptions,
} from './recommendationReranking';
import { buildListeningOutcomeProfile, mixOutcomeAdjustment } from './listeningOutcomes';
import {
  getPlaylistSongs,
  getProducerIds,
  type HistoryLikeEntry,
  type ImplicitSongFeedbackLike,
  type QueueScoringOptions,
} from './recommendationScoring';

/** A liked song the taste profile offers as a seed (see services/userTasteProfile). */
export interface MixTasteSeed {
  song: Song;
  weight: number;
  kind: string;
}

export interface MixSeed {
  songId: number;
  weight: number;
}

/**
 * The songs whose neighbours the mix asks the server for: the song it started from, the song
 * playing now, and liked songs only when they share the root's producer. Liked songs by other
 * producers brought in candidates far from the root.
 */
export function buildMixSeeds(currentSong: Song, rootSeed: Song | null, tasteSeeds: MixTasteSeed[]): MixSeed[] {
  const root = rootSeed ?? currentSong;
  const rootProducerIds = new Set(getProducerIds(root));
  const byId = new Map<number, number>();
  const add = (songId: number, weight: number) => {
    byId.set(songId, Math.max(weight, byId.get(songId) ?? 0));
  };
  add(root.id, 1);
  add(currentSong.id, 0.68);
  for (const seed of tasteSeeds) {
    if (!getProducerIds(seed.song).some(id => rootProducerIds.has(id))) continue;
    add(seed.song.id, seed.weight * (seed.kind === 'shortTerm' ? 0.46 : 0.36));
  }
  return [...byId.entries()]
    .map(([songId, weight]) => ({ songId, weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 4);
}

/** A song skipped or taken out of the queue during this mix. */
export interface MixRejection {
  songId: number;
  producerIds: number[];
}

/** Each song skipped in this mix lowers the other songs by its producer this much. */
export const MIX_REJECTED_PRODUCER_PENALTY = 0.15;
export const MIX_REJECTED_PRODUCER_PENALTY_MAX = 0.3;

/**
 * Songs by the producer of a song skipped in this mix are lowered a little for the rest of the
 * mix: 0.15 for each such skip, at most 0.3.
 */
export function buildRejectedProducerPenalties(candidates: Song[], rejections: MixRejection[]): Map<number, number> {
  const penalties = new Map<number, number>();
  if (rejections.length === 0) return penalties;
  for (const song of candidates) {
    if (penalties.has(song.id)) continue;
    const producerIds = new Set(getProducerIds(song));
    const count = rejections.filter(rejection =>
      rejection.songId !== song.id && rejection.producerIds.some(id => producerIds.has(id))).length;
    if (count > 0) {
      penalties.set(song.id, Math.min(MIX_REJECTED_PRODUCER_PENALTY_MAX, count * MIX_REJECTED_PRODUCER_PENALTY));
    }
  }
  return penalties;
}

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

/**
 * The continuous mix's ranking: closeness to the root first, liking second, recent plays rest.
 * Songs skipped or removed in this mix stay out of it whatever their stars, and their producers
 * are lowered a little. Songs like the ones this listener finishes move up, and songs like the ones
 * they skip move down.
 */
export function rerankMixCandidates(
  pools: MixCandidatePools,
  { rejections = [], ...options }: RecommendationRerankOptions & { rootSeed: Song; rejections?: MixRejection[] },
  now = Date.now(),
): DetailedRerankResult {
  const nearKnown = selectKnownSongsNearRoot(pools.known, options.rootSeed, [
    ...pools.rootVector,
    ...pools.rootProducer,
  ]);
  const outcomes = buildListeningOutcomeProfile(
    [...options.historyEntries.map(entry => entry.song), ...getPlaylistSongs(options.playlists)],
    options.implicitFeedback,
    now,
  );
  const known = [...nearKnown, ...(pools.rediscovery ? [pools.rediscovery] : [])];
  return rerankRecommendationCandidatesDetailed({
    known,
    hybrid: pools.hybrid,
    rootVector: pools.rootVector,
    rootProducer: pools.rootProducer,
  }, {
    ...options,
    excludeIds: new Set([...(options.excludeIds ?? []), ...rejections.map(rejection => rejection.songId)]),
    preferenceCap: MIX_PREFERENCE_CAP,
    scoring: MIX_SCORING,
    outcomeAdjustment: song => mixOutcomeAdjustment(song, outcomes),
    sourceWeights: MIX_SOURCE_WEIGHTS,
    fatiguePenalties: buildListeningFatiguePenalties(options.historyEntries, now),
    rejectedProducerPenalties: buildRejectedProducerPenalties(
      [...known, ...pools.hybrid, ...pools.rootVector, ...pools.rootProducer],
      rejections,
    ),
  });
}

/** One place in the queue is worth this much when a skip reorders it. */
const QUEUE_PLACE_VALUE = 0.01;

export interface MixReorderInput {
  /** The songs the mix has queued after the current one, in order. */
  upcoming: Song[];
  rejection: MixRejection;
  /** The song the mix started from: other songs by its producer keep their places. */
  rootSeed?: Song | null;
  /** Every song whose details are known; the skipped one should be among them. */
  heardSongs: Song[];
  /** The record with this skip already counted. */
  implicitFeedback: Record<string, ImplicitSongFeedbackLike>;
}

/**
 * The mix queues about 40 songs ahead, so a skip has to change the songs already waiting. Songs
 * like the skipped one (same producer, singer or tags) move back by how much the skip lowered
 * them; the rest keep their order. One skip does not push back the producer the mix was started
 * for. Returns the same array when nothing moves.
 */
export function reorderMixAfterRejection(
  { upcoming, rejection, rootSeed = null, heardSongs, implicitFeedback }: MixReorderInput,
  now = Date.now(),
): Song[] {
  const key = String(rejection.songId);
  const feedback = implicitFeedback[key];
  const before = { ...implicitFeedback };
  if (feedback) {
    before[key] = feedback.skipCount > 0
      ? { ...feedback, skipCount: feedback.skipCount - 1 }
      : { ...feedback, removeCount: Math.max(0, feedback.removeCount - 1) };
  }
  const oldProfile = buildListeningOutcomeProfile(heardSongs, before, now);
  const newProfile = buildListeningOutcomeProfile(heardSongs, implicitFeedback, now);
  const producerIds = new Set(rejection.producerIds);
  const rootProducerIds = new Set(rootSeed ? getProducerIds(rootSeed) : []);
  const places = new Map(upcoming.map((song, index) => {
    const songProducerIds = getProducerIds(song);
    if (songProducerIds.some(id => rootProducerIds.has(id))) return [song.id, index] as const;
    const sameProducer = songProducerIds.some(id => producerIds.has(id));
    const lowered = Math.max(0, mixOutcomeAdjustment(song, oldProfile) - mixOutcomeAdjustment(song, newProfile))
      + (sameProducer ? MIX_REJECTED_PRODUCER_PENALTY : 0);
    return [song.id, index + lowered / QUEUE_PLACE_VALUE] as const;
  }));
  const reordered = [...upcoming].sort((a, b) => places.get(a.id)! - places.get(b.id)!);
  return reordered.some((song, index) => song.id !== upcoming[index].id) ? reordered : upcoming;
}
